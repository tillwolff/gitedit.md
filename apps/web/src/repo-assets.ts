/**
 * Repository assets in the web app (FR-MD-08; the desktop's `gitedit-asset://` scheme, D-60): images and other media of
 * the repository a page shows load from `/repo-asset/<repoId>/<rev|worktree>/<path>` on the app's own origin. The
 * service worker (`sw.ts`) answers those requests: it asks the page that made the request, which reads the bytes from
 * its repo worker (the working tree, or git at a revision) and hands them back. Nothing else answers these paths, so
 * without the service worker (the dev server) repository images do not load.
 *
 * The service worker's side is `sw-assets.ts` (it is built on its own, so it shares no module with the page). As on the
 * desktop, only media are served with their type (everything else is `application/octet-stream`), SVG only as
 * an image, every answer with a CSP that runs nothing and gives it an opaque origin (`sandbox`), and `nosniff`. A
 * navigation to such a path gets the app instead (`sw-plan.ts` answers navigations first), so a repository file never
 * opens as a document of the app's origin.
 */

export const REPO_ASSET_PREFIX = '/repo-asset/';

/** The message the service worker posts to the page for each asset, with a `MessagePort` for the answer. */
export const REPO_ASSET_REQUEST = 'gitedit:repo-asset';

export interface RepoAssetRequest {
  readonly type: typeof REPO_ASSET_REQUEST;
  readonly repoId: string;
  /** `worktree`, or a revision git understands (a commit, `:` for the index, `HEAD`). */
  readonly rev: string;
  readonly path: string;
}

/** The page's answer: the bytes, or the status the request gets (404 when the file is not there). */
export type RepoAssetAnswer = { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> } | { readonly ok: false; readonly status: number };

/** The URL of `path` at `rev` (`null`: the working tree), as `pages.assetUrl` gives it (`RealServicesDeps.assetUrl`). */
export function repoAssetUrl(repoId: string, rev: string | null, path: string): string {
  const encoded = path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  return `${REPO_ASSET_PREFIX}${encodeURIComponent(repoId)}/${rev === null ? 'worktree' : encodeURIComponent(rev)}/${encoded}`;
}

export const isRepoAssetRequest = (data: unknown): data is RepoAssetRequest =>
  typeof data === 'object' &&
  data !== null &&
  (data as { type?: unknown }).type === REPO_ASSET_REQUEST &&
  typeof (data as { repoId?: unknown }).repoId === 'string' &&
  typeof (data as { rev?: unknown }).rev === 'string' &&
  typeof (data as { path?: unknown }).path === 'string';
