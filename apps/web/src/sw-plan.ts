/**
 * What the service worker (`sw.ts`) does with each request, as plain functions so they can be tested without a worker.
 *
 * - Navigations (`/`, `/demo`, a reload): the network first, so an online visit always gets the newest `index.html`;
 *   offline, the `index.html` cached at install, whose assets are cached too. The app works offline after one visit.
 * - `/assets/*` (content-hashed, never changed in place) and the other precached files (icons, manifest): the cache
 *   first. Assets that are not precached (third-party parts a visit may never use, see `precache.ts`) are
 *   cached the first time they load.
 * - `/repo-asset/*` (an image of a repository, `repo-assets.ts`): answered by the page that asked, from its repo worker.
 * - `/licenses/*` (the licence texts About links) and anything else (other origins, non-GET, unknown paths): not touched, the browser fetches it as without a worker.
 *
 * A new deployment changes `sw.js` (the precache list and the version are in it), the browser installs the new worker
 * next to the old one, and it takes over once every tab of the old version is closed (no `skipWaiting`: a running old
 * page keeps finding its lazily loaded chunks in the old cache). The "Reload to update" prompt comes later.
 */

import { SW_REPO_ASSET_PREFIX } from './sw-assets';

/** Every cache of the web app starts with this; the version follows. */
export const CACHE_PREFIX = 'gitedit-web-';

/** Where the web app serves its licence texts (`third-party.ts`): never answered by the worker. */
export const LICENSES_PREFIX = '/licenses/';

/** The file a navigation falls back to offline. */
export const SHELL_PATH = '/index.html';

export type FetchPlan = 'shell' | 'cache-first' | 'repo-asset' | 'passthrough';

export interface RequestLike {
  readonly method: string;
  readonly mode: string;
  readonly url: string;
}

export const cacheName = (version: string): string => `${CACHE_PREFIX}${version}`;

/** See the module comment. `origin` is the worker's own origin, `precache` the precached paths (`/assets/x.js`). */
export function planFetch(request: RequestLike, origin: string, precache: ReadonlySet<string>): FetchPlan {
  if (request.method !== 'GET') return 'passthrough';
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return 'passthrough';
  }
  if (url.origin !== origin) return 'passthrough';
  // The licence texts (About links them): from the server, never the app in their place (offline: the browser says so).
  if (url.pathname.startsWith(LICENSES_PREFIX)) return 'passthrough';
  if (request.mode === 'navigate') return 'shell';
  if (url.pathname.startsWith('/assets/') || precache.has(url.pathname)) return 'cache-first';
  if (url.pathname.startsWith(SW_REPO_ASSET_PREFIX)) return 'repo-asset';
  return 'passthrough';
}

/** The caches an activated worker deletes: the web app's caches of other versions (never other caches of the origin). */
export function staleCaches(names: readonly string[], current: string): string[] {
  return names.filter((n) => n.startsWith(CACHE_PREFIX) && n !== current);
}

/** The page's "Reload to update" message (`web-shell.ts` `SKIP_WAITING`). */
export function isSkipWaiting(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'skip-waiting';
}
