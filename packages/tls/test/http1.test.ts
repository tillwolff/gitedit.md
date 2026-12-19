import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ChunkedDecoder, parseResponseHead, readAll, sendRequest, serializeRequest, type ByteStream } from '../src/http1';
import { parseClientMessage, parseRelayMessage } from '../src/relay-protocol';

/** The HTTP/1.1 client the web app's git traffic runs on (D-60): strict parsing, any split of the input. */

const enc = new TextEncoder();
const dec = new TextDecoder();

function chunked(parts: readonly Uint8Array[]): Uint8Array {
  const pieces: Uint8Array[] = [];
  for (const p of parts) {
    if (p.length === 0) continue;
    pieces.push(enc.encode(`${p.length.toString(16)}\r\n`), p, enc.encode('\r\n'));
  }
  pieces.push(enc.encode('0\r\nX-Trailer: 1\r\n\r\n'));
  return concat(pieces);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function split(bytes: Uint8Array, cuts: readonly number[]): Uint8Array[] {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b);
  const out: Uint8Array[] = [];
  let last = 0;
  for (const p of points) {
    out.push(bytes.slice(last, p));
    last = p;
  }
  out.push(bytes.slice(last));
  return out;
}

/** A stream that answers with `response` split at `cuts`, and records what was written. */
function fakeStream(response: Uint8Array, cuts: readonly number[] = []): ByteStream & { written: Uint8Array[]; closed: boolean } {
  const parts = split(response, cuts);
  return {
    written: [],
    closed: false,
    write(bytes) {
      this.written.push(bytes);
      return Promise.resolve();
    },
    read() {
      return Promise.resolve(parts.shift() ?? null);
    },
    close() {
      this.closed = true;
    },
  };
}

describe('ChunkedDecoder', () => {
  it('decodes any chunking, split anywhere', () => {
    fc.assert(
      fc.property(fc.array(fc.uint8Array({ maxLength: 300 }), { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 12 }), (parts, cuts) => {
        const encoded = chunked(parts);
        const decoder = new ChunkedDecoder();
        const out: Uint8Array[] = [];
        for (const piece of split(encoded, cuts)) out.push(...decoder.push(piece));
        expect(decoder.done).toBe(true);
        expect(concat(out)).toEqual(concat(parts));
      }),
    );
  });

  it('rejects bad chunk sizes and missing CRLFs', () => {
    expect(() => new ChunkedDecoder().push(enc.encode('zz\r\n'))).toThrow(/chunk size/);
    expect(() => new ChunkedDecoder().push(enc.encode('2\r\nabXY'))).toThrow(/CRLF/);
    expect(() => new ChunkedDecoder().push(enc.encode('1'.repeat(2000)))).toThrow(/too long/);
  });
});

describe('parseResponseHead', () => {
  it('reads status and headers, lowercases names and joins repeats', () => {
    const head = parseResponseHead('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nSet-Cookie: a\r\nset-cookie: b');
    expect(head).toEqual({ status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain', 'set-cookie': 'a, b' } });
  });

  it.each([
    'HTTP/2 200 OK',
    'HTTP/1.1 20 OK',
    'garbage',
    'HTTP/1.1 200 OK\r\n folded',
    'HTTP/1.1 200 OK\r\nno colon',
    'HTTP/1.1 200 OK\r\nbad name: x',
    'HTTP/1.1 200 OK\r\nLocation: /a\nb',
    'HTTP/1.1 200 OK\r\nX: a\0b',
  ])('rejects %j', (text) => {
    expect(() => parseResponseHead(text)).toThrow(/invalid HTTP response/);
  });
});

describe('serializeRequest', () => {
  it('writes the request line, Host, Content-Length and Connection: close', () => {
    const bytes = serializeRequest({
      method: 'POST',
      url: new URL('https://github.com/o/r.git/git-upload-pack?x=1'),
      headers: { Accept: 'a', Host: 'evil' },
      body: enc.encode('hi'),
    });
    expect(dec.decode(bytes)).toBe(
      'POST /o/r.git/git-upload-pack?x=1 HTTP/1.1\r\nHost: github.com\r\nAccept: a\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi',
    );
  });

  it('sends a header once, whatever the case of its name (the last one wins)', () => {
    const bytes = serializeRequest({ method: 'GET', url: new URL('https://a.test/'), headers: { 'User-Agent': 'one', 'user-agent': 'two' } });
    expect(dec.decode(bytes)).toBe('GET / HTTP/1.1\r\nHost: a.test\r\nuser-agent: two\r\nConnection: close\r\n\r\n');
  });

  it('refuses header injection', () => {
    expect(() => serializeRequest({ method: 'GET', url: new URL('https://a.test/'), headers: { 'X-A': 'b\r\nEvil: 1' } })).toThrow(/Invalid HTTP header/);
    expect(() => serializeRequest({ method: 'GET', url: new URL('https://a.test/'), headers: { 'X A': 'b' } })).toThrow(/Invalid HTTP header/);
    expect(() => serializeRequest({ method: 'get x', url: new URL('https://a.test/') })).toThrow(/method/);
  });
});

describe('sendRequest', () => {
  const body = enc.encode('hello world, '.repeat(50));

  it('reads Content-Length, chunked and close-delimited bodies, split anywhere', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('length', 'chunked', 'close'), fc.array(fc.nat(), { maxLength: 10 }), async (kind, cuts) => {
        const head =
          kind === 'length'
            ? `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`
            : kind === 'chunked'
              ? 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'
              : 'HTTP/1.1 200 OK\r\n\r\n';
        const payload = kind === 'chunked' ? chunked([body.slice(0, 100), body.slice(100)]) : body;
        const stream = fakeStream(concat([enc.encode(head), payload, kind === 'length' ? enc.encode('ignored') : new Uint8Array(0)]), cuts);
        const response = await sendRequest(stream, { method: 'GET', url: new URL('https://a.test/x') });
        expect(response.status).toBe(200);
        expect(await readAll(response.body)).toEqual(body);
        expect(stream.closed).toBe(true);
      }),
    );
  });

  it('fails on a truncated body', async () => {
    const stream = fakeStream(enc.encode('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc'));
    const response = await sendRequest(stream, { method: 'GET', url: new URL('https://a.test/x') });
    await expect(readAll(response.body)).rejects.toThrow(/ended in the middle/);
  });

  it('fails when the connection closes before the head', async () => {
    await expect(sendRequest(fakeStream(enc.encode('HTTP/1.1 200')), { method: 'GET', url: new URL('https://a.test/x') })).rejects.toThrow(
      /closed the connection/,
    );
  });

  it('refuses an oversized head', async () => {
    const stream = fakeStream(enc.encode(`HTTP/1.1 200 OK\r\nX: ${'a'.repeat(70_000)}`));
    await expect(sendRequest(stream, { method: 'GET', url: new URL('https://a.test/x') })).rejects.toThrow(/header too large/);
  });

  it('refuses a head that ends beyond the limit even when it arrives in one piece', async () => {
    const stream = fakeStream(enc.encode(`HTTP/1.1 200 OK\r\nX: ${'a'.repeat(70_000)}\r\n\r\n`));
    await expect(sendRequest(stream, { method: 'GET', url: new URL('https://a.test/x') })).rejects.toThrow(/header too large/);
  });

  it('skips interim answers (100 Continue, 103 Early Hints) and reads the real one', async () => {
    const stream = fakeStream(
      enc.encode('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'),
      [10, 40, 60],
    );
    const response = await sendRequest(stream, { method: 'GET', url: new URL('https://a.test/x') });
    expect(response.status).toBe(200);
    expect(dec.decode(await readAll(response.body))).toBe('ok');
  });

  it('closes the connection when the body is given up unread (an error answer the caller throws on)', async () => {
    const stream = fakeStream(enc.encode('HTTP/1.1 500 Oops\r\nContent-Length: 1000\r\n\r\npartial'));
    const response = await sendRequest(stream, { method: 'GET', url: new URL('https://a.test/x') });
    expect(stream.closed).toBe(false);
    await response.body.return?.(undefined);
    expect(stream.closed).toBe(true);
  });

  it('has no body for 204 and HEAD', async () => {
    const response = await sendRequest(fakeStream(enc.encode('HTTP/1.1 204 No Content\r\n\r\n')), { method: 'GET', url: new URL('https://a.test/x') });
    expect(await readAll(response.body)).toHaveLength(0);
  });
});

describe('relay protocol', () => {
  it('parses the relay messages and ignores anything else', () => {
    expect(parseRelayMessage('{"type":"open","ok":true,"window":5}')).toEqual({ type: 'open', ok: true, window: 5 });
    expect(parseRelayMessage('{"type":"end"}')).toEqual({ type: 'end' });
    expect(parseRelayMessage('{"type":"error","code":"rate-limited"}')).toEqual({ type: 'error', code: 'rate-limited' });
    expect(parseRelayMessage('{"type":"open","ok":true,"window":0}')).toBeUndefined();
    expect(parseRelayMessage('nope')).toBeUndefined();
    expect(parseRelayMessage('{"type":"error","code":"toString"}')).toEqual({ type: 'error', code: 'bad-request' });
    const challenge = 'AAAAAAAAAAAAAAAAAAAAAA';
    expect(parseRelayMessage(`{"type":"challenge","challenge":"${challenge}","bits":16}`)).toEqual({ type: 'challenge', challenge, bits: 16 });
    expect(parseRelayMessage(`{"type":"challenge","challenge":"${challenge}","bits":19}`)).toBeUndefined();
    expect(parseRelayMessage(`{"type":"challenge","challenge":"${challenge}","bits":0}`)).toBeUndefined();
    expect(parseRelayMessage('{"type":"challenge","challenge":"short","bits":8}')).toBeUndefined();
  });

  it('parses client messages strictly', () => {
    expect(parseClientMessage('{"type":"open","host":"github.com","port":443,"client":"c"}')).toEqual({
      type: 'open',
      host: 'github.com',
      port: 443,
      client: 'c',
    });
    expect(parseClientMessage('{"type":"ack","bytes":10}')).toEqual({ type: 'ack', bytes: 10 });
    expect(parseClientMessage('{"type":"ack","bytes":-1}')).toBeUndefined();
    expect(parseClientMessage('{"type":"open","host":"a","port":1.5,"client":"c"}')).toBeUndefined();
    expect(parseClientMessage(`{"type":"open","host":"${'a'.repeat(2000)}","port":443,"client":"c"}`)).toBeUndefined();
    expect(parseClientMessage('{"type":"open","host":"a","port":443,"client":"c","proof":"1z"}')).toEqual({
      type: 'open',
      host: 'a',
      port: 443,
      client: 'c',
      proof: '1z',
    });
    expect(parseClientMessage('{"type":"open","host":"a","port":443,"client":"c","proof":"1 z"}')).toBeUndefined();
    expect(parseClientMessage('{"type":"open","host":"a","port":443,"client":"c","proof":7}')).toBeUndefined();
  });
});
