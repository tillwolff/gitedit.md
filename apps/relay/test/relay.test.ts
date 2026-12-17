import * as fs from 'node:fs';
import { readFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { sparseClone, type IsoGitFs } from '@gitedit/git/web';
import { isGitEditError, type RelPath } from '@gitedit/platform';
import { connectRelay, connectTls, createRelayHttp, hasLeadingZeroBits, readAll, solveChallenge, type ByteTransport, type RelayHttp } from '@gitedit/tls';
import * as isogit from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { clientKey, isPrivateHostAddress, isPublicAddress, mappedIPv4, subnetKey } from '../src/addresses';
import { relayOptionsFromEnv } from '../src/config';
import { RateLimiter } from '../src/rate-limit';
import { createRelay, forwardedAddress, proofTimeoutMs, validProof } from '../src/relay';
import {
  clientHello,
  git,
  serverHello,
  loadTlsForTests,
  makeBareRepo,
  startGitServer,
  startRelay,
  tempDir,
  TEST_CA,
  TEST_ORIGIN,
  type TestGitServer,
  type TestRelay,
} from './helpers';

interface RawConnection {
  /** Resolves with the first bytes the relay answered (the status line onwards). */
  readonly answered: Promise<string>;
  /** Resolves with all it answered once the socket closed. */
  readonly closed: Promise<string>;
  readonly socket: ReturnType<typeof connectTcp>;
}

/** Sends a raw WebSocket handshake (`extra` header lines) to the relay on `port` and never answers anything. */
function rawConnection(port: number, extra = ''): RawConnection {
  const socket = connectTcp(port, '127.0.0.1', () => {
    socket.write(
      `GET /v1 HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`,
    );
  });
  let text = '';
  let onFirst: (value: string) => void = () => undefined;
  const answered = new Promise<string>((resolve) => (onFirst = resolve));
  socket.on('data', (d: Buffer) => {
    text += d.toString('latin1');
    onFirst(text);
  });
  const closed = new Promise<string>((resolve) => {
    socket.on('close', () => {
      onFirst(text);
      resolve(text);
    });
    socket.on('error', () => undefined);
  });
  return { answered, closed, socket };
}

interface RawClient {
  readonly ws: WebSocket;
  /** Every text message from the relay, as sent. */
  readonly messages: string[];
  /** Resolves once the relay answered the open (or right after sending it when `waitForOpen` is off). */
  readonly opened: Promise<void>;
  readonly closed: Promise<void>;
}

/** A WebSocket to the relay that sends `open` for git.test itself, so a test can send what a real client would not. */
function rawClient(relayUrl: string, port: number, waitForOpen = true): RawClient {
  const ws = new WebSocket(`${relayUrl}/v1`);
  const messages: string[] = [];
  let onOpen: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (onOpen = resolve));
  const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
  ws.on('error', () => undefined);
  ws.on('message', (data: Buffer, isBinary: boolean) => {
    if (isBinary) return;
    const text = data.toString('utf8');
    messages.push(text);
    if ((JSON.parse(text) as { type: string }).type === 'open') onOpen();
  });
  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'open', host: 'git.test', port, client: 'test' }));
    if (!waitForOpen) onOpen();
  });
  return { ws, messages, opened, closed };
}

/** {@link rawConnection}, resolving with all the relay answered once it closed. */
function rawHandshake(port: number, extra = ''): Promise<string> {
  return rawConnection(port, extra).closed;
}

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

  it('has a second, coarser level per IPv6 /48 and IPv4 /24', () => {
    expect(subnetKey('2001:db8:1:2::1')).toBe('2001:0db8:0001::/48');
    expect(subnetKey('2001:db8:1:ffff:1::9')).toBe(subnetKey('2001:db8:1:2::1'));
    expect(subnetKey('2001:db8:2:2::1')).not.toBe(subnetKey('2001:db8:1:2::1'));
    expect(subnetKey('192.0.2.7')).toBe('192.0.2.0/24');
    expect(subnetKey('::ffff:192.0.2.200')).toBe('192.0.2.0/24');
    expect(subnetKey('192.0.3.7')).not.toBe(subnetKey('192.0.2.7'));
    expect(subnetKey('unknown')).toBeUndefined();
  });

  it('allows IPv6 only in global unicast (2000::/3)', () => {
    expect(isPublicAddress('2606:4700::1')).toBe(true);
    expect(isPublicAddress('4000::1')).toBe(false);
    expect(isPublicAddress('1::1')).toBe(false);
  });

  it.each([
    ['10.1.2.3', true],
    ['192.168.1.1', true],
    ['fd12:3456::1', true],
    ['140.82.121.4', true],
    ['127.0.0.1', false],
    ['::1', false],
    ['169.254.169.254', false],
    ['fe80::1', false],
    ['224.0.0.1', false],
    ['0.0.0.0', false],
    ['::ffff:10.0.0.1', false],
    ['::ffff:0:7f00:1', false],
    ['64:ff9b::7f00:1', false],
    ['git.example.com', false],
  ])('a private host may resolve to %s → %s (R4)', (address, expected) => {
    expect(isPrivateHostAddress(address)).toBe(expected);
  });

  it('lets a private host resolve to loopback only when asked (a relay on the git server itself)', () => {
    expect(isPrivateHostAddress('127.0.0.1', true)).toBe(true);
    expect(isPrivateHostAddress('::1', true)).toBe(true);
    expect(isPrivateHostAddress('169.254.169.254', true)).toBe(false);
  });

  it.each([
    ['203.0.113.9', '203.0.113.9'],
    [' 203.0.113.9 ', '203.0.113.9'],
    ['203.0.113.9:4711', '203.0.113.9'],
    ['2001:db8::1', '2001:db8::1'],
    ['[2001:db8::1]:4711', '2001:db8::1'],
    ['[2001:db8::1]', '2001:db8::1'],
    ['', undefined],
    ['unknown', undefined],
    ['[203.0.113.9]:1', undefined],
    ['999.0.0.1:80', undefined],
  ])('reads the X-Forwarded-For entry %j as %s', (entry, expected) => {
    expect(forwardedAddress(entry)).toBe(expected);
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

  it("has a byte budget per hour, over all of a key's connections (round 3 review, R3-4)", () => {
    let t = 0;
    const limiter = new RateLimiter({ perMinute: 100, perHour: 100, maxConcurrent: 10, bytesPerHour: 1000, now: () => t });
    // A key that never opened a connection is not tracked.
    expect(limiter.addBytes('a', 5000)).toBe(true);
    expect(limiter.size).toBe(0);
    limiter.open('a');
    limiter.open('a');
    expect(limiter.addBytes('a', 600)).toBe(true);
    expect(limiter.addBytes('a', 400)).toBe(true);
    expect(limiter.allows('a')).toBe(true);
    expect(limiter.addBytes('a', 1)).toBe(false);
    expect(limiter.allows('a')).toBe(false);
    expect(limiter.allows('b')).toBe(true);
    t += 3_600_000;
    expect(limiter.allows('a')).toBe(true);
    expect(limiter.addBytes('a', 1000)).toBe(true);
    // Without a budget, bytes never end a connection.
    const open = new RateLimiter({ perMinute: 100, perHour: 100, maxConcurrent: 10, now: () => t });
    open.open('a');
    expect(open.addBytes('a', Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(open.allows('a')).toBe(true);
  });

  it('checks without counting, so several levels can be checked before one counts', () => {
    const limiter = new RateLimiter({ perMinute: 1, perHour: 10, maxConcurrent: 10, now: () => 0 });
    expect(limiter.allows('a')).toBe(true);
    expect(limiter.allows('a')).toBe(true);
    limiter.open('a');
    expect(limiter.allows('a')).toBe(false);
    expect(limiter.tryOpen('a')).toBe(false);
  });
});

describe('proof of work (optional)', () => {
  it('checks the leading zero bits of the hash', () => {
    expect(hasLeadingZeroBits(new Uint8Array([0, 0x0f, 0xff]), 12)).toBe(true);
    expect(hasLeadingZeroBits(new Uint8Array([0, 0x10, 0xff]), 12)).toBe(false);
    expect(hasLeadingZeroBits(new Uint8Array([0, 0]), 16)).toBe(true);
    expect(hasLeadingZeroBits(new Uint8Array([0]), 9)).toBe(false);
    expect(hasLeadingZeroBits(new Uint8Array([0x7f]), 1)).toBe(true);
  });

  it('accepts what the browser client solves', async () => {
    const challenge = 'AAAAAAAAAAAAAAAAAAAAAA';
    const proof = await solveChallenge(challenge, 10);
    expect(validProof(challenge, proof, 10)).toBe(true);
    expect(validProof('BBBBBBBBBBBBBBBBBBBBBB', proof, 10)).toBe(false);
  });

  it('gives an unsolved challenge only as long as solving takes, with a margin (R5)', () => {
    expect(proofTimeoutMs(8)).toBeLessThan(11_000);
    expect(proofTimeoutMs(16)).toBeLessThan(21_000);
    expect(proofTimeoutMs(18)).toBeLessThan(53_000);
    expect(proofTimeoutMs(18)).toBeGreaterThan(8 * ((2 ** 18 / 50_000) * 1000));
  });

  it('refuses a relay setting outside 0 to 18 bits', () => {
    expect(() => createRelay({ allowedHosts: [], allowedOrigins: [], proofOfWorkBits: 19 })).toThrow(RangeError);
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
    expect(options.proofOfWorkBits).toBeUndefined();
    const more = relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'x', RELAY_PROOF_OF_WORK_BITS: '16', RELAY_SUBNET_PER_MINUTE: '50', RELAY_MAX_REFUSING: '9' });
    expect(more.proofOfWorkBits).toBe(16);
    expect(more.subnet?.perMinute).toBe(50);
    expect(more.maxRefusing).toBe(9);
    expect(more.busyProofOfWorkBits).toBeUndefined();
    expect(more.allowLoopback).toBe(false);
    const busy = relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'x', RELAY_BUSY_PROOF_OF_WORK_BITS: '0', RELAY_PRIVATE_LOOPBACK: '1' });
    expect(busy.busyProofOfWorkBits).toBe(0);
    expect(busy.allowLoopback).toBe(true);
    expect(() => relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'x', RELAY_BUSY_PROOF_OF_WORK_BITS: '19' })).toThrow(/RELAY_BUSY_PROOF_OF_WORK_BITS/);
  });

  it('reads the header a proxy sets the client address in, and the byte budgets (round 3 review, R3-1, R3-4)', () => {
    const options = relayOptionsFromEnv({
      RELAY_ALLOWED_ORIGINS: 'x',
      RELAY_CLIENT_ADDRESS_HEADER: ' X-Real-IP ',
      RELAY_BYTES_PER_HOUR: '1000',
      RELAY_SUBNET_BYTES_PER_HOUR: '5000',
    });
    expect(options.clientAddressHeader).toBe('x-real-ip');
    expect(options.trustProxy).toBe(false);
    expect(options.bytesPerHour).toBe(1000);
    expect(options.subnet?.bytesPerHour).toBe(5000);
    const plain = relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'x' });
    expect(plain.clientAddressHeader).toBeUndefined();
    expect(plain.bytesPerHour).toBeUndefined();
    expect(() => relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'x', RELAY_CLIENT_ADDRESS_HEADER: 'x real ip' })).toThrow(/RELAY_CLIENT_ADDRESS_HEADER/);
    // One way to learn the client's address, never two that could disagree.
    expect(() => relayOptionsFromEnv({ RELAY_ALLOWED_ORIGINS: 'x', RELAY_CLIENT_ADDRESS_HEADER: 'x-real-ip', RELAY_TRUST_PROXY: '1' })).toThrow(
      /RELAY_TRUST_PROXY/,
    );
    expect(() => createRelay({ allowedHosts: [], allowedOrigins: [], clientAddressHeader: 'x-real-ip', trustProxy: true })).toThrow(/not both/);
    expect(() => createRelay({ allowedHosts: [], allowedOrigins: [], clientAddressHeader: 'x real ip' })).toThrow(/header name/);
  });
});

describe('relay and TLS client against a local git server', () => {
  let root: string;
  let server: TestGitServer;
  let relay: TestRelay;
  let http: RelayHttp;
  const FIXTURES = join(import.meta.dirname, 'fixtures', 'tls');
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
    expect(await response.json()).toEqual({ method: 'POST', body: '{"a":1}', ua: 'GitEdit.md tests', auth: null, privateToken: null });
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

  it('refuses a TLS ClientHello for another site than the host opened (R1: no proxying behind a shared front end)', async () => {
    const error = await connectTls({
      host: 'valid.test',
      port: server.port,
      extraRootsPem: TEST_CA,
      mozillaRoots: false,
      // Opens git.test at the relay, then asks the same server for valid.test.
      transport: (_host, port, client) => connectRelay({ relayUrl: relay.url, host: 'git.test', port, client, webSocket: wsFactory }),
    }).catch((e: unknown) => e);
    expect(isGitEditError(error)).toBe(true);
    expect((error as { details: { relayCode?: string } }).details.relayCode).toBe('host-not-allowed');
  });

  it('refuses first bytes that are not a TLS ClientHello, and forwards one that names the host', async () => {
    const first = async (bytes: Uint8Array): Promise<string[]> => {
      const { ws, messages, opened, closed } = rawClient(relay.url, server.port);
      await opened;
      ws.send(bytes);
      await Promise.race([closed, new Promise((r) => setTimeout(r, 500))]);
      ws.terminate();
      return messages;
    };
    expect(await first(new TextEncoder().encode('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n'))).toContainEqual(
      JSON.stringify({ type: 'error', code: 'host-not-allowed' }),
    );
    // The git server answers a ClientHello for git.test (here a fake one it cannot parse) with an alert: not refused.
    expect(await first(clientHello({ names: ['git.test'] }))).not.toContainEqual(JSON.stringify({ type: 'error', code: 'host-not-allowed' }));
  });

  it('lets a real client through a HelloRetryRequest: its second ClientHello is checked and forwarded', async () => {
    // A server that accepts only P-256: rustls offers an X25519 key share first, so the server asks again.
    const p256 = createHttpsServer(
      { cert: readFileSync(join(FIXTURES, 'valid.pem')), key: readFileSync(join(FIXTURES, 'valid.key')), ecdhCurve: 'P-256' },
      (_req, res) => res.end('after a retry'),
    );
    await new Promise<void>((resolve) => p256.listen(0, '127.0.0.1', resolve));
    const port = (p256.address() as { port: number }).port;
    const retry = await startRelay(port);
    try {
      const stream = await connectTls({ host: 'valid.test', port, relayUrl: retry.url, webSocket: wsFactory, extraRootsPem: TEST_CA, mozillaRoots: false });
      // The key exchange the server asked for in its HelloRetryRequest.
      expect(stream.info.keyExchange).toMatch(/secp256r1/i);
      stream.close();
      const client = createRelayHttp({ relayUrl: retry.url, webSocket: wsFactory, extraRootsPem: TEST_CA, mozillaRoots: false });
      const response = await client.fetch(`https://valid.test:${port}/`);
      expect(await response.text()).toBe('after a retry');
    } finally {
      await retry.close();
      p256.closeAllConnections();
      await new Promise<void>((resolve) => p256.close(() => resolve()));
    }
  });

  it('pushes request bodies larger than one WebSocket message (R8: a pack over 1 MiB failed)', async () => {
    const body = 'x'.repeat(3 * 1024 * 1024 + 17);
    const response = await http.fetch(url('valid.test', '/echo-json'), { method: 'POST', body });
    expect(((await response.json()) as { body: string }).body.length).toBe(body.length);
  });

  it('ends a connection that acknowledges more than the relay sent', async () => {
    const { ws, messages, opened, closed } = rawClient(relay.url, server.port);
    await opened;
    ws.send(JSON.stringify({ type: 'ack', bytes: 1 }));
    await closed;
    expect(messages.at(-1)).toBe(JSON.stringify({ type: 'error', code: 'bad-request' }));
  });

  it('refuses a connection without a readable X-Forwarded-For entry behind a proxy (R6)', async () => {
    const strict = await startRelay(server.port, { trustProxy: true });
    try {
      const open = (headers: Record<string, string>) =>
        connectRelay({
          relayUrl: strict.url,
          host: 'git.test',
          port: server.port,
          client: 'test',
          webSocket: (u) => new WebSocket(u, { headers }) as never,
        }).then(
          (t) => {
            t.close();
            return 'open';
          },
          (e: unknown) => (e as { details: { relayCode: string } }).details.relayCode,
        );
      expect(await open({})).toBe('bad-request');
      expect(await open({ 'x-forwarded-for': 'garbage' })).toBe('bad-request');
      expect(await open({ 'x-forwarded-for': '198.51.100.1, 203.0.113.9:4711' })).toBe('open');
    } finally {
      await strict.close();
    }
  });

  it('takes the client address from the header a proxy sets, and refuses what is not one address (round 3 review, R3-1)', async () => {
    const strict = await startRelay(server.port, { clientAddressHeader: 'X-Real-IP', perMinute: 1 });
    try {
      const open = (headers: Record<string, string | string[]>) =>
        connectRelay({
          relayUrl: strict.url,
          host: 'git.test',
          port: server.port,
          client: 'test',
          webSocket: (u) => new WebSocket(u, { headers }) as never,
        }).then(
          (t) => {
            t.close();
            return 'open';
          },
          (e: unknown) => (e as { details: { relayCode: string } }).details.relayCode,
        );
      // Missing, unreadable, a list, or sent twice: never one shared limit, and never the client's choice of two.
      expect(await open({})).toBe('bad-request');
      expect(await open({ 'x-forwarded-for': '198.51.100.1' })).toBe('bad-request');
      expect(await open({ 'x-real-ip': 'garbage' })).toBe('bad-request');
      expect(await open({ 'x-real-ip': '198.51.100.1, 203.0.113.9' })).toBe('bad-request');
      expect(await open({ 'x-real-ip': ['198.51.100.1', '198.51.100.1'] })).toBe('bad-request');
      // The limits (here one new connection a minute) are per that address, whatever X-Forwarded-For says.
      expect(await open({ 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '203.0.113.50' })).toBe('open');
      expect(await open({ 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '203.0.113.51' })).toBe('rate-limited');
      expect(await open({ 'x-real-ip': '198.51.100.2', 'x-forwarded-for': '203.0.113.50' })).toBe('open');
      expect(await open({ 'x-real-ip': '[2001:db8::1]:4711' })).toBe('open');
    } finally {
      await strict.close();
    }
    // Sent twice is refused for every header name, also one of which Node's `headers` keeps only the first line.
    const from = await startRelay(server.port, { clientAddressHeader: 'from' });
    try {
      const open = (headers: Record<string, string | string[]>) =>
        connectRelay({
          relayUrl: from.url,
          host: 'git.test',
          port: server.port,
          client: 'test',
          webSocket: (u) => new WebSocket(u, { headers }) as never,
        }).then(
          (t) => {
            t.close();
            return 'open';
          },
          (e: unknown) => (e as { details: { relayCode: string } }).details.relayCode,
        );
      expect(await open({ from: '198.51.100.1' })).toBe('open');
      expect(await open({ from: ['198.51.100.1', '198.51.100.2'] })).toBe('bad-request');
    } finally {
      await from.close();
    }
  });

  it('ends the connections of an address over its hourly byte budget and refuses new ones until the hour has passed (round 3 review, R3-4)', async () => {
    let t = 1_000_000;
    const strict = await startRelay(server.port, { bytesPerHour: 200_000, now: () => t });
    try {
      const client = createRelayHttp({ relayUrl: strict.url, webSocket: wsFactory, extraRootsPem: TEST_CA, mozillaRoots: false });
      const code = (e: unknown) => (e as { details?: { relayCode?: string } }).details?.relayCode;
      const big = await client.request({ url: url('valid.test', '/big?bytes=1000000') });
      expect(code(await readAll(big.body).catch((e: unknown) => e))).toBe('rate-limited');
      // The connection is gone, and the address gets no new one in this hour.
      expect(code(await client.request({ url: url('valid.test', '/big?bytes=10') }).catch((e: unknown) => e))).toBe('rate-limited');
      expect(strict.relay.connections()).toBe(0);
      t += 3_600_000;
      const small = await client.request({ url: url('valid.test', '/big?bytes=10') });
      expect((await readAll(small.body)).length).toBe(10);
    } finally {
      await strict.close();
    }
  });

  describe('after the git host sent everything and closed (round 3 review, R3-2)', () => {
    const answered = serverHello(false).length;

    /** A "git host" that answers the ClientHello, sends `bytes` more and closes, as a server does after its answer. */
    async function hostSending(bytes: number): Promise<{ port: number; taken: Promise<void>; close(): Promise<void> }> {
      const sockets = new Set<ReturnType<typeof connectTcp>>();
      let onTaken: () => void = () => undefined;
      /** Resolves when a connection is over: the relay has read the whole answer and its end. */
      const taken = new Promise<void>((resolve) => (onTaken = resolve));
      const host = createTcpServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.on('close', () => onTaken());
        socket.once('data', () => {
          socket.write(serverHello(false));
          socket.end(Buffer.alloc(bytes, 7));
        });
      });
      await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
      return {
        port: (host.address() as { port: number }).port,
        taken,
        close: () =>
          new Promise<void>((resolve) => {
            for (const s of sockets) s.destroy();
            host.close(() => resolve());
          }),
      };
    }

    /**
     * A slow connection without a clock: a TCP proxy in front of the relay that passes the relay's first `free` bytes
     * to the client and reads no more of them until `release()`.
     */
    async function heldLink(relayUrl: string, free: number): Promise<{ url: string; release(): void; close(): Promise<void> }> {
      const sockets = new Set<ReturnType<typeof connectTcp>>();
      let released = false;
      let release: () => void = () => undefined;
      const proxy = createTcpServer((client) => {
        const upstream = connectTcp(Number(new URL(relayUrl).port), '127.0.0.1');
        sockets.add(client).add(upstream);
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
        client.pipe(upstream);
        let passed = 0;
        upstream.on('data', (chunk: Buffer) => {
          client.write(chunk);
          passed += chunk.length;
          if (!released && passed >= free) upstream.pause();
        });
        upstream.on('end', () => client.end());
        release = () => {
          released = true;
          upstream.resume();
        };
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      return {
        url: `ws://127.0.0.1:${(proxy.address() as { port: number }).port}`,
        release: () => release(),
        close: () =>
          new Promise<void>((resolve) => {
            for (const s of sockets) s.destroy();
            proxy.close(() => resolve());
          }),
      };
    }

    /** Resolves once the relay has read every frame this client sent before: it answers a ping in their order. */
    const relayHasRead = (ws: WebSocket): Promise<void> =>
      new Promise<void>((resolve) => {
        ws.once('pong', () => resolve());
        ws.ping();
      });

    /** A client that opens git.test, sends a ClientHello and counts what comes; it confirms nothing by itself. */
    function drainingClient(relayUrl: string, port: number) {
      const ws = new WebSocket(`${relayUrl}/v1`);
      const texts: string[] = [];
      const state = { received: 0 };
      let onEnd: () => void = () => undefined;
      const ended = new Promise<void>((resolve) => (onEnd = resolve));
      const closed = new Promise<number>((resolve) => ws.on('close', (code: number) => resolve(code)));
      ws.on('error', () => undefined);
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          state.received += data.length;
          return;
        }
        const text = data.toString('utf8');
        texts.push(text);
        const type = (JSON.parse(text) as { type: string }).type;
        if (type === 'open') ws.send(clientHello({ names: ['git.test'] }));
        if (type === 'end') onEnd();
      });
      ws.on('open', () => ws.send(JSON.stringify({ type: 'open', host: 'git.test', port, client: 'test' })));
      return { ws, texts, state, ended, closed };
    }

    it('keeps the connection, counted, until the client has confirmed every byte', async () => {
      const host = await hostSending(200_000);
      // The close timeout that used to cut the socket, and with it the end of the answer on a slow connection.
      const strict = await startRelay(host.port, { closeTimeoutMs: 50 });
      try {
        const { ws, state, ended, closed } = drainingClient(strict.url, host.port);
        await ended;
        expect(state.received).toBe(answered + 200_000);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(ws.readyState).toBe(ws.OPEN);
        expect(strict.relay.connections()).toBe(1);
        // What the client still sends has nowhere to go; it is not an error.
        ws.send(new Uint8Array(10));
        ws.send(JSON.stringify({ type: 'ack', bytes: state.received - 1 }));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(ws.readyState).toBe(ws.OPEN);
        ws.send(JSON.stringify({ type: 'ack', bytes: 1 }));
        expect(await closed).toBe(1000);
        expect(strict.relay.connections()).toBe(0);
      } finally {
        await strict.close();
        await host.close();
      }
    });

    it('ends when the client closes, as the app does when it reads `end`', async () => {
      const host = await hostSending(50_000);
      const strict = await startRelay(host.port);
      try {
        const { ws, state, texts, ended, closed } = drainingClient(strict.url, host.port);
        await ended;
        expect(state.received).toBe(answered + 50_000);
        ws.close(1000);
        expect(await closed).toBe(1000);
        expect(texts.at(-1)).toBe(JSON.stringify({ type: 'end' }));
        await expect.poll(() => strict.relay.connections()).toBe(0);
      } finally {
        await strict.close();
        await host.close();
      }
    });

    it('delivers what the client had not read when the host closed, long after the close timeout', async () => {
      // More than the sockets between relay and client hold, so most of it waits in the relay.
      const size = 24 * 1024 * 1024;
      const host = await hostSending(size);
      // A window above the answer: the relay takes all of it from the host while the client reads nothing.
      const strict = await startRelay(host.port, { closeTimeoutMs: 50, window: 2 * size });
      const link = await heldLink(strict.url, 64 * 1024);
      try {
        const { ws, state, ended, closed } = drainingClient(link.url, host.port);
        await host.taken;
        // Well past the close timeout, after which the relay used to cut the socket with the rest of the answer.
        await new Promise((resolve) => setTimeout(resolve, 300));
        link.release();
        await Promise.race([ended, closed]);
        expect(state.received).toBe(answered + size);
        ws.close(1000);
        expect(await closed).toBe(1000);
        await expect.poll(() => strict.relay.connections()).toBe(0);
      } finally {
        await link.close();
        await strict.close();
        await host.close();
      }
    });

    it('still ends a connection that acknowledges more than it got', async () => {
      const host = await hostSending(50_000);
      const strict = await startRelay(host.port);
      try {
        const greedy = drainingClient(strict.url, host.port);
        await greedy.ended;
        greedy.ws.send(JSON.stringify({ type: 'ack', bytes: greedy.state.received + 1 }));
        expect(await greedy.closed).toBe(4000);
        expect(greedy.texts.at(-1)).toBe(JSON.stringify({ type: 'error', code: 'bad-request' }));
        expect(strict.relay.connections()).toBe(0);
      } finally {
        await strict.close();
        await host.close();
      }
    });

    it('gives the client the idle timeout from the end of the answer, whatever it sends meanwhile (review of the fix)', async () => {
      let t = 1_000_000;
      const host = await hostSending(50_000);
      const strict = await startRelay(host.port, { idleTimeoutMs: 60_000, now: () => t });
      try {
        const quiet = drainingClient(strict.url, host.port);
        const trickle = drainingClient(strict.url, host.port);
        await Promise.all([quiet.ended, trickle.ended]);
        // 40 s after the end of the answer: frames and a small acknowledgement, which must not count as activity, or
        // a client could hold its slot and the queued bytes for the whole duration limit at no cost.
        t += 40_000;
        trickle.ws.send(new Uint8Array(1));
        trickle.ws.send(JSON.stringify({ type: 'ack', bytes: 1 }));
        await relayHasRead(trickle.ws);
        expect(strict.relay.connections()).toBe(2);
        // 80 s after it, 40 s after those frames: both are over the limit.
        t += 40_000;
        await expect.poll(() => strict.relay.connections(), { timeout: 4_000 }).toBe(0);
        for (const client of [quiet, trickle]) {
          expect(await client.closed).toBe(4000);
          expect(client.texts.at(-1)).toBe(JSON.stringify({ type: 'error', code: 'limit-exceeded' }));
        }
      } finally {
        await strict.close();
        await host.close();
      }
    });
  });

  it('asks every new connection for a proof of work while more than half of the connections are in use (R2)', async () => {
    const strict = await startRelay(server.port, { maxConnections: 6, busyProofOfWorkBits: 6 });
    const open = () => connectRelay({ relayUrl: strict.url, host: 'git.test', port: server.port, client: 'test', webSocket: wsFactory });
    const first = async (raw: RawClient): Promise<unknown> => {
      await expect.poll(() => raw.messages.length).toBe(1);
      return JSON.parse(raw.messages[0] ?? '{}');
    };
    const transports = [await open(), await open(), await open()];
    const raws: RawClient[] = [];
    try {
      // Three others of six: half, not more. No proof of work.
      raws.push(rawClient(strict.url, server.port, false));
      expect(await first(raws[0] as RawClient)).toMatchObject({ type: 'open', ok: true });
      // Four others: more than half.
      raws.push(rawClient(strict.url, server.port, false));
      expect(await first(raws[1] as RawClient)).toMatchObject({ type: 'challenge', bits: 6 });
      raws[1]?.ws.terminate();
      await expect.poll(() => strict.relay.connections()).toBe(4);
      // The client solves it.
      transports.push(await open());
    } finally {
      for (const raw of raws) raw.ws.terminate();
      for (const t of transports) t.close();
      await strict.close();
    }
  });

  it('ends a connection whose client goes away while the git host is not reading (R3)', async () => {
    // A "git host" that answers the ClientHello and then never reads, so the relay pauses the client's WebSocket.
    const sockets: ReturnType<typeof connectTcp>[] = [];
    const stuck = createTcpServer((socket) => {
      sockets.push(socket);
      socket.once('data', () => {
        socket.pause();
        socket.write(serverHello(false));
      });
    });
    await new Promise<void>((resolve) => stuck.listen(0, '127.0.0.1', resolve));
    const stuckPort = (stuck.address() as { port: number }).port;
    const strict = await startRelay(stuckPort);
    try {
      const { ws, opened } = rawClient(strict.url, stuckPort);
      await opened;
      const answered = new Promise<void>((resolve) => ws.on('message', (_data: Buffer, isBinary: boolean) => isBinary && resolve()));
      ws.send(clientHello({ names: ['git.test'] }));
      // Like a TLS client, it waits for the server's answer before it sends more.
      await answered;
      const chunk = new Uint8Array(200 * 1024);
      // Fill the host's socket and the kernel's buffers until the relay stops reading from the client.
      for (let i = 0; i < 400 && ws.bufferedAmount < 8 * 1024 * 1024; i++) {
        ws.send(chunk);
        await new Promise((r) => setTimeout(r, 2));
      }
      // The relay stopped reading: the client's own buffer filled up.
      expect(ws.bufferedAmount).toBeGreaterThanOrEqual(8 * 1024 * 1024);
      expect(strict.relay.connections()).toBe(1);
      ws.terminate();
      // Noticed by the second ping after the client left (one a second); generous for a busy machine.
      await expect.poll(() => strict.relay.connections(), { timeout: 10_000 }).toBe(0);
    } finally {
      await strict.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => stuck.close(() => resolve()));
    }
  });

  it('gives up a handshake the other end never answers', async () => {
    let closed = false;
    const silent: ByteTransport = { onData: undefined, onClose: undefined, send: () => Promise.resolve(), ack: () => undefined, close: () => (closed = true) };
    const error = await connectTls({ host: 'valid.test', transport: () => Promise.resolve(silent), handshakeTimeoutMs: 100 }).catch((e: unknown) => e);
    expect(isGitEditError(error, 'NETWORK')).toBe(true);
    expect((error as { details: { reason: string } }).details.reason).toBe('timeout');
    expect(closed).toBe(true);
  });

  it('gives up a relay that accepts the WebSocket and never answers the open', async () => {
    const mute = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    try {
      await new Promise<void>((resolve) => mute.once('listening', () => resolve()));
      const port = (mute.address() as { port: number }).port;
      const error = await connectTls({ host: 'valid.test', relayUrl: `ws://127.0.0.1:${port}`, webSocket: wsFactory, handshakeTimeoutMs: 200 }).catch(
        (e: unknown) => e,
      );
      expect((error as { details: { reason: string } }).details.reason).toBe('timeout');
    } finally {
      for (const client of mute.clients) client.terminate();
      await new Promise<void>((resolve) => mute.close(() => resolve()));
    }
  });

  it('cancels a pending read when the connection is closed here, and allows one read at a time', async () => {
    const stream = await connectTls({
      host: 'valid.test',
      port: server.port,
      relayUrl: relay.url,
      webSocket: wsFactory,
      extraRootsPem: TEST_CA,
      mozillaRoots: false,
    });
    const pending = stream.read();
    await expect(stream.read()).rejects.toMatchObject({ code: 'INTERNAL' });
    stream.close();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(stream.read()).rejects.toMatchObject({ code: 'CANCELLED' });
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
    // PRIVATE-TOKEN: GitLab's token header (the web sign-in's token check, F56a).
    const auth = { Authorization: 'Basic c2VjcmV0', 'PRIVATE-TOKEN': 'glpat-secret' };
    type Echo = { auth: string | null; privateToken: string | null };
    const same = (await (await http.fetch(url('git.test', '/redirect-same'), { headers: auth })).json()) as Echo;
    expect(same).toMatchObject({ auth: 'Basic c2VjcmV0', privateToken: 'glpat-secret' });
    const cross = (await (await http.fetch(url('git.test', '/redirect-cross'), { headers: auth })).json()) as Echo;
    expect(cross).toMatchObject({ auth: null, privateToken: null });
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

  it('never takes a close-delimited body cut off without close_notify as complete', async () => {
    const response = await http.request({ url: url('valid.test', '/cut-close-delimited') });
    expect(response.headers['content-length']).toBeUndefined();
    expect(response.headers['transfer-encoding']).toBeUndefined();
    const error = await readAll(response.body).catch((e: unknown) => e);
    expect((error as { details: { reason: string } }).details.reason).toBe('tls-truncated');
  });

  it('reads a close-delimited body that ends with close_notify', async () => {
    const response = await http.request({ url: url('valid.test', '/close-delimited') });
    expect(new TextDecoder().decode(await readAll(response.body))).toBe('complete body');
  });

  it('gives the slot back when the handshake fails on a bad Sec-WebSocket-Protocol', async () => {
    const strict = await startRelay(server.port, { maxConcurrent: 1 });
    try {
      const port = Number(new URL(strict.url).port);
      for (let i = 0; i < 3; i++) expect(await rawHandshake(port, 'Sec-WebSocket-Protocol: @bad\r\n')).toMatch(/^HTTP\/1\.1 400/);
      const transport = await connectRelay({ relayUrl: strict.url, host: 'git.test', port: server.port, client: 'test', webSocket: wsFactory });
      expect(strict.relay.connections()).toBe(1);
      transport.close();
    } finally {
      await strict.close();
    }
  });

  it('cuts refused connections after a second and answers more than maxRefusing with a bare 503', async () => {
    const strict = await startRelay(server.port, { allowMissingOrigin: false, maxRefusing: 1 });
    try {
      const port = Number(new URL(strict.url).port);
      // Never answers the close frame: the relay must cut it on its own, sooner than the 5 s of an ordinary close.
      const started = Date.now();
      const lingering = rawConnection(port, 'Origin: https://evil.example\r\n');
      expect(await lingering.answered).toMatch(/^HTTP\/1\.1 101/);
      expect(await rawHandshake(port, 'Origin: https://evil.example\r\n')).toMatch(/^HTTP\/1\.1 503/);
      const answer = await lingering.closed;
      expect(answer).toContain('origin-not-allowed');
      expect(Date.now() - started).toBeLessThan(4_500);
      // The slot is free again.
      expect(await rawHandshake(port, 'Origin: https://evil.example\r\n')).toMatch(/^HTTP\/1\.1 101/);
    } finally {
      await strict.close();
    }
  });

  it('survives a bad frame on a refused connection (regression: it crashed the process)', async () => {
    const strict = await startRelay(server.port, { allowMissingOrigin: false });
    try {
      const port = Number(new URL(strict.url).port);
      const refused = rawConnection(port, 'Origin: https://evil.example\r\n');
      expect(await refused.answered).toMatch(/^HTTP\/1\.1 101/);
      // An unmasked text frame "hi": clients must mask theirs, so ws reports an error.
      refused.socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
      await refused.closed;
      const base = strict.url.replace('ws://', 'http://');
      expect(await (await fetch(`${base}/healthz`)).text()).toBe('ok');
    } finally {
      await strict.close();
    }
  });

  it('counts nothing at the /64 level when the /48 level refuses', async () => {
    const strict = await startRelay(server.port, { trustProxy: true, perMinute: 1, subnet: { maxConcurrent: 1 } });
    try {
      const open = (ip: string) =>
        connectRelay({
          relayUrl: strict.url,
          host: 'git.test',
          port: server.port,
          client: 'test',
          webSocket: (u) => new WebSocket(u, { headers: { 'x-forwarded-for': ip } }) as never,
        });
      const first = await open('2001:db8:1:1::1');
      const refused = await open('2001:db8:1:2::1').catch((e: unknown) => (e as { details: { relayCode: string } }).details.relayCode);
      expect(refused).toBe('rate-limited');
      first.close();
      // Its /64 allows one connection a minute, and the refused one was not counted.
      await expect.poll(() => strict.relay.connections()).toBe(0);
      (await open('2001:db8:1:2::1')).close();
    } finally {
      await strict.close();
    }
  });

  it('rate-limits IPv6 clients per /48 too', async () => {
    const strict = await startRelay(server.port, { trustProxy: true, perMinute: 1, subnet: { perMinute: 2 } });
    try {
      const open = (ip: string) =>
        connectRelay({
          relayUrl: strict.url,
          host: 'git.test',
          port: server.port,
          client: 'test',
          webSocket: (u) => new WebSocket(u, { headers: { 'x-forwarded-for': ip } }) as never,
        }).then(
          (t) => {
            t.close();
            return 'open';
          },
          (e: unknown) => (e as { details: { relayCode: string } }).details.relayCode,
        );
      expect(await open('2001:db8:1:1::1')).toBe('open');
      expect(await open('2001:db8:1:1::2')).toBe('rate-limited'); // the same /64
      expect(await open('2001:db8:1:2::1')).toBe('open');
      expect(await open('2001:db8:1:3::1')).toBe('rate-limited'); // a third /64 of the same /48
      expect(await open('2001:db8:2:1::1')).toBe('open');
    } finally {
      await strict.close();
    }
  });

  it('asks for a proof of work when configured, and the client solves it', async () => {
    const strict = await startRelay(server.port, { proofOfWorkBits: 8 });
    try {
      const client = createRelayHttp({ relayUrl: strict.url, webSocket: wsFactory, extraRootsPem: TEST_CA, mozillaRoots: false });
      const response = await client.fetch(url('valid.test', '/echo-json'), { method: 'POST', body: 'pow' });
      expect(((await response.json()) as { body: string }).body).toBe('pow');
    } finally {
      await strict.close();
    }
  });

  it('answers an open that brings a proof before any challenge with a challenge, not a connection', async () => {
    const strict = await startRelay(server.port, { proofOfWorkBits: 8 });
    try {
      const ws = new WebSocket(`${strict.url}/v1`);
      const first = new Promise<string>((resolve) => ws.once('message', (data: Buffer) => resolve(data.toString('utf8'))));
      ws.on('open', () => ws.send(JSON.stringify({ type: 'open', host: 'git.test', port: server.port, client: 'test', proof: '0' })));
      expect(JSON.parse(await first)).toMatchObject({ type: 'challenge', bits: 8 });
      ws.close();
    } finally {
      await strict.close();
    }
  });

  it('ends a connection whose proof of work is wrong', async () => {
    const strict = await startRelay(server.port, { proofOfWorkBits: 8 });
    try {
      const ws = new WebSocket(`${strict.url}/v1`);
      const messages: string[] = [];
      const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
      ws.on('message', (data: Buffer) => {
        const text = data.toString('utf8');
        messages.push(text);
        const message = JSON.parse(text) as { type: string; challenge?: string };
        if (message.type !== 'challenge' || message.challenge === undefined) return;
        // A proof that is certainly wrong for this challenge (the challenge is random, so look for one).
        let wrong = 0;
        while (validProof(message.challenge, wrong.toString(36), 8)) wrong += 1;
        ws.send(JSON.stringify({ type: 'open', host: 'git.test', port: server.port, client: 'test', proof: wrong.toString(36) }));
      });
      ws.on('open', () => ws.send(JSON.stringify({ type: 'open', host: 'git.test', port: server.port, client: 'test' })));
      await closed;
      expect(JSON.parse(messages[0] ?? '{}')).toMatchObject({ type: 'challenge', bits: 8 });
      expect(JSON.parse(messages[1] ?? '{}')).toEqual({ type: 'error', code: 'bad-request' });
      expect(strict.relay.connections()).toBe(0);
    } finally {
      await strict.close();
    }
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
