import * as fs from 'node:fs';
import { connect as connectTcp } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { sparseClone, type IsoGitFs } from '@gitedit/git/web';
import { isGitEditError, type RelPath } from '@gitedit/platform';
import { connectRelay, createRelayHttp, readAll, type RelayHttp } from '@gitedit/tls';
import * as isogit from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { clientKey, isPublicAddress, mappedIPv4 } from '../src/addresses';
import { relayOptionsFromEnv } from '../src/config';
import { RateLimiter } from '../src/rate-limit';
import { git, loadTlsForTests, makeBareRepo, startGitServer, startRelay, tempDir, TEST_CA, TEST_ORIGIN, type TestGitServer, type TestRelay } from './helpers';

/**
 * The encrypted relay and the in-browser TLS client together (D-60, spike exit criteria): git clone and push through
 * the relay with TLS in WebAssembly, bad certificates refused, the relay's hardening and its flow control.
 */

describe('addresses (D-60: the relay connects only to public addresses)', () => {
  it.each([
    ['140.82.121.4', true],
    ['2606:50c0:8000::153', true],
    ['10.1.2.3', false],
    ['127.0.0.1', false],
    ['169.254.169.254', false],
    ['100.64.0.1', false],
    ['100.127.255.255', false],
    ['172.16.0.1', false],
    ['192.168.1.1', false],
    ['0.0.0.0', false],
    ['224.0.0.1', false],
    ['::1', false],
    ['::', false],
    ['::ffff:127.0.0.1', false],
    ['::ffff:7f00:1', false],
    ['::ffff:140.82.121.4', false],
    ['64:ff9b::a00:1', false],
    ['2002:a00:1::1', false],
    ['2001:0:4136:e378::1', false],
    ['fd12:3456::1', false],
    ['fd00:ec2::254', false],
    ['fe80::1', false],
    ['github.com', false],
    ['', false],
  ])('%s → %s', (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected);
  });

  it('reads IPv4-mapped addresses in both spellings', () => {
    expect(mappedIPv4('::ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(mappedIPv4('::FFFF:a00:1')).toBe('10.0.0.1');
    expect(mappedIPv4('2001:db8::1')).toBeUndefined();
  });

  it('rate-limits IPv6 clients by /64', () => {
    expect(clientKey('2001:db8:1:2:aaaa::1')).toBe(clientKey('2001:db8:1:2:bbbb::2'));
    expect(clientKey('2001:db8:1:2::1')).not.toBe(clientKey('2001:db8:1:3::1'));
    expect(clientKey('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(clientKey('192.0.2.7')).toBe('192.0.2.7');
  });
});

describe('RateLimiter', () => {
  it('counts per minute, per hour and open connections', () => {
    let t = 0;
    const limiter = new RateLimiter({ perMinute: 2, perHour: 3, maxConcurrent: 10, now: () => t });
    expect(limiter.tryOpen('a')).toBe(true);
    expect(limiter.tryOpen('a')).toBe(true);
    expect(limiter.tryOpen('a')).toBe(false);
    expect(limiter.tryOpen('b')).toBe(true);
    t += 60_000;
    expect(limiter.tryOpen('a')).toBe(true);
    expect(limiter.tryOpen('a')).toBe(false); // hour limit
    t += 3_600_000;
    expect(limiter.tryOpen('a')).toBe(true);
    const concurrent = new RateLimiter({ perMinute: 100, perHour: 100, maxConcurrent: 1, now: () => t });
    expect(concurrent.tryOpen('c')).toBe(true);
    expect(concurrent.tryOpen('c')).toBe(false);
    concurrent.release('c');
    expect(concurrent.tryOpen('c')).toBe(true);
  });
});

describe('relayOptionsFromEnv', () => {
  it('needs the allowed origins and reads the lists', () => {
    expect(() => relayOptionsFromEnv({})).toThrow(/RELAY_ALLOWED_ORIGINS/);
    const options = relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'https://a.example, https://b.example', RELAY_PER_MINUTE: '5', RELAY_TRUST_PROXY: '1' });
    expect(options.allowedOrigins).toEqual(['https://a.example', 'https://b.example']);
    expect(options.allowedHosts).toContain('github.com');
    expect(options.perMinute).toBe(5);
    expect(options.trustProxy).toBe(true);
    expect(() => relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'x', RELAY_MAX_BYTES: '-1' })).toThrow(/RELAY_MAX_BYTES/);
  });
});

describe('relay and TLS client against a local git server', () => {
  let root: string;
  let server: TestGitServer;
  let relay: TestRelay;
  let http: RelayHttp;
  const wsFactory = (url: string) => new WebSocket(url) as never;

  beforeAll(async () => {
    loadTlsForTests();
    root = tempDir('relay');
    makeBareRepo(root);
    server = await startGitServer(root);
    relay = await startRelay(server.port);
    http = createRelayHttp({ relayUrl: relay.url, webSocket: wsFactory, extraRootsPem: TEST_CA, mozillaRoots: false, userAgent: 'GitEdit.md tests' });
  });

  afterAll(async () => {
    await relay?.close();
    await server?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const url = (host: string, path: string) => `https://${host}:${server.port}${path}`;

  it('clones and pushes with isomorphic-git through the relay, TLS in WebAssembly', async () => {
    const dir = tempDir('clone');
    try {
      const connections: string[] = [];
      const traced = createRelayHttp({
        relayUrl: relay.url,
        webSocket: wsFactory,
        extraRootsPem: TEST_CA,
        mozillaRoots: false,
        onConnection: (host, info) => connections.push(`${host} ${info.protocol} ${info.alpn}`),
      });
      await isogit.clone({ fs, http: traced.git, dir, url: url('git.test', '/docs.git'), singleBranch: true });
      expect(fs.readFileSync(join(dir, 'README.md'), 'utf8')).toBe('# Docs\n');
      expect(fs.readdirSync(join(dir, 'docs'))).toHaveLength(3);
      // ALPN is not asserted: Node 24's test server on Windows answered without it (github.com answers http/1.1).
      expect(connections[0]).toMatch(/^git\.test TLSv1_3 /);

      fs.writeFileSync(join(dir, 'docs', 'new-page.md'), '# New page\n');
      await isogit.add({ fs, dir, filepath: 'docs/new-page.md' });
      const oid = await isogit.commit({
        fs,
        dir,
        message: 'Add a page from the web',
        author: { name: 'Web', email: 'web@example.com', timestamp: 1_796_000_000, timezoneOffset: 0 },
      });
      const result = await isogit.push({ fs, http: traced.git, dir, remote: 'origin', ref: 'main' });
      expect(result.ok).toBe(true);
      expect(git(join(root, 'docs.git'), ['rev-parse', 'main'])).toBe(oid);
      expect(git(join(root, 'docs.git'), ['show', 'main:docs/new-page.md'])).toBe('# New page');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes the web app sparse clone through the relay: history first, then only the pages (protocol v2)', async () => {
    const dir = tempDir('sparse');
    try {
      git(join(root, 'docs.git'), ['config', 'uploadpack.allowFilter', 'true']);
      // Counted from the repository as it is: the push test before this one adds a page.
      const files = git(join(root, 'docs.git'), ['ls-tree', '-r', '--name-only', 'main']).split('\n');
      const pages = files.filter((p) => p.startsWith('docs/')).length;
      expect(pages).toBeGreaterThanOrEqual(3);
      const r = await sparseClone({ fs: rootedFs(dir), http: http.git, url: url('git.test', '/docs.git'), include: (p: RelPath) => p.startsWith('docs/') });
      expect(r).toMatchObject({ branch: 'main', mode: 'filter', checkedOut: pages, outside: files.length - pages });
      expect(fs.readdirSync(dir).sort()).toEqual(['.git', 'docs']);
      expect(git(dir, ['status', '--porcelain'])).toBe('');
      expect(git(dir, ['ls-files', '-t', 'README.md'])).toBe('S README.md');
    } finally {
      git(join(root, 'docs.git'), ['config', '--unset', 'uploadpack.allowFilter']);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['expired.test', /certificate expired/],
    ['wronghost.test', /not valid for name/],
    ['selfsigned.test', /UnknownIssuer|BadSignature/],
  ])('refuses the certificate of %s', async (host, detail) => {
    const error = await http.request({ url: url(host, '/') }).catch((e: unknown) => e);
    expect(isGitEditError(error, 'NETWORK')).toBe(true);
    expect((error as { details: { reason: string } }).details.reason).toBe('tls-certificate');
    expect((error as { details: { tls: string } }).details.tls).toMatch(detail);
    expect((error as { retryable: boolean }).retryable).toBe(false);
  });

  it('trusts only the Mozilla roots in production (the test root is unknown there)', async () => {
    const production = createRelayHttp({ relayUrl: relay.url, webSocket: wsFactory });
    const error = await production.request({ url: url('valid.test', '/') }).catch((e: unknown) => e);
    expect((error as { details: { tls: string } }).details.tls).toMatch(/UnknownIssuer/);
  });

  it('sends small JSON requests (the sign-in path)', async () => {
    const response = await http.fetch(url('valid.test', '/echo-json'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ method: 'POST', body: '{"a":1}', ua: 'GitEdit.md tests', auth: null });
  });

  it('streams a large answer through a small flow-control window', async () => {
    const small = await startRelay(server.port, { window: 64 * 1024 });
    try {
      const client = createRelayHttp({ relayUrl: small.url, webSocket: wsFactory, extraRootsPem: TEST_CA, mozillaRoots: false });
      const response = await client.request({ url: url('valid.test', '/big?bytes=8000000') });
      const body = await readAll(response.body);
      expect(body.length).toBe(8_000_000);
      expect(body.every((b) => b === 7)).toBe(true);
    } finally {
      await small.close();
    }
  });

  it('refuses hosts that are not on the allow-list, before connecting', async () => {
    const error = await connectRelay({ relayUrl: relay.url, host: 'example.com', port: server.port, client: 'test', webSocket: wsFactory }).catch(
      (e: unknown) => e,
    );
    expect((error as { details: { relayCode: string } }).details.relayCode).toBe('host-not-allowed');
  });

  it('refuses ports that are not allowed', async () => {
    const error = await connectRelay({ relayUrl: relay.url, host: 'git.test', port: 22, client: 'test', webSocket: wsFactory }).catch((e: unknown) => e);
    expect((error as { details: { relayCode: string } }).details.relayCode).toBe('host-not-allowed');
  });

  it('refuses private addresses unless the host is listed as private', async () => {
    const strict = await startRelay(server.port, { privateHosts: [] });
    try {
      const error = await connectRelay({ relayUrl: strict.url, host: 'git.test', port: server.port, client: 'test', webSocket: wsFactory }).catch(
        (e: unknown) => e,
      );
      expect((error as { details: { relayCode: string } }).details.relayCode).toBe('address-not-allowed');
    } finally {
      await strict.close();
    }
  });

  it('refuses client builds with known TLS bugs', async () => {
    const strict = await startRelay(server.port, { deniedClients: ['gitedit-tls/0.0.'] });
    try {
      const error = await connectRelay({ relayUrl: strict.url, host: 'git.test', port: server.port, client: 'gitedit-tls/0.0.9', webSocket: wsFactory }).catch(
        (e: unknown) => e,
      );
      expect((error as { details: { relayCode: string } }).details.relayCode).toBe('client-outdated');
    } finally {
      await strict.close();
    }
  });

  it('checks the page origin and says so', async () => {
    const strict = await startRelay(server.port, { allowMissingOrigin: false });
    try {
      const open = (origin?: string) =>
        connectRelay({
          relayUrl: strict.url,
          host: 'git.test',
          port: server.port,
          client: 'test',
          webSocket: (u) => new WebSocket(u, origin === undefined ? {} : { origin }) as never,
        }).then(
          (t) => {
            t.close();
            return 'open';
          },
          (e: unknown) => (e as { details: { relayCode: string } }).details.relayCode,
        );
      expect(await open('https://evil.example')).toBe('origin-not-allowed');
      expect(await open()).toBe('origin-not-allowed');
      expect(await open(TEST_ORIGIN)).toBe('open');
    } finally {
      await strict.close();
    }
  });

  it('rate-limits new connections per client address', async () => {
    const strict = await startRelay(server.port, { perMinute: 2 });
    try {
      const open = () => connectRelay({ relayUrl: strict.url, host: 'git.test', port: server.port, client: 'test', webSocket: wsFactory });
      (await open()).close();
      (await open()).close();
      const error = await open().catch((e: unknown) => e);
      expect(isGitEditError(error, 'RATE_LIMITED')).toBe(true);
      expect((error as { details: { relayCode: string } }).details.relayCode).toBe('rate-limited');
    } finally {
      await strict.close();
    }
  });

  it('caps the open connections in total', async () => {
    const strict = await startRelay(server.port, { maxConnections: 1 });
    try {
      const open = () => connectRelay({ relayUrl: strict.url, host: 'git.test', port: server.port, client: 'test', webSocket: wsFactory });
      const first = await open();
      const error = await open().catch((e: unknown) => e);
      expect((error as { details: { relayCode: string } }).details.relayCode).toBe('rate-limited');
      first.close();
    } finally {
      await strict.close();
    }
  });

  it('survives a request target that is not a valid URL (regression: it crashed the process)', async () => {
    const port = Number(new URL(relay.url).port);
    const answer = await new Promise<string>((resolve) => {
      const socket = connectTcp(port, '127.0.0.1', () => {
        socket.write(
          'GET http://[/v1 HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
        );
      });
      let text = '';
      socket.on('data', (d: Buffer) => (text += d.toString('latin1')));
      socket.on('close', () => resolve(text));
      socket.on('error', () => resolve(text));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 404/);
    const base = relay.url.replace('ws://', 'http://');
    expect(await (await fetch(`${base}/healthz`)).text()).toBe('ok');
  });

  it('counts no slot for a malformed handshake (regression: slots leaked until the key was locked out)', async () => {
    const strict = await startRelay(server.port, { maxConcurrent: 1 });
    try {
      const port = Number(new URL(strict.url).port);
      for (let i = 0; i < 3; i++) {
        await new Promise<void>((resolve) => {
          const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(
              'GET /v1 HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: bad\r\n\r\n',
            );
          });
          socket.resume(); // read the 400 so the socket can close
          socket.on('close', () => resolve());
          socket.on('error', () => resolve());
        });
      }
      const transport = await connectRelay({ relayUrl: strict.url, host: 'git.test', port: server.port, client: 'test', webSocket: wsFactory });
      expect(strict.relay.connections()).toBe(1);
      transport.close();
    } finally {
      await strict.close();
    }
  });

  it('keeps credentials on same-origin redirects and drops them on cross-origin ones', async () => {
    const auth = { Authorization: 'Basic c2VjcmV0' };
    const same = await http.fetch(url('git.test', '/redirect-same'), { headers: auth });
    expect(((await same.json()) as { auth: string | null }).auth).toBe('Basic c2VjcmV0');
    const cross = await http.fetch(url('git.test', '/redirect-cross'), { headers: auth });
    expect(((await cross.json()) as { auth: string | null }).auth).toBeNull();
  });

  it('returns the redirect itself when asked not to follow it', async () => {
    const response = await http.request({ url: url('git.test', '/redirect-same'), followRedirects: false });
    await readAll(response.body);
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('/echo-json');
  });

  it('never takes a body cut off without close_notify as complete', async () => {
    const response = await http.request({ url: url('valid.test', '/cut') });
    const error = await readAll(response.body).catch((e: unknown) => e);
    expect((error as { details: { reason: string } }).details.reason).toBe('tls-truncated');
  });

  it('closes a connection that exceeds its byte limit', async () => {
    const strict = await startRelay(server.port, { maxBytes: 200_000 });
    try {
      const client = createRelayHttp({ relayUrl: strict.url, webSocket: wsFactory, extraRootsPem: TEST_CA, mozillaRoots: false });
      const response = await client.request({ url: url('valid.test', '/big?bytes=1000000') });
      const error = await readAll(response.body).catch((e: unknown) => e);
      expect((error as { details: { relayCode: string } }).details.relayCode).toBe('limit-exceeded');
    } finally {
      await strict.close();
    }
  });

  it('answers on /healthz and nothing else over HTTP', async () => {
    const base = relay.url.replace('ws://', 'http://');
    expect(await (await fetch(`${base}/healthz`)).text()).toBe('ok');
    expect((await fetch(`${base}/v1`)).status).toBe(404);
  });
});

/** isomorphic-git's fs client on Node's fs, rooted at `dir` (the web engine calls it with `dir: '/'`). */
function rootedFs(dir: string): IsoGitFs {
  // async: isomorphic-git probes the client with `readFile()` and expects a promise, not a thrown error.
  const p = (path: string) => join(dir, path);
  const f = fs.promises;
  return {
    promises: {
      readFile: async (path, o) => f.readFile(p(path), o as never) as never,
      writeFile: async (path, data) => f.writeFile(p(path), data),
      unlink: async (path) => f.unlink(p(path)),
      readdir: async (path) => f.readdir(p(path)),
      mkdir: async (path) => f.mkdir(p(path)).then(() => undefined),
      rmdir: async (path) => f.rmdir(p(path)),
      stat: async (path) => f.stat(p(path)) as never,
      lstat: async (path) => f.lstat(p(path)) as never,
      readlink: async (path) => f.readlink(p(path)),
      symlink: async (target, path) => f.symlink(target, p(path)),
    },
  };
}
