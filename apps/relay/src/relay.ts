import { createHash, randomBytes } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import {
  MAX_PROOF_OF_WORK_BITS,
  RELAY_PATH_V1,
  hasLeadingZeroBits,
  parseClientMessage,
  proofInput,
  type RelayErrorCode,
  type RelayToClient,
} from '@gitedit/tls/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { clientKey, isPrivateHostAddress, isPublicAddress, subnetKey } from './addresses';
import { HandshakeGate } from './client-hello';
import { RateLimiter } from './rate-limit';

/**
 * GitEdit.md's encrypted relay (D-60): a WebSocket server that opens one TCP connection to an allow-listed git host per
 * socket and forwards bytes both ways. The browser runs TLS itself (`@gitedit/tls`), so everything the relay forwards
 * is ciphertext: it cannot read documents or tokens. It logs nothing and stores nothing.
 *
 * Hardening, so it does not become an open proxy:
 * - only hosts on the allow-list, only allowed ports (443);
 * - the client's TLS ClientHello must name that host and only that host (`client-hello.ts`), so the relay cannot be
 *   used to reach other sites behind the same front end (a CDN);
 * - the relay resolves the host itself, connects only to an address it resolved, and refuses private and reserved
 *   addresses (`addresses.ts`) unless the host is explicitly listed as private (a company's own git server); even then
 *   loopback, link-local and multicast addresses stay refused;
 * - the page's `Origin` must be on the list;
 * - bytes and time per connection are capped, new connections are rate-limited per IP address (per /64 for IPv6), with
 *   higher limits per IPv4 /24 and IPv6 /48, and connections per address are capped;
 * - refused connections are answered and cut within a second, and only so many at once;
 * - optionally, every connection costs the client a small proof of work; when more than half of the connections are
 *   in use, every new one does;
 * - client builds with known TLS bugs are refused.
 */
export interface RelayOptions {
  /** Hosts the relay connects to, lowercase DNS names. */
  readonly allowedHosts: readonly string[];
  /**
   * Hosts that may resolve to private addresses (a self-hosted relay next to a company's git server). Loopback,
   * link-local, multicast and IPv4-mapped addresses stay refused even for them, unless {@link allowLoopback}.
   */
  readonly privateHosts?: readonly string[];
  /** Private hosts may resolve to loopback (a relay on the git server's own machine, and the tests). */
  readonly allowLoopback?: boolean;
  readonly allowedPorts?: readonly number[];
  /** Page origins allowed to connect (`https://app.gitedit.md`). */
  readonly allowedOrigins: readonly string[];
  /** Accept connections without an `Origin` header (non-browser clients: tests, the live spike). Off in production. */
  readonly allowMissingOrigin?: boolean;
  /** Client builds (prefixes of `build_id()`) the relay refuses because of known TLS bugs. */
  readonly deniedClients?: readonly string[];
  /**
   * Take the client address from the last `X-Forwarded-For` entry: behind a proxy that appends the address it saw
   * (nginx's `$proxy_add_x_forwarded_for`). A connection without a readable entry is refused. Not together with
   * {@link clientAddressHeader}.
   */
  readonly trustProxy?: boolean;
  /**
   * Take the client address from this request header (such as `x-real-ip`): behind a proxy that sets the address it
   * saw in a header of its own (Railway: `X-Real-IP`; round 3 review, R3-1). Only safe when the proxy overwrites what
   * the client sent under that name; otherwise clients choose their address. The header must be there once and hold
   * one IP address; any other connection is refused, so connections never share one limit (the proxy's address).
   */
  readonly clientAddressHeader?: string;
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
  /**
   * Bytes per client key per hour, both directions and all its connections together (default 10 GiB; round 3 review,
   * R3-4). Over it, each of the key's connections ends with `rate-limited` at its next byte and new ones are refused
   * until the hour has passed.
   */
  readonly bytesPerHour?: number;
  /**
   * The second, coarser level: limits per IPv4 /24 and IPv6 /48 (`subnetKey()`). Defaults to eight times the per-client
   * limits, so a client with a block of addresses (or a whole /48) cannot multiply them.
   */
  readonly subnet?: { readonly perMinute?: number; readonly perHour?: number; readonly maxConcurrent?: number; readonly bytesPerHour?: number };
  /** Open connections in total; more are refused with `rate-limited` (protects the process). */
  readonly maxConnections?: number;
  /**
   * Refused connections being told why at once (a WebSocket handshake, an error message and a close, cut after a
   * second); beyond this they get a bare HTTP 503, so refusals cannot pile up uncounted.
   */
  readonly maxRefusing?: number;
  /** Ask every connection for a proof of work with this many leading zero bits (1 to 18; off when unset or 0). */
  readonly proofOfWorkBits?: number;
  /**
   * The proof of work asked of every new connection while more than half of `maxConnections` are in use (0 to 18;
   * default 16, about 1 s in a browser; 0: off), so a flood of connections costs its sender while others still get in.
   */
  readonly busyProofOfWorkBits?: number;
  /**
   * After a close frame, how long the client may take to answer before its socket is cut (default 5 s; tests set
   * less).
   */
  readonly closeTimeoutMs?: number;
  /** Resolver (tests); `isPrivate` when the host is one of {@link privateHosts}. */
  readonly lookup?: (host: string, isPrivate: boolean) => Promise<readonly string[]>;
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
  maxConcurrent: 12,
  /** Per client key per hour: far above a working day of clones and fetches, far below what a loop can move. */
  bytesPerHour: 10 * 1024 * 1024 * 1024,
  maxConnections: 2_000,
  /** The /48 level's limits, as multiples of the per-client ones. */
  subnetFactor: 8,
  maxRefusing: 256,
  /** After a close frame, how long the peer may take to answer before the socket is cut. */
  closeTimeoutMs: 5_000,
  /** The same for a refused connection: it only had to read one message. */
  refuseCloseMs: 1_000,
  /** The proof of work asked while the relay is busy (see `busyProofOfWorkBits`). */
  busyProofBits: 16,
  /** Largest WebSocket message; the client sends at most 64 KiB per frame (`MAX_FRAME` in `@gitedit/tls`). */
  maxPayload: 256 * 1024,
  /** An HTTP request (an upgrade too) must send its headers within this time, checked every second. */
  headersTimeoutMs: 10_000,
  /** Sockets in total, also those still in their handshake, as a multiple of `maxConnections` (plus the refusing ones). */
  socketFactor: 4,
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

/**
 * Resolves `host`. A public host is looked up as an absolute name (`github.com.`), so the resolver's search domains
 * never apply (F58 review, R9). A private host is looked up as written, because an absolute name skips the hosts file
 * (`/etc/hosts`, Docker's `--add-host`, Kubernetes' `hostAliases`), where a company's git server is often named. Its
 * search domains then apply too (Kubernetes: `ndots:5`): whoever controls that DNS can point it elsewhere, but only to
 * an address a private host may have (`isPrivateHostAddress()`).
 */
async function systemLookup(host: string, isPrivate: boolean): Promise<readonly string[]> {
  const found = await dns.lookup(isPrivate ? host : `${host}.`, { all: true, verbatim: true });
  return found.map((a) => a.address);
}

/**
 * How long a client may take for a proof of work of `bits`: 10 s plus eight times the average solving time in a
 * browser (about 50,000 hashes a second; a slow phone manages less), so an unsolved challenge cannot hold a slot for
 * long (F58 review, R5).
 */
export function proofTimeoutMs(bits: number): number {
  return 10_000 + Math.ceil((8 * 1000 * 2 ** bits) / 50_000);
}

/**
 * An `X-Forwarded-For` entry as an IP address: plain, with a port (`192.0.2.1:1234`) or bracketed IPv6
 * (`[2001:db8::1]:1234`); `undefined` when it is none of these.
 */
export function forwardedAddress(entry: string): string | undefined {
  const value = entry.trim();
  if (isIP(value) !== 0) return value;
  const bracketed = /^\[([0-9A-Fa-f:.]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed?.[1] !== undefined) return isIP(bracketed[1]) === 6 ? bracketed[1] : undefined;
  const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
  if (withPort?.[1] !== undefined) return isIP(withPort[1]) === 4 ? withPort[1] : undefined;
  return undefined;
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
  const perMinute = options.perMinute ?? DEFAULTS.perMinute;
  const perHour = options.perHour ?? DEFAULTS.perHour;
  const maxConcurrent = options.maxConcurrent ?? DEFAULTS.maxConcurrent;
  const bytesPerHour = options.bytesPerHour ?? DEFAULTS.bytesPerHour;
  const limiter = new RateLimiter({ perMinute, perHour, maxConcurrent, bytesPerHour, now });
  const subnetLimiter = new RateLimiter({
    perMinute: options.subnet?.perMinute ?? perMinute * DEFAULTS.subnetFactor,
    perHour: options.subnet?.perHour ?? perHour * DEFAULTS.subnetFactor,
    maxConcurrent: options.subnet?.maxConcurrent ?? maxConcurrent * DEFAULTS.subnetFactor,
    bytesPerHour: options.subnet?.bytesPerHour ?? bytesPerHour * DEFAULTS.subnetFactor,
    now,
  });
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULTS.closeTimeoutMs;
  const addressHeader = options.clientAddressHeader?.trim().toLowerCase();
  if (addressHeader !== undefined && !/^[a-z0-9-]+$/.test(addressHeader)) throw new RangeError('clientAddressHeader must be a header name');
  if (addressHeader !== undefined && options.trustProxy === true) {
    throw new RangeError('Set either trustProxy (the last X-Forwarded-For entry) or clientAddressHeader, not both');
  }
  const maxConnections = options.maxConnections ?? DEFAULTS.maxConnections;
  const maxRefusing = options.maxRefusing ?? DEFAULTS.maxRefusing;
  const proofBits = options.proofOfWorkBits ?? 0;
  const busyProofBits = options.busyProofOfWorkBits ?? DEFAULTS.busyProofBits;
  for (const [name, bits] of [
    ['proofOfWorkBits', proofBits],
    ['busyProofOfWorkBits', busyProofBits],
  ] as const) {
    if (!Number.isInteger(bits) || bits < 0 || bits > MAX_PROOF_OF_WORK_BITS) {
      throw new RangeError(`${name} must be an integer from 0 to ${MAX_PROOF_OF_WORK_BITS}`);
    }
  }
  const live = new Set<(code?: RelayErrorCode) => void>();
  let refusing = 0;
  let closing = false;

  /**
   * Takes a slot for a client address at every level (its key, and its /24 or /48); `undefined` when one is over a
   * limit, and then nothing is counted. `release` gives the slots back (once); `addBytes` counts forwarded bytes
   * towards the hourly budget of both levels and is `false` once either is over it.
   */
  function takeSlot(address: string): Slot | undefined {
    const key = clientKey(address);
    const subnet = subnetKey(address);
    if (!limiter.allows(key) || (subnet !== undefined && !subnetLimiter.allows(subnet))) return undefined;
    limiter.open(key);
    if (subnet !== undefined) subnetLimiter.open(subnet);
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        limiter.release(key);
        if (subnet !== undefined) subnetLimiter.release(subnet);
      },
      addBytes(n) {
        // Both are counted, whichever is over.
        const own = limiter.addBytes(key, n);
        const wider = subnet === undefined || subnetLimiter.addBytes(subnet, n);
        return own && wider;
      },
    };
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: DEFAULTS.maxPayload, perMessageDeflate: false });

  // Node checks the header and request timeouts every `connectionsCheckingInterval` (30 s by default): every second, so
  // a socket that sends nothing is gone after 10 to 11 s.
  const server = createServer({ connectionsCheckingInterval: 1_000 }, (req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(closing ? 503 : 200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(closing ? 'closing' : 'ok');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });
  // Slow handshakes (headers sent a byte at a time) are cut early; WebSockets, once upgraded, are not affected.
  server.headersTimeout = DEFAULTS.headersTimeoutMs;
  server.requestTimeout = DEFAULTS.headersTimeoutMs;
  // Every socket counts here, also those still in their handshake: beyond it Node closes new ones at once. Well above
  // the WebSocket cap, so idle sockets (which the per-client limits cannot count before the handshake, and which last
  // up to 11 s) must come by the thousands to lock others out; in front of a public relay, the hosting provider's edge
  // proxy holds the client sockets.
  server.maxConnections = maxConnections * DEFAULTS.socketFactor + maxRefusing;

  /**
   * The client's address. Behind a proxy that sets it in a header of its own (`clientAddressHeader`), that header's
   * one value; behind a proxy that appends it (`trustProxy`), the last `X-Forwarded-For` entry. `undefined` when it is
   * missing or unreadable, so such connections cannot share one limit (the proxy's address).
   */
  function clientAddress(req: IncomingMessage): string | undefined {
    if (addressHeader !== undefined) {
      // Every line of that name: `headers` keeps only the first of some names (`from`, `referer`) and joins others.
      const values = req.headersDistinct[addressHeader];
      const value = values?.length === 1 ? values[0] : undefined;
      return value === undefined ? undefined : forwardedAddress(value);
    }
    if (options.trustProxy === true) {
      const forwarded = req.headers['x-forwarded-for'];
      const list = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? '')).split(',');
      return forwardedAddress(list.at(-1) ?? '');
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  /** Answers with a bare HTTP status and cuts the socket a second later if the client does not close it. */
  function reject(socket: Duplex, status: number, text: string): void {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const timer = setTimeout(() => socket.destroy(), DEFAULTS.refuseCloseMs);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  }

  /**
   * Completes the WebSocket handshake only to tell the client why it is refused (a browser sees no HTTP status), then
   * cuts it after a second. At most `maxRefusing` at once; beyond that a bare 503.
   */
  function refuse(req: IncomingMessage, socket: Duplex, head: Buffer, code: RelayErrorCode): void {
    if (refusing >= maxRefusing) return reject(socket, 503, 'Service Unavailable');
    refusing += 1;
    socket.once('close', () => {
      refusing -= 1;
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      // A bad frame from the refused client (unmasked, say) is an 'error' event: without a listener it would throw and
      // take the process down. Whatever it sends is ignored.
      ws.on('error', () => ws.terminate());
      ws.send(JSON.stringify({ type: 'error', code } satisfies RelayToClient));
      closeGently(ws, 4000, Math.min(closeTimeoutMs, DEFAULTS.refuseCloseMs));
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
    const address = clientAddress(req);
    if (address === undefined) return refuse(req, socket, head, 'bad-request');
    const slot = takeSlot(address);
    if (slot === undefined) return refuse(req, socket, head, 'rate-limited');
    // If the handshake fails after all (a bad Sec-WebSocket-Protocol, say), the callback never runs: give the slot
    // back when the socket closes. Once handled, `finish` gives it back; `release` runs only once either way.
    socket.once('close', slot.release);
    wss.handleUpgrade(req, socket, head, (ws) => handle(ws, socket, slot));
  });

  /** The proof of work a new connection must bring now: the configured one, or more while the relay is busy. */
  function proofBitsNow(): number {
    // `live` includes the connection asking.
    const busy = busyProofBits > 0 && live.size - 1 > maxConnections / 2;
    return busy ? Math.max(proofBits, busyProofBits) : proofBits;
  }

  function handle(ws: WebSocket, socket: Duplex, slot: Slot): void {
    let tcp: Socket | undefined;
    /**
     * `draining`: the git host sent everything and closed, and the client has not confirmed every byte yet (see
     * `drain`).
     */
    let state: 'hello' | 'connecting' | 'open' | 'draining' | 'done' = 'hello';
    let bytes = 0;
    let unacked = 0;
    let lastActivity = now();
    const started = now();
    /** The proof-of-work challenge sent to this client, once it was asked, and its bits. */
    let challenge: string | undefined;
    let challengeBits = 0;
    let challengedAt = 0;
    /** Checks every ClientHello the client sends in the clear (`client-hello.ts`); set once the host is known. */
    let gate: HandshakeGate | undefined;
    /** Whether the client's WebSocket is paused until the git host's socket drains. */
    let paused = false;
    /** While draining: whether the `end` message has left the WebSocket's buffer. */
    let endSent = false;

    const send = (message: RelayToClient): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    const finish = (code?: RelayErrorCode): void => {
      if (state === 'done') return;
      state = 'done';
      live.delete(finish);
      slot.release();
      clearInterval(timer);
      if (code !== undefined) send({ type: 'error', code });
      tcp?.destroy();
      closeGently(ws, code === undefined ? 1000 : 4000, closeTimeoutMs);
    };
    live.add(finish);

    const timer = setInterval(() => {
      const t = now();
      if (state === 'hello' && challenge === undefined && t - started > DEFAULTS.openTimeoutMs) return finish('bad-request');
      if (state === 'hello' && challenge !== undefined && t - challengedAt > proofTimeoutMs(challengeBits)) return finish('bad-request');
      if (t - started > maxDurationMs) return finish('limit-exceeded');
      if (t - lastActivity > idleTimeoutMs) return finish('limit-exceeded');
      // A paused socket reads nothing, so it does not notice the client going away; writing does (F58 review, R3).
      if (paused && ws.readyState === ws.OPEN) ws.ping();
    }, 1_000);
    timer.unref();

    /** Reads from the git host only while the client keeps up: its acks and what is still queued in the WebSocket. */
    const canRead = (): boolean => unacked < window && ws.bufferedAmount < window;
    const resumeIfReady = (): void => {
      if (state === 'open' && tcp?.isPaused() === true && canRead()) tcp.resume();
    };

    const count = (n: number): boolean => {
      bytes += n;
      // While draining nothing the client sends is activity: it has the idle timeout from the host's end (see `drain`).
      if (state !== 'draining') lastActivity = now();
      if (bytes > maxBytes) {
        finish('limit-exceeded');
        return false;
      }
      // The address's budget for the hour, over all its connections (R3-4).
      if (!slot.addBytes(n)) {
        finish('rate-limited');
        return false;
      }
      return true;
    };

    /**
     * The git host sent everything and closed (round 3 review, R3-2). Up to a window of its answer may still be on
     * its way to the client, and cutting the socket after the close timeout lost the end of it on a slow connection.
     * So the relay says `end` behind those bytes and keeps the connection, counted, until the client closes it (the
     * app does when it reads `end`) or has acknowledged every byte. It has the idle timeout for that, from this moment
     * and whatever it sends meanwhile (at the defaults 1 MiB in 2 minutes, 70 kbit/s): frames or small
     * acknowledgements must not hold the slot and the queued bytes for the whole duration limit.
     */
    const drain = (): void => {
      if (state !== 'open') return;
      state = 'draining';
      lastActivity = now();
      tcp?.destroy();
      // Paused for a git host that is gone now: the client's acknowledgements and its close must be read.
      if (paused) {
        paused = false;
        ws.resume();
      }
      if (ws.readyState !== ws.OPEN) return finish();
      ws.send(JSON.stringify({ type: 'end' } satisfies RelayToClient), () => {
        endSent = true;
        finishIfDelivered();
      });
    };
    const finishIfDelivered = (): void => {
      if (state === 'draining' && endSent && unacked === 0) finish();
    };

    ws.on('error', () => finish());
    ws.on('close', () => finish());
    // While the WebSocket is paused (the git host is not reading), it reads nothing and does not see the client go
    // away: the timer's pings fail and close the raw socket, and the connection ends with it (F58 review, R3), instead
    // of staying until the idle timeout.
    socket.once('close', () => finish());

    /** Writes the client's bytes to the git host; pauses the client while the host's socket is full (once per pause). */
    const forward = (chunk: Buffer): void => {
      if (tcp === undefined || tcp.write(chunk) || paused) return;
      paused = true;
      ws.pause();
      tcp.once('drain', () => {
        paused = false;
        if (state === 'open') ws.resume();
      });
    };

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (state === 'done') return;
      const chunk = rawToBuffer(data);
      // Text frames count towards the byte cap too.
      if (!count(chunk.length)) return;
      if (!isBinary) {
        const message = parseClientMessage(chunk.toString('utf8'));
        if (message === undefined) return finish('bad-request');
        if (message.type === 'open') {
          if (state !== 'hello') return finish('bad-request');
          // The bits are fixed by the first open: a challenge keeps its bits even if the relay's load changes.
          const bits = challenge === undefined ? proofBitsNow() : challengeBits;
          if (bits > 0 && !(challenge !== undefined && message.proof !== undefined && validProof(challenge, message.proof, bits))) {
            // One challenge per connection: an open without a valid proof after it ends the connection.
            if (challenge !== undefined) return finish('bad-request');
            challenge = randomBytes(16).toString('base64url');
            challengeBits = bits;
            challengedAt = now();
            send({ type: 'challenge', challenge, bits });
            return;
          }
          state = 'connecting';
          void open(message.host, message.port, message.client);
          return;
        }
        // ack: never more than the relay sent and the client has not confirmed yet.
        if ((state !== 'open' && state !== 'draining') || message.bytes > unacked) return finish('bad-request');
        unacked -= message.bytes;
        if (state === 'draining') finishIfDelivered();
        else resumeIfReady();
        return;
      }
      // The git host is gone: what the client still sends (its TLS close, say) has nowhere to go.
      if (state === 'draining') return;
      if (state !== 'open' || tcp === undefined || gate === undefined) return finish('bad-request');
      if (gate.open) return forward(chunk);
      const out = gate.fromClient(chunk);
      if (out === 'refused') return finish('host-not-allowed');
      for (const bytes of out) forward(toBuffer(bytes));
    });

    async function open(rawHost: string, port: number, client: string): Promise<void> {
      const host = normalizeHost(rawHost);
      if (host === undefined || !allowedHosts.has(host) || !allowedPorts.has(port)) return finish('host-not-allowed');
      gate = new HandshakeGate(host);
      if ((options.deniedClients ?? []).some((prefix) => client.startsWith(prefix))) return finish('client-outdated');
      let addresses: readonly string[];
      try {
        addresses = await lookup(host, privateHosts.has(host));
      } catch {
        return finish('connect-failed');
      }
      const usable = privateHosts.has(host)
        ? addresses.filter((a) => isPrivateHostAddress(a, options.allowLoopback === true))
        : addresses.filter(isPublicAddress);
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
        if (gate !== undefined && !gate.open) {
          // The server's first answer decides whether a second ClientHello may follow; held client bytes go out now.
          const released = gate.fromServer(chunk);
          if (released === 'refused') return finish('host-not-allowed');
          for (const bytes of released) forward(toBuffer(bytes));
        }
        unacked += chunk.length;
        // A client can ack without reading; the send callback runs once the bytes left the WebSocket's buffer.
        ws.send(chunk, { binary: true }, () => resumeIfReady());
        if (!canRead()) socket.pause();
      });
      socket.on('end', drain);
      // After the host's end, its socket closing is no news: `drain` keeps the client's side until it has everything.
      socket.on('error', () => {
        if (state !== 'draining') finish('connect-failed');
      });
      socket.on('close', () => {
        if (state !== 'draining') finish();
      });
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

/** Whether `proof` answers `challenge`: SHA-256 of the proof input starts with `bits` zero bits (`@gitedit/tls/protocol`). */
export function validProof(challenge: string, proof: string, bits: number): boolean {
  return hasLeadingZeroBits(createHash('sha256').update(proofInput(challenge, proof), 'utf8').digest(), bits);
}

/** What {@link createRelay}'s `takeSlot` hands a connection: its place in the limits, and its bytes counted in them. */
interface Slot {
  release(): void;
  addBytes(n: number): boolean;
}

/** Sends a close frame and cuts the socket if the peer does not answer in time (a drain must end). */
function closeGently(ws: WebSocket, code: number, timeoutMs: number): void {
  if (ws.readyState !== ws.OPEN) {
    ws.terminate();
    return;
  }
  ws.close(code);
  const timer = setTimeout(() => ws.terminate(), timeoutMs);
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

function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
