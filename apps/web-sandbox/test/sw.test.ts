import { afterEach, describe, expect, it, vi } from 'vitest';
import { sandboxCacheName } from '../src/sw-plan';
import { basic, FakeCaches, offline, ORIGIN, startWorker, swRequest } from './sw-scope';

/**
 * The sandbox origin's service worker itself (`src/sw.ts`, D-60, #188), run against a fake worker scope: what it keeps
 * at install, which caches it deletes, and which requests it answers from where. `sw-plan.test.ts` covers the plan.
 */

const VERSION = 'v2';
const CACHE = sandboxCacheName(VERSION);
const PRECACHE = ['/mermaid/index.html', '/mermaid/assets/main-abc.js', '/office/index.html'];

afterEach(() => {
  vi.unstubAllGlobals();
});

function start(caches: FakeCaches, network: (url: string) => Response | Promise<Response>, precache: readonly string[] = PRECACHE) {
  return startWorker({
    caches,
    network,
    globals: { __GITEDIT_SANDBOX_PRECACHE__: precache, __GITEDIT_SANDBOX_SW_VERSION__: VERSION },
    load: () => import('../src/sw'),
  });
}

/** The server of this deployment: every precached file and draw.io's, by path. */
const server =
  (files: Record<string, string> = {}) =>
  (url: string): Response => {
    const path = url.slice(ORIGIN.length);
    if (path in files) return basic(files[path]!);
    if (PRECACHE.includes(path)) return basic(`server ${path}`);
    return basic('not found', { status: 404 });
  };

const text = async (r: Promise<Response> | undefined) => {
  if (!r) throw new Error('the worker left the request to the browser');
  return (await r).text();
};

describe("the sandbox origin's service worker at install and activate (D-60, #188)", () => {
  it('keeps every file of the build in its version’s cache, then takes over at once', async () => {
    const caches = new FakeCaches();
    const sw = await start(caches, server());
    expect((await sw.install()).map((r) => r.status)).toEqual(['fulfilled']);
    expect(caches.paths(CACHE)).toEqual([...PRECACHE].sort());
    expect(sw.skipWaiting).toHaveBeenCalledOnce();
  });

  it('leaves no half-filled cache when a file fails, so a later version never keeps it as "the version before"', async () => {
    const caches = new FakeCaches();
    const sw = await start(caches, (url) => (url.endsWith('/office/index.html') ? basic('error', { status: 500 }) : server()(url)));
    const [result] = await sw.install();
    expect(result?.status).toBe('rejected');
    expect(caches.stores.has(CACHE)).toBe(false);
    expect(sw.skipWaiting).not.toHaveBeenCalled();
  });

  it('does not keep a redirected answer at install (a frame would fail to load it from the cache)', async () => {
    const caches = new FakeCaches();
    const sw = await start(caches, (url) => (url.endsWith('/mermaid/index.html') ? basic('login', {}, { redirected: true }) : server()(url)));
    expect((await sw.install())[0]?.status).toBe('rejected');
    expect(caches.stores.has(CACHE)).toBe(false);
  });

  it('deletes older versions on activate but the one before, and never the caches of others', async () => {
    const caches = new FakeCaches()
      .seed('gitedit-sandbox-v0', { '/mermaid/index.html': 'v0' })
      .seed('gitedit-web-abc', { '/index.html': 'app' })
      .seed('gitedit-sandbox-v1', { '/mermaid/index.html': 'v1' })
      .seed(CACHE, { '/mermaid/index.html': 'v2' });
    const sw = await start(caches, server());
    expect((await sw.activate()).map((r) => r.status)).toEqual(['fulfilled']);
    expect([...caches.stores.keys()]).toEqual(['gitedit-web-abc', 'gitedit-sandbox-v1', CACHE]);
  });

  it('activates even when the caches cannot be listed (the next version tries again)', async () => {
    const caches = new FakeCaches().seed('gitedit-sandbox-v0', {});
    caches.failKeys = true;
    const sw = await start(caches, server());
    expect((await sw.activate()).map((r) => r.status)).toEqual(['fulfilled']);
    expect(caches.stores.has('gitedit-sandbox-v0')).toBe(true);
  });
});

describe("the sandbox origin's service worker answering requests (D-60, #188)", () => {
  it('answers a hashed file from the cache without asking the network', async () => {
    const caches = new FakeCaches().seed(CACHE, { '/mermaid/assets/main-abc.js': 'cached main' });
    const sw = await start(caches, offline);
    expect(await text(sw.request(swRequest('/mermaid/assets/main-abc.js')).response)).toBe('cached main');
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('gives a frame of an older app tab its hashed files from the version before', async () => {
    const caches = new FakeCaches()
      .seed('gitedit-web-x', { '/office/assets/old-1.js': 'not ours' })
      .seed('gitedit-sandbox-v1', { '/office/assets/old-1.js': 'v1 chunk' });
    caches.seed(CACHE, {});
    const sw = await start(caches, offline);
    expect(await text(sw.request(swRequest('/office/assets/old-1.js')).response)).toBe('v1 chunk');
  });

  it('fetches a hashed file it does not have and keeps a good answer, but no error page', async () => {
    const caches = new FakeCaches().seed(CACHE, {});
    const sw = await start(caches, server({ '/mermaid/assets/lazy-1.js': 'lazy' }));
    expect(await text(sw.request(swRequest('/mermaid/assets/lazy-1.js')).response)).toBe('lazy');
    const missing = await sw.request(swRequest('/mermaid/assets/gone-2.js')).response;
    expect(missing?.status).toBe(404);
    await caches.idle();
    expect(caches.paths(CACHE)).toEqual(['/mermaid/assets/lazy-1.js']);
  });

  it('a full quota does not fail a request that worked', async () => {
    const caches = new FakeCaches().seed(CACHE, {});
    caches.failPuts = true;
    const sw = await start(caches, server({ '/drawio/js/app.min.js': 'draw.io' }));
    expect(await text(sw.request(swRequest('/drawio/js/app.min.js')).response)).toBe('draw.io');
    expect(await text(sw.request(swRequest('/mermaid/index.html', { mode: 'navigate' })).response)).toBe('server /mermaid/index.html');
    await caches.idle();
    expect(caches.paths(CACHE)).toEqual([]);
  });

  it("serves draw.io's files from the network first and keeps them for offline, never from another version", async () => {
    const caches = new FakeCaches().seed('gitedit-sandbox-v1', { '/drawio/js/old.js': 'v1 only' }).seed(CACHE, {});
    let online = true;
    const sw = await start(caches, (url) => (online ? server({ '/drawio/js/app.min.js': 'fresh' })(url) : offline()));
    expect(await text(sw.request(swRequest('/drawio/js/app.min.js')).response)).toBe('fresh');
    await caches.idle();
    online = false;
    expect(await text(sw.request(swRequest('/drawio/js/app.min.js')).response)).toBe('fresh');
    // A file whose name does not change may differ between versions: offline it fails rather than mixing versions.
    await expect(sw.request(swRequest('/drawio/js/old.js')).response).rejects.toThrow('Failed to fetch');
  });

  it('keeps a page opened in a frame once, whatever its query, and opens it offline with another query', async () => {
    const caches = new FakeCaches().seed(CACHE, {});
    let online = true;
    const sw = await start(caches, (url) => (online ? basic(`page for ${new URL(url).search}`) : offline()));
    const page = (q: string) => swRequest(`/drawio/gitedit.html${q}`, { mode: 'navigate' });
    expect(await text(sw.request(page('?embed=1&lang=en')).response)).toBe('page for ?embed=1&lang=en');
    await caches.idle();
    expect(caches.paths(CACHE)).toEqual(['/drawio/gitedit.html']);
    online = false;
    expect(await text(sw.request(page('?embed=1&lang=de')).response)).toBe('page for ?embed=1&lang=en');
  });

  it('does not keep a redirected or opaque answer for a page', async () => {
    const caches = new FakeCaches().seed(CACHE, {});
    const sw = await start(caches, (url) =>
      url.includes('mermaid') ? basic('moved', {}, { redirected: true }) : basic('opaque', { status: 200 }, { type: 'opaque' }),
    );
    await sw.request(swRequest('/mermaid/index.html', { mode: 'navigate' })).response;
    await sw.request(swRequest('/office/index.html', { mode: 'navigate' })).response;
    await caches.idle();
    expect(caches.paths(CACHE)).toEqual([]);
  });

  it('leaves other origins, other methods, odd spellings and its own files to the browser', async () => {
    const caches = new FakeCaches().seed(CACHE, { '/mermaid/index.html': 'kept' });
    const sw = await start(caches, server());
    const passthrough = [
      { url: 'https://web.example/mermaid/index.html', method: 'GET', mode: 'cors', destination: '', headers: new Headers() } as unknown as Request,
      swRequest('/mermaid/index.html', { method: 'POST' }),
      swRequest('/drawio//js/app.min.js'),
      swRequest('/drawio/%2e%2e/sw.js'),
      swRequest('/drawio/img/x.png?1'),
      swRequest('/sw.js'),
      swRequest('/offline/index.html', { mode: 'navigate' }),
    ];
    for (const r of passthrough) expect({ url: r.url, method: r.method, answered: sw.request(r).response !== undefined }).toMatchObject({ answered: false });
    expect(sw.fetch).not.toHaveBeenCalled();
    await caches.idle();
    expect(caches.paths(CACHE)).toEqual(['/mermaid/index.html']);
  });
});
