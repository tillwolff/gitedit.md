/**
 * git's smart HTTP protocol version 2 for the web engine (D-12, D-60; IMPLEMENTATION 3.7 "sparse partial repo"):
 * isomorphic-git speaks only version 1 and cannot ask for a filtered pack, so the sparse clone talks to the git host
 * itself here. Three calls: the capability advertisement (`GET info/refs` with `Git-Protocol: version=2`), `ls-refs`
 * and `fetch` (with `filter blob:none` for history without file contents, or with blob ids to download only the files
 * the app shows). The transport is isomorphic-git's `http` plugin shape, which `@gitedit/tls` provides over the relay.
 *
 * Every fetched pack is held in memory before it is indexed (isomorphic-git's `indexPack` reads it whole), so each
 * response is capped ({@link FetchPackOptions.maxBytes}): above it the download stops with `TOO_LARGE`
 * (`details.reason: 'pack-too-large'`), because a 400 MB pack already needs about 2.5 GB in a browser tab
 * (packages/git/web-git-parity.md).
 */
import { GitEditError } from '@gitedit/platform';
import type { HttpClient } from 'isomorphic-git';

const enc = new TextEncoder();
const dec = new TextDecoder();

/** One pkt-line: `data` with its 4-hex-digit length, or the special packets. */
export function pkt(line: string | Uint8Array): Uint8Array {
  const data = typeof line === 'string' ? enc.encode(line) : line;
  if (data.length > 65516) throw new GitEditError('INVALID_ARGUMENT', 'A pkt-line holds at most 65516 bytes.');
  const out = new Uint8Array(data.length + 4);
  out.set(enc.encode((data.length + 4).toString(16).padStart(4, '0')));
  out.set(data, 4);
  return out;
}
export const FLUSH = enc.encode('0000');
export const DELIM = enc.encode('0001');

/** What {@link readPkts} yields: a line's bytes, or one of the special packets. */
export type Pkt = { readonly kind: 'data'; readonly data: Uint8Array } | { readonly kind: 'flush' | 'delim' | 'end' };

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Splits a byte stream into pkt-lines, however the stream is chunked. */
export async function* readPkts(body: AsyncIterable<Uint8Array> | undefined): AsyncGenerator<Pkt> {
  let buf: Uint8Array = new Uint8Array(0);
  for await (const chunk of body ?? []) {
    buf = buf.length === 0 ? chunk : concat([buf, chunk]);
    let off = 0;
    for (;;) {
      if (buf.length - off < 4) break;
      const lenText = dec.decode(buf.subarray(off, off + 4));
      if (!/^[0-9a-f]{4}$/.test(lenText)) throw new GitEditError('PARSE_ERROR', 'The git server sent an answer that is not git’s protocol.');
      const len = parseInt(lenText, 16);
      if (len < 4) {
        if (len === 3) throw new GitEditError('PARSE_ERROR', 'The git server sent an invalid packet.');
        yield { kind: len === 0 ? 'flush' : len === 1 ? 'delim' : 'end' };
        off += 4;
        continue;
      }
      if (buf.length - off < len) break;
      yield { kind: 'data', data: buf.subarray(off + 4, off + len) };
      off += len;
    }
    buf = buf.slice(off);
  }
  if (buf.length > 0) throw new GitEditError('NETWORK', 'The connection to the git server ended in the middle of an answer.', { retryable: true });
}

const text = (p: Pkt) => (p.kind === 'data' ? dec.decode(p.data).replace(/\n$/, '') : '');

/** What the server can do (its version 2 capability advertisement). */
export interface V2Capabilities {
  readonly version: 2;
  /** `fetch`'s features (`shallow`, `filter`, `wait-for-done`, …); `null` if the server has no `fetch`. */
  readonly fetch: ReadonlySet<string> | null;
  readonly lsRefs: boolean;
  readonly objectFormat: string;
}

export interface RemoteOptions {
  readonly http: HttpClient;
  /** The repository's URL (`https://github.com/acme/platform` or `.git`); `info/refs` and the services hang below it. */
  readonly url: string;
  /** Extra headers: the sign-in's `Authorization` for the host (the web app's repo worker, D-60). */
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  /**
   * Largest answer other than a pack to read (the capabilities, `ls-refs`, the push advertisement and its report), in
   * bytes; default {@link MAX_ANSWER_BYTES}. Above it `TOO_LARGE` (`details.reason: 'answer-too-large'`).
   */
  readonly maxAnswerBytes?: number;
}

/** The default {@link RemoteOptions.maxAnswerBytes}: far above the refs of any real repository (F58 review part 2, L2). */
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

/**
 * `body` cut off with `TOO_LARGE` once it is over `o.maxAnswerBytes` (F58 review part 2, L2): a git server cannot fill
 * the worker's memory with an endless list of refs.
 */
export async function* cappedAnswer(o: Pick<RemoteOptions, 'maxAnswerBytes'>, body: AsyncIterable<Uint8Array> | undefined): AsyncIterableIterator<Uint8Array> {
  if (!body) return;
  const max = o.maxAnswerBytes ?? MAX_ANSWER_BYTES;
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > max)
      throw new GitEditError('TOO_LARGE', 'The git host sent a larger answer than GitEdit.md reads in the browser.', {
        details: { reason: 'answer-too-large', maxBytes: max },
      });
    yield chunk;
  }
}

/** `url` without its trailing slashes (a loop, not a regex: linear on any input). */
function base(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* / */) end--;
  return url.slice(0, end);
}
const AGENT = 'git/gitedit.md';

async function* asyncOf(...parts: Uint8Array[]): AsyncIterableIterator<Uint8Array> {
  for (const p of parts) yield p;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'The git host';
  }
}

/**
 * The error for a git server's answer. Without credentials a 401 or 403 means "sign in" (`AUTH_REQUIRED`); with them,
 * the host refused the sign-in (`AUTH_FAILED`). Hosts answer 404 for a private repository the sign-in cannot reach.
 */
export function httpFailure(status: number, statusMessage: string, url: string, headers?: Readonly<Record<string, string>>): GitEditError {
  const host = hostOf(url);
  const signedIn = headers !== undefined && Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
  if (status === 401 || status === 403)
    return signedIn
      ? new GitEditError('AUTH_FAILED', `${host} did not accept your sign-in for this repository. Sign in again, or check that your token can reach it.`, {
          details: { status, url, host },
        })
      : new GitEditError('AUTH_REQUIRED', `This repository needs a sign-in. Sign in to ${host} to open it.`, { details: { status, url, host } });
  if (status === 404)
    return new GitEditError(
      'NOT_FOUND',
      signedIn ? 'There is no repository at this address, or your sign-in cannot reach it.' : 'There is no repository at this address, or it is private.',
      { details: { status, url, host, ...(signedIn ? {} : { reason: 'maybe-private' }) } },
    );
  return new GitEditError('NETWORK', `The git server answered ${status} ${statusMessage}.`, { retryable: status >= 500, details: { status, url } });
}

/**
 * The server's version 2 capabilities, or `null` when it answers with version 0 or 1 (then only isomorphic-git's own
 * fetch can read it: no filter, the whole repository).
 */
export async function discoverV2(o: RemoteOptions): Promise<V2Capabilities | null> {
  const url = `${base(o.url)}/info/refs?service=git-upload-pack`;
  const res = await o.http.request({
    url,
    method: 'GET',
    headers: { ...o.headers, 'Git-Protocol': 'version=2', 'User-Agent': AGENT },
    ...(o.signal ? { signal: o.signal } : {}),
  });
  if (res.statusCode !== 200) throw httpFailure(res.statusCode, res.statusMessage, url, o.headers);
  let caps: string[] = [];
  for await (const p of readPkts(cappedAnswer(o, res.body))) {
    if (p.kind === 'data') caps.push(text(p));
    else if (p.kind === 'flush') {
      // A `# service=` line may come first, with a flush of its own, before the capabilities (gitprotocol-http).
      if (caps.length === 1 && caps[0]!.startsWith('# service=')) caps = [];
      else break;
    }
  }
  if (caps[0] !== 'version 2') return null;
  let fetch: Set<string> | null = null;
  let hasLsRefs = false;
  let objectFormat = 'sha1';
  for (const l of caps.slice(1)) {
    const [key, value = ''] = l.split('=', 2) as [string, string?];
    if (key === 'fetch') fetch = new Set(value.split(' ').filter((v) => v !== ''));
    else if (key === 'ls-refs') hasLsRefs = true;
    else if (key === 'object-format') objectFormat = value;
  }
  return { version: 2, fetch, lsRefs: hasLsRefs, objectFormat };
}

async function command(o: RemoteOptions, name: string, args: readonly string[]): Promise<AsyncIterableIterator<Uint8Array> | undefined> {
  const url = `${base(o.url)}/git-upload-pack`;
  const body = concat([pkt(`command=${name}\n`), pkt(`agent=${AGENT}\n`), DELIM, ...args.map((a) => pkt(`${a}\n`)), FLUSH]);
  const res = await o.http.request({
    url,
    method: 'POST',
    headers: {
      ...o.headers,
      'Git-Protocol': 'version=2',
      'Content-Type': 'application/x-git-upload-pack-request',
      Accept: 'application/x-git-upload-pack-result',
      'User-Agent': AGENT,
    },
    body: asyncOf(body),
    ...(o.signal ? { signal: o.signal } : {}),
  });
  if (res.statusCode !== 200) throw httpFailure(res.statusCode, res.statusMessage, url, o.headers);
  return res.body;
}

export interface RemoteRef {
  readonly name: string;
  readonly oid: string;
  /** For a symbolic ref (`HEAD`): what it points at. */
  readonly target?: string;
  /** For an annotated tag: the object it points at. */
  readonly peeled?: string;
}

/** `ls-refs` for `prefixes` (default `HEAD` and the branches). */
export async function lsRefs(o: RemoteOptions & { readonly prefixes?: readonly string[] }): Promise<RemoteRef[]> {
  const prefixes = o.prefixes ?? ['HEAD', 'refs/heads/'];
  const body = await command(o, 'ls-refs', ['symrefs', 'peel', ...prefixes.map((p) => `ref-prefix ${p}`)]);
  const refs: RemoteRef[] = [];
  for await (const p of readPkts(cappedAnswer(o, body))) {
    if (p.kind !== 'data') break;
    const line = text(p);
    if (line.startsWith('ERR ')) throw new GitEditError('GIT_FAILED', `The git server refused: ${line.slice(4)}`);
    const [oid, name, ...attrs] = line.split(' ');
    if (!oid || !name) continue;
    let target: string | undefined;
    let peeled: string | undefined;
    for (const a of attrs) {
      if (a.startsWith('symref-target:')) target = a.slice('symref-target:'.length);
      else if (a.startsWith('peeled:')) peeled = a.slice('peeled:'.length);
    }
    refs.push({ name, oid, ...(target ? { target } : {}), ...(peeled ? { peeled } : {}) });
  }
  return refs;
}

export interface FetchPackOptions extends RemoteOptions {
  readonly wants: readonly string[];
  /** `blob:none` for history without file contents. */
  readonly filter?: string;
  /**
   * Commits this repository has (its branches' tips): the server leaves out what they reach, so a fetch downloads only
   * what is new. Without them the pack holds everything the wants reach.
   */
  readonly haves?: readonly string[];
  /** Largest pack to accept, in bytes (it is held in memory); above it `TOO_LARGE`. */
  readonly maxBytes: number;
  /** Bytes received so far (the pack data only). */
  readonly onBytes?: (bytes: number) => void;
}

/** A `TOO_LARGE` from {@link fetchPack}: the pack was bigger than its limit. */
export function isPackTooLarge(e: unknown): boolean {
  return e instanceof GitEditError && e.code === 'TOO_LARGE' && (e.details as { reason?: unknown } | undefined)?.reason === 'pack-too-large';
}

/**
 * `fetch` with `done` (no negotiation: the repository is new or the objects are known to be missing): the pack the
 * server sends, as one byte array. Progress messages are not asked for.
 */
export async function fetchPack(o: FetchPackOptions): Promise<Uint8Array> {
  if (o.wants.length === 0) throw new GitEditError('INVALID_ARGUMENT', 'Nothing to fetch.');
  const args = [
    'ofs-delta',
    'no-progress',
    ...(o.filter ? [`filter ${o.filter}`] : []),
    ...o.wants.map((w) => `want ${w}`),
    ...(o.haves ?? []).map((h) => `have ${h}`),
    'done',
  ];
  // Stops the response as soon as the pack is too large, so the rest is not downloaded.
  const stop = new AbortController();
  const onAbort = () => stop.abort(o.signal?.reason);
  if (o.signal?.aborted) throw new GitEditError('CANCELLED', 'The download was stopped.');
  o.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const body = await command({ ...o, signal: stop.signal }, 'fetch', args);
    const parts: Uint8Array[] = [];
    let size = 0;
    let inPack = false;
    for await (const p of readPkts(body)) {
      if (p.kind === 'flush' || p.kind === 'end') break;
      if (p.kind !== 'data') continue;
      if (!inPack) {
        const line = text(p);
        if (line.startsWith('ERR ')) throw new GitEditError('GIT_FAILED', `The git server refused: ${line.slice(4)}`);
        if (line === 'packfile') inPack = true;
        // `acknowledgments`, `shallow-info`, `wanted-refs` sections: nothing the clone needs.
        continue;
      }
      const band = p.data[0];
      if (band === 1) {
        size += p.data.length - 1;
        if (size > o.maxBytes) {
          stop.abort();
          throw new GitEditError('TOO_LARGE', 'This repository is too large to open in the browser.', {
            retryable: false,
            details: { reason: 'pack-too-large', maxBytes: o.maxBytes },
          });
        }
        parts.push(p.data.slice(1));
        o.onBytes?.(size);
      } else if (band === 3) {
        throw new GitEditError('GIT_FAILED', `The git server stopped: ${dec.decode(p.data.subarray(1)).trim()}`);
      }
      // band 2: progress text, not asked for
    }
    if (!inPack) throw new GitEditError('GIT_FAILED', 'The git server sent no pack.');
    const pack = concat(parts);
    if (pack.length < 32 || dec.decode(pack.subarray(0, 4)) !== 'PACK') throw new GitEditError('PARSE_ERROR', 'The git server sent a damaged pack.');
    return pack;
  } catch (e) {
    if (o.signal?.aborted) throw new GitEditError('CANCELLED', 'The download was stopped.', { cause: e });
    throw e;
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
  }
}
