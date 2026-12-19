/**
 * The server name a TLS ClientHello asks for (F58 review). The relay connects to an allow-listed host's address, but
 * the bytes it forwards are the client's own TLS: without this check a client could open `gitlab.com` and then ask the
 * same front end (a CDN that serves many sites) for any other site, using the relay as an HTTPS proxy. The relay holds
 * the client's first bytes back until the whole first TLS record has arrived and forwards them only when that record
 * is a ClientHello with exactly one server name, equal to the host it connected to, and no encrypted ClientHello
 * ({@link HandshakeGate} does the same for a second ClientHello after a HelloRetryRequest).
 *
 * What it cannot see: the HTTP `Host` header inside the encrypted stream. A front end that serves a request for another
 * site inside a TLS session for the opened host (domain fronting) is out of the relay's reach; the large ones refuse it.
 *
 * rustls (`@gitedit/tls`) always sends the server name for a DNS name and sends its ClientHello in one record.
 */

/** A TLS record's payload is at most 2^14 bytes; with the 5-byte header this is the most the relay waits for. */
export const MAX_FIRST_RECORD = 5 + 16_384;

const HANDSHAKE = 0x16;
const CLIENT_HELLO = 0x01;
const EXT_SERVER_NAME = 0x0000;
/** Encrypted ClientHello (draft-ietf-tls-esni): its inner ClientHello may name another site. */
const EXT_ENCRYPTED_CLIENT_HELLO = 0xfe0d;
const HOST_NAME = 0x00;

export type ClientHelloCheck =
  /** Not the whole first record yet: wait for more bytes (up to {@link MAX_FIRST_RECORD}). */
  | { readonly kind: 'incomplete' }
  /** A ClientHello for `host`: forward it. */
  | { readonly kind: 'ok' }
  /** Not a ClientHello, more than one name, none, another name, or an encrypted ClientHello. */
  | { readonly kind: 'refused'; readonly why: string };

/**
 * SHA-256 of "HelloRetryRequest": the `random` of a TLS 1.3 ServerHello that asks the client for a second ClientHello
 * (RFC 8446, 4.1.3).
 */
const HELLO_RETRY_RANDOM = Uint8Array.from(
  'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c'.match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? [],
);
const CHANGE_CIPHER_SPEC = 0x14;
const ALERT = 0x15;
/** An alert in the clear is one record of two bytes: its level and its description. */
const ALERT_RECORD = 5 + 2;
const ALERT_WARNING = 1;
/** Warning alerts a server may send before its ServerHello (TLS 1.2's `unrecognized_name` is the one in use). */
const MAX_WARNINGS = 4;
const SERVER_HELLO = 0x02;
/** Record header, handshake header, legacy_version and random: what tells a HelloRetryRequest from a ServerHello. */
const SERVER_HELLO_PREFIX = 5 + 4 + 2 + 32;
/** The most the gate keeps of the server's first bytes: the warnings it skips, then the start of the ServerHello. */
const MAX_SERVER_HEAD = MAX_WARNINGS * ALERT_RECORD + SERVER_HELLO_PREFIX;
/** Client bytes held while the relay waits for the server's first answer: one full record, and some slack. */
const MAX_HELD = MAX_FIRST_RECORD + 1024;

/**
 * The relay's view of a connection's TLS handshake (F58 review, R1). Every ClientHello the client sends in the clear
 * must name the opened host:
 * - the first: held until its record is complete, then checked ({@link checkClientHello});
 * - after it the client's bytes are held until the server's first record shows whether it asks for a second
 *   ClientHello (a TLS 1.3 HelloRetryRequest); an honest client sends nothing before that answer. A warning alert
 *   before it is skipped (the handshake goes on, so it decides nothing; round 3 review, R3-3); a fatal alert ends
 *   the handshake, and nothing more of the client's goes to the server;
 * - after a HelloRetryRequest the second ClientHello (after an optional change_cipher_spec record) is checked like the
 *   first; TLS 1.3 allows no third.
 * Then everything is encrypted and the gate only forwards.
 */
export class HandshakeGate {
  private state: 'first-hello' | 'await-server' | 'second-hello' | 'open' | 'over' = 'first-hello';
  private held: Uint8Array = new Uint8Array(0);
  private serverHead: Uint8Array = new Uint8Array(0);
  /** Warning alerts skipped before the server's hello. */
  private warnings = 0;

  constructor(private readonly host: string) {}

  /** Whether the gate only forwards now. */
  get open(): boolean {
    return this.state === 'open';
  }

  /** Bytes from the client: what to forward to the git host now, or `'refused'`. */
  fromClient(chunk: Uint8Array): Uint8Array[] | 'refused' {
    if (this.state === 'open') return [chunk];
    // The server ended the handshake with a fatal alert and is closing: the client's bytes are dropped.
    if (this.state === 'over') return [];
    this.held = concat(this.held, chunk);
    if (this.held.length > MAX_HELD) return 'refused';
    if (this.state === 'first-hello') {
      const out = this.takeHello();
      if (out === 'refused' || out === undefined) return out ?? [];
      this.state = 'await-server';
      return [out];
    }
    if (this.state === 'second-hello') return this.drainSecondHello();
    return [];
  }

  /** Bytes from the git host (forwarded as they are): what held client bytes to forward now, or `'refused'`. */
  fromServer(chunk: Uint8Array): Uint8Array[] | 'refused' {
    if (this.state === 'open' || this.state === 'second-hello' || this.state === 'over') return [];
    // A TLS server never speaks first.
    if (this.state === 'first-hello') return 'refused';
    this.serverHead = concat(this.serverHead, chunk.subarray(0, MAX_SERVER_HEAD - this.serverHead.length));
    // Alerts first. Only a fatal one ends the handshake; after a warning the server may still ask for a second
    // ClientHello, so the gate must not open on it.
    while (this.serverHead.length >= 5 && this.serverHead[0] === ALERT) {
      if (u16(this.serverHead, 3) !== ALERT_RECORD - 5 || this.warnings >= MAX_WARNINGS) return 'refused';
      if (this.serverHead.length < ALERT_RECORD) return [];
      if (this.serverHead[5] !== ALERT_WARNING) {
        this.state = 'over';
        this.held = new Uint8Array(0);
        this.serverHead = new Uint8Array(0);
        return [];
      }
      this.warnings += 1;
      this.serverHead = this.serverHead.subarray(ALERT_RECORD);
    }
    if (this.serverHead.length < 5) return [];
    const head = this.serverHead;
    // Anything else must be a ServerHello whose record holds at least its random: whether it asks for a second
    // ClientHello must be known before the client's bytes go on.
    if (head[0] !== HANDSHAKE || u16(head, 3) < SERVER_HELLO_PREFIX - 5) return 'refused';
    if (head.length < SERVER_HELLO_PREFIX) return [];
    if (head[5] !== SERVER_HELLO) return 'refused';
    this.serverHead = new Uint8Array(0);
    if (HELLO_RETRY_RANDOM.every((b, i) => head[11 + i] === b)) {
      this.state = 'second-hello';
      return this.drainSecondHello();
    }
    return this.release();
  }

  /** The complete first record of `held` when it is a ClientHello for the host; `undefined` while incomplete. */
  private takeHello(): Uint8Array | 'refused' | undefined {
    const check = checkClientHello(this.held, this.host);
    if (check.kind === 'incomplete') return undefined;
    if (check.kind === 'refused') return 'refused';
    const end = 5 + u16(this.held, 3);
    const hello = this.held.subarray(0, end);
    this.held = this.held.subarray(end);
    return hello;
  }

  private drainSecondHello(): Uint8Array[] | 'refused' {
    const out: Uint8Array[] = [];
    // The dummy change_cipher_spec of TLS 1.3's middlebox compatibility mode may come first (one byte of content).
    while (this.held.length >= 5 && this.held[0] === CHANGE_CIPHER_SPEC) {
      const end = 5 + u16(this.held, 3);
      if (end > 5 + 1) return 'refused';
      if (this.held.length < end) return out;
      out.push(this.held.subarray(0, end));
      this.held = this.held.subarray(end);
    }
    const hello = this.takeHello();
    if (hello === 'refused') return 'refused';
    if (hello === undefined) return out;
    out.push(hello);
    return [...out, ...this.release()];
  }

  private release(): Uint8Array[] {
    this.state = 'open';
    const rest = this.held;
    this.held = new Uint8Array(0);
    return rest.length > 0 ? [rest] : [];
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Checks the client's first bytes for a ClientHello that names exactly `host` (lowercase, no trailing dot). */
export function checkClientHello(bytes: Uint8Array, host: string): ClientHelloCheck {
  if (bytes.length < 5) return { kind: 'incomplete' };
  if (bytes[0] !== HANDSHAKE || bytes[1] !== 0x03) return refused('not a TLS handshake record');
  const recordLength = u16(bytes, 3);
  if (recordLength === 0 || recordLength > 16_384) return refused('bad record length');
  if (bytes.length < 5 + recordLength) return { kind: 'incomplete' };
  const r = new Reader(bytes.subarray(5, 5 + recordLength));
  try {
    if (r.u8() !== CLIENT_HELLO) return refused('not a ClientHello');
    const helloLength = r.u24();
    // The whole ClientHello must be in this first record (rustls's always is).
    if (helloLength !== r.remaining) return refused('ClientHello split over records');
    r.skip(2 + 32); // legacy_version, random
    r.skip(r.u8()); // legacy_session_id
    r.skip(r.u16()); // cipher_suites
    r.skip(r.u8()); // legacy_compression_methods
    if (r.remaining === 0) return refused('no extensions');
    const extensions = r.sub(r.u16());
    if (r.remaining !== 0) return refused('bytes after the extensions');
    const names: string[] = [];
    let serverNameExtensions = 0;
    while (extensions.remaining > 0) {
      const type = extensions.u16();
      const data = extensions.sub(extensions.u16());
      if (type === EXT_ENCRYPTED_CLIENT_HELLO) return refused('encrypted ClientHello');
      if (type !== EXT_SERVER_NAME) continue;
      serverNameExtensions += 1;
      const list = data.sub(data.u16());
      if (data.remaining !== 0) return refused('bad server_name extension');
      while (list.remaining > 0) {
        const nameType = list.u8();
        const name = list.sub(list.u16());
        if (nameType !== HOST_NAME) return refused('unknown server name type');
        names.push(name.ascii());
      }
    }
    if (serverNameExtensions !== 1 || names.length !== 1) return refused('not exactly one server name');
    const name = (names[0] ?? '').toLowerCase().replace(/\.$/, '');
    return name === host ? { kind: 'ok' } : refused('another server name');
  } catch {
    return refused('malformed ClientHello');
  }
}

function refused(why: string): ClientHelloCheck {
  return { kind: 'refused', why };
}

function u16(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}

/** Bounds-checked reads; any read past the end throws (a malformed ClientHello). */
class Reader {
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {}
  get remaining(): number {
    return this.bytes.length - this.at;
  }
  private need(n: number): void {
    if (n > this.remaining) throw new RangeError('truncated');
  }
  u8(): number {
    this.need(1);
    return this.bytes[this.at++] ?? 0;
  }
  u16(): number {
    this.need(2);
    const v = u16(this.bytes, this.at);
    this.at += 2;
    return v;
  }
  u24(): number {
    this.need(3);
    const v = ((this.bytes[this.at] ?? 0) << 16) | u16(this.bytes, this.at + 1);
    this.at += 3;
    return v;
  }
  skip(n: number): void {
    this.need(n);
    this.at += n;
  }
  sub(n: number): Reader {
    this.need(n);
    const r = new Reader(this.bytes.subarray(this.at, this.at + n));
    this.at += n;
    return r;
  }
  ascii(): string {
    let s = '';
    for (let i = this.at; i < this.bytes.length; i++) {
      const b = this.bytes[i] ?? 0;
      // A host name is printable ASCII; anything else can never equal an allow-listed host.
      if (b < 0x21 || b > 0x7e) throw new RangeError('not a host name');
      s += String.fromCharCode(b);
    }
    this.at = this.bytes.length;
    return s;
  }
}
