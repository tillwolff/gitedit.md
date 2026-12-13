import { promises as dns } from 'node:dns';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { RELAY_PATH_V1, parseClientMessage, type RelayErrorCode, type RelayToClient } from '@gitedit/tls/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { clientKey, isPublicAddress } from './addresses';
import { RateLimiter } from './rate-limit';

/**
 * GitEdit.md's encrypted relay (D-60): a WebSocket server that opens one TCP connection to an allow-listed git host per
 * socket and forwards bytes both ways. The browser runs TLS itself (`@gitedit/tls`), so everything the relay forwards
 * is ciphertext: it cannot read documents or tokens. It logs nothing and stores nothing.
 *
 * Hardening, so it does not become an open proxy:
 * - only hosts on the allow-list, only allowed ports (443);
 * - the relay resolves the host itself, connects only to an address it resolved, and refuses private and reserved
 *   addresses (`addresses.ts`) unless the host is explicitly listed as private (a company's own git server);
 * - the page's `Origin` must be on the list;
 * - bytes and time per connection are capped, new connections are rate-limited per IP address (per /64 for IPv6),
 *   and connections per address are capped;
 * - client builds with known TLS bugs are refused.
 */
export interface RelayOptions {
  /** Hosts the relay connects to, lowercase DNS names. */
  readonly allowedHosts: readonly string[];
  /** Hosts that may resolve to private addresses (a self-hosted relay next to a company's git server). */
  readonly privateHosts?: readonly string[];
  readonly allowedPorts?: readonly number[];
  /** Page origins allowed to connect (`https://app.gitedit.md`). */
  readonly allowedOrigins: readonly string[];
  /** Accept connections without an `Origin` header (non-browser clients: tests, the live spike). Off in production. */
  readonly allowMissingOrigin?: boolean;
  /** Client builds (prefixes of `build_id()`) the relay refuses because of known TLS bugs. */
  readonly deniedClients?: readonly string[];
  /** Take the client address from the last `X-Forwarded-For` entry (behind Railway's proxy). */
  readonly trustProxy?: boolean;
  /** Bytes in flight towards the client before the relay waits for an ack. */
  readonly window?: number;
  /** Bytes per connection, both directions together. */
  readonly maxBytes?: number;
  /** Lifetime of a connection. */
  readonly maxDurationMs?: number;
  /** A connection with no traffic in either direction for this long is closed. */
  readonly idleTimeoutMs?: number;
  /** New connections per client key per minute and per hour. */
  readonly perMinute?: number;
  readonly perHour?: number;
  /** Open connections per client key. */
  readonly maxConcurrent?: number;
  /** Open connections in total; more are refused with `shutting-down`-like `rate-limited` (protects the process). */
  readonly maxConnections?: number;
  /** Resolver (tests). */
  readonly lookup?: (host: string) => Promise<readonly string[]>;
  readonly now?: () => number;
}

const DEFAULTS = {
  allowedPorts: [443],
  window: 1024 * 1024,
  maxBytes: 2 * 1024 * 1024 * 1024,
  maxDurationMs: 30 * 60_000,
  idleTimeoutMs: 2 * 60_000,
  perMinute: 120,
  perHour: 2_000,
  maxConcurrent: 24,
  maxConnections: 2_000,
  /** After a close frame, how long the peer may take to answer before the socket is cut. */
  closeTimeoutMs: 5_000,
  openTimeoutMs: 10_000,
  connectTimeoutMs: 10_000,
};

/** Hosts a public relay allows by default: the git hosts the web app supports (D-60). */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ['github.com', 'gitlab.com', 'bitbucket.org', 'dev.azure.com', 'codeberg.org'];

export interface Relay {
  readonly server: Server;
  /** Open connections right now (tests, health). */
  readonly connections: () => number;
  /** Stops accepting, lets open connections finish for up to `graceMs`, then closes the rest. */
  close(graceMs?: number): Promise<void>;
}

async function systemLookup(host: string): Promise<readonly string[]> {
  const found = await dns.lookup(host, { all: true, verbatim: true });
  return found.map((a) => a.address);
}

function normalizeHost(host: string): string | undefined {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (h.length === 0 || h.length > 253 || !/^[a-z0-9.-]+$/.test(h) || isIP(h) !== 0) return undefined;
  return h;
}

export function createRelay(options: RelayOptions): Relay {
  const allowedHosts = new Set(options.allowedHosts.map((h) => h.toLowerCase()));
  const privateHosts = new Set((options.privateHosts ?? []).map((h) => h.toLowerCase()));
  const allowedPorts = new Set(options.allowedPorts ?? DEFAULTS.allowedPorts);
  const allowedOrigins = new Set(options.allowedOrigins);
  const window = options.window ?? DEFAULTS.window;
  const maxBytes = options.maxBytes ?? DEFAULTS.maxBytes;
  const maxDurationMs = options.maxDurationMs ?? DEFAULTS.maxDurationMs;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs;
  const lookup = options.lookup ?? systemLookup;
  const now = options.now ?? Date.now;
  const limiter = new RateLimiter({
    perMinute: options.perMinute ?? DEFAULTS.perMinute,
    perHour: options.perHour ?? DEFAULTS.perHour,
    maxConcurrent: options.maxConcurrent ?? DEFAULTS.maxConcurrent,
    now,
  });
  const maxConnections = options.maxConnections ?? DEFAULTS.maxConnections;
  const live = new Set<(code?: RelayErrorCode) => void>();
  let closing = false;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });

  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(closing ? 503 : 200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(closing ? 'closing' : 'ok');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  function clientAddress(req: IncomingMessage): string {
    if (options.trustProxy === true) {
      const forwarded = req.headers['x-forwarded-for'];
      const list = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? '')).split(',');
      const last = list.at(-1)?.trim();
      if (last !== undefined && isIP(last) !== 0) return last;
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  function reject(socket: Duplex, status: number, text: string): void {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  /** Completes the WebSocket handshake only to tell the client why it is refused (a browser sees no HTTP status). */
  function refuse(req: IncomingMessage, socket: Duplex, head: Buffer, code: RelayErrorCode): void {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'error', code } satisfies RelayToClient));
      closeGently(ws, 4000);
    });
  }

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    // Never build a URL from the request target: an absolute-form target such as `http://[/v1` makes `new URL` throw.
    if ((req.url ?? '').split('?')[0] !== RELAY_PATH_V1) return reject(socket, 404, 'Not Found');
    // Malformed handshakes (method, version, key) are refused here, before anything is counted.
    if (
      req.method !== 'GET' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      req.headers['sec-websocket-version'] !== '13' ||
      !/^[+/0-9A-Za-z]{22}==$/.test(req.headers['sec-websocket-key'] ?? '')
    ) {
      return reject(socket, 400, 'Bad Request');
    }
    if (closing) return refuse(req, socket, head, 'shutting-down');
    const origin = req.headers.origin;
    if (origin === undefined ? options.allowMissingOrigin !== true : !allowedOrigins.has(origin)) return refuse(req, socket, head, 'origin-not-allowed');
    if (live.size >= maxConnections) return refuse(req, socket, head, 'rate-limited');
    const key = clientKey(clientAddress(req));
    if (!limiter.tryOpen(key)) return refuse(req, socket, head, 'rate-limited');
    // If the handshake fails after all, the callback never runs: give the slot back when the socket closes.
    let handled = false;
    socket.once('close', () => {
      if (!handled) limiter.release(key);
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      handled = true;
      handle(ws, key);
    });
  });

  function handle(ws: WebSocket, key: string): void {
    let tcp: Socket | undefined;
    let state: 'hello' | 'connecting' | 'open' | 'done' = 'hello';
    let bytes = 0;
    let unacked = 0;
    let lastActivity = now();
    const started = now();

    const send = (message: RelayToClient): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    const finish = (code?: RelayErrorCode): void => {
      if (state === 'done') return;
      state = 'done';
      live.delete(finish);
      limiter.release(key);
      clearInterval(timer);
      if (code !== undefined) send({ type: 'error', code });
      tcp?.destroy();
      closeGently(ws, code === undefined ? 1000 : 4000);
    };
    live.add(finish);

    const timer = setInterval(() => {
      const t = now();
      if (state === 'hello' && t - started > DEFAULTS.openTimeoutMs) return finish('bad-request');
      if (t - started > maxDurationMs) return finish('limit-exceeded');
      if (t - lastActivity > idleTimeoutMs) return finish('limit-exceeded');
    }, 1_000);
    timer.unref();

    /** Reads from the git host only while the client keeps up: its acks and what is still queued in the WebSocket. */
    const canRead = (): boolean => unacked < window && ws.bufferedAmount < window;
    const resumeIfReady = (): void => {
      if (state === 'open' && tcp?.isPaused() === true && canRead()) tcp.resume();
    };

    const count = (n: number): boolean => {
      bytes += n;
      lastActivity = now();
      if (bytes > maxBytes) {
        finish('limit-exceeded');
        return false;
      }
      return true;
    };

    ws.on('error', () => finish());
    ws.on('close', () => finish());

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (state === 'done') return;
      if (!isBinary) {
        const message = parseClientMessage(rawToString(data));
        if (message === undefined) return finish('bad-request');
        if (message.type === 'open') {
          if (state !== 'hello') return finish('bad-request');
          state = 'connecting';
          void open(message.host, message.port, message.client);
          return;
        }
        // ack
        if (state !== 'open') return finish('bad-request');
        unacked = Math.max(0, unacked - message.bytes);
        resumeIfReady();
        return;
      }
      if (state !== 'open' || tcp === undefined) return finish('bad-request');
      const chunk = rawToBuffer(data);
      if (!count(chunk.length)) return;
      if (!tcp.write(chunk)) {
        ws.pause();
        tcp.once('drain', () => ws.resume());
      }
    });

    async function open(rawHost: string, port: number, client: string): Promise<void> {
      const host = normalizeHost(rawHost);
      if (host === undefined || !allowedHosts.has(host) || !allowedPorts.has(port)) return finish('host-not-allowed');
      if ((options.deniedClients ?? []).some((prefix) => client.startsWith(prefix))) return finish('client-outdated');
      let addresses: readonly string[];
      try {
        addresses = await lookup(host);
      } catch {
        return finish('connect-failed');
      }
      const usable = privateHosts.has(host) ? addresses.filter((a) => isIP(a) !== 0) : addresses.filter(isPublicAddress);
      if (usable.length === 0) return finish('address-not-allowed');
      for (const address of usable) {
        if (state !== 'connecting') return;
        const socket = await tryConnect(address, port);
        if (socket === undefined) continue;
        if (state !== 'connecting') {
          socket.destroy();
          return;
        }
        attach(socket);
        return;
      }
      finish('connect-failed');
    }

    function attach(socket: Socket): void {
      tcp = socket;
      state = 'open';
      socket.setNoDelay(true);
      socket.on('data', (chunk: Buffer) => {
        if (!count(chunk.length)) return;
        unacked += chunk.length;
        // A client can ack without reading; the send callback runs once the bytes left the WebSocket's buffer.
        ws.send(chunk, { binary: true }, () => resumeIfReady());
        if (!canRead()) socket.pause();
      });
      socket.on('end', () => {
        send({ type: 'end' });
        finish();
      });
      socket.on('error', () => finish('connect-failed'));
      socket.on('close', () => finish());
      send({ type: 'open', ok: true, window });
    }
  }

  return {
    server,
    connections: () => live.size,
    async close(graceMs = 0) {
      closing = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        if (graceMs <= 0 || live.size === 0) {
          for (const end of Array.from(live)) end('shutting-down');
          return;
        }
        const deadline = setTimeout(() => {
          for (const end of Array.from(live)) end('shutting-down');
        }, graceMs);
        deadline.unref();
        const poll = setInterval(() => {
          if (live.size === 0) {
            clearInterval(poll);
            clearTimeout(deadline);
          }
        }, 100);
        poll.unref();
      });
      wss.close();
    },
  };
}

/** Sends a close frame and cuts the socket if the peer does not answer in time (a drain must end). */
function closeGently(ws: WebSocket, code: number): void {
  if (ws.readyState !== ws.OPEN) {
    ws.terminate();
    return;
  }
  ws.close(code);
  const timer = setTimeout(() => ws.terminate(), DEFAULTS.closeTimeoutMs);
  timer.unref();
  ws.once('close', () => clearTimeout(timer));
}

function tryConnect(address: string, port: number): Promise<Socket | undefined> {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(undefined);
    }, DEFAULTS.connectTimeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function rawToString(data: RawData): string {
  return rawToBuffer(data).toString('utf8');
}
