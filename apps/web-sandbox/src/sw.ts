/**
 * The sandbox origin's service worker (served as `/sw.js`, scope `/`): Mermaid, the Word and PowerPoint viewer and
 * draw.io offline after one online visit (D-60). What it does with each request is decided in `sw-plan.ts`; `build.mjs`
 * bundles this file and writes the precache list and the version into it, so every deployment that changes a page
 * changes `sw.js`. The web app registers it through `/offline/index.html`, which it frames once a repository (or the
 * demo) opens (apps/web `sandbox-offline.ts`); the pages themselves cannot (the viewer's CSP has `worker-src 'none'`).
 *
 * It holds no user data: the frames get documents and diagrams from the app through messages, never as requests to
 * this origin, so the caches hold only the files the build made and draw.io's.
 */
import { isSandboxCache, keepable, pageCacheKey, planSandboxFetch, precacheGently, sandboxCacheName, staleSandboxCaches } from './sw-plan';

/** Replaced at build time (build.mjs): the paths to cache at install and a hash of every file of the build. */
declare const __GITEDIT_SANDBOX_PRECACHE__: readonly string[];
declare const __GITEDIT_SANDBOX_SW_VERSION__: string;

// The worker globals this file uses (the project compiles with the DOM library, which has no worker event types).
interface ExtendableEventLike extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(r: Promise<Response>): void;
}
interface ServiceWorkerScopeLike {
  readonly location: { readonly origin: string };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', l: (e: ExtendableEventLike) => void): void;
  addEventListener(type: 'fetch', l: (e: FetchEventLike) => void): void;
}

const scope = globalThis as unknown as ServiceWorkerScopeLike;
const CACHE = sandboxCacheName(__GITEDIT_SANDBOX_SW_VERSION__);

scope.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      // A few at a time, not addAll's all at once: the frames this origin serves meanwhile get their files (sw-plan.ts).
      const cache = await caches.open(CACHE);
      try {
        await precacheGently(
          __GITEDIT_SANDBOX_PRECACHE__,
          (path) => fetch(path),
          (path, response) => cache.put(path, response),
        );
      } catch (err) {
        // Nothing half-filled stays behind for a later version to keep as "the version before" (staleSandboxCaches).
        await caches.delete(CACHE).catch(() => {});
        throw err;
      }
      // The frames run what the server has (sw-plan.ts): no waiting for older frames to close.
      await scope.skipWaiting();
    })(),
  );
});

scope.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      try {
        for (const name of staleSandboxCaches(await caches.keys(), CACHE)) await caches.delete(name);
      } catch {
        // The next version tries again.
      }
      // No `clients.claim()`: taking over a frame that is still loading (draw.io, with its synchronous requests) stalled
      // it in Firefox (beta checks, 2026-12-16). Every frame opened after this is controlled anyway.
    })(),
  );
});

/**
 * `request` from this version's cache, else (`olderToo`, content-hashed files only) from the version before: a frame of
 * an older app tab. Files whose names do not change never come from another version (sw-plan.ts).
 */
async function fromCaches(request: Request | string, olderToo = false): Promise<Response | undefined> {
  // `ignoreVary`: the install's requests carry no `Origin`, the pages' module scripts do; these files never vary.
  const cached = await (await caches.open(CACHE)).match(request, { ignoreVary: true });
  if (cached || !olderToo) return cached;
  for (const name of await caches.keys()) {
    if (name === CACHE || !isSandboxCache(name)) continue;
    const older = await (await caches.open(name)).match(request, { ignoreVary: true });
    if (older) return older;
  }
  return undefined;
}

/** Keeps a good answer in this version's cache. Best effort: a full quota must not fail a request that worked. */
function keep(request: Request | string, response: Response): void {
  if (!keepable(response)) return;
  const copy = response.clone();
  void caches
    .open(CACHE)
    .then((cache) => cache.put(request, copy))
    .catch(() => {});
}

async function cacheFirst(request: Request): Promise<Response> {
  const cached = await fromCaches(request, true);
  if (cached) return cached;
  const response = await fetch(request);
  keep(request, response);
  return response;
}

/** From the network, kept under `key`; offline, the kept answer. */
async function networkFirst(request: Request, key: Request | string = request): Promise<Response> {
  try {
    const response = await fetch(request);
    keep(key, response);
    return response;
  } catch (err) {
    const cached = await fromCaches(key);
    if (cached) return cached;
    throw err;
  }
}

scope.addEventListener('fetch', (e) => {
  const plan = planSandboxFetch(e.request, scope.location.origin);
  if (plan === 'cache-first') e.respondWith(cacheFirst(e.request));
  else if (plan === 'network-first') e.respondWith(networkFirst(e.request));
  else if (plan === 'page') e.respondWith(networkFirst(e.request, pageCacheKey(e.request.url)));
});
