import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepoAssetAnswer, RepoAssetRequest } from '../src/repo-assets';
import { REPO_ASSET_CSP } from '../src/sw-assets';
import { cacheName } from '../src/sw-plan';
import { basic, FakeCaches, offline, ORIGIN, startWorker, swRequest } from './sw-scope';

/**
 * The web app's service worker itself (`src/sw.ts`, #188), run against a fake worker scope: the app shell offline,
 * which caches it keeps and deletes, "Reload to update", and repository assets read by the page that asked.
 * `sw-plan.test.ts` and `repo-assets.test.ts` cover the decisions it delegates.
 */

const VERSION = 'b2';
const CACHE = cacheName(VERSION);
const PRECACHE = ['/index.html', '/assets/index-abc.js', '/manifest.webmanifest'];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface Client {
  postMessage: (message: unknown, transfer: Transferable[]) => void;
}

function start(
  caches: FakeCaches,
  network: (url: string) => Response | Promise<Response>,
  o: { readonly windows?: number; readonly clients?: Readonly<Record<string, Client>>; readonly failMatchAll?: boolean } = {},
) {
  const claim = vi.fn(async () => {});
  const clients = {
    claim,
    get: vi.fn(async (id: string) => o.clients?.[id]),
    matchAll: vi.fn(async () => {
      if (o.failMatchAll) throw new Error('no clients');
      return Array.from({ length: o.windows ?? 1 }, () => ({}));
    }),
  };
  return startWorker({
    caches,
    network,
    globals: { __GITEDIT_PRECACHE__: PRECACHE, __GITEDIT_SW_VERSION__: VERSION },
    scope: { clients },
    load: () => import('../src/sw'),
  }).then((sw) => ({ ...sw, clients }));
}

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

describe("the web app's service worker at install and activate (#188)", () => {
  it('keeps the app shell in its version’s cache and waits for the old tabs instead of taking over', async () => {
    const caches = new FakeCaches();
    const sw = await start(caches, server());
    expect((await sw.install()).map((r) => r.status)).toEqual(['fulfilled']);
    expect(caches.paths(CACHE)).toEqual([...PRECACHE].sort());
    expect(sw.skipWaiting).not.toHaveBeenCalled();
  });

  it('fails the install when a file of the shell fails, to try again on the next visit', async () => {
    const caches = new FakeCaches();
    const sw = await start(caches, (url) => (url.endsWith('/manifest.webmanifest') ? basic('gone', { status: 404 }) : server()(url)));
    expect((await sw.install())[0]?.status).toBe('rejected');
    expect(caches.paths(CACHE)).toEqual([]);
  });

  it('with one window open, deletes every older version on activate, never the caches of others, and controls the page', async () => {
    const caches = new FakeCaches().seed('gitedit-web-a0', {}).seed('gitedit-sandbox-v1', {}).seed('gitedit-web-b1', {}).seed('other', {}).seed(CACHE, {});
    const sw = await start(caches, server(), { windows: 1 });
    expect((await sw.activate()).map((r) => r.status)).toEqual(['fulfilled']);
    expect([...caches.stores.keys()]).toEqual(['gitedit-sandbox-v1', 'other', CACHE]);
    expect(sw.clients.claim).toHaveBeenCalledOnce();
  });

  it('with another tab still open, keeps the version before for it', async () => {
    const caches = new FakeCaches().seed('gitedit-web-a0', {}).seed('gitedit-web-b1', {}).seed(CACHE, {});
    const sw = await start(caches, server(), { windows: 2 });
    await sw.activate();
    expect([...caches.stores.keys()]).toEqual(['gitedit-web-b1', CACHE]);
  });

  it('still controls the page when the caches cannot be cleaned up', async () => {
    const caches = new FakeCaches().seed('gitedit-web-a0', {});
    const sw = await start(caches, server(), { failMatchAll: true });
    expect((await sw.activate()).map((r) => r.status)).toEqual(['fulfilled']);
    expect(caches.stores.has('gitedit-web-a0')).toBe(true);
    expect(sw.clients.claim).toHaveBeenCalledOnce();
  });

  it('takes over only when the page asks ("Reload to update")', async () => {
    const sw = await start(new FakeCaches(), server());
    await sw.message({ type: 'something-else' });
    await sw.message('skip-waiting');
    await sw.message(null);
    expect(sw.skipWaiting).not.toHaveBeenCalled();
    await sw.message({ type: 'skip-waiting' });
    expect(sw.skipWaiting).toHaveBeenCalledOnce();
  });
});

describe("the web app's service worker answering requests (#188)", () => {
  const navigate = (path: string) => swRequest(path, { mode: 'navigate' });

  it('opens a page from the network, offline from the cached shell of this version, and cleans up on the way', async () => {
    const caches = new FakeCaches().seed('gitedit-web-a0', { '/index.html': 'old shell' }).seed(CACHE, { '/index.html': 'shell' });
    let online = true;
    const sw = await start(caches, (url) => (online ? basic(`server ${new URL(url).pathname}`) : offline()));
    const first = sw.request(navigate('/#/repo/handbook'));
    expect(await text(first.response)).toBe('server /');
    await first.done;
    expect([...caches.stores.keys()]).toEqual([CACHE]);
    online = false;
    expect(await text(sw.request(navigate('/#/settings')).response)).toBe('shell');
  });

  it('offline without a cached shell, the navigation fails as it would without the worker', async () => {
    const caches = new FakeCaches().seed('gitedit-web-a0', { '/index.html': 'old shell' });
    const sw = await start(caches, offline, { windows: 2 });
    await expect(sw.request(navigate('/')).response).rejects.toThrow('Failed to fetch');
  });

  it('answers the shell’s files from the cache, and a tab of an older version from that version’s cache', async () => {
    const caches = new FakeCaches().seed('gitedit-sandbox-v1', { '/assets/old-1.js': 'not ours' }).seed('gitedit-web-a0', { '/assets/old-1.js': 'a0 chunk' });
    caches.seed(CACHE, { '/assets/index-abc.js': 'main' });
    const sw = await start(caches, offline);
    expect(await text(sw.request(swRequest('/assets/index-abc.js')).response)).toBe('main');
    expect(await text(sw.request(swRequest('/assets/old-1.js')).response)).toBe('a0 chunk');
    await caches.idle();
    // Kept in this version too: found at once next time, and still there once the older cache goes.
    expect(caches.paths(CACHE)).toEqual(['/assets/index-abc.js', '/assets/old-1.js']);
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('fetches an asset loaded on first use and keeps a good answer, not an error page or an opaque one', async () => {
    const caches = new FakeCaches().seed(CACHE, {});
    const sw = await start(caches, (url) =>
      url.endsWith('/assets/opaque-1.js') ? basic('?', {}, { type: 'opaque' }) : server({ '/assets/katex-1.js': 'katex' })(url),
    );
    expect(await text(sw.request(swRequest('/assets/katex-1.js')).response)).toBe('katex');
    expect((await sw.request(swRequest('/assets/missing-1.js')).response)?.status).toBe(404);
    await sw.request(swRequest('/assets/opaque-1.js')).response;
    await caches.idle();
    expect(caches.paths(CACHE)).toEqual(['/assets/katex-1.js']);
  });

  it('a full quota does not fail a request that worked', async () => {
    const caches = new FakeCaches().seed(CACHE, {}).seed('gitedit-web-a0', { '/assets/old-1.js': 'a0 chunk' });
    caches.failPuts = true;
    const sw = await start(caches, server({ '/assets/katex-1.js': 'katex' }));
    expect(await text(sw.request(swRequest('/assets/katex-1.js')).response)).toBe('katex');
    expect(await text(sw.request(swRequest('/assets/old-1.js')).response)).toBe('a0 chunk');
    await caches.idle();
    expect(caches.paths(CACHE)).toEqual([]);
  });

  it('leaves to the browser what it must not answer: other methods, other origins, queries, licences and dictionaries', async () => {
    const caches = new FakeCaches().seed(CACHE, { '/assets/index-abc.js': 'main', '/index.html': 'shell' });
    const sw = await start(caches, server());
    const passthrough = [
      swRequest('/assets/index-abc.js', { method: 'POST' }),
      { url: 'https://cdn.example/assets/index-abc.js', method: 'GET', mode: 'cors', destination: '', headers: new Headers() } as unknown as Request,
      swRequest('/assets/index-abc.js?v=2'),
      swRequest('/licenses/react.txt', { mode: 'navigate' }),
      swRequest('/dictionaries/de-DE.dic'),
      swRequest('/build.json'),
    ];
    for (const r of passthrough) expect({ url: r.url, method: r.method, answered: sw.request(r).response !== undefined }).toMatchObject({ answered: false });
    expect(sw.fetch).not.toHaveBeenCalled();
  });
});

describe("the web app's service worker serving repository files to the page that asked (#188)", () => {
  const ASSET = '/repo-asset/r-1/worktree/media/clip.mp4';

  /** A tab whose page answers each asset request with `answer` (or never, for `null`). */
  function page(answer: ((req: RepoAssetRequest) => RepoAssetAnswer) | null) {
    const asked: RepoAssetRequest[] = [];
    const client: Client = {
      postMessage: (message, transfer) => {
        asked.push(message as RepoAssetRequest);
        const port = transfer[0] as MessagePort;
        if (answer) port.postMessage(answer(message as RepoAssetRequest));
      },
    };
    return { client, asked };
  }

  const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i);

  it('asks only the requesting tab and serves its bytes with headers that never let them run', async () => {
    const tab = page(() => ({ ok: true, bytes: bytes(10) }));
    const other = page(() => ({ ok: true, bytes: bytes(1) }));
    const sw = await start(new FakeCaches(), offline, { clients: { tab: tab.client, other: other.client } });
    const r = await sw.request(swRequest(ASSET, { destination: 'video' }), { clientId: 'tab' }).response;
    expect(r?.status).toBe(200);
    expect(new Uint8Array(await r!.arrayBuffer())).toEqual(bytes(10));
    expect(r?.headers.get('Content-Type')).toBe('video/mp4');
    expect(r?.headers.get('Content-Security-Policy')).toBe(REPO_ASSET_CSP);
    expect(r?.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(tab.asked).toEqual([{ type: 'gitedit:repo-asset', repoId: 'r-1', rev: 'worktree', path: 'media/clip.mp4' }]);
    expect(other.asked).toEqual([]);
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('serves the part a video asks for to seek, and 416 for a part past the end', async () => {
    const tab = page(() => ({ ok: true, bytes: bytes(10) }));
    const sw = await start(new FakeCaches(), offline, { clients: { tab: tab.client } });
    const part = await sw.request(swRequest(ASSET, { destination: 'video', headers: { Range: 'bytes=2-4' } }), { clientId: 'tab' }).response;
    expect(part?.status).toBe(206);
    expect(part?.headers.get('Content-Range')).toBe('bytes 2-4/10');
    expect(part?.headers.get('Content-Length')).toBe('3');
    expect([...new Uint8Array(await part!.arrayBuffer())]).toEqual([2, 3, 4]);
    const past = await sw.request(swRequest(ASSET, { destination: 'video', headers: { Range: 'bytes=10-' } }), { clientId: 'tab' }).response;
    expect(past?.status).toBe(416);
    expect(past?.headers.get('Content-Range')).toBe('bytes */10');
  });

  it("passes on the page's refusal (a file that is not there)", async () => {
    const tab = page(() => ({ ok: false, status: 404 }));
    const sw = await start(new FakeCaches(), offline, { clients: { tab: tab.client } });
    expect((await sw.request(swRequest('/repo-asset/r-1/HEAD/img/a.png', { destination: 'image' }), { clientId: 'tab' }).response)?.status).toBe(404);
  });

  it('refuses without asking any page: a malformed or git-folder URL, an SVG loaded as a script, no page that asked', async () => {
    const tab = page(() => ({ ok: true, bytes: bytes(1) }));
    const sw = await start(new FakeCaches(), offline, { clients: { tab: tab.client } });
    const status = async (path: string, destination: string, clientId = 'tab') =>
      (await sw.request(swRequest(path, { destination }), { clientId }).response)?.status;
    expect(await status('/repo-asset/r-1/worktree/.git/config', 'image')).toBe(403);
    expect(await status('/repo-asset/R_1/worktree/a.png', 'image')).toBe(403);
    expect(await status('/repo-asset/r-1/worktree/a.png?x=1', 'image')).toBe(403);
    expect(await status('/repo-asset/r-1/worktree/logo.svg', 'script')).toBe(403);
    expect(await status('/repo-asset/r-1/worktree/clip.mp4', 'document')).toBe(403);
    expect(await status('/repo-asset/r-1/worktree/a.png', 'image', '')).toBe(404);
    expect(await status('/repo-asset/r-1/worktree/a.png', 'image', 'closed-tab')).toBe(404);
    expect(tab.asked).toEqual([]);
  });

  it('answers 504 when the page never answers, instead of holding the request for ever', async () => {
    vi.useFakeTimers();
    const tab = page(null);
    const sw = await start(new FakeCaches(), offline, { clients: { tab: tab.client } });
    const pending = sw.request(swRequest('/repo-asset/r-1/worktree/a.png', { destination: 'image' }), { clientId: 'tab' }).response!;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(tab.asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe(504);
  });
});
