import { describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import {
  createFetchImageTransport,
  createImageDownloader,
  createNetImageTransport,
  imageFileName,
  sniffImage,
  type ImageNetLike,
  type ImageTransport,
} from '../src/host/image-download';
import { validateHostCall } from '../src/host/validate';

/**
 * "Download into repo" (F15, FR-ASSET-01): the host fetches an image a page shows by web address, from public
 * websites only (like the external link check), and checks that the bytes are an image.
 */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const enc = (s: string) => new TextEncoder().encode(s);

type Answer = { status: number; location?: string; body?: Uint8Array };

/** A transport answering from a table by URL, recording requests; names resolve from `dns` (default: a public address). */
function fakeTransport(answers: Record<string, Answer>, dns: Record<string, string[]> = {}, o: { online?: boolean } = {}) {
  const requested: string[] = [];
  const resolved: string[] = [];
  const transport: ImageTransport = {
    async get(url) {
      requested.push(url);
      const a = answers[url];
      if (!a) throw new GitEditError('NETWORK', 'The website could not be reached.');
      return { status: a.status, location: a.location ?? null, body: a.status >= 200 && a.status < 300 ? (a.body ?? null) : null };
    },
    async resolve(hostname) {
      resolved.push(hostname);
      return dns[hostname] ?? ['93.184.215.14'];
    },
    ...(o.online === false ? { isOnline: () => false } : {}),
  };
  return { transport, requested, resolved };
}

describe('sniffImage', () => {
  it('knows images by their bytes, not their name or Content-Type', () => {
    const riff = (kind: string) => enc(`RIFF\0\0\0\0${kind}VP8 `);
    expect(sniffImage(PNG)?.mime).toBe('image/png');
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]))).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
    expect(sniffImage(enc('GIF89a\x01\0\x01\0'))?.ext).toBe('gif');
    expect(sniffImage(riff('WEBP'))?.ext).toBe('webp');
    expect(sniffImage(riff('WAVE'))).toBeNull();
    expect(sniffImage(new Uint8Array([0, 0, 0, 0x1c, ...enc('ftypavif'), 0, 0, 0, 0, ...enc('avifmif1miaf')]))?.ext).toBe('avif');
    expect(sniffImage(new Uint8Array([0, 0, 0, 0x18, ...enc('ftypmif1'), 0, 0, 0, 0, ...enc('mif1avis')]))?.ext).toBe('avif');
    expect(sniffImage(new Uint8Array([0, 0, 0, 0x18, ...enc('ftypisom'), 0, 0, 0, 0, ...enc('isommp41')]))).toBeNull();
    expect(sniffImage(enc('BM\x3a\0\0\0\0\0\0\0\x36\0\0\0'))?.ext).toBe('bmp');
    expect(sniffImage(new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]))?.ext).toBe('ico');
    expect(sniffImage(enc('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toEqual({ mime: 'image/svg+xml', ext: 'svg' });
    expect(sniffImage(enc('﻿<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<svg>'))).not.toBeNull();
    for (const notImage of ['<!doctype html><html><svg></svg></html>', '<html>', '{"svg": true}', '', 'PK\x03\x04'])
      expect(sniffImage(enc(notImage))).toBeNull();
    expect(sniffImage(new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0x20, 0]))).toBeNull();
  });
});

describe('imageFileName', () => {
  it('takes the last path segment, without characters file systems refuse, with the type the bytes have', () => {
    expect(imageFileName('https://cdn.example/brand/logo.png', 'png')).toBe('logo.png');
    expect(imageFileName('https://img.shields.io/badge/build-passing-green.svg?style=flat', 'svg')).toBe('build-passing-green.svg');
    expect(imageFileName('https://cdn.example/photo', 'jpg')).toBe('photo.jpg');
    expect(imageFileName('https://cdn.example/render.php?id=1', 'png')).toBe('render.png');
    expect(imageFileName('https://cdn.example/flow.drawio.svg', 'svg')).toBe('flow.svg');
    expect(imageFileName('https://cdn.example/flow.drawio', 'png')).toBe('flow.png');
    expect(imageFileName('https://cdn.example/Gr%C3%BC%C3%9Fe%20und%3F.jpeg', 'jpg')).toBe('Grüße und.jpg');
    expect(imageFileName('https://cdn.example/', 'gif')).toBe('image.gif');
    expect(imageFileName('https://cdn.example/..', 'gif')).toBe('image.gif');
    expect(imageFileName('https://cdn.example/a%2F..%2F..%5Cb%3Ac.png', 'png')).toBe('a....bc.png');
    expect(imageFileName(`https://cdn.example/${'x'.repeat(200)}.png`, 'png')).toBe(`${'x'.repeat(80)}.png`);
  });
});

describe('createImageDownloader', () => {
  it('downloads an image, following redirects, and names it after the address the page has', async () => {
    const f = fakeTransport({
      'https://github.com/o/r/raw/main/logo.png': { status: 302, location: 'https://raw.githubusercontent.com/o/r/main/logo.png' },
      'https://raw.githubusercontent.com/o/r/main/logo.png': { status: 301, location: '/o/r/main/logo-v2.png?x=1' },
      'https://raw.githubusercontent.com/o/r/main/logo-v2.png?x=1': { status: 200, body: PNG },
    });
    const download = createImageDownloader({ transport: f.transport });
    const image = await download('https://github.com/o/r/raw/main/logo.png');
    expect(image).toEqual({ bytes: PNG, mime: 'image/png', fileName: 'logo.png', url: 'https://raw.githubusercontent.com/o/r/main/logo-v2.png?x=1' });
    expect(f.resolved).toEqual(['github.com', 'raw.githubusercontent.com', 'raw.githubusercontent.com']);
  });

  it('never reaches this computer or the private network, directly or through a redirect', async () => {
    const f = fakeTransport(
      {
        'https://cdn.example/a.png': { status: 302, location: 'http://169.254.169.254/latest/meta-data/x.png' },
        'https://cdn.example/b.png': { status: 302, location: 'https://intranet.example/b.png' },
      },
      { 'intranet.example': ['10.0.0.5'], 'mixed.example': ['93.184.215.14', '192.168.1.2'] },
    );
    const download = createImageDownloader({ transport: f.transport });
    for (const url of [
      'http://127.0.0.1/a.png',
      'http://192.168.1.1/cgi-bin/x.png',
      'http://[::1]:8080/a.png',
      'http://[::ffff:7f00:1]/a.png',
      'http://localhost:3000/a.png',
      'http://app.localhost./a.png',
      'https://mixed.example/a.png',
      'https://cdn.example/a.png',
      'https://cdn.example/b.png',
    ])
      await expect(download(url)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(f.requested).toEqual(['https://cdn.example/a.png', 'https://cdn.example/b.png']);
    // The e2e tests' own server may be reached when main allows it.
    const local = fakeTransport({ 'http://127.0.0.1:4100/a.png': { status: 200, body: PNG } });
    const allowed = createImageDownloader({ transport: local.transport, allowPrivateOrigins: ['http://127.0.0.1:4100'] });
    expect((await allowed('http://127.0.0.1:4100/a.png')).fileName).toBe('a.png');
    await expect(allowed('http://127.0.0.1:4101/a.png')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // A name that cannot be resolved here is not requested: its address could not be checked.
    const unknown = fakeTransport({ 'https://unknown.example/a.png': { status: 200, body: PNG } });
    const noDns = createImageDownloader({
      transport: { ...unknown.transport, resolve: async () => Promise.reject(new Error('ENOTFOUND')) },
    });
    await expect(noDns('https://unknown.example/a.png')).rejects.toMatchObject({ code: 'NETWORK', message: 'unknown.example could not be found.' });
    expect(unknown.requested).toEqual([]);
  });

  it('refuses what is not an image, an HTTP error, odd redirects and addresses it cannot use', async () => {
    const hops: Record<string, Answer> = {};
    for (let i = 0; i < 12; i++) hops[`https://loop.example/${i}`] = { status: 302, location: `/${i + 1}` };
    const f = fakeTransport({
      'https://cdn.example/page.png': { status: 200, body: enc('<!doctype html><title>Login</title>') },
      'https://cdn.example/missing.png': { status: 404 },
      'https://cdn.example/busy.png': { status: 503 },
      'https://cdn.example/ftp.png': { status: 302, location: 'ftp://cdn.example/a.png' },
      ...hops,
    });
    const download = createImageDownloader({ transport: f.transport });
    await expect(download('https://cdn.example/page.png')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringMatching(/does not lead to an image/),
    });
    await expect(download('https://cdn.example/missing.png')).rejects.toMatchObject({
      code: 'NETWORK',
      message: 'cdn.example answered with status 404.',
      retryable: false,
    });
    await expect(download('https://cdn.example/busy.png')).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    await expect(download('https://cdn.example/ftp.png')).rejects.toMatchObject({ code: 'NETWORK', message: expect.stringMatching(/not a website/) });
    await expect(download('https://loop.example/0')).rejects.toMatchObject({ code: 'NETWORK', message: 'loop.example redirects too often.' });
    expect(f.requested.filter((u) => u.startsWith('https://loop.example/'))).toHaveLength(11);
    for (const bad of ['ftp://cdn.example/a.png', 'data:image/png;base64,AA', 'not a url', 'https://user:pw@cdn.example/a.png'])
      await expect(download(bad)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const offline = createImageDownloader({ transport: fakeTransport({}, {}, { online: false }).transport });
    await expect(offline('https://cdn.example/a.png')).rejects.toMatchObject({ code: 'NETWORK', message: expect.stringMatching(/offline/) });
  });

  it('can be cancelled, and gives up after its time', async () => {
    const hanging: ImageTransport = {
      get: (_url, o) => new Promise((_res, rej) => o.signal.addEventListener('abort', () => rej(new GitEditError('CANCELLED', 'The download was cancelled.')))),
      resolve: async () => ['93.184.215.14'],
    };
    const ac = new AbortController();
    const running = createImageDownloader({ transport: hanging })('https://cdn.example/a.png', ac.signal);
    ac.abort();
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(createImageDownloader({ transport: hanging, timeoutMs: 20 })('https://cdn.example/a.png')).rejects.toMatchObject({ code: 'TIMEOUT' });
    // A resolver that never answers is bounded by the same time.
    const slowDns: ImageTransport = { ...hanging, resolve: () => new Promise(() => {}) };
    await expect(createImageDownloader({ transport: slowDns, timeoutMs: 20 })('https://cdn.example/a.png')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('image transports', () => {
  it('over fetch: no redirects followed, no credentials, at most maxBytes', async () => {
    const inits: RequestInit[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      inits.push(init);
      if (url.endsWith('/moved')) return new Response(null, { status: 301, headers: { location: '/there.png' } });
      if (url.endsWith('/big-declared')) return new Response(PNG, { headers: { 'content-length': '999999' } });
      if (url.endsWith('/big')) return new Response(new Uint8Array(64));
      return new Response(PNG);
    };
    const t = createFetchImageTransport(fetchImpl);
    const o = { signal: new AbortController().signal, maxBytes: 32, headers: { accept: 'image/*' } };
    expect(await t.get('https://cdn.example/moved', o)).toEqual({ status: 301, location: '/there.png', body: null });
    expect(await t.get('https://cdn.example/a.png', o)).toEqual({ status: 200, location: null, body: PNG });
    await expect(t.get('https://cdn.example/big', o)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/larger than/) });
    await expect(t.get('https://cdn.example/big-declared', o)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(inits[0]).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', headers: { accept: 'image/*' } });
  });

  it("over Electron's net: a redirect is reported and aborted, the body read up to maxBytes", async () => {
    const aborted: string[] = [];
    const net: ImageNetLike = {
      request(o) {
        const handlers: Record<string, (...a: never[]) => void> = {};
        const req = {
          on: (event: string, fn: (...a: never[]) => void) => ((handlers[event] = fn), req),
          abort: () => void aborted.push(o.url),
          end: () => {
            queueMicrotask(() => {
              if (o.url.endsWith('/moved'))
                return (handlers['redirect'] as (s: number, m: string, u: string) => void)(302, 'GET', 'https://cdn.example/there.png');
              const resHandlers: Record<string, (...a: never[]) => void> = {};
              const res = { statusCode: 200, headers: {}, on: (ev: string, fn: (...a: never[]) => void) => ((resHandlers[ev] = fn), res) };
              (handlers['response'] as (r: typeof res) => void)(res);
              const data = resHandlers['data'] as (c: Uint8Array) => void;
              data(PNG.subarray(0, 8));
              data(o.url.endsWith('/big') ? new Uint8Array(64) : PNG.subarray(8));
              (resHandlers['end'] as () => void)();
            });
          },
        };
        return req as unknown as ReturnType<ImageNetLike['request']>;
      },
    };
    const t = createNetImageTransport(net);
    const o = { signal: new AbortController().signal, maxBytes: 32, headers: {} };
    expect(await t.get('https://cdn.example/moved', o)).toEqual({ status: 302, location: 'https://cdn.example/there.png', body: null });
    expect(aborted).toEqual(['https://cdn.example/moved']);
    expect(await t.get('https://cdn.example/a.png', o)).toEqual({ status: 200, location: null, body: PNG });
    await expect(t.get('https://cdn.example/big', o)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(aborted).toEqual(['https://cdn.example/moved', 'https://cdn.example/big']);
  });
});

describe('HostApi.downloadImage arguments', () => {
  it('takes an http(s) URL without user info, at most 8192 characters', () => {
    expect(() => validateHostCall('downloadImage', ['https://cdn.example/a.png'])).not.toThrow();
    expect(() => validateHostCall('downloadImage', ['http://cdn.example/a.png', new AbortController().signal])).not.toThrow();
    for (const bad of ['javascript:alert(1)', 'https://u:p@cdn.example/a.png', `https://cdn.example/${'a'.repeat(8200)}`, 'https://cdn.example/a b.png', 42])
      expect(() => validateHostCall('downloadImage', [bad])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});
