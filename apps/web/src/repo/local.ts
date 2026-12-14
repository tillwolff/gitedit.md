import { GitEditError, type RelPath, type WatchEvent } from '@gitedit/platform';
import type { GitCapabilities, RepoChangeKind } from '@gitedit/git';
import type { LocalDirectoryHandle } from '@gitedit/platform-web';
import { WEB_GIT_CAPS } from './git';

export { LOCAL_DIR, localFolderIdOf, localRootPath } from './paths';

/**
 * The local folder mode in the repo worker (the web plan's "Local folder mode", experimental, Chromium only; F59): a
 * folder of the user's computer, picked on the page (`showDirectoryPicker`) and kept in IndexedDB by an id, is the
 * repository `/local/<id>`. The host (`host.ts`) opens it like an OPFS repository, with these differences:
 *
 * - Read-only for now: git and the working tree, until in-browser commits are safe in a folder desktop git also
 *   writes (`index.lock`, the user's name and email; the web plan's table, docs/specs/web-git-parity.md).
 * - It opens only when the web engine can read it (`inspectLocalRepository`): otherwise `UNSUPPORTED` with the reason.
 * - Line endings: a checkout Git for Windows made with `core.autocrlf=true` (a global setting the browser cannot read)
 *   is recognised on the first status, and the setting is added for the browser (`createLocalIsoGitFs`).
 * - Other programs change it: a watcher (`watchLocalFolder`) reports the working tree's changes to the watches and the
 *   git folder's as `repo-change`.
 */

/** Picked folders by id, as the page kept them (`openLocalFolderStore`; tests pass a map). */
export interface LocalFolders {
  get(id: string): Promise<{ readonly name: string; readonly handle: LocalDirectoryHandle } | undefined>;
}

/** Why a local folder is read-only in this version (`GitCapabilities.readOnlyReason`). */
export const LOCAL_READ_ONLY_REASON =
  'Folders on your computer open read-only in the browser for now. Edit and commit them in the GitEdit.md desktop app, or in your usual tools: changes show up here.';

/** What git can do in a local folder: the web engine's reads; other programs write it too. */
export const LOCAL_GIT_CAPS: GitCapabilities = {
  ...WEB_GIT_CAPS,
  partialClone: false,
  sparseCones: false,
  lazyHistory: false,
  externalWriters: true,
  readOnlyReason: LOCAL_READ_ONLY_REASON,
};

/** `UNSUPPORTED` for a local folder that cannot open (the app's guide: "This folder cannot open in the browser"). */
export const localFolderError = (message: string, details: Record<string, unknown> = {}) =>
  new GitEditError('UNSUPPORTED', message, { details: { reason: 'local-folder', ...details } });

/** `PERMISSION_DENIED` when the browser has not (or no longer) allowed reading the folder. */
export const localPermissionError = (name: string) =>
  new GitEditError('PERMISSION_DENIED', `Allow the browser to read the folder "${name}" when it asks, then open it again.`, {
    details: { reason: 'local-folder-permission' },
    retryable: true,
  });

/**
 * What the polling watcher does not look into: git's objects, logs and other bulky folders (the git folder's small files
 * tell when it changed), and folders no page lives in.
 */
export function localWatchIgnored(path: RelPath, kind: 'file' | 'dir'): boolean {
  if (kind !== 'dir') return false;
  if (path.startsWith('.git/')) return /^\.git\/(objects|logs|lfs|modules|worktrees|hooks|info|rr-cache|fsmonitor--daemon)$/.test(path);
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name === 'node_modules' || name === '.venv' || name === '__pycache__';
}

const GIT_PREFIX = '.git/';

/** Splits watcher events into the working tree's and what changed in the git folder (`null`: nothing there). */
export function splitLocalEvents(events: readonly WatchEvent[]): { worktree: WatchEvent[]; git: RepoChangeKind[] | null } {
  const worktree: WatchEvent[] = [];
  const kinds = new Set<RepoChangeKind>();
  let git = false;
  for (const e of events) {
    if (e.type === 'overflow') {
      worktree.push(e);
      git = true;
      for (const k of ['head', 'index', 'refs', 'config', 'operation', 'fetch', 'locks'] as const) kinds.add(k);
      continue;
    }
    if (e.path !== '.git' && !e.path.startsWith(GIT_PREFIX)) {
      worktree.push(e);
      continue;
    }
    const p = e.path.slice(GIT_PREFIX.length);
    if (p.startsWith('objects/') || p.startsWith('logs/')) continue;
    git = true;
    if (p.endsWith('.lock')) kinds.add('locks');
    if (p === 'HEAD' || p === 'HEAD.lock') kinds.add('head');
    else if (p === 'index' || p === 'index.lock') kinds.add('index');
    else if (p === 'packed-refs' || p.startsWith('refs/')) kinds.add('refs');
    else if (p === 'config' || p === 'config.lock') kinds.add('config');
    else if (p === 'FETCH_HEAD') kinds.add('fetch');
    else if (/^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-merge|rebase-apply)/.test(p)) kinds.add('operation');
  }
  return { worktree, git: git ? [...kinds] : null };
}

/** The git folder's lock files the snapshot reports (another program is writing). */
export const LOCK_FILES = [
  ['index', '.git/index.lock'],
  ['HEAD', '.git/HEAD.lock'],
  ['config', '.git/config.lock'],
] as const;
