import { ValueStore, type Observable } from '@gitedit/platform';
import type { AssetVersions, RepoPath } from './types';

/**
 * Cache-busting tokens of asset URLs (`pages.assetUrl`, `pages.assetVersions`; FR-MD-08, FR-DIO-05, FR-REPO-09).
 *
 * The renderer keeps an image it loaded by its URL (Chromium's memory cache, and every `<img>` that stays in the DOM),
 * whatever the response's `Cache-Control` says, so a file that changed on disk under the same URL kept showing its old
 * picture: in Read, Edit, the Source preview and above all in diffs, whose blocks do not change when only an image does.
 * Every change therefore gets a token of its own, which `assetUrl` appends as `?v=<token>` (the only query the desktop
 * asset scheme accepts).
 */

/** A full object id names fixed bytes: its URL needs no token. */
const FULL_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export const NO_ASSET_VERSIONS: AssetVersions = Object.freeze({ files: new Map<string, string>(), worktree: null, revs: null });

/** The key of a working-tree file in {@link AssetVersions.files}. */
export function assetKey(path: RepoPath): string {
  return path.toLowerCase();
}

/**
 * Whether a file change reported as `changed` concerns `path`, in any case: the watcher reports the case on disk, which
 * can differ from git's or a page's on Windows and macOS. (On a case-sensitive file system that only refetches more.)
 */
export function sameAssetPath(changed: RepoPath, path: RepoPath): boolean {
  return assetKey(changed) === assetKey(path);
}

/**
 * The token of `path` at `rev` (`null`: the working tree), `undefined` when its URL needs none. A folder that changed
 * as a whole (moved in, deleted, replaced: the watcher may name only the folder) gives its token to the files below it;
 * the nearest entry is the newest ({@link AssetVersionStore.files} drops the entries below a path it sets).
 */
export function assetToken(v: AssetVersions, path: RepoPath, rev: string | null = null): string | undefined {
  if (rev !== null) return FULL_OID.test(rev) ? undefined : (v.revs ?? undefined);
  if (v.files.size > 0) {
    for (let key = assetKey(path); key !== ''; key = key.slice(0, Math.max(0, key.lastIndexOf('/')))) {
      const token = v.files.get(key);
      if (token !== undefined) return token;
    }
  }
  return v.worktree ?? undefined;
}

/** Whether the URL of `path` at `rev` differs between two snapshots. */
export function assetChanged(prev: AssetVersions, next: AssetVersions, path: RepoPath, rev: string | null = null): boolean {
  return assetToken(prev, path, rev) !== assetToken(next, path, rev);
}

/** `url?v=<token>` (an existing token is replaced); `url` without a token, and for `data:` / `blob:` URLs and `''`. */
export function versionedAssetUrl(url: string, token: string | undefined): string {
  if (!token || !url || /^(data|blob):/.test(url)) return url;
  const q = url.indexOf('?');
  return `${q < 0 ? url : url.slice(0, q)}?v=${token}`;
}

/** The writable side of {@link AssetVersions}: what changed, and the snapshot views subscribe to. */
export class AssetVersionStore {
  readonly #store = new ValueStore<AssetVersions>(NO_ASSET_VERSIONS);
  /** Starts at the clock, so a token is not used again after a reload of the window. */
  #seq = Date.now();

  readonly value: Observable<AssetVersions> = this.#store;

  get(): AssetVersions {
    return this.#store.get();
  }

  /**
   * Working-tree files or folders changed (on disk, or written here): each gets a new token, or `token` (a blob id: the
   * same bytes may keep their URL). The entries below a path go: its token is newer ({@link assetToken}).
   */
  files(paths: readonly RepoPath[], token?: string): void {
    if (paths.length === 0) return;
    const v = this.#store.get();
    const files = new Map(v.files);
    for (const p of paths) {
      const key = assetKey(p);
      for (const k of files.keys()) if (k.startsWith(`${key}/`)) files.delete(k);
      files.set(key, token ?? this.#next());
    }
    this.#store.set({ ...v, files });
  }

  /** Any working-tree file may have changed (a checkout, a burst of changes the watcher did not name, another repository). */
  worktree(): void {
    this.#store.set({ ...this.#store.get(), files: new Map(), worktree: this.#next() });
  }

  /** The index, HEAD or a branch moved: assets at `:` or a named revision may have other bytes now. */
  revs(): void {
    this.#store.set({ ...this.#store.get(), revs: this.#next() });
  }

  #next(): string {
    return (++this.#seq).toString(16);
  }
}
