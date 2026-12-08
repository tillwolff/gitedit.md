import { lookup } from 'node:dns/promises';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { addressLiteral, isLocalhostName, isPublicAddress } from './link-address';

/**
 * "Download into repo" for an image a page shows by web address (F15, FR-ASSET-01, FR-AI-13): the host fetches the
 * image once, for the renderer to store as an asset of the page (`workspace.plan({ kind: 'insertAsset' })`).
 *
 * - Only `http(s)` addresses without user info, on public internet addresses: like the external link check
 *   (`link-address.ts`), a page cannot make the host fetch from this computer, the local network or the cloud metadata
 *   service, directly or through a redirect. Every hop is checked before it is requested (at most
 *   {@link MAX_IMAGE_REDIRECTS} redirects).
 * - No cookies or credentials are sent, nothing is cached. Electron's `net` (Chromium's network stack: the system
 *   proxy and certificate store) in the app; Node's `fetch` in tests.
 * - The answer must be an image (its bytes, not its `Content-Type`, decide: PNG, JPEG, GIF, WebP, AVIF, SVG, BMP or
 *   ICO) of at most {@link MAX_IMAGE_BYTES}. The whole download may take {@link IMAGE_DOWNLOAD_TIMEOUT_MS}; the
 *   caller's signal cancels it earlier.
 */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_IMAGE_REDIRECTS = 10;
export const IMAGE_DOWNLOAD_TIMEOUT_MS = 60_000;

export interface DownloadedImage {
  readonly bytes: Uint8Array;
  /** From the bytes: `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/svg+xml`, `image/bmp`, `image/x-icon`. */
  readonly mime: string;
  /** A file name for the asset, from the address (`logo.png`; `image.png` when the address has none). */
  readonly fileName: string;
  /** The address the image came from in the end (after redirects). */
  readonly url: string;
}

/** One GET that never follows redirects. */
export interface ImageTransport {
  /**
   * Resolves with the status and the raw `Location` header, and for a `2xx` answer the body (rejects `INVALID_ARGUMENT`
   * beyond `maxBytes`). Rejects `NETWORK` when there is no answer, `CANCELLED` when `signal` aborts.
   */
  get(
    url: string,
    o: { readonly signal: AbortSignal; readonly maxBytes: number; readonly headers: Readonly<Record<string, string>> },
  ): Promise<{ readonly status: number; readonly location: string | null; readonly body: Uint8Array | null }>;
  /** Every address `hostname` resolves to, with the resolver `get` connects with. Absent: Node's `dns.lookup`. */
  resolve?(hostname: string, signal: AbortSignal): Promise<readonly string[]>;
  /** `false` when the machine is certainly offline. */
  isOnline?(): boolean;
}

export interface ImageDownloaderOptions {
  readonly transport: ImageTransport;
  /** e2e only: origins on this computer the download may reach (the tests' local server). */
  readonly allowPrivateOrigins?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

const HEADERS: Readonly<Record<string, string>> = {
  accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
  'user-agent': 'GitEdit.md',
};

/** Image types by their first bytes; `null` for anything else. */
export function sniffImage(bytes: Uint8Array): { readonly mime: string; readonly ext: string } | null {
  const at = (i: number) => bytes[i] ?? -1;
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => at(i) === b)) return { mime: 'image/png', ext: 'png' };
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return { mime: 'image/gif', ext: 'gif' };
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
    const size = Math.min(((at(0) << 24) | (at(1) << 16) | (at(2) << 8) | at(3)) >>> 0, bytes.length, 256);
    for (let i = 8; i + 4 <= size; i += 4) {
      if (i === 12) continue; // the minor version
      const brand = ascii(i, i + 4);
      if (brand === 'avif' || brand === 'avis') return { mime: 'image/avif', ext: 'avif' };
    }
  }
  if (bytes.length >= 14 && ascii(0, 2) === 'BM') return { mime: 'image/bmp', ext: 'bmp' };
  if (bytes.length >= 6 && at(0) === 0 && at(1) === 0 && at(2) === 1 && at(3) === 0 && (at(4) | (at(5) << 8)) > 0) return { mime: 'image/x-icon', ext: 'ico' };
  if (isSvg(bytes)) return { mime: 'image/svg+xml', ext: 'svg' };
  return null;
}

/** An SVG document: text whose first element is `<svg` (after an XML declaration, comments and a doctype). */
function isSvg(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 4096);
  if (head.includes(0)) return false;
  let text = new TextDecoder('utf-8', { fatal: false }).decode(head).replace(/^﻿/, '');
  // Skip what may come before the root element.
  for (;;) {
    const before = text;
    text = text.replace(/^\s+/, '');
    text = text.replace(/^<\?xml[\s\S]*?\?>/, '');
    text = text.replace(/^<!--[\s\S]*?-->/, '');
    text = text.replace(/^<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/i, '');
    if (text === before) break;
  }
  return /^<svg[\s>/]/.test(text);
}

/**
 * The asset's file name from the image's address: the last path segment, decoded, without characters no file system
 * takes and without its extension, plus the extension of the type the bytes have (`badge.svg?style=flat` → `badge.svg`,
 * `photo` → `photo.jpg`, `render.php?id=1` → `render.png`,
 * `flow.drawio.svg` → `flow.svg`). `image` when the address has no usable name.
 */
export function imageFileName(url: string, ext: string): string {
  let segment = '';
  try {
    const path = new URL(url).pathname;
    segment = path.slice(path.lastIndexOf('/') + 1);
    try {
      segment = decodeURIComponent(segment);
    } catch {
      // keep it encoded
    }
  } catch {
    segment = '';
  }
  const stem = segment
    // oxlint-disable-next-line no-control-regex -- control characters are what is removed
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    // `flow.drawio.svg` → `flow.svg`: a `.drawio.svg` file is one the app opens as a diagram, which a downloaded image is not.
    .replace(/\.drawio$/i, '')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 80)
    .replace(/[\s.]+$/, '');
  return `${stem || 'image'}.${ext}`;
}

function httpUrl(value: string): URL | null {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

async function lookupAddresses(hostname: string): Promise<readonly string[]> {
  return (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);
}

/** `p`, or a rejection as soon as `signal` aborts (for calls that do not listen to it). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((res, rej) => {
    const onAbort = () => rej(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        res(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        rej(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

const cancelled = (cause?: unknown) => new GitEditError('CANCELLED', 'The download was cancelled.', cause === undefined ? {} : { cause });

export function createImageDownloader(o: ImageDownloaderOptions): (url: string, signal?: AbortSignal) => Promise<DownloadedImage> {
  const timeoutMs = o.timeoutMs ?? IMAGE_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = o.maxBytes ?? MAX_IMAGE_BYTES;
  const allowPrivate = new Set(o.allowPrivateOrigins ?? []);
  const resolve = o.transport.resolve ? o.transport.resolve.bind(o.transport) : (hostname: string) => lookupAddresses(hostname);

  /** Throws `PERMISSION_DENIED` for an address of this computer or the private network. */
  const assertPublic = async (u: URL, signal: AbortSignal): Promise<void> => {
    if (allowPrivate.has(u.origin)) return;
    const refuse = () => {
      throw new GitEditError('PERMISSION_DENIED', `GitEdit.md downloads images from public websites only, not from ${u.host}.`, {
        details: { host: u.host },
      });
    };
    const literal = addressLiteral(u.hostname);
    if (literal !== null) {
      if (!isPublicAddress(literal)) refuse();
      return;
    }
    if (isLocalhostName(u.hostname) || u.hostname.replace(/\.+$/, '') === '') refuse();
    let addresses: readonly string[];
    try {
      addresses = await untilAborted(resolve(u.hostname, signal), signal);
    } catch (err) {
      if (signal.aborted) throw cancelled(err);
      // Not resolvable here: refused, since the address could not be checked (a name that answers only later must not
      // reach a private address that way). Chromium's own resolver answers, so the request would most likely fail too.
      throw new GitEditError('NETWORK', `${u.host} could not be found.`, { details: { host: u.host }, cause: err });
    }
    if (!addresses.every(isPublicAddress)) refuse();
  };

  return async (url, outer) => {
    let target = httpUrl(url);
    if (!target) throw new GitEditError('INVALID_ARGUMENT', 'Only images on http or https addresses can be downloaded.');
    if (target.username || target.password) throw new GitEditError('INVALID_ARGUMENT', 'Addresses with a user name or password are not downloaded.');
    if (outer?.aborted) throw cancelled();
    if (o.transport.isOnline?.() === false)
      throw new GitEditError('NETWORK', 'This computer is offline, so the image cannot be downloaded.', { retryable: true });
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    try {
      for (let hop = 0; ; hop++) {
        await assertPublic(target, signal);
        const res = await o.transport.get(target.href, { signal, maxBytes, headers: HEADERS });
        if (res.status >= 300 && res.status < 400 && res.location !== null) {
          if (hop >= MAX_IMAGE_REDIRECTS) throw new GitEditError('NETWORK', `${target.host} redirects too often.`, { details: { host: target.host } });
          let next: URL | null = null;
          try {
            next = httpUrl(new URL(res.location, target).href);
          } catch {
            next = null;
          }
          if (!next) throw new GitEditError('NETWORK', `${target.host} redirects to an address that is not a website.`, { details: { host: target.host } });
          target = next;
          continue;
        }
        if (res.status < 200 || res.status >= 300 || res.body === null)
          throw new GitEditError('NETWORK', `${target.host} answered with status ${res.status}.`, {
            retryable: res.status >= 500,
            details: { status: res.status },
          });
        const type = sniffImage(res.body);
        if (!type)
          throw new GitEditError('INVALID_ARGUMENT', 'The address does not lead to an image (PNG, JPEG, GIF, WebP, AVIF, SVG, BMP or ICO).', {
            details: { url: target.href },
          });
        return { bytes: res.body, mime: type.mime, fileName: imageFileName(url, type.ext), url: target.href };
      }
    } catch (err) {
      if (outer?.aborted) throw cancelled(err);
      if (timeout.aborted) throw new GitEditError('TIMEOUT', 'The image did not download within a minute.', { cause: err });
      if (isGitEditError(err)) throw err;
      throw new GitEditError('NETWORK', 'The image could not be downloaded.', { cause: err });
    }
  };
}

/** Reads a body stream into one array; rejects `INVALID_ARGUMENT` past `maxBytes`. */
export async function readLimited(chunks: AsyncIterable<Uint8Array>, maxBytes: number, onTooLarge: () => void = () => {}): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      onTooLarge();
      throw tooLarge(maxBytes);
    }
    parts.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function tooLarge(maxBytes: number): GitEditError {
  return new GitEditError('INVALID_ARGUMENT', `The image is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`, { details: { maxBytes } });
}

/** The image transport over a WHATWG `fetch` with `redirect: 'manual'` (Node's fetch: tests and the fallback). */
export function createFetchImageTransport(fetchImpl: (url: string, init: RequestInit) => Promise<Response>): ImageTransport {
  return {
    async get(url, o) {
      if (o.signal.aborted) throw cancelled();
      let res: Response;
      try {
        res = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', headers: { ...o.headers }, signal: o.signal });
      } catch (err) {
        if (o.signal.aborted) throw cancelled(err);
        throw new GitEditError('NETWORK', 'The website could not be reached.', { cause: err });
      }
      const location = res.headers.get('location');
      if (res.status < 200 || res.status >= 300 || !res.body) {
        await res.body?.cancel().catch(() => {});
        return { status: res.status, location, body: null };
      }
      const declared = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > o.maxBytes) {
        await res.body.cancel().catch(() => {});
        throw tooLarge(o.maxBytes);
      }
      const body = res.body;
      try {
        return {
          status: res.status,
          location,
          body: await readLimited(body as unknown as AsyncIterable<Uint8Array>, o.maxBytes, () => void body.cancel().catch(() => {})),
        };
      } catch (err) {
        if (o.signal.aborted) throw cancelled(err);
        if (isGitEditError(err)) throw err;
        throw new GitEditError('NETWORK', 'The download broke off.', { cause: err });
      }
    },
  };
}

/** Electron's `net` as the image transport needs it (structural, so this module stays testable in Node). */
export interface ImageNetLike {
  request(o: {
    readonly url: string;
    readonly method: string;
    readonly redirect: 'manual';
    readonly credentials: 'omit';
    readonly cache: 'no-store';
    readonly headers: Record<string, string>;
  }): {
    on(event: 'redirect', listener: (statusCode: number, method: string, redirectUrl: string) => void): unknown;
    on(event: 'response', listener: (response: ImageNetResponseLike) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    abort(): void;
    end(): void;
  };
  isOnline?(): boolean;
  resolveHost?(host: string): Promise<{ readonly endpoints: readonly { readonly address: string }[] }>;
}

export interface ImageNetResponseLike {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[]>;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'end' | 'aborted', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/**
 * The image transport over Electron's `net.request` (the host utilityProcess): `redirect: 'manual'` reports each
 * redirect (`redirect` event), which is aborted there so the downloader can check the next address first.
 */
export function createNetImageTransport(net: ImageNetLike): ImageTransport {
  return {
    get(url, o) {
      return new Promise((resolvePromise, reject) => {
        if (o.signal.aborted) {
          reject(cancelled());
          return;
        }
        let settled = false;
        const req = net.request({ url, method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', headers: { ...o.headers } });
        const finish = (fn: () => void, abort: boolean) => {
          if (settled) return;
          settled = true;
          o.signal.removeEventListener('abort', onAbort);
          if (abort) {
            try {
              req.abort();
            } catch {
              // already finished
            }
          }
          fn();
        };
        const onAbort = () => finish(() => reject(cancelled()), true);
        o.signal.addEventListener('abort', onAbort, { once: true });
        req.on('redirect', (statusCode, _method, redirectUrl) => finish(() => resolvePromise({ status: statusCode, location: redirectUrl, body: null }), true));
        req.on('response', (res) => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.on('error', () => {});
            res.on('data', () => {});
            finish(() => resolvePromise({ status: res.statusCode, location: headerValue(res.headers['location']), body: null }), true);
            return;
          }
          const declared = Number(headerValue(res.headers['content-length']) ?? '');
          if (Number.isFinite(declared) && declared > o.maxBytes) {
            finish(() => reject(tooLarge(o.maxBytes)), true);
            return;
          }
          const parts: Uint8Array[] = [];
          let size = 0;
          res.on('data', (chunk) => {
            if (settled) return;
            size += chunk.byteLength;
            if (size > o.maxBytes) finish(() => reject(tooLarge(o.maxBytes)), true);
            else parts.push(new Uint8Array(chunk));
          });
          res.on('end', () => {
            const body = new Uint8Array(size);
            let at = 0;
            for (const p of parts) {
              body.set(p, at);
              at += p.byteLength;
            }
            finish(() => resolvePromise({ status: res.statusCode, location: null, body }), false);
          });
          res.on('aborted', () => finish(() => reject(new GitEditError('NETWORK', 'The download broke off.')), false));
          res.on('error', (err) => finish(() => reject(new GitEditError('NETWORK', 'The download broke off.', { cause: err })), false));
        });
        req.on('error', (err) => finish(() => reject(new GitEditError('NETWORK', 'The website could not be reached.', { cause: err })), false));
        try {
          req.end();
        } catch (err) {
          finish(() => reject(new GitEditError('NETWORK', 'The website could not be reached.', { cause: err })), false);
        }
      });
    },
    ...(net.isOnline ? { isOnline: () => net.isOnline!() } : {}),
    ...(net.resolveHost
      ? {
          async resolve(hostname: string, signal: AbortSignal) {
            if (signal.aborted) throw cancelled();
            const answer = await net.resolveHost!(hostname);
            return answer.endpoints.map((e) => e.address);
          },
        }
      : {}),
  };
}

function headerValue(v: string | string[] | undefined): string | null {
  if (v === undefined) return null;
  return Array.isArray(v) ? (v[0] ?? null) : v;
}
