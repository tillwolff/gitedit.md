/**
 * The server name a TLS ClientHello asks for (F58 review). The relay connects to an allow-listed host's address, but
 * the bytes it forwards are the client's own TLS: without this check a client could open `gitlab.com` and then ask the
 * same front end (a CDN that serves many sites) for any other site, using the relay as an HTTPS proxy. The relay holds
 * the client's first bytes back until the whole first TLS record has arrived and forwards them only when that record
 * is a ClientHello with exactly one server name, equal to the host it connected to, and no encrypted ClientHello.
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
