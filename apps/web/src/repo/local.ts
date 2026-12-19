import { GitEditError, type RelPath, type WatchEvent } from '@gitedit/platform';
import type { GitCapabilities, RepoChangeKind } from '@gitedit/git';
import type { LocalDirectoryHandle, OpfsDirectoryHandle } from '@gitedit/platform-web';
import { WEB_GIT_CAPS } from './git';

export { LOCAL_DIR, localFolderIdOf, localRootPath } from './paths';

/**
 * The local folder mode in the repo worker (the web plan's "Local folder mode", experimental, Chromium only; F59): a
 * folder of the user's computer, picked on the page (`showDirectoryPicker`) and kept in IndexedDB by an id, is the
 * repository `/local/<id>`. The host (`host.ts`) opens it like an OPFS repository, with these differences:
 *
 * - Its files are edited in place once the browser may change the folder (`readwrite` permission); with read access
 *   only, it opens read-only ({@link LOCAL_READ_ONLY_REASON}).
 * - Git writes (stage, commit, branches, discard; D-61's write phase) first take desktop git's own `index.lock`
 *   ({@link takeGitLocks}), refuse while another program holds it, and check before every write in the git folder that
 *   the lock is still theirs and the index did not change. A repository git in the browser reads but does not write
 *   (an index of version 4, a sparse checkout, a file marked skip-worktree or assume-unchanged) or an unfinished merge
 *   keep git read-only (`localGitWriteBlocker`).
 *   Fetch, pull and push stay with the user's usual git tools ({@link LOCAL_REMOTE_REASON}).
 * - It opens only when the web engine can read it (`inspectLocalRepository`): otherwise `UNSUPPORTED` with the reason.
 * - Line endings: a checkout Git for Windows made with `core.autocrlf=true` (a global setting the browser cannot read)
 *   is recognised on the first status, and the setting is added for the browser (`createLocalIsoGitFs`). Files git
 *   writes back get the line endings git would give them (`.gitattributes`, `core.autocrlf`, `core.eol`).
 * - Git LFS files are compared with their pointers; the browser does not stage or write them.
 * - Other programs change it: a watcher (`watchLocalFolder`) reports the working tree's changes to the watches and the
 *   git folder's as `repo-change`.
 */

/** Picked folders by id, as the page kept them (`openLocalFolderStore`; tests pass a map). */
export interface LocalFolders {
  get(id: string): Promise<{ readonly name: string; readonly handle: LocalDirectoryHandle } | undefined>;
}

/** Why a local folder the browser may only read is read-only (`GitCapabilities.readOnlyReason`). */
export const LOCAL_READ_ONLY_REASON =
  'The browser may read this folder but not change it. To edit here, open the folder again from the start page and allow the browser to edit its files.';

/** Why fetch, pull and push do not run in a local folder (`UNSUPPORTED`, reason `local-folder-remote`). */
export const LOCAL_REMOTE_REASON =
  'Fetch, pull and push this folder with your usual git tool or the GitEdit.md desktop app. Your commits from the browser are in the folder already.';

/** What git can do in a local folder: the web engine's reads and local writes; other programs write it too. */
export const LOCAL_GIT_CAPS: GitCapabilities = {
  ...WEB_GIT_CAPS,
  partialClone: false,
  sparseCones: false,
  lazyHistory: false,
  externalWriters: true,
};

/** {@link LOCAL_GIT_CAPS} of a folder the browser may only read. */
export const LOCAL_GIT_CAPS_READ_ONLY: GitCapabilities = { ...LOCAL_GIT_CAPS, readOnlyReason: LOCAL_READ_ONLY_REASON };

/** `UNSUPPORTED` for a local folder that cannot open (the app's guide: "This folder cannot open in the browser"). */
export const localFolderError = (message: string, details: Record<string, unknown> = {}) =>
  new GitEditError('UNSUPPORTED', message, { details: { reason: 'local-folder', ...details } });

/** `PERMISSION_DENIED` when the browser has not (or no longer) allowed reading the folder. */
export const localPermissionError = (name: string) =>
  new GitEditError('PERMISSION_DENIED', `Allow the browser to edit the files in "${name}" when it asks, then open it again.`, {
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

/**
 * git's lock files a git write in a local folder holds, by the file they guard, relative to `.git` (`index`, `HEAD`,
 * `config`, `packed-refs`, `refs/heads/<branch>`): the lock is that path with `.lock`.
 */
export type GitLockName = string;

/** A lock file the browser made: its path in `.git` (`index.lock`, `refs/heads/x.lock`) and its time when made. */
export interface GitLockRecord {
  readonly file: string;
  readonly made: number;
}

/** Locks {@link takeGitLocks} holds until {@link HeldGitLocks.release}. */
export interface HeldGitLocks {
  /** The lock files' paths (`.git/index.lock`, …), for the snapshot, which does not report them as another program's. */
  readonly paths: readonly string[];
  /** What to keep until the locks are gone: a tab closed in the middle leaves them, and the next write removes them. */
  readonly records: readonly GitLockRecord[];
  /**
   * Whether every lock is still the browser's: there, still empty (git writes the new file into its lock) and not
   * created again since (another program that took the same lock in the same moment).
   */
  intact(): Promise<boolean>;
  /**
   * Removes the locks that are still the browser's; another program's are left alone. Returns the ones of the
   * browser's that could not be removed (still there: a virus scanner holding the file, say).
   */
  release(): Promise<GitLockRecord[]>;
}

const domName = (e: unknown) => (typeof e === 'object' && e !== null && 'name' in e ? String((e as { name: unknown }).name) : '');

/** `LOCKED`: another program holds one of git's locks in the folder. */
export const gitLockHeldError = (path: string) =>
  new GitEditError(
    'LOCKED',
    `Another program is using git in this folder (${path} exists). Try again when it is done. If no git program is running, delete ${path} and try again.`,
    { retryable: true, details: { reason: 'local-git-lock', path } },
  );

/** The folder a lock file is in (`refs/heads/x.lock`), made where git would make it with `create`; `null` if missing. */
async function lockFolder(gitDir: OpfsDirectoryHandle, file: string, create: boolean): Promise<{ dir: OpfsDirectoryHandle; name: string } | null> {
  const parts = file.split('/');
  let dir = gitDir;
  for (const part of parts.slice(0, -1)) {
    try {
      dir = await dir.getDirectoryHandle(part, { create });
    } catch (e) {
      if (!create && (domName(e) === 'NotFoundError' || domName(e) === 'TypeMismatchError')) return null;
      throw new GitEditError('IO_ERROR', `Could not reach .git/${file}.`, { cause: e });
    }
  }
  return { dir, name: parts[parts.length - 1]! };
}

/** Whether the lock file is still the one the browser made: there, empty, and with the time it had when made. */
async function stillOurs(at: { dir: OpfsDirectoryHandle; name: string }, made: number): Promise<boolean> {
  try {
    const f = await (await at.dir.getFileHandle(at.name)).getFile();
    return f.size === 0 && f.lastModified === made;
  } catch {
    return false;
  }
}

/** Removes the lock files in `records` that are still the browser's; returns those that stay (see {@link HeldGitLocks.release}). */
export async function releaseGitLocks(gitDir: OpfsDirectoryHandle, records: readonly GitLockRecord[]): Promise<GitLockRecord[]> {
  const left: GitLockRecord[] = [];
  for (const r of records) {
    const at = await lockFolder(gitDir, r.file, false).catch(() => null);
    if (!at || !(await stillOurs(at, r.made))) continue;
    const remove = () =>
      at.dir.removeEntry(at.name).then(
        () => true,
        () => false,
      );
    // Once more after a moment: a virus scanner may hold the new file briefly on Windows.
    if (!(await remove()) && !(await new Promise((res) => setTimeout(res, 100)).then(remove)) && (await stillOurs(at, r.made))) left.push(r);
  }
  return left;
}

/**
 * Takes git's lock files (`<name>.lock` in `.git`) the way git does before it changes the index, refs or config, so
 * that desktop git waits for the browser (git refuses to write while the lock exists) and the browser for git:
 * `LOCKED` when one exists already. The File System Access API has no exclusive create, so this is check, then create
 * without writing (an empty file): when git creates the same lock in between, the browser never overwrites git's,
 * and {@link HeldGitLocks.intact} finds it changed (git fills its lock before it renames it into place).
 */
export async function takeGitLocks(gitDir: OpfsDirectoryHandle, names: readonly GitLockName[]): Promise<HeldGitLocks> {
  const files = [...new Set(names)].map((n) => `${n}.lock`);
  const taken: GitLockRecord[] = [];
  const isThere = async (file: string): Promise<boolean> => {
    const at = await lockFolder(gitDir, file, false);
    if (!at) return false;
    try {
      await at.dir.getFileHandle(at.name);
      return true;
    } catch (e) {
      // A folder of that name keeps git out too.
      if (domName(e) === 'TypeMismatchError') return true;
      if (domName(e) === 'NotFoundError') return false;
      throw new GitEditError('IO_ERROR', `Could not check .git/${file}.`, { cause: e });
    }
  };
  try {
    for (const file of files) {
      if (await isThere(file)) throw gitLockHeldError(`.git/${file}`);
      const at = (await lockFolder(gitDir, file, true))!;
      const made = await (await at.dir.getFileHandle(at.name, { create: true })).getFile();
      // Not empty right away: another program took the same lock in the same moment, and it is not the browser's.
      if (made.size !== 0) throw gitLockHeldError(`.git/${file}`);
      taken.push({ file, made: made.lastModified });
    }
  } catch (e) {
    await releaseGitLocks(gitDir, taken);
    if (e instanceof GitEditError) throw e;
    throw new GitEditError('IO_ERROR', "Could not take git's lock in this folder.", { cause: e, retryable: true });
  }
  return {
    paths: files.map((f) => `.git/${f}`),
    records: taken,
    async intact() {
      for (const t of taken) {
        const at = await lockFolder(gitDir, t.file, false).catch(() => null);
        if (!at || !(await stillOurs(at, t.made))) return false;
      }
      return true;
    },
    release: () => releaseGitLocks(gitDir, taken),
  };
}

/** The checksum at the end of an index file (hex), which changes with every write of it; `null` without an index. */
export function indexChecksum(bytes: Uint8Array | null): string | null {
  if (!bytes || bytes.length < 32) return null;
  return Array.from(bytes.subarray(bytes.length - 20), (x) => x.toString(16).padStart(2, '0')).join('');
}

/** The browser's native line ending (`core.eol=native`): CRLF on Windows. */
export function nativeEolOf(nav: { readonly platform?: string; readonly userAgentData?: { readonly platform?: string } } | undefined): 'lf' | 'crlf' {
  const platform = nav?.userAgentData?.platform ?? nav?.platform ?? '';
  return /^win/i.test(platform) ? 'crlf' : 'lf';
}
