import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';

import { loadTls } from '@gitedit/tls';

import { createRelay, type Relay, type RelayOptions } from '../src/relay';

/** Test helpers: a local HTTPS git server (git http-backend) with test certificates, and a relay in front of it. */

const FIXTURES = join(import.meta.dirname, 'fixtures', 'tls');
export const TEST_CA = readFileSync(join(FIXTURES, 'ca.pem'), 'utf8');
export const TEST_ORIGIN = 'https://app.gitedit.test';

let wasmLoaded = false;
export function loadTlsForTests(): void {
  if (wasmLoaded) return;
  void loadTls(readFileSync(join(import.meta.dirname, '..', '..', '..', 'packages', 'tls', 'wasm', 'gitedit_tls_bg.wasm')));
  wasmLoaded = true;
}

const ENV = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-12-01T12:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-01T12:00:00Z',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...ENV }, encoding: 'utf8' }).trim();
}

export interface TestGitServer {
  readonly port: number;
  /** The bare repositories' parent folder. */
  readonly root: string;
  close(): Promise<void>;
}

/** A bare repository `docs.git` with `pages` Markdown files (a deterministic history of two commits). */
export function makeBareRepo(root: string, pages = 3): string {
  const work = join(root, 'work');
  mkdirSync(work, { recursive: true });
  git(work, ['init', '-q', '-b', 'main']);
  mkdirSync(join(work, 'docs'), { recursive: true });
  for (let i = 0; i < pages; i++) writeFileSync(join(work, 'docs', `page-${i}.md`), `# Page ${i}\n\n${'Some text. '.repeat(20)}\n`);
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'First pages']);
  writeFileSync(join(work, 'README.md'), '# Docs\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'Readme']);
  const bare = join(root, 'docs.git');
  git(root, ['clone', '-q', '--bare', work, bare]);
  git(bare, ['config', 'http.receivepack', 'true']);
  rmSync(work, { recursive: true, force: true });
  return bare;
}

const CERTS: Record<string, string> = {
  'valid.test': 'valid',
  'git.test': 'valid',
  'expired.test': 'expired',
  'wronghost.test': 'wronghost',
  'selfsigned.test': 'selfsigned',
};

function context(stem: string) {
  return createSecureContext({ cert: readFileSync(join(FIXTURES, `${stem}.pem`)), key: readFileSync(join(FIXTURES, `${stem}.key`)) });
}

/**
 * An HTTPS server on 127.0.0.1 that serves git's smart HTTP through `git http-backend` (CGI) for every repository
 * under `root`, with the test certificate matching the requested name (SNI). `/big?bytes=n` answers n bytes (flow
 * control tests); `/cut`, `/close-delimited` and `/cut-close-delimited` end their bodies in the ways a stream can end.
 * `handle` answers a request first when it returns `true` (the web app's suite: a fake GitHub sign-in and private
 * repositories).
 */
export async function startGitServer(
  root: string,
  port = 0,
  handle?: (req: IncomingMessage, res: ServerResponse, url: URL) => boolean,
): Promise<TestGitServer> {
  const contexts = Object.fromEntries(Object.entries(CERTS).map(([host, stem]) => [host, context(stem)]));
  const server: HttpsServer = createHttpsServer(
    {
      cert: readFileSync(join(FIXTURES, 'valid.pem')),
      key: readFileSync(join(FIXTURES, 'valid.key')),
      ALPNProtocols: ['http/1.1'],
      SNICallback: (servername, cb) => cb(null, contexts[servername] ?? contexts['valid.test']),
    },
    (req, res) => {
      const url = new URL(req.url ?? '/', 'https://git.test');
      if (handle?.(req, res, url)) return;
      if (url.pathname === '/big') {
        const bytes = Number(url.searchParams.get('bytes') ?? '0');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes) });
        const chunk = Buffer.alloc(64 * 1024, 7);
        let left = bytes;
        const write = (): void => {
          while (left > 0) {
            const part = chunk.subarray(0, Math.min(left, chunk.length));
            left -= part.length;
            if (!res.write(part)) return void res.once('drain', write);
          }
          res.end();
        };
        write();
        return;
      }
      if (url.pathname === '/echo-json') {
        let body = '';
        req.on('data', (c: Buffer) => (body += c.toString('utf8')));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              method: req.method,
              body,
              ua: req.headers['user-agent'],
              auth: req.headers.authorization ?? null,
              privateToken: req.headers['private-token'] ?? null,
            }),
          );
        });
        return;
      }
      // Fixed redirect targets only (no target from the request): to the same origin, and to another origin.
      if (url.pathname === '/redirect-same' || url.pathname === '/redirect-cross') {
        const location = url.pathname === '/redirect-same' ? '/echo-json' : `https://valid.test:${req.socket.localPort}/echo-json`;
        res.writeHead(302, { location, 'content-length': '0' });
        res.end();
        return;
      }
      if (url.pathname === '/close-delimited' || url.pathname === '/cut-close-delimited') {
        // A body without Content-Length or chunking (HTTP/1.0 style): it ends when the TLS session does. Node's
        // response object would send it chunked, so the answer is written to the TLS socket directly. `end()` sends
        // close_notify; `destroy()` cuts the connection without it (what a malicious relay could do).
        const cut = url.pathname === '/cut-close-delimited';
        const socket = req.socket;
        socket.write(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${cut ? 'partial body' : 'complete body'}`, () => {
          if (cut) socket.destroy();
          else socket.end();
        });
        return;
      }
      if (url.pathname === '/cut') {
        // A chunked body cut off without close_notify (what a malicious relay could do).
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial body');
        setTimeout(() => res.socket?.destroy(), 50);
        return;
      }
      const child = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          ...ENV,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method ?? 'GET',
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
          REMOTE_USER: 'test',
          REMOTE_ADDR: '127.0.0.1',
        },
      });
      req.pipe(child.stdin);
      let head = Buffer.alloc(0);
      let headDone = false;
      child.stdout.on('data', (chunk: Buffer) => {
        if (headDone) return void res.write(chunk);
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        headDone = true;
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
          const colon = line.indexOf(':');
          const name = line.slice(0, colon).trim().toLowerCase();
          const value = line.slice(colon + 1).trim();
          if (name === 'status') status = Number(value.split(' ')[0]);
          else headers[name] = value;
        }
        res.writeHead(status, headers);
        res.write(head.subarray(end + 4));
      });
      child.stdout.on('end', () => res.end());
      child.on('error', () => res.destroy());
    },
  );
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    root,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface TestRelay {
  readonly relay: Relay;
  readonly url: string;
  close(): Promise<void>;
}

/** A relay on 127.0.0.1 that resolves every `.test` name to 127.0.0.1 and allows the git server's port. */
export async function startRelay(gitPort: number, overrides: Partial<RelayOptions> = {}, listenPort = 0): Promise<TestRelay> {
  const hosts = Object.keys(CERTS);
  const relay = createRelay({
    allowedHosts: hosts,
    privateHosts: hosts,
    allowLoopback: true,
    allowedPorts: [gitPort],
    allowedOrigins: [TEST_ORIGIN],
    allowMissingOrigin: true,
    lookup: (host) => Promise.resolve(host.endsWith('.test') ? ['127.0.0.1'] : []),
    ...overrides,
  });
  await new Promise<void>((resolve) => relay.server.listen(listenPort, '127.0.0.1', resolve));
  const port = (relay.server.address() as AddressInfo).port;
  return { relay, url: `ws://127.0.0.1:${port}`, close: () => relay.close() };
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `gitedit-${prefix}-`));
}

export interface ClientHelloParts {
  /** Host names in one server_name extension. */
  readonly names: readonly string[];
  /** Send the server_name extension twice. */
  readonly serverNameTwice?: boolean;
  /** Leave the server_name extension out. */
  readonly noServerName?: boolean;
  /** More extensions: type and data. */
  readonly extra?: readonly (readonly [number, Uint8Array])[];
}

/** A minimal TLS 1.3-shaped ClientHello record (only its framing matters to the relay's check). */
export function clientHello(parts: ClientHelloParts): Uint8Array {
  const u16 = (n: number) => [(n >> 8) & 255, n & 255];
  const ext = (type: number, data: readonly number[]) => [...u16(type), ...u16(data.length), ...data];
  const list = parts.names.flatMap((name) => {
    const bytes = Array.from(new TextEncoder().encode(name));
    return [0, ...u16(bytes.length), ...bytes];
  });
  const sni = ext(0, [...u16(list.length), ...list]);
  const extensions = [
    ...(parts.noServerName === true ? [] : sni),
    ...(parts.serverNameTwice === true ? sni : []),
    ...(parts.extra ?? []).flatMap(([type, data]) => ext(type, Array.from(data))),
  ];
  const body = [
    3,
    3,
    ...Array.from({ length: 32 }, (_, i) => i),
    0, // session id
    ...u16(2),
    0x13,
    0x01, // TLS_AES_128_GCM_SHA256
    1,
    0, // compression: null
    ...u16(extensions.length),
    ...extensions,
  ];
  const handshake = [1, (body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255, ...body];
  return Uint8Array.from([0x16, 3, 1, ...u16(handshake.length), ...handshake]);
}

/** SHA-256 of "HelloRetryRequest", the random of a TLS 1.3 HelloRetryRequest. */
const HRR_RANDOM = 'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c'.match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? [];

/** A server's first TLS record: a ServerHello, or a HelloRetryRequest with `retry` (only its framing matters). */
export function serverHello(retry: boolean): Uint8Array {
  const body = [3, 3, ...(retry ? HRR_RANDOM : Array.from({ length: 32 }, () => 7)), 0, 0x13, 0x01, 0, 0, 0];
  const handshake = [2, 0, 0, body.length, ...body];
  return Uint8Array.from([0x16, 3, 3, 0, handshake.length, ...handshake]);
}
