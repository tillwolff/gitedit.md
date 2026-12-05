import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { HostEvents } from '@gitedit/platform-electron';
import { DICTIONARY_CATALOGUE } from '@gitedit/spell/catalogue';
import { ensureDictionaries, FETCH_COMMAND, readDictionary } from '@gitedit/spell/dictionaries';
import { classifyFetchError, createChecksHost, createFetchTransport, LINK_CACHE_KEY, LinkRequestError, type LinkTransport } from '../src/host/checks-host';
import type { HostCore, HostCoreOptions } from '../src/host/host-api';
import { classifyNetError, createNetTransport, type NetLike, type NetRequestLike } from '../src/host/net-transport';
import { MAX_LINK_URLS, validateHostCall } from '../src/host/validate';
import { connect, makeCore, tempDir, type Client } from './helpers';

/**
 * The host side of Checks (D-33): pinned dictionary downloads (FR-CHECK-13) and the opt-in external link check
 * (FR-CHECK-11, FR-LINK-04), through the real host core and RPC (validation, tasks, progress events). Downloads are
 * served from packages/spell/vendor by an injected fetch, links by a local node:http server: no external network.
 */

const de = DICTIONARY_CATALOGUE.find((d) => d.lang === 'de-DE')!;
const en = DICTIONARY_CATALOGUE.find((d) => d.lang === 'en-US')!;
let vendor: { aff: Uint8Array; dic: Uint8Array };

beforeAll(async () => {
  try {
    await ensureDictionaries({ langs: ['de-DE'], log: () => {} });
  } catch (err) {
    throw new Error(`The de-DE dictionary is missing and could not be downloaded. Run "${FETCH_COMMAND}" with network access.\n${String(err)}`, { cause: err });
  }
  vendor = await readDictionary('de-DE');
}, 120_000);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

async function hostWith(o: Partial<HostCoreOptions> = {}): Promise<{ core: HostCore; ui: Client; dir: string }> {
  const t = await tempDir('gck-');
  const core = makeCore(t.dir, { askpass: false, ...o });
  const ui = connect(core, { purpose: 'host:checks-worker', windowId: 1 });
  await core.ready;
  cleanups.push(async () => {
    ui.close();
    await core.dispose();
    await t.cleanup();
  });
  return { core, ui, dir: t.dir };
}

/** A fetch serving the vendored files at their pinned catalogue URLs (optionally tampered with). */
function vendorFetch(o: { tamper?: 'checksum' | 'size' | 404 | 'offline'; calls?: string[]; gate?: Promise<void> } = {}) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    o.calls?.push(url);
    if (init.credentials !== 'omit') throw new Error('downloads must not send credentials');
    if (o.gate) {
      const signal = init.signal;
      await new Promise<void>((resolve, reject) => {
        void o.gate!.then(resolve);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (o.tamper === 'offline') throw new TypeError('fetch failed');
    if (o.tamper === 404) return new Response('not here', { status: 404 });
    const file = url === de.aff.url ? vendor.aff : url === de.dic.url ? vendor.dic : null;
    if (!file) return new Response('unknown', { status: 404 });
    let body = file.slice();
    if (o.tamper === 'checksum' && url === de.dic.url) body[100] = body[100]! ^ 1;
    if (o.tamper === 'size' && url === de.dic.url) body = body.slice(0, body.length - 1);
    // Several chunks, as a network response would arrive.
    const chunks = [body.slice(0, 1000), body.slice(1000)];
    return new Response(
      new ReadableStream({
        pull(c) {
          const next = chunks.shift();
          if (next) c.enqueue(next);
          else c.close();
        },
      }),
      { status: 200 },
    );
  };
}

function progressOf(ui: Client, taskId: string): HostEvents['task-progress'][] {
  const out: HostEvents['task-progress'][] = [];
  ui.on('task-progress', (p) => p.taskId === taskId && void out.push(p));
  return out;
}

describe('host call validation (NFR-07)', () => {
  it('accepts catalogue languages only, exactly as listed', () => {
    expect(() => validateHostCall('dictionaryList', [])).not.toThrow();
    expect(() => validateHostCall('dictionaryInstall', ['de-DE', 't1'])).not.toThrow();
    expect(() => validateHostCall('dictionaryRead', ['en-GB'])).not.toThrow();
    for (const bad of ['de', 'de-de', 'xx', '../de-DE', 'de-DE/../../x', '', 42, null]) {
      expect(() => validateHostCall('dictionaryInstall', [bad, 't1'])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
      expect(() => validateHostCall('dictionaryRead', [bad])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
      expect(() => validateHostCall('dictionaryRemove', [bad])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => validateHostCall('dictionaryList', ['extra'])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => validateHostCall('dictionaryInstall', ['de-DE', ''])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  const opts = { ignoreDomains: ['example.com'], timeoutSeconds: 10, cacheHours: 24 };
  it('accepts up to 2000 http(s) URLs of up to 2048 characters', () => {
    expect(() => validateHostCall('checkExternalLinks', [['https://a.test/x', 'http://b.test:8080/y?z=1'], opts, 't1'])).not.toThrow();
    expect(() => validateHostCall('checkExternalLinks', [Array.from({ length: MAX_LINK_URLS }, (_, i) => `https://a.test/${i}`), opts, 't1'])).not.toThrow();
    expect(() => validateHostCall('checkExternalLinks', [[`https://a.test/${'x'.repeat(2048 - 'https://a.test/'.length)}`], opts, 't1'])).not.toThrow();
    expect(() => validateHostCall('checkExternalLinks', [[], { ignoreDomains: [], timeoutSeconds: 1, cacheHours: 0 }, 't1'])).not.toThrow();
  });

  it.each([
    ['too many URLs', [Array.from({ length: MAX_LINK_URLS + 1 }, (_, i) => `https://a.test/${i}`), opts, 't1']],
    ['a too long URL', [[`https://a.test/${'x'.repeat(2048)}`], opts, 't1']],
    ['a file URL', [['file:///C:/Windows/win.ini'], opts, 't1']],
    ['a javascript URL', [['javascript:alert(1)'], opts, 't1']],
    ['an ftp URL', [['ftp://a.test/x'], opts, 't1']],
    ['credentials in a URL', [['https://user:secret@a.test/'], opts, 't1']],
    ['whitespace in a URL', [['https://a.test/a b'], opts, 't1']],
    ['a control character in a URL', [['https://a.test/\u0001'], opts, 't1']],
    ['not a URL', [['a.test/x'], opts, 't1']],
    ['a timeout of 0', [['https://a.test/'], { ...opts, timeoutSeconds: 0 }, 't1']],
    ['a timeout above 120 s', [['https://a.test/'], { ...opts, timeoutSeconds: 121 }, 't1']],
    ['a negative cache time', [['https://a.test/'], { ...opts, cacheHours: -1 }, 't1']],
    ['missing options', [['https://a.test/'], { ignoreDomains: [] }, 't1']],
    ['an unknown option', [['https://a.test/'], { ...opts, followAll: true }, 't1']],
    ['a domain with a path', [['https://a.test/'], { ...opts, ignoreDomains: ['a.test/x'] }, 't1']],
    ['no task id', [['https://a.test/'], opts]],
  ])('rejects %s', (_name, args) => {
    expect(() => validateHostCall('checkExternalLinks', args)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});

describe('dictionaries (FR-CHECK-13)', () => {
  it('lists the catalogue: English (US) built in, the rest not installed', async () => {
    const { ui } = await hostWith({ fetch: vendorFetch() });
    const list = await ui.remote.dictionaryList();
    expect(list.map((d) => d.lang)).toEqual(DICTIONARY_CATALOGUE.map((d) => d.lang));
    expect(list.find((d) => d.lang === 'en-US')).toEqual({ lang: 'en-US', installed: true, bundled: true, bytes: en.aff.bytes + en.dic.bytes });
    expect(list.find((d) => d.lang === 'de-DE')).toEqual({ lang: 'de-DE', installed: false, bundled: false, bytes: de.aff.bytes + de.dic.bytes });
    await expect(ui.remote.dictionaryRead('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // The built-in language is read from the app bundle, never from the host.
    await expect(ui.remote.dictionaryRead('en-US')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('downloads from the pinned URLs, verifies, reports progress, installs atomically and reads back verified bytes', async () => {
    const calls: string[] = [];
    const { ui, dir } = await hostWith({ fetch: vendorFetch({ calls }) });
    const progress = progressOf(ui, 'dl-1');
    await ui.remote.dictionaryInstall('de-DE', 'dl-1');
    expect(calls).toEqual([de.aff.url, de.dic.url]);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress.every((p) => p.phase === 'download' && p.total === de.aff.bytes + de.dic.bytes)).toBe(true);
    expect(progress.at(-1)).toMatchObject({ completed: de.aff.bytes + de.dic.bytes, fraction: 1 });
    expect((await ui.remote.dictionaryList()).find((d) => d.lang === 'de-DE')?.installed).toBe(true);
    const meta = JSON.parse(await readFile(join(dir, 'dictionaries', 'de-DE', 'meta.json'), 'utf8')) as Record<string, unknown>;
    expect(meta).toMatchObject({ lang: 'de-DE', package: de.package, version: de.version, dic: { bytes: de.dic.bytes, sha256: de.dic.sha256 } });

    const read = await ui.remote.dictionaryRead('de-DE');
    expect(Buffer.from(read.aff).equals(Buffer.from(vendor.aff))).toBe(true);
    expect(Buffer.from(read.dic).equals(Buffer.from(vendor.dic))).toBe(true);

    // Installed already: nothing is downloaded again; the built-in language is never downloaded.
    await ui.remote.dictionaryInstall('de-DE', 'dl-2');
    await ui.remote.dictionaryInstall('en-US', 'dl-3');
    expect(calls).toHaveLength(2);

    await ui.remote.dictionaryRemove('de-DE');
    expect((await ui.remote.dictionaryList()).find((d) => d.lang === 'de-DE')?.installed).toBe(false);
    await expect(ui.remote.dictionaryRead('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await ui.remote.dictionaryRemove('de-DE');
    await ui.remote.dictionaryRemove('en-US');
  });

  it('two installs of one language share one download', async () => {
    const calls: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { core, ui } = await hostWith({ fetch: vendorFetch({ calls, gate }) });
    const other = connect(core, { purpose: 'host', windowId: 2 });
    cleanups.push(() => other.close());
    const a = ui.remote.dictionaryInstall('de-DE', 'a');
    const b = other.remote.dictionaryInstall('de-DE', 'b');
    // A third caller that gives up while waiting is cancelled at once; the others go on.
    const controller = new AbortController();
    const c = other.remote.dictionaryInstall('de-DE', 'c', controller.signal);
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await expect(c).rejects.toMatchObject({ code: 'CANCELLED' });
    open();
    await Promise.all([a, b]);
    expect(calls).toEqual([de.aff.url, de.dic.url]);
  });

  it('a dictionary that cannot be saved fails with IO_ERROR', async () => {
    const { ui, dir } = await hostWith({ fetch: vendorFetch() });
    await writeFile(join(dir, 'dictionaries'), 'not a folder');
    await expect(ui.remote.dictionaryInstall('de-DE', 't')).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect((await ui.remote.dictionaryList()).find((d) => d.lang === 'de-DE')?.installed).toBe(false);
  });

  it.each([
    ['a checksum mismatch', 'checksum', 'CONFLICT'],
    ['a size mismatch', 'size', 'CONFLICT'],
    ['an HTTP error', 404, 'NETWORK'],
    ['no network', 'offline', 'NETWORK'],
  ] as const)('%s fails with %s and writes nothing', async (_name, tamper, code) => {
    const { ui, dir } = await hostWith({ fetch: vendorFetch({ tamper }) });
    await expect(ui.remote.dictionaryInstall('de-DE', 't')).rejects.toMatchObject({ code });
    expect((await ui.remote.dictionaryList()).find((d) => d.lang === 'de-DE')?.installed).toBe(false);
    await expect(readFile(join(dir, 'dictionaries', 'de-DE', 'meta.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(dir, 'dictionaries', 'de-DE', 'index.dic'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cancelling a download rejects with CANCELLED', async () => {
    const { ui } = await hostWith({ fetch: vendorFetch({ gate: new Promise(() => {}) }) });
    const controller = new AbortController();
    const p = ui.remote.dictionaryInstall('de-DE', 'cancel-me', controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    // taskCancel works too (another window's cancel button).
    const p2 = ui.remote.dictionaryInstall('de-DE', 'cancel-me-2');
    setTimeout(() => void ui.remote.taskCancel('cancel-me-2'), 30);
    await expect(p2).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('a damaged or outdated dictionary reads as not installed', async () => {
    const { ui, dir } = await hostWith({ fetch: vendorFetch() });
    await ui.remote.dictionaryInstall('de-DE', 't');
    const dic = join(dir, 'dictionaries', 'de-DE', 'index.dic');
    const bytes = await readFile(dic);
    bytes[10] = bytes[10]! ^ 1;
    await writeFile(dic, bytes);
    await expect(ui.remote.dictionaryRead('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await ui.remote.dictionaryRemove('de-DE');
    await ui.remote.dictionaryInstall('de-DE', 't2');
    const metaPath = join(dir, 'dictionaries', 'de-DE', 'meta.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    await writeFile(metaPath, JSON.stringify({ ...meta, version: '0.0.1' }));
    expect((await ui.remote.dictionaryList()).find((d) => d.lang === 'de-DE')?.installed).toBe(false);
    await expect(ui.remote.dictionaryRead('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// --- external links ---------------------------------------------------------------------------------------------------

interface Hit {
  readonly method: string;
  readonly path: string;
  readonly at: number;
  readonly cookie: string | undefined;
  readonly authorization: string | undefined;
}

let server: Server;
let base: string;
const hits: Hit[] = [];
let active = 0;
let maxActive = 0;

function route(req: IncomingMessage, res: ServerResponse): void {
  const path = req.url ?? '/';
  hits.push({ method: req.method ?? '', path, at: performance.now(), cookie: req.headers.cookie, authorization: req.headers.authorization });
  const send = (status: number, headers: Record<string, string> = {}) => {
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : 'body');
  };
  if (path === '/ok') return send(200, { 'Set-Cookie': 'session=1; Path=/' });
  if (path === '/missing') return send(404);
  if (path === '/gone') return send(410);
  if (path === '/broken-server') return send(500);
  if (path === '/moved') return send(301, { Location: '/new-home' });
  if (path === '/moved-308') return send(308, { Location: `${base}/new-home` });
  if (path === '/new-home') return send(200);
  if (path === '/temporary') return send(302, { Location: '/ok' });
  if (path === '/chain') return send(301, { Location: '/chain-2' });
  if (path === '/chain-2') return send(308, { Location: '/chain-3' });
  if (path === '/chain-3') return send(307, { Location: '/ok' });
  if (path === '/moved-to-missing') return send(301, { Location: '/missing' });
  if (path === '/loop-a') return send(301, { Location: '/loop-b' });
  if (path === '/loop-b') return send(301, { Location: '/loop-a' });
  if (path.startsWith('/hop')) {
    const n = Number(path.slice(4));
    return send(302, { Location: `/hop${n + 1}` });
  }
  if (path === '/to-ftp') return send(301, { Location: 'ftp://a.test/file' });
  if (path === '/no-head') return req.method === 'HEAD' ? send(405) : send(200);
  if (path === '/head-forbidden') return req.method === 'HEAD' ? send(403) : send(404);
  if (path === '/hang') return; // never answers
  if (path.startsWith('/slow/')) {
    active++;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      active--;
      send(200);
    }, 600);
    return;
  }
  send(404);
}

beforeAll(async () => {
  server = createServer(route);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const linkOpts = { ignoreDomains: ['example.com'], timeoutSeconds: 10, cacheHours: 24 };
/** The test server is on 127.0.0.1, which the link check refuses unless told otherwise (see the private address tests). */
const local = { checks: { allowPrivateAddresses: true } };
const fast = { checks: { hostSpacingMs: 0, allowPrivateAddresses: true } };

describe('external links (FR-CHECK-11)', () => {
  it('classifies answers: ok, broken, permanent redirects (with the end of the chain), temporary redirects, errors', async () => {
    hits.length = 0;
    const { ui } = await hostWith(fast);
    const paths = [
      '/ok',
      '/missing',
      '/gone',
      '/broken-server',
      '/moved',
      '/moved-308',
      '/temporary',
      '/chain',
      '/moved-to-missing',
      '/loop-a',
      '/hop0',
      '/to-ftp',
      '/no-head',
      '/head-forbidden',
    ];
    const results = await ui.remote.checkExternalLinks(
      paths.map((p) => base + p),
      linkOpts,
      'links-1',
    );
    const by = Object.fromEntries(results.map((r) => [r.url.slice(base.length), r]));
    expect(results.map((r) => r.url)).toEqual(paths.map((p) => base + p));
    expect(by['/ok']).toMatchObject({ status: 'ok', code: 200 });
    expect(by['/missing']).toMatchObject({ status: 'broken', code: 404 });
    expect(by['/gone']).toMatchObject({ status: 'broken', code: 410 });
    expect(by['/broken-server']).toMatchObject({ status: 'error', code: 500 });
    expect(by['/moved']).toMatchObject({ status: 'redirect', code: 301, location: `${base}/new-home` });
    expect(by['/moved-308']).toMatchObject({ status: 'redirect', code: 308, location: `${base}/new-home` });
    expect(by['/temporary']).toMatchObject({ status: 'ok', code: 200 });
    // 301 → 308 → 307 → 200: the link should point where the permanent part of the chain ends.
    expect(by['/chain']).toMatchObject({ status: 'redirect', code: 301, location: `${base}/chain-3` });
    expect(by['/moved-to-missing']).toMatchObject({ status: 'broken', code: 404 });
    expect(by['/loop-a']).toMatchObject({ status: 'error', code: 301 });
    expect(by['/hop0']).toMatchObject({ status: 'error', code: 302 });
    expect(by['/to-ftp']).toMatchObject({ status: 'error', code: 301 });
    expect(by['/no-head']).toMatchObject({ status: 'ok', code: 200 });
    expect(by['/head-forbidden']).toMatchObject({ status: 'broken', code: 404 });
    for (const r of results) expect(Number.isNaN(Date.parse(r.checkedAt))).toBe(false);

    // HEAD first, GET only where HEAD was refused; at most 5 redirects followed; no cookies or credentials sent.
    const methods = (p: string) => hits.filter((h) => h.path === p).map((h) => h.method);
    expect(methods('/no-head')).toEqual(['HEAD', 'GET']);
    expect(methods('/head-forbidden')).toEqual(['HEAD', 'GET']);
    expect(methods('/gone')).toEqual(['HEAD']);
    expect(hits.filter((h) => h.path.startsWith('/hop')).length).toBe(6);
    expect(hits.every((h) => h.cookie === undefined && h.authorization === undefined)).toBe(true);
  });

  it('times out per request, skips ignored domains, collapses duplicates and reports progress', async () => {
    const { ui } = await hostWith(fast);
    const progress = progressOf(ui, 'links-2');
    const started = performance.now();
    const results = await ui.remote.checkExternalLinks(
      [`${base}/hang`, 'https://example.com/x', 'https://docs.example.com/y', `${base}/ok`, `${base}/ok`],
      { ...linkOpts, timeoutSeconds: 1 },
      'links-2',
    );
    expect(performance.now() - started).toBeLessThan(5000);
    expect(results.map((r) => [r.url, r.status])).toEqual([
      [`${base}/hang`, 'timeout'],
      [`${base}/ok`, 'ok'],
    ]);
    expect(progress.every((p) => p.phase === 'links' && p.total === 2)).toBe(true);
    expect(progress.at(-1)).toMatchObject({ completed: 2, total: 2 });
  });

  it('caches definite answers in app data for cacheHours (never timeouts); 0 hours checks again', async () => {
    const { ui, dir } = await hostWith({ ...fast });
    hits.length = 0;
    await ui.remote.checkExternalLinks([`${base}/ok`, `${base}/missing`, `${base}/hang`], { ...linkOpts, timeoutSeconds: 1 }, 'c1');
    expect(hits.filter((h) => h.path !== '/hang')).toHaveLength(2);
    hits.length = 0;
    const cached = await ui.remote.checkExternalLinks([`${base}/ok`, `${base}/missing`], linkOpts, 'c2');
    expect(hits).toEqual([]);
    expect(cached.map((r) => r.status)).toEqual(['ok', 'broken']);
    await ui.remote.checkExternalLinks([`${base}/ok`], { ...linkOpts, cacheHours: 0 }, 'c3');
    expect(hits.map((h) => h.path)).toEqual(['/ok']);

    // Stored under userData, so a restarted host still has it.
    const stored = (await ui.remote.appDataGet(LINK_CACHE_KEY)) as { entries: Record<string, { status: string }> };
    expect(Object.keys(stored.entries).sort()).toEqual([`${base}/missing`, `${base}/ok`]);
    const again = makeCore(dir, { askpass: false, ...fast });
    const ui2 = connect(again, { purpose: 'host', windowId: 3 });
    cleanups.push(async () => {
      ui2.close();
      await again.dispose();
    });
    hits.length = 0;
    expect((await ui2.remote.checkExternalLinks([`${base}/missing`], linkOpts, 'c4')).map((r) => r.status)).toEqual(['broken']);
    expect(hits).toEqual([]);
  });

  it('keeps at most 2 requests per host in flight and starts them at least 250 ms apart', async () => {
    const { ui } = await hostWith(local);
    hits.length = 0;
    active = 0;
    maxActive = 0;
    const urls = Array.from({ length: 5 }, (_, i) => `${base}/slow/${i}`);
    const results = await ui.remote.checkExternalLinks(urls, linkOpts, 'spacing');
    expect(results.every((r) => r.status === 'ok')).toBe(true);
    // Requests take longer than the spacing, so two run side by side, never three.
    expect(maxActive).toBe(2);
    const starts = hits.map((h) => h.at).sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(240);
  });

  it('cancelling stops waiting requests with CANCELLED', async () => {
    const { ui } = await hostWith(fast);
    const controller = new AbortController();
    const p = ui.remote.checkExternalLinks([`${base}/hang`, `${base}/hang?2`], { ...linkOpts, timeoutSeconds: 60 }, 'cancel', controller.signal);
    setTimeout(() => controller.abort(), 50);
    const started = performance.now();
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('link transports', () => {
  const quiet = { appData: { get: async () => undefined, set: async () => {} }, dir: 'unused', fetch: async () => new Response() };

  it('unknown hosts are broken, unless nothing answered at all (offline): then they are errors', async () => {
    const transport = (dead: ReadonlySet<string>): LinkTransport => ({
      async resolve(hostname) {
        if (dead.has(hostname)) throw new LinkRequestError('dns', 'getaddrinfo ENOTFOUND');
        return ['93.184.215.14'];
      },
      async request(url) {
        if (dead.has(new URL(url).hostname)) throw new LinkRequestError('dns', 'getaddrinfo ENOTFOUND');
        return { status: 200, location: null };
      },
    });
    const stored = new Map<string, unknown>();
    const appData = { get: async <T>(k: string) => stored.get(k) as T | undefined, set: async (k: string, v: unknown) => void stored.set(k, v) };
    const host = createChecksHost({ ...quiet, appData, links: transport(new Set(['gone.test'])), hostSpacingMs: 0 });
    const signal = new AbortController().signal;
    const one = await host.checkExternalLinks(
      ['https://gone.test/', 'https://fine.test/'],
      { ignoreDomains: [], timeoutSeconds: 5, cacheHours: 0 },
      signal,
      () => {},
    );
    expect(one.map((r) => r.status)).toEqual(['broken', 'ok']);
    // An unknown host may be a resolver hiccup: never cached; the answer of a server is.
    expect(Object.keys((stored.get(LINK_CACHE_KEY) as { entries: Record<string, unknown> }).entries)).toEqual(['https://fine.test/']);
    const offline = createChecksHost({ ...quiet, links: transport(new Set(['a.test', 'b.test'])), hostSpacingMs: 0 });
    const both = await offline.checkExternalLinks(
      ['https://a.test/', 'https://b.test/'],
      { ignoreDomains: [], timeoutSeconds: 5, cacheHours: 0 },
      signal,
      () => {},
    );
    expect(both.map((r) => r.status)).toEqual(['error', 'error']);
    const known = createChecksHost({ ...quiet, links: { ...transport(new Set()), isOnline: () => false }, hostSpacingMs: 0 });
    await expect(
      known.checkExternalLinks(['https://a.test/'], { ignoreDomains: [], timeoutSeconds: 5, cacheHours: 0 }, signal, () => {}),
    ).rejects.toMatchObject({
      code: 'NETWORK',
    });
  });

  it('classifies Node fetch and Chromium net errors', () => {
    const nodeErr = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
    expect(classifyFetchError(nodeErr('ENOTFOUND')).kind).toBe('dns');
    expect(classifyFetchError(nodeErr('EAI_AGAIN')).kind).toBe('network');
    expect(classifyFetchError(nodeErr('ECONNREFUSED')).kind).toBe('network');
    expect(classifyFetchError(nodeErr('UND_ERR_CONNECT_TIMEOUT')).kind).toBe('timeout');
    expect(classifyNetError(new Error('net::ERR_NAME_NOT_RESOLVED')).kind).toBe('dns');
    expect(classifyNetError(new Error('net::ERR_INTERNET_DISCONNECTED')).kind).toBe('network');
    expect(classifyNetError(new Error('net::ERR_CONNECTION_TIMED_OUT')).kind).toBe('timeout');
    expect(classifyNetError(new Error('net::ERR_CERT_AUTHORITY_INVALID')).kind).toBe('network');
  });

  /** A fake of Electron's `net.request`: answers by URL after a tick, records options and aborts. */
  function fakeNet(answer: (url: string) => { redirect?: [number, string]; status?: number; location?: string; error?: string; hang?: true }) {
    const seen: { url: string; method: string; credentials: string; redirect: string; aborted: boolean }[] = [];
    const net: NetLike = {
      request(o) {
        const record = { url: o.url, method: o.method, credentials: o.credentials, redirect: o.redirect, aborted: false };
        seen.push(record);
        const listeners: Record<string, ((...a: never[]) => void)[]> = {};
        const req: NetRequestLike = {
          on(event: string, l: (...a: never[]) => void) {
            (listeners[event] ??= []).push(l);
            return req;
          },
          abort() {
            record.aborted = true;
          },
          end() {
            const a = answer(o.url);
            if (a.hang) return;
            setTimeout(() => {
              if (a.error) for (const l of listeners['error'] ?? []) (l as (e: Error) => void)(new Error(a.error));
              else if (a.redirect)
                for (const l of listeners['redirect'] ?? [])
                  (l as (s: number, m: string, u: string, h: object) => void)(a.redirect[0], o.method, a.redirect[1], {});
              else
                for (const l of listeners['response'] ?? [])
                  (l as (r: object) => void)({ statusCode: a.status ?? 200, headers: a.location ? { location: [a.location] } : {}, on: () => {} });
            }, 1);
          },
        } as NetRequestLike;
        return req;
      },
    };
    return { net, seen };
  }

  it('net transport: redirects from the redirect event, answers, errors, timeouts and cancelling; never follows or sends credentials', async () => {
    const { net, seen } = fakeNet((url) => {
      if (url.endsWith('/moved')) return { redirect: [301, 'https://a.test/new'] };
      if (url.endsWith('/dns')) return { error: 'net::ERR_NAME_NOT_RESOLVED' };
      if (url.endsWith('/hang')) return { hang: true };
      if (url.endsWith('/missing')) return { status: 404 };
      return { status: 200 };
    });
    const t = createNetTransport(net);
    const signal = new AbortController().signal;
    const req = (url: string, timeoutMs = 1000, s = signal) => t.request(url, { method: 'HEAD', timeoutMs, signal: s, headers: { Accept: '*/*' } });
    expect(await req('https://a.test/moved')).toEqual({ status: 301, location: 'https://a.test/new' });
    expect(await req('https://a.test/missing')).toEqual({ status: 404, location: null });
    await expect(req('https://a.test/dns')).rejects.toMatchObject({ kind: 'dns' });
    await expect(req('https://a.test/hang', 30)).rejects.toMatchObject({ kind: 'timeout' });
    const c = new AbortController();
    const pending = req('https://a.test/hang', 10_000, c.signal);
    c.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(seen.every((s) => s.credentials === 'omit' && s.redirect === 'manual')).toBe(true);
    expect(seen.find((s) => s.url.endsWith('/moved'))?.aborted).toBe(true);
    expect(seen.find((s) => s.url.endsWith('/hang'))?.aborted).toBe(true);
  });
});

describe('external links reach public addresses only (FR-CHECK-11)', () => {
  /** The repository's own `.gitedit/checks.json` can replace the default list, so the host cannot rely on it. */
  const DEFAULT_IGNORE = ['localhost', '127.0.0.1', 'example.com', 'example.org', 'example.net'];
  const signal = new AbortController().signal;
  const memory = () => {
    const stored = new Map<string, unknown>();
    return {
      stored,
      appData: { get: async <T>(k: string) => stored.get(k) as T | undefined, set: async (k: string, v: unknown) => void stored.set(k, v) },
      cached: () => Object.keys((stored.get(LINK_CACHE_KEY) as { entries?: Record<string, unknown> } | undefined)?.entries ?? {}),
    };
  };
  const shell = { dir: 'unused', fetch: async () => new Response(), hostSpacingMs: 0 };

  it('never requests this computer or the private network, however the address is written', async () => {
    const hitsHere: string[] = [];
    const s = createServer((req, res) => {
      hitsHere.push(`${req.method} ${req.headers.host} ${req.url}`);
      res.writeHead(req.url === '/refuse' ? 405 : 200);
      res.end();
    });
    // Both IPv6 and IPv4 loopback reach it. A machine without IPv6 (some containers) refuses `::`: there it listens on
    // every IPv4 address instead (what `::` covers of IPv4), and the `[::1]` forms could not reach anything anyway; the
    // results below still have to say that they were refused as private, not that they failed.
    const listen = (address: string) =>
      new Promise<void>((resolve, reject) => {
        s.once('error', reject);
        s.listen(0, address, () => {
          s.off('error', reject);
          resolve();
        });
      });
    await listen('::').catch(async (err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== 'EAFNOSUPPORT') throw err;
      await listen('0.0.0.0');
    });
    cleanups.push(async () => {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    });
    const port = (s.address() as AddressInfo).port;
    const m = memory();
    const host = createChecksHost({ ...shell, appData: m.appData, links: createFetchTransport((u, i) => fetch(u, i)) });
    const urls = [
      `http://[::1]:${port}/reboot`,
      `http://[::1]:${port}/refuse`,
      `http://localhost.:${port}/a`,
      `http://app.localhost:${port}/b`,
      `http://127.0.0.2:${port}/c`,
      `http://0.0.0.0:${port}/d`,
      `http://[::ffff:127.0.0.1]:${port}/e`,
      `http://0x7f.1:${port}/f`,
      `http://2130706433:${port}/g`,
      `http://[::]:${port}/h`,
    ];
    // A repository that emptied the ignore list (`"externalLinks": { "ignoreDomains": [] }`).
    const opts = { ignoreDomains: [], timeoutSeconds: 2, cacheHours: 24 };
    const results = await host.checkExternalLinks(urls, opts, signal, () => {});
    expect(hitsHere).toEqual([]);
    expect(results.map((r) => [r.url, r.status, r.code, r.location, r.notChecked])).toEqual(
      urls.map((u) => [u, 'error', undefined, undefined, 'private-address']),
    );
    // Never cached: the next run refuses them again instead of reading an answer.
    expect(m.cached()).toEqual([]);
    const again = await host.checkExternalLinks(urls, opts, signal, () => {});
    expect(again.every((r) => r.notChecked === 'private-address')).toBe(true);

    // With the default list, what is on it is skipped as before, also when written differently (`localhost.`, a
    // subdomain of `localhost`, `127.0.0.1` in hex or as one number).
    const defaults = await host.checkExternalLinks(urls, { ...opts, ignoreDomains: DEFAULT_IGNORE }, signal, () => {});
    expect(defaults.map((r) => r.url.slice(r.url.lastIndexOf('/')))).toEqual(['/reboot', '/refuse', '/c', '/d', '/e', '/h']);
    expect(defaults.every((r) => r.notChecked === 'private-address')).toBe(true);
    expect(hitsHere).toEqual([]);
  });

  /** A public site (pub.test) whose answers point elsewhere, and a resolver with public, private and mixed names. */
  function world() {
    const requested: string[] = [];
    const resolved: string[] = [];
    const dns: Record<string, readonly string[] | 'hang'> = {
      'pub.test': ['93.184.215.14'],
      'ok.test': ['2606:4700::6810:1'],
      'mixed.test': ['93.184.215.14', '192.168.1.1'],
      'intranet.test': ['10.1.2.3'],
      'metadata.test': ['::ffff:169.254.169.254'],
      'slowdns.test': 'hang',
    };
    const redirects: Record<string, readonly [number, string]> = {
      '/to-ignored': [301, 'http://localhost:8080/internal/admin?token=abc'],
      '/to-ignored-sub': [302, 'https://docs.example.com/x'],
      '/to-ignored-dot': [302, 'https://example.com./x'],
      '/to-private': [302, 'http://10.0.0.5/x'],
      '/to-metadata': [301, 'http://169.254.169.254/latest/meta-data/'],
      '/to-mapped': [307, 'http://[::ffff:192.168.0.1]/'],
      '/to-loopback-v6': [308, 'http://[::1]:9000/'],
      '/to-mixed': [301, 'https://mixed.test/'],
      '/to-intranet': [308, 'https://intranet.test/'],
      '/to-metadata-name': [301, 'http://metadata.test/'],
      '/to-public': [301, 'https://ok.test/new'],
    };
    const transport: LinkTransport = {
      async resolve(hostname, o) {
        resolved.push(hostname);
        const a = dns[hostname];
        if (a === 'hang') {
          await new Promise((r) => setTimeout(r, o.timeoutMs + 50));
          throw new LinkRequestError('timeout', 'no answer');
        }
        if (!a) throw new LinkRequestError('dns', 'ENOTFOUND');
        return a;
      },
      async request(url, o) {
        requested.push(`${o.method} ${url}`);
        const u = new URL(url);
        if (u.hostname === 'nx.test') throw new LinkRequestError('dns', 'ENOTFOUND');
        if (u.hostname !== 'pub.test') return { status: 200, location: null };
        if (u.pathname === '/head-refused') return o.method === 'HEAD' ? { status: 405, location: null } : { status: 302, location: 'http://192.168.0.1/' };
        const r = redirects[u.pathname];
        return r ? { status: r[0], location: r[1] } : { status: 404, location: null };
      },
    };
    return { requested, resolved, transport };
  }

  it('checks every redirect target: private addresses and ignored domains are never requested or reported', async () => {
    const w = world();
    const m = memory();
    const host = createChecksHost({ ...shell, appData: m.appData, links: w.transport });
    const paths = [
      '/to-ignored',
      '/to-ignored-sub',
      '/to-ignored-dot',
      '/to-private',
      '/to-metadata',
      '/to-mapped',
      '/to-loopback-v6',
      '/to-mixed',
      '/to-intranet',
      '/to-metadata-name',
      '/head-refused',
      '/to-public',
    ];
    const urls = [...paths.map((p) => `https://pub.test${p}`), 'https://intranet.test/direct', 'https://nx.test/', 'https://slowdns.test/'];
    const results = await host.checkExternalLinks(urls, { ignoreDomains: ['localhost', 'example.com'], timeoutSeconds: 1, cacheHours: 24 }, signal, () => {});
    const by = Object.fromEntries(results.map((r) => [r.url.replace(/^https:\/\/pub\.test/, ''), r]));
    expect(results.map((r) => r.url)).toEqual(urls);
    expect(by['/to-ignored']).toEqual({
      url: 'https://pub.test/to-ignored',
      status: 'error',
      code: 301,
      notChecked: 'ignored-domain',
      checkedAt: expect.any(String),
    });
    expect(by['/to-ignored-sub']).toMatchObject({ status: 'error', code: 302, notChecked: 'ignored-domain' });
    expect(by['/to-ignored-dot']).toMatchObject({ status: 'error', code: 302, notChecked: 'ignored-domain' });
    for (const [p, code] of [
      ['/to-private', 302],
      ['/to-metadata', 301],
      ['/to-mapped', 307],
      ['/to-loopback-v6', 308],
      ['/to-mixed', 301],
      ['/to-intranet', 308],
      ['/to-metadata-name', 301],
      ['/head-refused', 302],
    ] as const) {
      expect(by[p]).toEqual({ url: `https://pub.test${p}`, status: 'error', code, notChecked: 'private-address', checkedAt: expect.any(String) });
    }
    expect(by['https://intranet.test/direct']).toMatchObject({ status: 'error', notChecked: 'private-address' });
    expect(by['https://intranet.test/direct']?.code).toBeUndefined();
    // A public redirect is still reported with its target.
    expect(by['/to-public']).toMatchObject({ status: 'redirect', code: 301, location: 'https://ok.test/new' });
    // A name this computer cannot resolve (offline, a proxy that resolves names itself) is left to the request.
    expect(by['https://nx.test/']).toMatchObject({ status: 'broken' });
    expect(by['https://slowdns.test/']).toMatchObject({ status: 'ok' });

    // Only public hosts were contacted: pub.test, ok.test and the two names that could not be resolved here.
    expect(new Set(w.requested.map((r) => new URL(r.split(' ')[1]!).hostname))).toEqual(new Set(['pub.test', 'ok.test', 'nx.test', 'slowdns.test']));
    expect(w.requested.filter((r) => r.endsWith('/head-refused'))).toEqual(['HEAD https://pub.test/head-refused', 'GET https://pub.test/head-refused']);
    // One lookup per name and run; address literals and localhost names are never looked up.
    expect(w.resolved.filter((h) => h === 'pub.test')).toHaveLength(1);
    expect(w.resolved.some((h) => /^\[|^\d|localhost/.test(h))).toBe(false);
    // Not checked to the end is never cached; server answers are.
    expect(m.cached().sort()).toEqual(['https://pub.test/to-public', 'https://slowdns.test/']);
  });

  it('does not serve cached answers that point at a private address or an ignored domain', async () => {
    const w = world();
    const m = memory();
    const t = new Date().toISOString();
    m.stored.set(LINK_CACHE_KEY, {
      version: 1,
      entries: {
        'https://pub.test/old-private': {
          url: 'https://pub.test/old-private',
          status: 'redirect',
          code: 301,
          location: 'http://192.168.0.1/admin',
          checkedAt: t,
        },
        'https://pub.test/old-ignored': { url: 'https://pub.test/old-ignored', status: 'redirect', code: 301, location: 'https://example.com/x', checkedAt: t },
        'http://10.0.0.1/': { url: 'http://10.0.0.1/', status: 'ok', code: 200, checkedAt: t },
        'https://pub.test/fine': { url: 'https://pub.test/fine', status: 'broken', code: 404, checkedAt: t },
      },
    });
    const host = createChecksHost({ ...shell, appData: m.appData, links: w.transport });
    const urls = ['https://pub.test/old-private', 'https://pub.test/old-ignored', 'http://10.0.0.1/', 'https://pub.test/fine'];
    const results = await host.checkExternalLinks(urls, { ignoreDomains: ['example.com'], timeoutSeconds: 1, cacheHours: 24 }, signal, () => {});
    expect(results.map((r) => [r.status, r.code, r.location, r.notChecked])).toEqual([
      ['broken', 404, undefined, undefined],
      ['broken', 404, undefined, undefined],
      ['error', undefined, undefined, 'private-address'],
      ['broken', 404, undefined, undefined],
    ]);
    expect(w.requested).toEqual(['HEAD https://pub.test/old-private', 'HEAD https://pub.test/old-ignored']);
  });

  it('allowPrivateAddresses with origins lets exactly those through (the e2e test server)', async () => {
    const w = world();
    const host = createChecksHost({ ...shell, appData: memory().appData, links: w.transport, allowPrivateAddresses: ['http://127.0.0.1:4100'] });
    const urls = ['http://127.0.0.1:4100/ok', 'http://127.0.0.1:4101/ok', 'http://localhost:4100/ok', 'https://127.0.0.1:4100/ok'];
    const results = await host.checkExternalLinks(urls, { ignoreDomains: [], timeoutSeconds: 1, cacheHours: 0 }, signal, () => {});
    expect(results.map((r) => r.notChecked ?? r.status)).toEqual(['ok', 'private-address', 'private-address', 'private-address']);
    expect(w.requested).toEqual(['HEAD http://127.0.0.1:4100/ok']);
  });

  it('cancelling while a name is looked up rejects with CANCELLED', async () => {
    const transport: LinkTransport = {
      resolve: () => new Promise(() => {}),
      request: async () => ({ status: 200, location: null }),
    };
    const host = createChecksHost({ ...shell, appData: memory().appData, links: transport });
    const controller = new AbortController();
    const p = host.checkExternalLinks(['https://pub.test/'], { ignoreDomains: [], timeoutSeconds: 60, cacheHours: 0 }, controller.signal, () => {});
    setTimeout(() => controller.abort(), 30);
    const started = performance.now();
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('net transport resolves with Chromium (net.resolveHost): addresses, unknown names, timeouts, cancelling', async () => {
    const answers: Record<string, 'hang' | 'nx' | readonly string[]> = { 'a.test': ['93.184.215.14', '2606:4700::1'], 'hang.test': 'hang', 'nx.test': 'nx' };
    const request: NetLike['request'] = () => {
      throw new Error('not used');
    };
    const net: NetLike = {
      request,
      async resolveHost(host) {
        const a = answers[host];
        if (a === 'hang') return new Promise(() => {});
        if (a === 'nx' || !a) throw new Error('net::ERR_NAME_NOT_RESOLVED');
        return { endpoints: a.map((address) => ({ address, family: address.includes(':') ? 'ipv6' : 'ipv4' })) };
      },
    };
    const t = createNetTransport(net);
    const o = { timeoutMs: 50, signal };
    expect(await t.resolve!('a.test', o)).toEqual(['93.184.215.14', '2606:4700::1']);
    await expect(t.resolve!('nx.test', o)).rejects.toMatchObject({ kind: 'dns' });
    await expect(t.resolve!('hang.test', o)).rejects.toMatchObject({ kind: 'timeout' });
    const c = new AbortController();
    const pending = t.resolve!('hang.test', { timeoutMs: 10_000, signal: c.signal });
    c.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    // Without net.resolveHost the checker falls back to Node's resolver.
    expect(createNetTransport({ request }).resolve).toBeUndefined();
  });
});
