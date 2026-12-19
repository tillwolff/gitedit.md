import { GitEditError } from '@gitedit/platform';

/**
 * A small HTTP/1.1 client over one {@link ByteStream} (a TLS connection through the relay, D-60). One request per
 * connection (`Connection: close`): git's smart HTTP makes two requests per fetch or push, so keeping connections
 * alive would save one TLS handshake each and is left for later. The response parser is incremental and strict
 * (header size and chunk-size limits, no obsolete line folding); `test/http1.test.ts` checks it against arbitrary splits
 * of its input with fast-check.
 */

/** A bidirectional byte stream: what {@link connectTls} returns. */
export interface ByteStream {
  write(bytes: Uint8Array): Promise<void>;
  /** The next bytes, or `null` once the peer closed the stream. */
  read(): Promise<Uint8Array | null>;
  close(): void;
}

export interface HttpRequest {
  readonly method: string;
  readonly url: URL;
  /** Header names are sent as given; `Host`, `Connection` and `Content-Length` are set here. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
}

export interface HttpResponse {
  readonly status: number;
  readonly statusText: string;
  /** Lowercase names; repeated headers joined with `, `. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterableIterator<Uint8Array>;
}

const MAX_HEAD = 64 * 1024;
const MAX_CHUNK_LINE = 1024;
const encoder = new TextEncoder();
const latin1 = new TextDecoder('latin1');

function protocolError(message: string): GitEditError {
  return new GitEditError('NETWORK', `The git host sent an invalid HTTP response: ${message}`, { retryable: false, details: { reason: 'http-parse' } });
}

/** Serializes the request head (and body) for HTTP/1.1. */
export function serializeRequest(request: HttpRequest): Uint8Array {
  const { url } = request;
  if (!/^[A-Z]+$/.test(request.method)) throw new GitEditError('INVALID_ARGUMENT', `Invalid HTTP method: ${request.method}`);
  const lines = [`${request.method} ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`];
  const reserved = new Set(['host', 'connection', 'content-length', 'transfer-encoding']);
  // Names are case-insensitive: a later `user-agent` replaces an earlier `User-Agent` instead of sending both.
  const byName = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (reserved.has(name.toLowerCase())) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value)) throw new GitEditError('INVALID_ARGUMENT', `Invalid HTTP header: ${name}`);
    byName.set(name.toLowerCase(), [name, value]);
  }
  for (const [name, value] of byName.values()) lines.push(`${name}: ${value}`);
  if (request.body !== undefined || request.method === 'POST' || request.method === 'PUT') lines.push(`Content-Length: ${request.body?.length ?? 0}`);
  lines.push('Connection: close', '', '');
  const head = encoder.encode(lines.join('\r\n'));
  if (request.body === undefined || request.body.length === 0) return head;
  const out = new Uint8Array(head.length + request.body.length);
  out.set(head, 0);
  out.set(request.body, head.length);
  return out;
}

export interface ResponseHead {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Whether `value` holds a control character other than a tab. */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09) || c === 0x7f) return true;
  }
  return false;
}

/** Finds `\r\n\r\n` from `from` on; returns the index after it, or -1. */
function headEnd(bytes: Uint8Array, from = 0): number {
  for (let i = Math.max(3, from); i < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i - 1] === 13 && bytes[i - 2] === 10 && bytes[i - 3] === 13) return i + 1;
  }
  return -1;
}

/** Parses a response head (status line and headers, without the final empty line). */
export function parseResponseHead(text: string): ResponseHead {
  const lines = text.split('\r\n');
  const statusLine = lines.shift() ?? '';
  const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
  if (match?.[1] === undefined) throw protocolError('bad status line');
  const headers = Object.create(null) as Record<string, string>;
  for (const line of lines) {
    if (line === '') continue;
    const colon = line.indexOf(':');
    if (colon <= 0 || /^[ \t]/.test(line)) throw protocolError('bad header line');
    const name = line.slice(0, colon).toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) throw protocolError('bad header name');
    const value = line.slice(colon + 1).trim();
    // Control characters (a bare LF, NUL) have no place in a value; refusing them keeps later uses of it simple.
    if (hasControlCharacter(value)) throw protocolError('bad header value');
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  return { status: Number(match[1]), statusText: match[2] ?? '', headers };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Decodes a chunked body incrementally. `push` returns the body bytes decoded so far; `done` turns true after the last
 * chunk and its trailers.
 */
export class ChunkedDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  private remaining = 0;
  private state: 'size' | 'data' | 'data-crlf' | 'trailers' | 'done' = 'size';

  get done(): boolean {
    return this.state === 'done';
  }

  push(input: Uint8Array): Uint8Array[] {
    this.buffer = concat(this.buffer, input);
    const out: Uint8Array[] = [];
    for (;;) {
      if (this.state === 'done') {
        this.buffer = new Uint8Array(0);
        return out;
      }
      if (this.state === 'data') {
        if (this.buffer.length === 0) return out;
        const take = Math.min(this.remaining, this.buffer.length);
        out.push(this.buffer.slice(0, take));
        this.buffer = this.buffer.subarray(take);
        this.remaining -= take;
        if (this.remaining === 0) this.state = 'data-crlf';
        continue;
      }
      if (this.state === 'data-crlf') {
        if (this.buffer.length < 2) return out;
        if (this.buffer[0] !== 13 || this.buffer[1] !== 10) throw protocolError('missing CRLF after chunk');
        this.buffer = this.buffer.subarray(2);
        this.state = 'size';
        continue;
      }
      const lineEnd = this.findCrlf();
      if (lineEnd < 0) {
        if (this.buffer.length > MAX_CHUNK_LINE) throw protocolError('chunk line too long');
        return out;
      }
      const line = latin1.decode(this.buffer.subarray(0, lineEnd));
      this.buffer = this.buffer.subarray(lineEnd + 2);
      if (this.state === 'trailers') {
        if (line === '') this.state = 'done';
        continue;
      }
      const size = /^([0-9a-fA-F]{1,8})(?:;.*)?$/.exec(line.trim());
      if (size?.[1] === undefined) throw protocolError('bad chunk size');
      this.remaining = Number.parseInt(size[1], 16);
      this.state = this.remaining === 0 ? 'trailers' : 'data';
    }
  }

  private findCrlf(): number {
    const limit = Math.min(this.buffer.length, MAX_CHUNK_LINE + 2);
    for (let i = 1; i < limit; i++) {
      if (this.buffer[i] === 10 && this.buffer[i - 1] === 13) return i - 1;
    }
    return -1;
  }
}

/** Sends one request on `stream` and reads the response head; the body streams from `response.body`. */
export async function sendRequest(stream: ByteStream, request: HttpRequest): Promise<HttpResponse> {
  await stream.write(serializeRequest(request));
  let buffered: Uint8Array = new Uint8Array(0);
  for (;;) {
    let end = headEnd(buffered);
    while (end < 0) {
      if (buffered.length > MAX_HEAD) throw protocolError('header too large');
      const chunk = await stream.read();
      if (chunk === null) throw new GitEditError('NETWORK', 'The git host closed the connection before answering.', { details: { reason: 'http-eof' } });
      const searched = buffered.length;
      buffered = concat(buffered, chunk);
      // Only the new bytes (and the three before them) can complete the empty line: no quadratic rescan.
      end = headEnd(buffered, searched);
    }
    if (end > MAX_HEAD) throw protocolError('header too large');
    const head = parseResponseHead(latin1.decode(buffered.subarray(0, end - 4)));
    const rest = buffered.slice(end);
    // An interim answer (100 Continue, 103 Early Hints) is followed by the real one.
    if (head.status >= 100 && head.status < 200 && head.status !== 101) {
      buffered = rest;
      continue;
    }
    const noBody = request.method === 'HEAD' || head.status === 204 || head.status === 304 || head.status === 101;
    return { ...head, body: noBody ? emptyBody(stream) : closingBody(stream, readBody(stream, head.headers, rest)) };
  }
}

/**
 * A body that closes its connection when it is given up (`return()`), even before it was read: a caller that throws on
 * an error status without reading the body must not leave the connection (and a relay slot) open (F58 review).
 */
function closingBody(stream: ByteStream, body: AsyncIterableIterator<Uint8Array>): AsyncIterableIterator<Uint8Array> {
  return {
    next: () => body.next(),
    return: async (value?: unknown) => {
      stream.close();
      return body.return ? body.return(value) : { done: true, value: undefined };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

function emptyBody(stream: ByteStream): AsyncIterableIterator<Uint8Array> {
  stream.close();
  return (async function* () {})();
}

async function* readBody(stream: ByteStream, headers: Readonly<Record<string, string>>, initial: Uint8Array): AsyncIterableIterator<Uint8Array> {
  try {
    const encoding = headers['transfer-encoding']?.toLowerCase();
    if (encoding !== undefined) {
      if (encoding !== 'chunked') throw protocolError(`unsupported transfer encoding ${encoding}`);
      const decoder = new ChunkedDecoder();
      let next: Uint8Array | null = initial;
      while (next !== null) {
        for (const part of decoder.push(next)) yield part;
        if (decoder.done) return;
        next = await stream.read();
      }
      throw new GitEditError('NETWORK', 'The connection ended in the middle of the response.', { details: { reason: 'http-truncated' } });
    }
    const lengthHeader = headers['content-length'];
    if (lengthHeader !== undefined) {
      if (!/^\d+$/.test(lengthHeader)) throw protocolError('bad content-length');
      let remaining = Number(lengthHeader);
      let next: Uint8Array | null = initial;
      while (remaining > 0) {
        if (next === null) throw new GitEditError('NETWORK', 'The connection ended in the middle of the response.', { details: { reason: 'http-truncated' } });
        const part = next.length > remaining ? next.subarray(0, remaining) : next;
        remaining -= part.length;
        if (part.length > 0) yield part;
        if (remaining > 0) next = await stream.read();
      }
      return;
    }
    // No length: the body runs until the server ends the TLS session. A stream cut without close_notify makes read()
    // throw (`tls-truncated`), so a cut body is never taken as complete.
    if (initial.length > 0) yield initial;
    for (let next = await stream.read(); next !== null; next = await stream.read()) yield next;
  } finally {
    stream.close();
  }
}

/** Reads a whole body (small answers: sign-in, API errors, and the request bodies isomorphic-git hands over). */
export async function readAll(body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, limit = 512 * 1024 * 1024): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of body) {
    length += part.length;
    if (length > limit) throw new GitEditError('TOO_LARGE', 'The response is too large.');
    parts.push(part);
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
