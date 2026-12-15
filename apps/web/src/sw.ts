/**
 * The web app's service worker (served as `/sw.js`, scope `/`): the app shell offline after one visit. What it does
 * with each request is decided in `sw-plan.ts`; vite.config.ts (`serviceWorkerPlugin`) builds this file as its own
 * entry and writes the precache list and the version into it, so every deployment changes `sw.js`.
 *
 * It holds no user data: repositories and settings live in the origin's storage (OPFS, IndexedDB), never in these
 * caches, and deleting a cache only means the next visit downloads the app again.
 *
 * A new version installs next to the running one and waits until every tab of the old one is closed, unless the page
 * asks it to take over (`skip-waiting`, the app's "Reload to update", `register-sw.ts`). It never skips waiting on its
 * own, so a tab never loads half its files from one version and half from the other.
 */
import type { RepoAssetAnswer, RepoAssetRequest } from './repo-assets';
import { parseByteRange, parseRepoAssetUrl, repoAssetAllowed, repoAssetHeaders, SW_REPO_ASSET_REQUEST } from './sw-assets';
import { cacheName, isAppCache, isSkipWaiting, planFetch, SHELL_PATH, staleCaches } from './sw-plan';

/** Replaced at build time (vite.config.ts): the paths to cache at install and a hash of them and `index.html`. */
declare const __GITEDIT_PRECACHE__: readonly string[];
declare const __GITEDIT_SW_VERSION__: string;

// The worker globals this file uses (the project compiles with the DOM library, which has no worker event types).
interface ExtendableEventLike extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  readonly clientId: string;
  respondWith(r: Promise<Response>): void;
}
interface ClientLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
}
interface ExtendableMessageEventLike extends ExtendableEventLike {
  readonly data: unknown;
  readonly origin: string;
}
interface ServiceWorkerScopeLike {
  readonly location: { readonly origin: string };
  readonly clients: {
    claim(): Promise<void>;
    get(id: string): Promise<ClientLike | undefined>;
    matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly unknown[]>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', l: (e: ExtendableEventLike) => void): void;
  addEventListener(type: 'fetch', l: (e: FetchEventLike) => void): void;
  addEventListener(type: 'message', l: (e: ExtendableMessageEventLike) => void): void;
}

const scope = globalThis as unknown as ServiceWorkerScopeLike;
const PRECACHE = new Set(__GITEDIT_PRECACHE__);
const CACHE = cacheName(__GITEDIT_SW_VERSION__);

scope.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([...PRECACHE])));
});

/** Deletes the caches of older versions no open tab may still need (`staleCaches`). Best effort. */
async function deleteStaleCaches(): Promise<void> {
  try {
    const windows = (await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })).length;
    for (const name of staleCaches(await caches.keys(), CACHE, windows)) await caches.delete(name);
  } catch {
    // The next start or navigation tries again.
  }
}

scope.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      await deleteStaleCaches();
      // The first visit's page is controlled at once, so it works offline without a reload.
      await scope.clients.claim();
    })(),
  );
});

async function shell(request: Request): Promise<Response> {
  try {
    return await fetch(request);
  } catch (err) {
    const cached = await caches.match(SHELL_PATH, { cacheName: CACHE, ignoreVary: true });
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirst(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE);
  // `ignoreVary`: the install's requests carry no `Origin`, the page's module scripts (`crossorigin`) do; a server that
  // sends `Vary: Origin` or `Vary: Accept-Encoding` must not make the cached copy unusable. These files never vary.
  const cached = await cache.match(request, { ignoreVary: true });
  if (cached) return cached;
  // A tab of an older version (another tab took "Reload to update") finds its chunks in that version's cache.
  for (const name of await caches.keys()) {
    if (name === CACHE || !isAppCache(name)) continue;
    const older = await (await caches.open(name)).match(request, { ignoreVary: true });
    if (older) {
      // Kept in this version's cache too, so it is found at once next time and stays once the older cache goes.
      void cache.put(request, older.clone()).catch(() => {});
      return older;
    }
  }
  const response = await fetch(request);
  // Content-hashed assets never change, so a whole, good answer is kept (one not precached: loaded on first use). Keeping
  // it is best effort: a full quota or a browser without storage must not fail a request that worked.
  if (response.status === 200 && response.type === 'basic') void cache.put(request, response.clone()).catch(() => {});
  return response;
}

/** How long the page may take to read an asset before the request fails. */
const ASSET_TIMEOUT_MS = 30_000;

/**
 * An image of a repository (`repo-assets.ts`): the page that asked reads it from its repo worker. Only that page can
 * answer, so an asset never comes from another tab's repository.
 */
async function repoAsset(e: FetchEventLike): Promise<Response> {
  const target = parseRepoAssetUrl(e.request.url, scope.location.origin);
  if (!target || !repoAssetAllowed(target.path, e.request.destination)) return new Response(null, { status: 403 });
  const client = e.clientId ? await scope.clients.get(e.clientId) : undefined;
  if (!client) return new Response(null, { status: 404 });
  const channel = new MessageChannel();
  const answer = new Promise<RepoAssetAnswer>((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, status: 504 }), ASSET_TIMEOUT_MS);
    channel.port1.addEventListener(
      'message',
      (m: MessageEvent<RepoAssetAnswer>) => {
        clearTimeout(timer);
        resolve(m.data);
      },
      { once: true },
    );
    channel.port1.start();
  });
  const request: RepoAssetRequest = { type: SW_REPO_ASSET_REQUEST, ...target };
  client.postMessage(request, [channel.port2]);
  const a = await answer;
  channel.port1.close();
  if (!a.ok) return new Response(null, { status: a.status });
  const size = a.bytes.byteLength;
  const headers = repoAssetHeaders(target.path, target.rev, size);
  // Video and audio ask for parts to seek (`Range`); without a 206 some browsers cannot seek or play at all. Only GET
  // requests come here (`planFetch`).
  const range = parseByteRange(e.request.headers.get('Range'), size);
  if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'Content-Length': '0', 'Content-Range': `bytes */${size}` } });
  if (range) {
    const part = a.bytes.subarray(range.start, range.end + 1);
    return new Response(part, {
      status: 206,
      headers: { ...headers, 'Content-Length': String(part.byteLength), 'Content-Range': `bytes ${range.start}-${range.end}/${size}` },
    });
  }
  return new Response(a.bytes, { status: 200, headers });
}

// "Reload to update": the page asks this waiting version to take over (only pages of this origin can post here).
scope.addEventListener('message', (e) => {
  if (isSkipWaiting(e.data)) e.waitUntil(scope.skipWaiting());
});

scope.addEventListener('fetch', (e) => {
  const plan = planFetch(e.request, scope.location.origin, PRECACHE);
  if (plan === 'shell') {
    e.respondWith(shell(e.request));
    // A tab navigates: a cache kept for another tab of an older version may not be needed any more.
    e.waitUntil(deleteStaleCaches());
  } else if (plan === 'cache-first') e.respondWith(cacheFirst(e.request));
  else if (plan === 'repo-asset') e.respondWith(repoAsset(e));
});
