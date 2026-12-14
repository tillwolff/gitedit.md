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
import { cacheName, isSkipWaiting, planFetch, SHELL_PATH, staleCaches } from './sw-plan';

/** Replaced at build time (vite.config.ts): the paths to cache at install and a hash of them and `index.html`. */
declare const __GITEDIT_PRECACHE__: readonly string[];
declare const __GITEDIT_SW_VERSION__: string;

// The worker globals this file uses (the project compiles with the DOM library, which has no worker event types).
interface ExtendableEventLike extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(r: Promise<Response>): void;
}
interface ExtendableMessageEventLike extends ExtendableEventLike {
  readonly data: unknown;
  readonly origin: string;
}
interface ServiceWorkerScopeLike {
  readonly location: { readonly origin: string };
  readonly clients: { claim(): Promise<void> };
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

scope.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const name of staleCaches(await caches.keys(), CACHE)) await caches.delete(name);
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
  const response = await fetch(request);
  // Content-hashed assets never change, so a whole, good answer is kept (one not precached: loaded on first use). Keeping
  // it is best effort: a full quota or a browser without storage must not fail a request that worked.
  if (response.status === 200 && response.type === 'basic') void cache.put(request, response.clone()).catch(() => {});
  return response;
}

// "Reload to update": the page asks this waiting version to take over (only pages of this origin can post here).
scope.addEventListener('message', (e) => {
  if (isSkipWaiting(e.data)) e.waitUntil(scope.skipWaiting());
});

scope.addEventListener('fetch', (e) => {
  const plan = planFetch(e.request, scope.location.origin, PRECACHE);
  if (plan === 'shell') e.respondWith(shell(e.request));
  else if (plan === 'cache-first') e.respondWith(cacheFirst(e.request));
});
