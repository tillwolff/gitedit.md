/**
 * What the sandbox origin's service worker (`sw.ts`, served as `/sw.js`) does with each request, as plain functions so
 * they can be tested without a worker. It makes Mermaid, the Word and PowerPoint viewer and draw.io work offline after
 * one online visit, as the web app's own worker does for the app (apps/web `sw-plan.ts`):
 *
 * - `/mermaid/assets/*` and `/office/assets/*` (content-hashed, never changed in place): the cache first. Every file of
 *   both pages is cached at install (the precache list the build writes into `sw.js`), so they work offline at once.
 * - The rest of `/mermaid/`, `/office/` and `/drawio/` (the pages, and draw.io's files, whose names do not change when
 *   our overlay of them does): the network first, so an online visit always gets the deployed files; a good answer is
 *   kept, and offline the kept one answers. draw.io (about 60 MB) is not cached at install: the parts a visit used work
 *   offline afterwards, as the web app's first-use parts do.
 * - A frame opening one of the pages (a navigation) the same way, kept under its path without the query: the app opens
 *   draw.io's page with its settings in the query (`gitedit.html?embed=1&…`), and those may change, but one entry per
 *   page is all the cache ever holds.
 * - Anything else (other origins, non-GET, a query on a file, a path spelled with `//` or percent-encoding, `/sw.js`,
 *   `/offline/`, `/healthz`): not touched. Only one spelling of each path is kept, so a document cannot fill the cache
 *   with `/drawio/x.png?1`, `?2`, … or `/drawio//x.png` (as apps/web, F58 review W1).
 *
 * A new deployment changes `sw.js` (the precache list and a hash of the files are in it). Unlike the app's worker, the
 * new one is active at once, for every frame opened after it: the frames run whatever the server has, as they did
 * before there was a worker. It takes no frame over that is already open (`clients.claim()` stalled draw.io's loading
 * frame in Firefox). The cache of the version before it stays, so a frame of an older app tab still finds that version's hashed chunks; files kept
 * under names that do not change (the pages, draw.io's) come only from the current version's cache, so offline a page
 * never runs with another version's scripts.
 */

/** Every cache of the sandbox origin starts with this; the version follows. */
export const SANDBOX_CACHE_PREFIX = 'gitedit-sandbox-';

/** The prefixes of the pages the worker answers for (apps/web-sandbox `SANDBOX_PATHS`). */
export const SANDBOX_PAGE_PREFIXES = ['/mermaid/', '/office/', '/drawio/'] as const;

/** Content-hashed files, cached on first sight and never fetched again (Vite's `assets/` of the two built pages). */
const HASHED = /^\/(mermaid|office)\/assets\/[^/]+$/;

export type SandboxFetchPlan = 'cache-first' | 'network-first' | 'page' | 'passthrough';

export interface RequestLike {
  readonly method: string;
  readonly mode: string;
  readonly url: string;
}

export const sandboxCacheName = (version: string): string => `${SANDBOX_CACHE_PREFIX}${version}`;

/** See the module comment. `origin` is the worker's own origin. */
export function planSandboxFetch(request: RequestLike, origin: string): SandboxFetchPlan {
  if (request.method !== 'GET') return 'passthrough';
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return 'passthrough';
  }
  if (url.origin !== origin) return 'passthrough';
  // One key per file: the server answers `/drawio//x` and `/drawio/%78` with `/drawio/x` (nginx merges slashes and
  // decodes), so such spellings would each be kept apart and could fill the cache. None of the pages asks for one.
  if (!canonicalPath(url.pathname)) return 'passthrough';
  const page = SANDBOX_PAGE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
  if (request.mode === 'navigate') return page ? 'page' : 'passthrough';
  // Not `url.search`: it is empty for a bare `?`, which the Cache API still keys apart.
  if ((request.url.split('#')[0] ?? '').includes('?')) return 'passthrough';
  if (HASHED.test(url.pathname)) return 'cache-first';
  return page ? 'network-first' : 'passthrough';
}

/**
 * Whether `pathname` is spelled the one way the pages ask for their files: no empty segment (`//`), no percent-encoding,
 * no backslash. (`URL` already resolves `.` and `..` segments.)
 */
export function canonicalPath(pathname: string): boolean {
  return !pathname.includes('//') && !pathname.includes('%') && !pathname.includes('\\');
}

/** Where a page (a navigation, `page`) is kept: its URL without the query and the fragment. */
export function pageCacheKey(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

/** Whether `name` is one of the sandbox origin's caches. */
export function isSandboxCache(name: string): boolean {
  return name.startsWith(SANDBOX_CACHE_PREFIX);
}

/**
 * The caches to delete when version `current` starts: the sandbox's caches of other versions except the newest of them
 * (a frame of an older app tab may still load its chunks), never other caches of the origin. `names` is in creation
 * order, as `caches.keys()` lists them.
 */
export function staleSandboxCaches(names: readonly string[], current: string): string[] {
  const older = names.filter((n) => isSandboxCache(n) && n !== current);
  return older.slice(0, -1);
}

/** Whether a fetched answer may be kept: a whole, good answer of this origin (no error page, redirect or opaque one). */
export function keepable(response: { readonly status: number; readonly type: string; readonly redirected: boolean }): boolean {
  // A redirected answer would fail a navigation that later gets it from the cache.
  return response.status === 200 && response.type === 'basic' && !response.redirected;
}

/**
 * How many files the install fetches at once. `cache.addAll()` asks for every file at the same moment (over 100 for
 * Mermaid and the viewer), which takes every connection the browser keeps to this origin: a frame opened meanwhile, such
 * as draw.io's while the user edits a diagram, waited behind them (Firefox, beta checks of 2026-12-16). A few at a time
 * leaves room for the frames.
 */
export const PRECACHE_CONCURRENCY = 2;

/**
 * Caches `paths` with at most `concurrency` requests at a time, as `cache.addAll()` would (every answer must be
 * {@link keepable}, else it rejects and the install fails, to be tried again on the next visit).
 */
export async function precacheGently(
  paths: readonly string[],
  fetchOne: (path: string) => Promise<Response>,
  put: (path: string, response: Response) => Promise<void>,
  concurrency = PRECACHE_CONCURRENCY,
): Promise<void> {
  const queue = [...paths];
  const worker = async () => {
    try {
      for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
        const response = await fetchOne(path);
        if (!keepable(response)) throw new TypeError(`${path}: ${response.status}`);
        await put(path, response);
      }
    } catch (err) {
      queue.length = 0; // the other requests stop too: the install failed
      throw err;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, paths.length)) }, worker));
}
