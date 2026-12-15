import picomatch from 'picomatch';
import {
  GitEditError,
  isGitEditError,
  isRelPath,
  notImplemented,
  type AppDataStore,
  type FileKind,
  type FileSystem,
  type RelPath,
  type RepoId,
  type WatchEvent,
} from '@gitedit/platform';
import {
  createOpfsFileSystem,
  checkOpfsKeepsFiles,
  folderPermission,
  LOCAL_FOLDER_CAPS,
  requestWriterLock,
  watchLocalFolder,
  type LocalDirectoryHandle,
  type LocalFolderWatch,
  type LockManagerLike,
  type OpfsDirectoryHandle,
  type TabChannel,
  type WriterLock,
} from '@gitedit/platform-web';
import { createPingHandler, createRpc, transfer, type Rpc, type RpcEndpoint } from '@gitedit/rpc';
import type { RepoChange, RepoChangeKind, RepoLocation, RepoSnapshot, StatusEntry } from '@gitedit/git';
import {
  createIsoGitFs,
  createLocalIsoGitFs,
  createWebRepoReader,
  createWebRepoWriter,
  fetchBlobs,
  inspectLocalRepository,
  lineEndingOnlyChanges,
  looksLikeCrlfCheckout,
  type WebRepoReader,
  type WebRepoWriter,
  type WorktreeEvent,
} from '@gitedit/git/web';
import type { AppHostEvents, HostFolderInspection } from '@gitedit/app/workers/core';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import { decode } from '@gitedit/text';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { Cursors } from './cursors';
import {
  cloneInto,
  cloneProgressText,
  cloneUrlOf,
  inWebCheckout,
  readLeftOut,
  repositoryNameOf,
  WEB_GIT_CAPS,
  WEB_GIT_CAPS_READ_ONLY,
  WEB_MAX_PACK_BYTES,
  WEB_READ_ONLY_REASON,
  writeLeftOut,
  type GitHttpFactory,
} from './git';
import {
  LOCAL_GIT_CAPS,
  LOCAL_READ_ONLY_REASON,
  localFolderError,
  localFolderIdOf,
  localPermissionError,
  localRootPath,
  localWatchIgnored,
  LOCK_FILES,
  splitLocalEvents,
  type LocalFolders,
} from './local';
import { createWebDictionaries, type WebDictionaries } from './dictionaries';
import { DEMO_NO_REMOTE_REASON } from './demo';
import { hasGitSegment, INCOMPLETE_DIR, repoIdOf, repoNameOf, repoRootPath, REPOS_DIR, requireWorkingTreePath } from './paths';

/**
 * The repo worker's host (web plan: "Files"; IMPLEMENTATION 2.3 on the web): the {@link AppHostApi} the shared app
 * talks to, over the Origin Private File System, IndexedDB, Web Locks and BroadcastChannel instead of the desktop's
 * Node host. One per tab, in a dedicated worker, so that file bytes never cross the page's main thread. Every
 * connection (the page, the workspace worker) gets its own RPC endpoint; events go to the connection they belong to,
 * like on the desktop.
 *
 * Repositories under `/repos/<name>` open, their working trees read, write, walk and watch, app data and drafts
 * persist. Git (the web plan's phase 2): `cloneRepository` makes a sparse partial clone over the relay (`./git.ts`), and
 * the git reads come from the web engine's reader (`@gitedit/git/web`), which fetches old versions of files on first
 * read when the tab is online. Git writes fail with `READ_ONLY` in a repository opened read-only; creating a repository
 * fails with `NOT_IMPLEMENTED`, and what the web app will never do (a git program, the system's file dialog, checking
 * links to other sites) with `UNSUPPORTED`. Spelling dictionaries are downloaded into the origin's storage
 * (`./dictionaries.ts`).
 *
 * Writing:
 * - Only one tab writes a repository: the first write takes the repository's Web Lock (`requestWriterLock`) and keeps
 *   it while the repository is open here. When another tab holds it, writes fail with `LOCKED` (retryable), reads work.
 * - Paths inside `.git` are refused with `OUTSIDE_WORKSPACE` (only git may change it), as on the desktop.
 * - With `readOnly` (the web app until phase 3) every write of the working tree fails with `READ_ONLY`.
 *
 * Cloning: one tab at a time clones into a folder (a Web Lock on its name; `LOCKED` in the others). A folder whose
 * clone has not finished carries a marker (`.incomplete-clones/<name>` next to `repos/`): it is not a repository
 * (`inspectFolder`, `openRepository`), and the next clone into it starts over, so a tab closed during a download never
 * leaves a repository that cannot be downloaded again. Files the app wanted but each alone over the pack limit are left
 * out (in git, not on disk); the clone notes them in `.git` and `openRepository` returns them as `leftOut` (WebLeftOut).
 * - OPFS has no watcher: the host reports its own writes to every watch on the repository (the workspace suppresses its
 *   own echoes, as with the desktop's OS watcher) and posts them to the other tabs, whose hosts report them to their
 *   watches. Moving or removing a folder reports `overflow`, so watchers rescan.
 *
 * Local folders (`/local/<id>`, the local folder mode, experimental, F59; `./local.ts`): a folder of the user's
 * computer the page picked. It opens only when the web engine can read it, read-only, with the browser's permission
 * checked first (`PERMISSION_DENIED` when the page has to ask again); a watcher reports what other programs change,
 * the working tree's files to the watches and the git folder's as `repo-change`.
 */

/**
 * The zip's file and folder name for "Download a copy": the repository's name from its folder
 * (`/repos/<host>+<owner>+<name>`), without `.git`, only letters, digits, `.`, `_` and `-`, and never `.` or `..` (which
 * would put the files beside the folder the zip is extracted into).
 */
export function exportNameOf(root: string): string {
  const folder = root.slice(root.lastIndexOf('/') + 1);
  let name = folder.slice(folder.lastIndexOf('+') + 1);
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep it as it is
  }
  name = name
    .replace(/\.git$/, '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^[.-]+/, '');
  return name === '' ? 'repository' : name;
}

export interface RepoHostOptions {
  /** This origin's OPFS root (`opfsRoot()`); repositories are its `repos/<name>` folders. */
  readonly root: OpfsDirectoryHandle;
  readonly appData: AppDataStore;
  readonly tabs: TabChannel;
  /** Default `navigator.locks`. */
  readonly locks?: LockManagerLike;
  /** isomorphic-git's `http` plugin (the relay's encrypted client); absent: cloning and fetching fail with `NETWORK`. */
  readonly http?: GitHttpFactory;
  /** The largest pack a clone or fetch holds in memory (default `WEB_MAX_PACK_BYTES`; tests set less). */
  readonly maxPackBytes?: number;
  /**
   * The headers git sends to a remote URL (the sign-in's `Authorization`, `./accounts.ts`), or `null` to go anonymous;
   * used by every request to a git host (clone, lazy blob fetches, and fetch, pull and push). Absent: anonymous.
   */
  readonly auth?: (url: string) => Promise<Readonly<Record<string, string>> | null>;
  /** Whether the tab is online (`navigator.onLine`); offline, old versions are not fetched. Default: online. */
  readonly online?: () => boolean;
  /**
   * Refuse every write, of the working tree (`fsWriteFile`, `fsMkdir`, `fsRename`, `fsRemove`) and of git, with
   * `READ_ONLY` (`WEB_READ_ONLY_REASON`). Default: writable (phase 3 of the web plan).
   */
  readonly readOnly?: boolean;
  /**
   * The commit author (the signed-in account's) when neither the repository's config nor the commit form's fields saved
   * in {@link WEB_IDENTITY_KEY} name one (the web has no global git config).
   */
  readonly identity?: () => Promise<{ readonly name: string; readonly email: string } | null>;
  /** Folders of the user's computer the page picked (`/local/<id>`); absent: none open. */
  readonly localFolders?: LocalFolders;
  /** Watches a local folder (tests pass a fake); default `watchLocalFolder`. */
  readonly watchLocalFolder?: typeof watchLocalFolder;
  /** Spelling dictionaries (`./dictionaries.ts`); default: downloaded from jsDelivr into the OPFS root's `dictionaries/`. */
  readonly dictionaries?: WebDictionaries;
  /**
   * The demo (`./demo.ts`): no remote is ever contacted. Cloning, fetching, pulling and pushing fail with `UNSUPPORTED`
   * (reason `demo`, `DEMO_NO_REMOTE_REASON`); the sample repository is complete, so nothing is fetched on reads either.
   */
  readonly demo?: boolean;
}

/** What is wrong with a name and email for commits (git writes them as `name <email>` on one line), or `null`. */
function identityProblem(name: string, email: string): 'name' | 'email' | null {
  const bad = (v: string) => /[<>\r\n\0]/.test(v) || v.length > 256;
  if (!name || bad(name)) return 'name';
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || bad(email)) return 'email';
  return null;
}

/** App data key of the name and email the web app commits with, `{ name, email }`, when nothing else gives them. */
export const WEB_IDENTITY_KEY = 'web.git-identity';

export interface RepoHost {
  /** Serves one connection; it ends when the endpoint closes or {@link RepoHost.dispose} runs. */
  connect(endpoint: RpcEndpoint): Rpc<Record<string, never>, Record<string, never>, AppHostEvents>;
  /** Open repositories (tests). */
  openRepositoryIds(): RepoId[];
  dispose(): Promise<void>;
}

interface Watch {
  readonly conn: Conn;
  readonly ignored: (path: string) => boolean;
}

interface RepoEntry {
  readonly id: RepoId;
  readonly location: RepoLocation;
  readonly fs: FileSystem;
  readonly openers: Set<number>;
  readonly watches: Map<string, Watch>;
  lock: WriterLock | null;
  /** Lets go of the shared `gitedit:repo-open:<id>` lock this tab holds while the entry is open (S1). */
  openHold?: () => void;
  /** Calls of the start page running on it without a connection opening it (`withRepository`). */
  uses?: number;
  locking: Promise<WriterLock | null> | null;
  /** The web engine's reads, made on the first git call. */
  reader: WebRepoReader | null;
  /** The web engine's writes, made on the first git write. */
  writer: WebRepoWriter | null;
  /**
   * The paths that may differ from HEAD (the "dirty-path journal", IMPLEMENTATION 3.7): GitEdit is the only writer of
   * an OPFS repository, so status looks only at these. `null` until the first full status (or after a change of a
   * folder whose files are not known): then status walks everything once.
   */
  dirty: Set<RelPath> | null;
  /** Bumped when the journal is dropped (`overflow`): a status that started before keeps it dropped. */
  resets: number;
  /** One set per running status: the paths written meanwhile, which its result may not show yet. */
  readonly writtenDuring: Set<Set<RelPath>>;
  /**
   * The git write that changes the working tree (switch, pull, discard, restore, move) running or queued: the working
   * tree's writes (`fsWriteFile`, …) wait for it, and it waits for those already running, so a page written in the
   * meantime is never overwritten by it (it lands after it, where its `ifMtime` sees the change).
   */
  exclusive: Promise<void> | null;
  /** Working-tree writes running now, and who waits for them to end. */
  fsActive: number;
  readonly fsIdle: (() => void)[];
  /** Connections that used the repository: they hear its `repo-change`. */
  readonly subscribers: Set<number>;
  /** A folder of the user's computer (`/local/<id>`), else `null`. */
  readonly local: LocalState | null;
}

interface LocalState {
  readonly name: string;
  readonly handle: LocalDirectoryHandle;
  /** `core.autocrlf` added for the browser (`'true'`: a CRLF checkout, or `.gitattributes` converts every file). */
  autocrlf: string | null;
  /** The first full status still has to look for a CRLF checkout (neither the repository nor `.gitattributes` says). */
  detect: boolean;
  /** That look, running: statuses that start meanwhile wait for it. */
  detecting: Promise<void> | null;
  watch: LocalFolderWatch | null;
  /** What changed in the git folder since the last `repo-change`, sent 200 ms after the last change. */
  gitKinds: Set<RepoChangeKind>;
  gitTimer: ReturnType<typeof setTimeout> | null;
  /**
   * The fingerprint the connections last heard of (at open, then with each `repo-change`): `repo-change` only when it
   * changed, or when refs changed (the reader's fingerprint has HEAD and the current branch, not every branch and tag).
   */
  emitted: string | null;
}

interface Conn {
  readonly id: number;
  /** Set right after the connection's API is made (the API reads it only when called). */
  rpc: Rpc<Record<string, never>, Record<string, never>, AppHostEvents>;
  readonly opened: Set<RepoId>;
  readonly watches: Set<string>;
}

/** picomatch globs relative to the root; folders also match as `dir/` (the desktop host's rule). */
function ignoreMatcher(globs: readonly string[] | undefined): (path: string, kind?: FileKind) => boolean {
  const valid = (globs ?? []).filter((g) => typeof g === 'string' && g !== '');
  const isMatch = valid.length > 0 ? picomatch(valid as string[], { dot: true, windows: false }) : () => false;
  return (p, kind) => p === '.git' || hasGitSegment(p) || isMatch(p) || (kind === 'dir' && isMatch(`${p}/`));
}

/** Each argument, or option, of a method that names repository paths (the desktop host's schema, `validate.ts`). */
type PathArgs = (args: readonly unknown[]) => readonly unknown[];
const one =
  (i: number): PathArgs =>
  (args) => [args[i]];
const many =
  (i: number): PathArgs =>
  (args) =>
    Array.isArray(args[i]) ? (args[i] as unknown[]) : [args[i]];
const option =
  (i: number, key: string, list = false): PathArgs =>
  (args) => {
    const o = args[i];
    if (o === undefined) return [];
    if (!isObject(o)) return [o];
    const v = (o as Record<string, unknown>)[key];
    if (v === undefined) return [];
    return list ? (Array.isArray(v) ? v : [v]) : [v];
  };
const moves: PathArgs = (args) =>
  Array.isArray(args[1])
    ? (args[1] as unknown[]).flatMap((m) => (isObject(m) ? [(m as { from?: unknown }).from, (m as { to?: unknown }).to] : [m]))
    : [args[1]];
const PATH_ARGS: Readonly<Record<string, readonly PathArgs[]>> = {
  fsStat: [one(1)],
  fsStatMany: [many(1)],
  fsReadFile: [one(1)],
  fsReadMany: [many(1)],
  fsWriteFile: [one(1)],
  fsReadDir: [one(1)],
  fsWalk: [one(1)],
  fsMkdir: [one(1)],
  fsRename: [one(1), one(2)],
  fsRemove: [one(1)],
  fsTrueCase: [one(1)],
  // Git calls too (F58 security review, S3): `gitMove('.git/config', …)` must not reach the git folder.
  gitStatus: [option(1, 'pathspec', true)],
  gitStage: [many(1)],
  gitUnstage: [many(1)],
  gitDiscard: [many(1)],
  gitMove: [one(1), one(2)],
  gitRecordMoves: [moves],
  gitIndexEntries: [option(1, 'prefix')],
  gitReadBlob: [one(2)],
  gitDiffTrees: [option(3, 'pathspec', true)],
  gitLog: [option(1, 'paths', true)],
  gitCommit: [option(2, 'only', true)],
  gitConflictMarkerSizes: [many(1)],
  gitResolve3: [one(1)],
  gitListTree: [option(2, 'prefix')],
  gitRestore: [many(1)],
  gitBlame: [one(2)],
  draftGet: [one(1)],
  draftDelete: [one(1)],
  draftPut: [option(0, 'path')],
};
/**
 * Methods that only read at a revision: a path there may be one a commit has in NFD (written on a Mac), which the
 * history shows as it is. Every other path is a canonical (NFC) RelPath.
 */
const READS_AT_REVISION: ReadonlySet<string> = new Set(['gitReadBlob', 'gitLog', 'gitDiffTrees', 'gitListTree']);
/** The git config keys the app may read: config can hold secrets (credentials in a URL), and the app needs only these. */
const READABLE_CONFIG_KEYS: ReadonlySet<string> = new Set(['merge.conflictStyle']);

const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringList = (v: unknown) => v === undefined || (Array.isArray(v) && v.length <= 1000 && v.every((g) => typeof g === 'string' && g.length <= 1000));

function validate(method: string, args: unknown[]): void {
  // Only this origin's own code reaches the worker, but a malformed call still fails as a GitEditError, not a TypeError.
  if (method === 'watchStart' && (!isObject(args[1]) || !isStringList((args[1] as { ignore?: unknown }).ignore)))
    throw new GitEditError('INVALID_ARGUMENT', 'watchStart: the options are missing or malformed.');
  if (method === 'fsWalk') {
    const opts = args[2] as { cursor?: unknown; limit?: unknown; ignore?: unknown } | undefined;
    if (
      !isObject(opts) ||
      (opts!.cursor !== null && typeof opts!.cursor !== 'string') ||
      (opts!.limit !== undefined && typeof opts!.limit !== 'number') ||
      !isStringList(opts!.ignore)
    )
      throw new GitEditError('INVALID_ARGUMENT', 'fsWalk: the options are missing or malformed.');
  }
  if (method === 'gitConfig' && !READABLE_CONFIG_KEYS.has(args[1] as string))
    throw new GitEditError('INVALID_ARGUMENT', `gitConfig: "${String(args[1])}" is not a setting the app reads.`);
  const pathArgs = PATH_ARGS[method];
  if (!pathArgs) return;
  if (method !== 'draftPut' && typeof args[0] !== 'string') throw new GitEditError('INVALID_ARGUMENT', `${method}: the repository id is missing.`);
  const nfdAllowed = READS_AT_REVISION.has(method);
  for (const p of pathArgs.flatMap((f) => f(args))) {
    if (typeof p !== 'string' || !isRelPath(nfdAllowed ? p.normalize('NFC') : p))
      throw new GitEditError('INVALID_PATH', `${method}: "${String(p)}" is not a repository-relative path.`);
    requireWorkingTreePath(p, method);
  }
}

export function createRepoHost(o: RepoHostOptions): RepoHost {
  const repos = new Map<RepoId, RepoEntry>();
  const opening = new Map<RepoId, Promise<RepoEntry>>();
  const conns = new Map<number, Conn>();
  const cursors = new Cursors();
  const maxPack = o.maxPackBytes ?? WEB_MAX_PACK_BYTES;
  let nextConn = 1;
  let disposed = false;

  const readOnlyError = () => new GitEditError('READ_ONLY', WEB_READ_ONLY_REASON, { details: { reason: 'web-read-only' } });
  /** The working tree's writes: `READ_ONLY` in a read-only host, otherwise the writer lock. */
  async function requireWritable(entry: RepoEntry): Promise<void> {
    if (entry.local) throw new GitEditError('READ_ONLY', LOCAL_READ_ONLY_REASON, { details: { reason: 'local-read-only' } });
    if (o.readOnly) throw readOnlyError();
    await requireWriter(entry);
  }

  const lockedError = () =>
    new GitEditError('LOCKED', 'This repository is open for editing in another tab. Close it there, then try again.', { retryable: true });

  /** Delivers changes to the watches on `entry` (each with its own ignore globs). */
  function deliver(entry: RepoEntry, events: readonly WatchEvent[]): void {
    for (const [watchId, w] of entry.watches) {
      const batch = events.filter((e) => e.type === 'overflow' || !w.ignored(e.path));
      if (batch.length > 0 && !w.conn.rpc.closed) w.conn.rpc.emit('fs-events', { watchId, repoId: entry.id, events: batch });
    }
  }

  /** Files that may now differ from HEAD go into the status journal; `overflow` makes the next status walk everything. */
  function journal(entry: RepoEntry, events: readonly WatchEvent[]): void {
    for (const e of events) {
      if (e.type === 'overflow') {
        dropJournal(entry);
        return;
      }
      markDirty(entry, [e.path]);
    }
  }

  /** Paths that may differ from HEAD now: in the journal, and in the result of every status still running. */
  function markDirty(entry: RepoEntry, paths: readonly RelPath[]): void {
    for (const p of paths) {
      entry.dirty?.add(p);
      for (const during of entry.writtenDuring) during.add(p);
    }
  }

  /** The next status walks everything (a folder moved, another tab changed git's state). */
  function dropJournal(entry: RepoEntry): void {
    entry.dirty = null;
    entry.resets++;
  }

  /** Runs a git write that changes many files and the index at once; afterwards (also when it failed halfway) the next status walks everything. */
  async function rescanAfter<T>(entry: RepoEntry, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } finally {
      dropJournal(entry);
    }
  }

  /** A working-tree write: after the running or queued {@link RepoEntry.exclusive} git write. */
  async function fsWrite<T>(entry: RepoEntry, fn: () => Promise<T>): Promise<T> {
    while (entry.exclusive) await entry.exclusive;
    entry.fsActive++;
    try {
      return await fn();
    } finally {
      if (--entry.fsActive === 0) for (const wake of entry.fsIdle.splice(0)) wake();
    }
  }

  /** A git write that changes the working tree: alone, after the writes already running ({@link RepoEntry.exclusive}). */
  async function exclusively<T>(entry: RepoEntry, fn: () => Promise<T>): Promise<T> {
    const before = entry.exclusive;
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    const tail = (before ?? Promise.resolve()).then(() => mine);
    entry.exclusive = tail;
    try {
      if (before) await before;
      while (entry.fsActive > 0) await new Promise<void>((resolve) => entry.fsIdle.push(resolve));
      return await fn();
    } finally {
      done();
      if (entry.exclusive === tail) entry.exclusive = null;
    }
  }

  /** This tab changed files: its own watches and the other tabs hear of it. */
  function changed(entry: RepoEntry, events: readonly WatchEvent[]): void {
    if (events.length === 0) return;
    journal(entry, events);
    deliver(entry, events);
    o.tabs.post({ type: 'fs-changed', repoId: entry.id, events });
  }

  const offTabs = o.tabs.subscribe((m) => {
    if (m.type === 'fs-changed') {
      const entry = repos.get(m.repoId);
      if (entry) {
        journal(entry, m.events);
        deliver(entry, m.events);
      }
    } else if (m.type === 'git-changed') {
      // Another tab committed, switched branches or staged: this tab's views read the repository again.
      const entry = repos.get(m.repoId);
      if (entry) {
        // Only the name and email for commits changed: the working tree did not.
        if (m.kinds.some((k) => k !== 'config')) dropJournal(entry);
        void announce(entry, m.kinds as RepoChangeKind[], false);
      }
    } else if (m.type === 'app-data-changed') {
      for (const c of conns.values()) if (!c.rpc.closed) c.rpc.emit('app-data-changed', { key: m.key });
    }
  });

  /** Takes the repository's writer lock on the first write; `LOCKED` while another tab holds it. */
  async function requireWriter(entry: RepoEntry): Promise<void> {
    if (entry.lock) return;
    entry.locking ??= requestWriterLock(entry.id, o.locks ? { locks: o.locks } : {}).finally(() => {
      entry.locking = null;
    });
    const lock = await entry.locking;
    // Closed meanwhile (perhaps opened again as a new entry): this lock belongs to nobody.
    if (repos.get(entry.id) !== entry) {
      lock?.release();
      throw new GitEditError('NO_REPOSITORY', 'The repository was closed.');
    }
    if (!lock) throw lockedError();
    if (entry.lock && entry.lock !== lock) lock.release();
    else entry.lock = lock;
  }

  async function repoFolder(name: string): Promise<OpfsDirectoryHandle | null> {
    try {
      const repos = await o.root.getDirectoryHandle(REPOS_DIR);
      return await repos.getDirectoryHandle(name);
    } catch {
      return null;
    }
  }

  async function hasGitFolder(dir: OpfsDirectoryHandle): Promise<boolean> {
    try {
      await dir.getDirectoryHandle('.git');
      return true;
    } catch {
      return false;
    }
  }

  const locationOf = (root: string): RepoLocation => ({
    root,
    gitDir: `${root}/.git`,
    commonDir: `${root}/.git`,
    isBare: false,
    isLinkedWorktree: false,
    objectFormat: 'sha1',
  });

  /** Marks a folder whose clone has not finished (`on`), or clears the mark. */
  async function markIncomplete(name: string, on: boolean): Promise<void> {
    const marks = await o.root.getDirectoryHandle(INCOMPLETE_DIR, { create: on }).catch(() => null);
    if (!marks) return;
    if (on) await marks.getFileHandle(name, { create: true });
    else await marks.removeEntry(name).catch(() => {});
  }

  /** The Web Lock every tab holds (shared) while it has the repository `id` open; a removal takes it alone. */
  const openLockName = (id: RepoId) => `gitedit:repo-open:${id}`;
  const lockManager = (): LockManagerLike | undefined => o.locks ?? (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;

  /**
   * Holds the open lock of `id` (shared) until the returned function runs; resolves once it is held, so an open that
   * meets a removal waits for it and then finds the folder gone.
   */
  function holdOpen(id: RepoId): Promise<() => void> {
    const locks = lockManager();
    if (!locks) return Promise.resolve(() => {});
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    return new Promise((resolve, reject) => {
      locks
        .request(openLockName(id), { mode: 'shared' }, () => {
          resolve(release);
          return held;
        })
        .catch(reject);
    });
  }

  /** Runs `fn` holding the open lock of `id` alone, or returns `null` at once when any tab has the repository open. */
  async function aloneWith<T>(id: RepoId, fn: () => Promise<T>): Promise<{ value: T } | null> {
    const locks = lockManager();
    if (!locks) return { value: await fn() };
    let out: { value: T } | null = null;
    await locks.request(openLockName(id), { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      if (lock) out = { value: await fn() };
    });
    return out;
  }

  /** Removes the folder `name` of `repos/`; whether it is gone (it was not there, or the removal worked). */
  async function removeRepoFolder(repos: OpfsDirectoryHandle, name: string): Promise<boolean> {
    try {
      await repos.removeEntry(name, { recursive: true });
      return true;
    } catch (e) {
      return (e as { name?: unknown } | null)?.name === 'NotFoundError';
    }
  }

  async function isIncomplete(name: string): Promise<boolean> {
    try {
      await (await o.root.getDirectoryHandle(INCOMPLETE_DIR)).getFileHandle(name);
      return true;
    } catch {
      return false;
    }
  }

  /** Holds the clone lock of a folder until `release()`; `null` while another tab clones into it. */
  async function cloneLock(name: string): Promise<{ release(): void } | null> {
    const locks = o.locks ?? (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
    // Without Web Locks the marker still keeps a half-done clone from being opened.
    if (!locks) return { release: () => {} };
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    return new Promise((resolve, reject) => {
      locks
        .request(`gitedit:repo-clone:${name}`, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
          if (!lock) return resolve(null);
          resolve({ release });
          await held;
        })
        .catch(reject);
    });
  }

  /** Whether the repository has GitEdit's own settings with a docs root (`.gitedit/config.yml` with `spaces:`). */
  async function readHasRepoConfig(fs: FileSystem): Promise<boolean> {
    try {
      return /^spaces\s*:/m.test(decode(await fs.readFile('.gitedit/config.yml' as RelPath)).text);
    } catch {
      return false;
    }
  }

  /** A picked folder by id, or `null` when this browser does not know it (any more). */
  const localRecord = async (id: string) => (await o.localFolders?.get(id).catch(() => undefined)) ?? null;

  /** Whether the folder is still there (a folder deleted on the computer fails with `NotFoundError`). */
  async function folderExists(handle: LocalDirectoryHandle): Promise<boolean> {
    try {
      for await (const _ of handle.entries()) break;
      return true;
    } catch (e) {
      return (e as { name?: unknown } | null)?.name !== 'NotFoundError';
    }
  }

  /** A folder of the user's computer, checked for the browser's permission. */
  async function readableLocalFolder(id: string): Promise<{ readonly name: string; readonly handle: LocalDirectoryHandle; readonly fs: FileSystem } | null> {
    const rec = await localRecord(id);
    if (!rec) return null;
    if ((await folderPermission(rec.handle, 'read')) !== 'granted') throw localPermissionError(rec.name);
    if (!(await folderExists(rec.handle))) return null;
    return { name: rec.name, handle: rec.handle, fs: createOpfsFileSystem(rec.handle, { caps: LOCAL_FOLDER_CAPS }) };
  }

  async function inspectLocalFolder(id: string): Promise<HostFolderInspection> {
    const root = localRootPath(id);
    const base: HostFolderInspection = {
      absPath: root,
      exists: false,
      isDirectory: false,
      repository: null,
      displayName: 'Folder on this computer',
      originUrl: null,
      hasRepoConfig: false,
    };
    const folder = await readableLocalFolder(id);
    if (!folder) return base;
    // The browser cannot make a repository here yet (git init writes): say so instead of offering it.
    if (!(await folder.fs.stat('.git' as RelPath).catch(() => null)))
      throw localFolderError(
        `"${folder.name}" is not a git repository. In the browser, open a folder that already is one: the folder that holds its .git folder.`,
      );
    const originUrl = await createWebRepoReader({ fs: createIsoGitFs(folder.fs), location: locationOf(root) })
      .remoteUrl('origin')
      .catch(() => null);
    return {
      ...base,
      exists: true,
      isDirectory: true,
      repository: locationOf(root),
      displayName: folder.name,
      originUrl,
      hasRepoConfig: await readHasRepoConfig(folder.fs),
    };
  }

  async function inspectFolder(absPath: string): Promise<HostFolderInspection> {
    const localId = localFolderIdOf(absPath);
    if (localId !== null) return inspectLocalFolder(localId);
    const name = repoNameOf(absPath);
    const base: HostFolderInspection = {
      absPath,
      exists: false,
      isDirectory: false,
      repository: null,
      displayName: name ?? absPath,
      originUrl: null,
      hasRepoConfig: false,
    };
    const dir = name === null || (await isIncomplete(name)) ? null : await repoFolder(name);
    if (!dir || name === null) return base;
    const root = repoRootPath(name);
    if (!(await hasGitFolder(dir))) return { ...base, absPath: root, exists: true, isDirectory: true };
    const hasRepoConfig = await readHasRepoConfig(createOpfsFileSystem(dir));
    const originUrl = await createWebRepoReader({ fs: createIsoGitFs(createOpfsFileSystem(dir)), location: locationOf(root) })
      .remoteUrl('origin')
      .catch(() => null);
    return {
      ...base,
      absPath: root,
      exists: true,
      isDirectory: true,
      repository: locationOf(root),
      hasRepoConfig,
      originUrl,
      displayName: originUrl ? repositoryNameOf(originUrl) : name,
    };
  }

  async function openEntry(name: string): Promise<RepoEntry> {
    const root = repoRootPath(name);
    const id = await repoIdOf(root);
    const open = repos.get(id);
    if (open) return open;
    let pending = opening.get(id);
    if (!pending) {
      pending = (async () => {
        // Held before the folder is looked at (S1): a removal running in any tab finishes first.
        const openHold = await holdOpen(id);
        const dir = (await isIncomplete(name)) ? null : await repoFolder(name);
        if (!dir || !(await hasGitFolder(dir))) {
          openHold();
          throw new GitEditError('NOT_A_REPOSITORY', 'This folder is not a git repository.', { details: { path: root } });
        }
        const entry: RepoEntry = {
          id,
          location: locationOf(root),
          fs: createOpfsFileSystem(dir),
          openers: new Set(),
          watches: new Map(),
          lock: null,
          locking: null,
          reader: null,
          writer: null,
          dirty: null,
          resets: 0,
          writtenDuring: new Set(),
          exclusive: null,
          fsActive: 0,
          fsIdle: [],
          subscribers: new Set(),
          local: null,
        };
        // Held while open here: a removal in any tab waits for no one and refuses instead (S1).
        entry.openHold = openHold;
        repos.set(id, entry);
        return entry;
      })().finally(() => opening.delete(id));
      opening.set(id, pending);
    }
    return pending;
  }

  /** Opens the local folder `id` when the web engine can read it (`UNSUPPORTED` with the reason otherwise). */
  async function openLocalEntry(folderId: string): Promise<RepoEntry> {
    const root = localRootPath(folderId);
    const id = await repoIdOf(root);
    const open = repos.get(id);
    if (open) return open;
    let pending = opening.get(id);
    if (!pending) {
      pending = (async () => {
        const folder = await readableLocalFolder(folderId);
        if (!folder) throw new GitEditError('NOT_FOUND', 'This folder is not there any more.', { details: { path: root } });
        const insp = await inspectLocalRepository(createIsoGitFs(folder.fs), { maxPackBytes: WEB_MAX_PACK_BYTES });
        const blocking = insp.problems.find((p) => p.blocking);
        if (blocking) throw localFolderError(blocking.message, { problem: blocking.code });
        if ((await folder.fs.stat('.git' as RelPath).catch(() => null))?.kind !== 'dir')
          throw localFolderError(`"${folder.name}" is not a git repository.`, { path: root });
        const entry: RepoEntry = {
          id,
          location: locationOf(root),
          fs: folder.fs,
          openers: new Set(),
          watches: new Map(),
          lock: null,
          locking: null,
          reader: null,
          writer: null,
          dirty: null,
          resets: 0,
          writtenDuring: new Set(),
          exclusive: null,
          fsActive: 0,
          fsIdle: [],
          subscribers: new Set(),
          local: {
            name: folder.name,
            handle: folder.handle,
            // The repository's own core.autocrlf wins in git; without it, `.gitattributes` may convert every file.
            autocrlf: insp.autocrlf === null && insp.attributesNormalize ? 'true' : null,
            detect: insp.autocrlf === null && !insp.attributesNormalize,
            watch: null,
            gitKinds: new Set(),
            gitTimer: null,
            detecting: null,
            emitted: null,
          },
        };
        repos.set(id, entry);
        startLocalWatch(entry);
        void localSnapshot(entry).then(
          (s) => {
            entry.local!.emitted ??= s.fingerprint;
          },
          () => {},
        );
        return entry;
      })().finally(() => opening.delete(id));
      opening.set(id, pending);
    }
    return pending;
  }

  /** Watches a local folder for other programs' changes: files to the watches, the git folder as `repo-change`. */
  function startLocalWatch(entry: RepoEntry): void {
    const local = entry.local!;
    local.watch = (o.watchLocalFolder ?? watchLocalFolder)(local.handle, {
      ignore: localWatchIgnored,
      onEvents: (events) => {
        if (repos.get(entry.id) !== entry) return;
        const { worktree, git } = splitLocalEvents(events);
        if (worktree.length > 0) deliver(entry, worktree);
        if (git) {
          for (const k of git) local.gitKinds.add(k);
          if (local.gitTimer) clearTimeout(local.gitTimer);
          local.gitTimer = setTimeout(() => void gitChanged(entry), 200);
        }
      },
    });
  }

  /** The git folder changed: read it afresh and tell every connection when the snapshot changed. */
  async function gitChanged(entry: RepoEntry): Promise<void> {
    const local = entry.local!;
    local.gitTimer = null;
    const kinds = [...local.gitKinds];
    local.gitKinds.clear();
    // isomorphic-git caches packs and the index: another program may have rewritten them.
    entry.reader = null;
    const snapshot = await localSnapshot(entry).catch(() => null);
    if (!snapshot || repos.get(entry.id) !== entry) return;
    if (snapshot.fingerprint === local.emitted && !kinds.includes('refs')) return;
    local.emitted = snapshot.fingerprint;
    for (const c of conns.values()) if (!c.rpc.closed) c.rpc.emit('repo-change', { repoId: entry.id, change: { kinds, snapshot, ownOperation: false } });
  }

  /** A local folder's snapshot: with the lock files another program holds, which are part of its fingerprint. */
  async function localSnapshot(entry: RepoEntry): Promise<RepoSnapshot> {
    const s = await readerOf(entry).snapshot();
    const held = await entry.fs.statMany(LOCK_FILES.map(([, p]) => p as RelPath));
    const locks = LOCK_FILES.flatMap(([kind], i) => (held[i] ? [kind] : []));
    return { ...s, locks, fingerprint: `${s.fingerprint}|${locks.join(',')}` };
  }

  /**
   * A local folder's status. The first full one also looks for a checkout made with `core.autocrlf=true` (Git for
   * Windows sets it globally, where the browser cannot read it): when nearly every changed file differs only in CRLF,
   * the setting is added for the browser (docs/specs/web-git-parity.md, "Local folder mode"). Every status that starts
   * before that look ends waits for it, so none reports the checkout's line endings as changes.
   */
  async function localStatus(entry: RepoEntry, pathspec: readonly RelPath[] | undefined) {
    const local = entry.local!;
    if (local.detect) {
      local.detect = false;
      local.detecting = (async () => {
        const all = await readerOf(entry).status({});
        if (!looksLikeCrlfCheckout(await lineEndingOnlyChanges(createIsoGitFs(entry.fs), all))) return;
        local.autocrlf = 'true';
        entry.reader = null;
      })()
        .catch(() => {})
        .finally(() => {
          local.detecting = null;
        });
    }
    if (local.detecting) await local.detecting;
    return readerOf(entry).status(pathspec ? { pathspec } : {});
  }

  function release(entry: RepoEntry, conn: Conn): void {
    entry.openers.delete(conn.id);
    conn.opened.delete(entry.id);
    for (const [watchId, w] of entry.watches)
      if (w.conn === conn) {
        entry.watches.delete(watchId);
        conn.watches.delete(watchId);
      }
    if (entry.openers.size === 0 && !entry.uses) dropEntry(entry);
  }

  function dropEntry(entry: RepoEntry): void {
    if (repos.get(entry.id) === entry) repos.delete(entry.id);
    entry.openHold?.();
    entry.openHold = undefined;
    entry.lock?.release();
    entry.lock = null;
    stopLocal(entry);
  }

  function stopLocal(entry: RepoEntry): void {
    if (!entry.local) return;
    entry.local.watch?.close();
    entry.local.watch = null;
    if (entry.local.gitTimer) clearTimeout(entry.local.gitTimer);
    entry.local.gitTimer = null;
  }

  /**
   * The open repository `repoId`. The tab's other connections may use a repository one of them opened, as the
   * desktop host's ports do: the page opens it, and the workspace and checks workers read it over their own ports.
   */
  function getRepo(repoId: RepoId, conn: Conn): RepoEntry {
    const entry = repos.get(repoId);
    if (!entry || (!conn.opened.has(repoId) && entry.openers.size === 0))
      throw new GitEditError('NO_REPOSITORY', 'This repository is not open.', { details: { repoId } });
    entry.subscribers.add(conn.id);
    return entry;
  }

  const unsupported = (what: string): never => {
    throw new GitEditError('UNSUPPORTED', `${what} is not available in the web app.`, { details: { what } });
  };

  /** Running clones by task id (`taskCancel`). */
  const tasks = new Map<string, AbortController>();
  let httpClient: ReturnType<GitHttpFactory> | null = null;
  const http = (): ReturnType<GitHttpFactory> => {
    if (!o.http) return Promise.reject(new GitEditError('NETWORK', 'The web app has no connection to git hosts here.', { retryable: false }));
    httpClient ??= o.http().catch((err: unknown) => {
      httpClient = null;
      throw err;
    });
    return httpClient;
  };

  const authFor = async (url: string): Promise<Readonly<Record<string, string>> | null> => (o.auth ? o.auth(url) : null);

  /** The demo never reaches a remote. */
  const noRemoteInDemo = (): void => {
    if (o.demo) throw new GitEditError('UNSUPPORTED', DEMO_NO_REMOTE_REASON, { details: { reason: 'demo' } });
  };

  function readerOf(entry: RepoEntry): WebRepoReader {
    if (entry.reader) return entry.reader;
    const local = entry.local;
    if (local) {
      // The whole history is in the folder (desktop git cloned it): nothing to fetch, nothing to write.
      const fs = createLocalIsoGitFs(createIsoGitFs(entry.fs), { autocrlf: () => local.autocrlf, readOnly: true });
      entry.reader = createWebRepoReader({ fs, location: entry.location, ownOperations: false });
      return entry.reader;
    }
    const fs = createIsoGitFs(entry.fs);
    entry.reader = createWebRepoReader({
      fs,
      location: entry.location,
      // Old versions of files and files outside the checkout come from the git host on first read, when online.
      fetchMissing: async (oids, signal) => {
        if (o.demo || (o.online && !o.online())) return;
        const url = await entry.reader!.remoteUrl('origin');
        if (!url) return;
        const headers = await authFor(url);
        await fetchBlobs({
          fs,
          http: await http(),
          url,
          oids,
          maxPackBytes: maxPack,
          ...(headers ? { headers } : {}),
          ...(signal ? { signal } : {}),
        });
      },
    });
    return entry.reader;
  }

  /** The status, from the journal once one full walk made it (see {@link RepoEntry.dirty}). */
  async function statusOf(entry: RepoEntry, pathspec?: readonly RelPath[]): Promise<StatusEntry[]> {
    const reader = readerOf(entry);
    const known = entry.dirty ? new Set(entry.dirty) : null;
    const resets = entry.resets;
    // What is dirty now: what this status found, plus what was written while it ran (it may have read those before).
    const now = new Set<RelPath>();
    entry.writtenDuring.add(now);
    let all: StatusEntry[];
    try {
      all = await reader.status(known ? { paths: [...known] } : {});
    } finally {
      entry.writtenDuring.delete(now);
    }
    for (const e of all) {
      now.add(e.path);
      if (e.origPath) now.add(e.origPath);
    }
    // Dropped meanwhile (a folder moved): the next status walks everything again.
    if (entry.resets === resets) entry.dirty = now;
    if (!pathspec || pathspec.length === 0) return all;
    const under = (p: string) => pathspec.some((q) => q === '' || p === q || p.startsWith(`${q}/`));
    return all.filter((e) => under(e.path) || (e.origPath !== undefined && under(e.origPath)));
  }

  /** Tells the connections that use the repository (and with `others`, the other tabs) that its git state changed. */
  async function announce(entry: RepoEntry, kinds: readonly RepoChangeKind[], own: boolean): Promise<void> {
    const snapshot = await readerOf(entry)
      .snapshot()
      .catch(() => null);
    if (!snapshot) return;
    const change: RepoChange = { kinds, snapshot, ownOperation: own };
    for (const id of entry.subscribers) {
      const c = conns.get(id);
      if (c && !c.rpc.closed) c.rpc.emit('repo-change', { repoId: entry.id, change });
    }
    if (own) o.tabs.post({ type: 'git-changed', repoId: entry.id, kinds });
  }

  async function remoteHeaders(url: string): Promise<Readonly<Record<string, string>> | undefined> {
    return (await authFor(url)) ?? undefined;
  }

  async function savedIdentity(): Promise<{ name: string; email: string } | null> {
    const v = (await o.appData.get(WEB_IDENTITY_KEY).catch(() => null)) as { name?: unknown; email?: unknown } | null | undefined;
    if (!v || typeof v.name !== 'string' || typeof v.email !== 'string') return null;
    // Written by saveIdentity, which checks it; any other write of the key (appDataSet) is checked here as well.
    const [name, email] = [v.name.trim(), v.email.trim()];
    return identityProblem(name, email) === null ? { name, email } : null;
  }

  /**
   * Saves the name and email for commits (`GitService.saveIdentity`): trimmed, a name without `<`, `>` or a line break
   * (git writes it between them), an email with an `@`. Every open repository hears `config`, here and in other tabs.
   */
  async function saveIdentity(who: { readonly name: string; readonly email: string }): Promise<void> {
    const name = typeof who?.name === 'string' ? who.name.trim() : '';
    const email = typeof who?.email === 'string' ? who.email.trim() : '';
    const problem = identityProblem(name, email);
    if (problem === 'name') throw new GitEditError('INVALID_ARGUMENT', 'Enter your name, without < or >.', { details: { reason: 'identity-name' } });
    if (problem === 'email')
      throw new GitEditError('INVALID_ARGUMENT', 'Enter an email address such as maria@example.com.', { details: { reason: 'identity-email' } });
    await o.appData.set(WEB_IDENTITY_KEY, { name, email });
    o.tabs.post({ type: 'app-data-changed', key: WEB_IDENTITY_KEY });
    for (const entry of repos.values()) void announce(entry, ['config'], true);
  }

  /**
   * The repository as a zip (`<name>/` with its files, folders and `.git`), for "Download a copy" (NFR-05: the browser
   * may clear its storage): git and the desktop app open it as it is. It runs between this tab's writes (the working
   * tree's and git's), reads the refs and the index before the objects (objects are written before the refs that name
   * them, so a write in another tab cannot leave a ref without its object), skips files that went away meanwhile, and
   * builds the zip file by file. Packs, loose objects (zlib already) and images are stored, everything else deflated.
   */
  async function exportZip(entry: RepoEntry, signal?: AbortSignal): Promise<{ fileName: string; bytes: Uint8Array }> {
    if (entry.local)
      throw new GitEditError('UNSUPPORTED', 'This folder is already on your computer: there is nothing to download.', {
        details: { reason: 'local-folder-export' },
      });
    const name = exportNameOf(entry.location.root);
    const cancelled = () => {
      if (signal?.aborted) throw new GitEditError('CANCELLED', 'The download was cancelled.');
    };
    return exclusively(entry, () =>
      writerOf(entry).idle(async () => {
        const chunks: Uint8Array[] = [];
        let failed: unknown = null;
        const zip = new Zip((err, chunk) => {
          if (err) failed ??= err;
          else chunks.push(chunk);
        });
        const addDir = (path: string) => {
          const dir = new ZipPassThrough(`${name}/${path}/`);
          zip.add(dir);
          dir.push(new Uint8Array(), true);
        };
        const add = (path: string, bytes: Uint8Array) => {
          const stored = /^\.git\/objects\/|\.(pack|idx|png|jpe?g|gif|webp|zip|pdf|mp4|webm)$/i.test(path);
          const file = stored ? new ZipPassThrough(`${name}/${path}`) : new ZipDeflate(`${name}/${path}`, { level: 6 });
          zip.add(file);
          file.push(bytes, true);
        };
        const read = async (p: RelPath): Promise<Uint8Array | null> => {
          try {
            return await entry.fs.readFile(p);
          } catch (err) {
            if (err instanceof GitEditError && err.code === 'NOT_FOUND') return null;
            throw err;
          }
        };
        const kinds = new Map<RelPath, FileKind>();
        const walk = async (from: RelPath, skip: (p: RelPath) => boolean = () => false) => {
          const out: RelPath[] = [];
          const walking = entry.fs.walk(from, {
            includeDirs: true,
            ignore: (p, kind) => (kinds.set(p, kind), skip(p)),
            ...(signal ? { signal } : {}),
          });
          for await (const p of walking) out.push(p);
          return out;
        };
        const first = ['.git/HEAD', '.git/packed-refs', '.git/index', '.git/config'] as RelPath[];
        const refs = await walk('.git/refs' as RelPath);
        const done = new Set<RelPath>();
        for (const p of [...first, ...refs]) {
          cancelled();
          done.add(p);
          if (kinds.get(p) === 'dir') {
            addDir(p);
            continue;
          }
          const bytes = await read(p);
          if (bytes) add(p, bytes);
        }
        for (const p of await walk('' as RelPath, (q) => done.has(q))) {
          cancelled();
          // Folders too: git needs `.git/refs` and `.git/objects` even when they are empty.
          if (kinds.get(p) === 'dir') {
            addDir(p);
            continue;
          }
          const bytes = await read(p);
          if (bytes) add(p, bytes);
        }
        zip.end();
        if (failed) throw new GitEditError('IO_ERROR', 'The copy could not be made.', { cause: failed });
        const size = chunks.reduce((n, c) => n + c.length, 0);
        const bytes = new Uint8Array(size);
        let at = 0;
        for (const c of chunks) {
          bytes.set(c, at);
          at += c.length;
        }
        return { fileName: `${name}.zip`, bytes };
      }),
    );
  }

  /** The name and email for commits when the repository's git config has none: the one saved in GitEdit, else the account's. */
  async function fallbackIdentity(): Promise<{ name: string; email: string } | null> {
    return (await savedIdentity()) ?? (await o.identity?.().catch(() => null)) ?? null;
  }

  function writerOf(entry: RepoEntry): WebRepoWriter {
    if (entry.writer) return entry.writer;
    const fs = createIsoGitFs(entry.fs);
    entry.writer = createWebRepoWriter({
      fs,
      include: inWebCheckout,
      status: () => statusOf(entry),
      transport: async (url) => {
        noRemoteInDemo();
        const headers = await remoteHeaders(url);
        return { http: await http(), ...(headers ? { headers } : {}) };
      },
      fetchMissing: async (oids, signal) => {
        if (o.demo || (o.online && !o.online())) return;
        const url = await readerOf(entry).remoteUrl('origin');
        if (!url) return;
        const headers = await remoteHeaders(url);
        await fetchBlobs({
          fs,
          http: await http(),
          url,
          oids,
          maxPackBytes: WEB_MAX_PACK_BYTES,
          ...(headers ? { headers } : {}),
          ...(signal ? { signal } : {}),
        });
      },
      identity: fallbackIdentity,
      maxPackBytes: WEB_MAX_PACK_BYTES,
      onWorktreeChange: (events: readonly WorktreeEvent[]) => changed(entry, events),
    });
    return entry.writer;
  }

  /**
   * A git write: the writer lock, then `fn`, then the status journal (`paths`) and a `repo-change` to this tab and the
   * others, also when it failed halfway.
   */
  async function gitWrite<T>(
    conn: Conn,
    repoId: RepoId,
    kinds: readonly RepoChangeKind[],
    fn: (w: WebRepoWriter, entry: RepoEntry) => Promise<T>,
    paths: readonly RelPath[] = [],
    o: { readonly worktree?: boolean } = {},
  ): Promise<T> {
    const entry = getRepo(repoId, conn);
    await requireWritable(entry);
    try {
      return await (o.worktree ? exclusively(entry, () => fn(writerOf(entry), entry)) : fn(writerOf(entry), entry));
    } finally {
      markDirty(entry, paths);
      await announce(entry, kinds, true);
    }
  }

  /**
   * A long git write with a task id: cancellable with `taskCancel`, its progress reported as `task-progress`, the
   * network's errors left as they are.
   */
  async function gitTask<T>(
    conn: Conn,
    repoId: RepoId,
    taskId: string,
    signal: AbortSignal | undefined,
    kinds: readonly RepoChangeKind[],
    fn: (w: WebRepoWriter, op: { signal: AbortSignal; onProgress: (p: { phase: string; message: string; fraction?: number }) => void }) => Promise<T>,
    o: { readonly worktree?: boolean; readonly remote?: boolean; readonly rescan?: boolean } = {},
  ): Promise<T> {
    // Fetch, pull and push: the demo says it has nowhere to sync before anything else (a missing upstream, say).
    if (o.remote) noRemoteInDemo();
    if (typeof taskId !== 'string' || taskId === '' || tasks.has(taskId)) throw new GitEditError('INVALID_ARGUMENT', 'The task id is missing or in use.');
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    tasks.set(taskId, ac);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) ac.abort();
    try {
      return await gitWrite(
        conn,
        repoId,
        kinds,
        (w, entry) => {
          const run = () =>
            fn(w, {
              signal: ac.signal,
              onProgress: (p) => {
                if (!conn.rpc.closed)
                  conn.rpc.emit('task-progress', { taskId, phase: p.phase, message: p.message, ...(p.fraction !== undefined ? { fraction: p.fraction } : {}) });
              },
            });
          return o.rescan ? rescanAfter(entry, run) : run();
        },
        [],
        o,
      );
    } finally {
      tasks.delete(taskId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  const dictionaries = o.dictionaries ?? createWebDictionaries({ root: o.root, ...(o.locks ? { locks: o.locks } : {}) });

  /** A dictionary download with a task id: cancellable with `taskCancel`, its progress reported as `task-progress`. */
  async function dictionaryTask(
    conn: Conn,
    taskId: string,
    signal: AbortSignal | undefined,
    fn: (signal: AbortSignal, progress: (p: { phase: string; message: string; fraction?: number }) => void) => Promise<void>,
  ): Promise<void> {
    if (typeof taskId !== 'string' || taskId === '' || tasks.has(taskId)) throw new GitEditError('INVALID_ARGUMENT', 'The task id is missing or in use.');
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    tasks.set(taskId, ac);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) ac.abort();
    try {
      await fn(ac.signal, (p) => {
        if (!conn.rpc.closed)
          conn.rpc.emit('task-progress', { taskId, phase: p.phase, message: p.message, ...(p.fraction !== undefined ? { fraction: p.fraction } : {}) });
      });
    } finally {
      tasks.delete(taskId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** `checkOpfsKeepsFiles` once per worker; a failed check runs again on the next download. */
  let storageChecked: Promise<void> | null = null;
  function storageKeepsFiles(): Promise<void> {
    storageChecked ??= checkOpfsKeepsFiles(o.root).catch((err: unknown) => {
      storageChecked = null;
      throw err;
    });
    return storageChecked;
  }

  async function cloneRepository(conn: Conn, taskId: string, rawUrl: string, absDest: string, signal?: AbortSignal): Promise<RepoLocation> {
    if (typeof taskId !== 'string' || taskId === '' || tasks.has(taskId))
      throw new GitEditError('INVALID_ARGUMENT', 'cloneRepository: the task id is missing or in use.');
    noRemoteInDemo();
    const url = cloneUrlOf(String(rawUrl));
    // Before anything is downloaded: a browser that keeps nothing (a private window) says so, not a storage error halfway.
    await storageKeepsFiles();
    const name = repoNameOf(absDest);
    if (name === null) throw new GitEditError('INVALID_PATH', 'The web app keeps repositories in its own folder.', { details: { path: absDest } });
    const lock = await cloneLock(name);
    if (!lock) throw new GitEditError('LOCKED', 'This repository is being downloaded in another tab. Wait for it there.', { retryable: true });
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    let started = false;
    const repos = await o.root.getDirectoryHandle(REPOS_DIR, { create: true });
    try {
      tasks.set(taskId, ac);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) ac.abort();
      // A clone that did not finish (the tab closed during the download): start over.
      if ((await isIncomplete(name)) && !(await removeRepoFolder(repos, name)))
        throw new GitEditError('IO_ERROR', 'The repository could not be downloaded: an earlier, unfinished download could not be removed.', {
          retryable: true,
          details: { path: repoRootPath(name) },
        });
      let existing: OpfsDirectoryHandle | null = null;
      try {
        existing = await repos.getDirectoryHandle(name);
      } catch {
        existing = null;
      }
      if (existing) {
        for await (const _ of existing.entries())
          throw new GitEditError('ALREADY_EXISTS', 'This repository is already in this browser.', { details: { path: repoRootPath(name) } });
      }
      const progress = (phase: string, message: string, fraction?: number) => {
        if (!conn.rpc.closed) conn.rpc.emit('task-progress', { taskId, phase, message, ...(fraction !== undefined ? { fraction } : {}) });
      };
      started = true;
      await markIncomplete(name, true);
      const dir = existing ?? (await repos.getDirectoryHandle(name, { create: true }));
      const fs = createOpfsFileSystem(dir);
      const headers = await authFor(url);
      const result = await cloneInto({
        fs,
        url,
        http: await http(),
        maxPackBytes: maxPack,
        ...(headers ? { headers } : {}),
        signal: ac.signal,
        onProgress: (p) => {
          const t = cloneProgressText(p);
          progress(p.phase, t.message, t.fraction);
        },
      });
      // Files the app wanted but each over the pack limit: `openRepository` reports them (WebLeftOut).
      await writeLeftOut(fs, result.tooLarge);
      await markIncomplete(name, false);
      return locationOf(repoRootPath(name));
    } catch (err) {
      // Nothing is kept of a clone that did not finish (the WebOpenRepo board: "Closing it stops the download; nothing is kept").
      // The mark stays when the folder could not go (F58 security review, S4): the half clone is never opened as a
      // repository, and the next clone into it removes it first.
      if (started && (await removeRepoFolder(repos, name))) await markIncomplete(name, false).catch(() => {});
      throw err;
    } finally {
      tasks.delete(taskId);
      signal?.removeEventListener('abort', onAbort);
      lock.release();
    }
  }

  /**
   * Runs `fn` on the repository at `absPath` (one of `/repos/`), opened for the call when no connection has it open,
   * and closed again after it.
   */
  async function withRepository<T>(absPath: string, fn: (entry: RepoEntry) => Promise<T>): Promise<T> {
    const name = repoNameOf(absPath);
    if (name === null) throw new GitEditError('INVALID_PATH', 'The web app keeps repositories in its own folder.', { details: { path: absPath } });
    let entry = await openEntry(name);
    // Another call may have let it go in the tick before this one counts itself: open it again.
    for (let tries = 0; repos.get(entry.id) !== entry && tries < 3; tries++) entry = await openEntry(name);
    if (repos.get(entry.id) !== entry) throw new GitEditError('IO_ERROR', 'The repository closed while it opened. Try again.', { retryable: true });
    entry.uses = (entry.uses ?? 0) + 1;
    try {
      return await fn(entry);
    } finally {
      entry.uses--;
      // The last of them lets it go (a count and a copy may overlap), unless a page opened it meanwhile.
      if (entry.openers.size === 0 && entry.uses === 0) dropEntry(entry);
    }
  }

  /**
   * Removes the repository at `absPath` from this browser (F58 security review, S1): its folder (files and history),
   * its drafts and the app's data about it (`repo/<id>/…`: recent branches, search index, merge notes). `LOCKED` while
   * a page of this tab has it open or another tab writes it (holds its writer lock); the lock is held while it goes,
   * so no tab starts writing meanwhile.
   */
  async function removeRepository(absPath: string): Promise<void> {
    const name = repoNameOf(absPath);
    if (name === null) throw new GitEditError('INVALID_PATH', 'The web app keeps repositories in its own folder.', { details: { path: absPath } });
    const root = repoRootPath(name);
    const id = await repoIdOf(root);
    const inUse = () =>
      new GitEditError('LOCKED', 'This repository is open. Close it first, also in other tabs.', { retryable: true, details: { path: root } });
    // Open in this tab (a page, or a count or copy for the start page still running).
    if (repos.has(id) || opening.has(id)) throw inUse();
    // Being downloaded in another tab.
    const clone = await cloneLock(name);
    if (!clone) throw inUse();
    try {
      // Open in any other tab (each holds the open lock while it has the repository open), or written by one.
      const done = await aloneWith(id, async () => {
        const writer = await requestWriterLock(id, o.locks ? { locks: o.locks } : {}).catch((e: unknown) => {
          // Without Web Locks no other tab can be writing it (the web app needs them to write at all).
          if (isGitEditError(e, 'UNSUPPORTED')) return { release: () => {} };
          throw e;
        });
        if (!writer) return false;
        try {
          // Marked unfinished first: a removal that stops halfway leaves no repository that still opens.
          await markIncomplete(name, true);
          const reposDir = await o.root.getDirectoryHandle(REPOS_DIR).catch(() => null);
          if (reposDir && !(await removeRepoFolder(reposDir, name)))
            throw new GitEditError('IO_ERROR', 'The browser’s storage did not let the repository go.', { retryable: true, details: { path: root } });
          await markIncomplete(name, false).catch(() => {});
          for (const d of await o.appData.drafts.list(id).catch(() => [])) await o.appData.drafts.delete(id, d.path).catch(() => {});
          for (const key of await o.appData.keys(`repo/${id}/`).catch(() => [])) await o.appData.delete(key).catch(() => {});
          return true;
        } finally {
          writer.release();
        }
      });
      if (!done?.value) throw inUse();
    } finally {
      clone.release();
    }
  }

  function apiFor(conn: Conn): AppGitHostApi {
    return {
      ...createPingHandler('repo-host'),

      // repositories
      probeGit: async () => unsupported('A git program'),
      gitProgram: async () => unsupported('Choosing a git program'),
      useAutomaticGit: async () => unsupported('Choosing a git program'),
      inspectFolder: async (absPath) => inspectFolder(absPath),
      initRepository: async () => notImplemented('web.initRepository'),
      cloneRepository: async (taskId, url, absDest, opts) => cloneRepository(conn, taskId, url, absDest, opts?.signal),
      async openRepository(absRoot) {
        const localId = localFolderIdOf(absRoot);
        const name = localId === null ? repoNameOf(absRoot) : null;
        if (localId === null && name === null)
          throw new GitEditError('NOT_A_REPOSITORY', 'The web app opens only its own repositories.', { details: { path: absRoot } });
        const openIt = () => (localId !== null ? openLocalEntry(localId) : openEntry(name!));
        let entry = await openIt();
        // Another connection may have closed it while this one waited: open it again.
        for (let tries = 0; repos.get(entry.id) !== entry && tries < 3; tries++) entry = await openIt();
        if (repos.get(entry.id) !== entry) throw new GitEditError('IO_ERROR', 'The repository closed while it opened. Try again.', { retryable: true });
        if (disposed || conn.rpc.closed) {
          if (entry.openers.size === 0 && !entry.uses) dropEntry(entry);
          throw new GitEditError('RPC_CLOSED', 'The connection closed while the repository opened.');
        }
        entry.openers.add(conn.id);
        conn.opened.add(entry.id);
        entry.subscribers.add(conn.id);
        return {
          repoId: entry.id,
          location: entry.location,
          caps: entry.local ? LOCAL_GIT_CAPS : o.readOnly ? WEB_GIT_CAPS_READ_ONLY : WEB_GIT_CAPS,
          fsCaps: entry.fs.caps,
          // A clone notes the files it left out (`writeLeftOut`); a local folder has every file.
          leftOut: entry.local ? [] : await readLeftOut(entry.fs),
        };
      },
      async closeRepository(repoId) {
        const entry = repos.get(repoId);
        if (entry && conn.opened.has(repoId)) release(entry, conn);
      },

      // file system
      fsStat: async (repoId, path) => getRepo(repoId, conn).fs.stat(path),
      fsStatMany: async (repoId, paths) => getRepo(repoId, conn).fs.statMany(paths),
      fsReadFile: async (repoId, path, opts) => getRepo(repoId, conn).fs.readFile(path, opts?.signal ? { signal: opts.signal } : undefined),
      fsReadMany: async (repoId, paths, opts) => [...(await getRepo(repoId, conn).fs.readMany(paths, opts)).entries()],
      async fsWriteFile(repoId, path, bytes, opts) {
        const entry = getRepo(repoId, conn);
        await requireWritable(entry);
        return fsWrite(entry, async () => {
          const before = await entry.fs.stat(path);
          const st = await entry.fs.writeFile(path, bytes, opts);
          changed(entry, [{ type: before ? 'update' : 'create', path }]);
          return st;
        });
      },
      fsReadDir: async (repoId, path) => getRepo(repoId, conn).fs.readDir(path),
      async fsWalk(repoId, path, opts) {
        const fs = getRepo(repoId, conn).fs;
        const ignored = ignoreMatcher(opts.ignore);
        const r = await cursors.page(conn.id, opts.cursor, () => fs.walk(path, { ignore: (p, kind) => ignored(p, kind) }), opts.limit);
        return { paths: r.items, cursor: r.cursor };
      },
      async fsMkdir(repoId, path, opts) {
        const entry = getRepo(repoId, conn);
        await requireWritable(entry);
        await fsWrite(entry, async () => {
          const before = await entry.fs.stat(path);
          await entry.fs.mkdir(path, opts);
          if (!before) changed(entry, [{ type: 'create', path }]);
        });
      },
      async fsRename(repoId, from, to, opts) {
        const entry = getRepo(repoId, conn);
        await requireWritable(entry);
        await fsWrite(entry, async () => {
          const [src, dest] = await entry.fs.statMany([from, to]);
          await entry.fs.rename(from, to, opts);
          changed(
            entry,
            src?.kind === 'dir' || dest?.kind === 'dir'
              ? [{ type: 'overflow' }]
              : [
                  { type: 'delete', path: from },
                  { type: dest ? 'update' : 'create', path: to },
                ],
          );
        });
      },
      async fsRemove(repoId, path, opts) {
        const entry = getRepo(repoId, conn);
        await requireWritable(entry);
        await fsWrite(entry, async () => {
          const before = await entry.fs.stat(path);
          // OPFS has no trash; deleted pages stay in git history.
          await entry.fs.remove(path, { recursive: opts?.recursive === true });
          if (before) changed(entry, before.kind === 'dir' ? [{ type: 'overflow' }] : [{ type: 'delete', path }]);
        });
      },
      fsTrueCase: async (repoId, path) => getRepo(repoId, conn).fs.trueCase(path),
      async watchStart(repoId, opts) {
        const entry = getRepo(repoId, conn);
        const watchId = crypto.randomUUID();
        entry.watches.set(watchId, { conn, ignored: ignoreMatcher(opts.ignore) });
        conn.watches.add(watchId);
        return { watchId };
      },
      async watchStop(watchId) {
        if (!conn.watches.delete(watchId)) return;
        for (const entry of repos.values()) entry.watches.delete(watchId);
      },

      // git reads: the web engine's reader (`@gitedit/git/web`); writes: its writer, one tab at a time
      async gitSnapshot(repoId) {
        const entry = getRepo(repoId, conn);
        return entry.local ? localSnapshot(entry) : readerOf(entry).snapshot();
      },
      async gitStatus(repoId, opts) {
        const entry = getRepo(repoId, conn);
        return entry.local ? localStatus(entry, opts?.pathspec) : statusOf(entry, opts?.pathspec);
      },
      gitIndexEntries: async (repoId, opts) => readerOf(getRepo(repoId, conn)).indexEntries(opts),
      gitResolve: async (repoId, rev) => readerOf(getRepo(repoId, conn)).resolve(rev),
      gitReadBlob: async (repoId, rev, path) => readerOf(getRepo(repoId, conn)).readBlob(rev, path),
      gitReadBlobs: async (repoId, oids, opts) => readerOf(getRepo(repoId, conn)).readBlobs(oids, opts?.signal),
      gitLog: async (repoId, opts) => readerOf(getRepo(repoId, conn)).log(opts),
      gitDiffTrees: async (repoId, a, b, opts) => readerOf(getRepo(repoId, conn)).diffTrees(a, b, opts ?? {}),
      gitMergeBase: async (repoId, a, b) => readerOf(getRepo(repoId, conn)).mergeBase(a, b),
      gitCountCommits: async (repoId, from, to) => readerOf(getRepo(repoId, conn)).countCommits(from, to),
      gitBranches: async (repoId, opts) => readerOf(getRepo(repoId, conn)).branches(opts),
      gitTags: async (repoId) => readerOf(getRepo(repoId, conn)).tags(),
      gitRemotes: async (repoId) => readerOf(getRepo(repoId, conn)).remotes(),
      gitRemoteUrl: async (repoId, remote) => readerOf(getRepo(repoId, conn)).remoteUrl(remote),
      gitConfig: async (repoId, key) => readerOf(getRepo(repoId, conn)).config(key),
      gitIdentity: async (repoId) => {
        const id = await readerOf(getRepo(repoId, conn)).identity();
        if (id.name && id.email) return id;
        const fallback = await fallbackIdentity();
        return { ...id, name: id.name ?? fallback?.name ?? null, email: id.email ?? fallback?.email ?? null };
      },
      gitSaveIdentity: async (identity) => saveIdentity(identity),
      gitUnpushed: async (repoId) => {
        const entry = getRepo(repoId, conn);
        // A local folder is on the user's computer: the browser clearing its storage cannot lose it.
        if (entry.local) return 0;
        // Reads only (no writer lock, so a tab that only reads still counts), with the writer's object cache.
        return writerOf(entry).unpushed();
      },
      repoLocalOnly: async (absPath) => withRepository(absPath, (entry) => writerOf(entry).localOnly()),
      repoRemove: async (absPath) => removeRepository(absPath),
      async repoExportZipAt(absPath, signal) {
        const copy = await withRepository(absPath, (entry) => exportZip(entry, signal));
        return transfer(copy, [copy.bytes.buffer]);
      },
      async repoExportZip(repoId, signal) {
        const copy = await exportZip(getRepo(repoId, conn), signal);
        // Moved to the page, not copied: a repository can be large.
        return transfer(copy, [copy.bytes.buffer]);
      },
      // A merge in progress (the Merge screen's, or a pull's that stopped at conflicts) and the stash list, read from
      // git's own files. A local folder shows what desktop git left there; the web app does not continue it (read-only).
      gitOperation: async (repoId) => readerOf(getRepo(repoId, conn)).operation(),
      async gitConflicts(repoId) {
        const entry = getRepo(repoId, conn);
        const list = await readerOf(entry).conflicts();
        return entry.writer ? entry.writer.withStashLabels(list) : list;
      },
      // `conflict-marker-size` is not read in the browser: every conflict marker has git's default length (seven).
      gitConflictMarkerSizes: async (repoId) => (getRepo(repoId, conn), []),
      gitStashes: async (repoId) => readerOf(getRepo(repoId, conn)).stashes(),
      gitMergeTree: async (repoId, ours, theirs) => readerOf(getRepo(repoId, conn)).mergeTree(ours, theirs),
      async gitRefresh(repoId) {
        const entry = getRepo(repoId, conn);
        if (entry.local) {
          // Read the folder afresh (another program may have changed it) and look for changes now.
          entry.reader = null;
          await entry.local.watch?.pollNow().catch(() => {});
        }
        return null;
      },
      gitPruneWorktrees: async (repoId) => void getRepo(repoId, conn),
      async taskCancel(taskId) {
        tasks.get(taskId)?.abort();
      },
      async gitMove(repoId, from, to) {
        await gitWrite(
          conn,
          repoId,
          ['index'],
          async (w, entry) => {
            const [src, dest] = await entry.fs.statMany([from, to]);
            if (!src) throw new GitEditError('NOT_FOUND', `${from} does not exist.`, { details: { path: from } });
            // Never over an existing file (git mv refuses that too); a change of case only is the same file.
            if (dest && from.toLowerCase() !== to.toLowerCase()) throw new GitEditError('ALREADY_EXISTS', `${to} already exists.`, { details: { from, to } });
            const parent = to.includes('/') ? (to.slice(0, to.lastIndexOf('/')) as RelPath) : null;
            if (parent) await entry.fs.mkdir(parent, { recursive: true });
            await entry.fs.rename(from, to);
            changed(
              entry,
              src.kind === 'dir'
                ? [{ type: 'overflow' }]
                : [
                    { type: 'delete', path: from },
                    { type: 'create', path: to },
                  ],
            );
            if (await w.isTracked(from)) await w.recordMoves([{ from, to }]);
          },
          [from, to],
          { worktree: true },
        );
      },
      gitRecordMoves: (repoId, moves) =>
        gitWrite(
          conn,
          repoId,
          ['index'],
          (w) => w.recordMoves(moves),
          moves.flatMap((m) => [m.from, m.to]),
        ),
      gitStage: (repoId, paths) => gitWrite(conn, repoId, ['index'], (w) => w.stage(paths), paths),
      gitUnstage: (repoId, paths) => gitWrite(conn, repoId, ['index'], (w) => w.unstage(paths), paths),
      gitDiscard: (repoId, paths) => gitWrite(conn, repoId, ['index'], (w) => w.discard(paths), paths, { worktree: true }),
      gitRestore: (repoId, paths, ro) => gitWrite(conn, repoId, ['index'], (w) => w.restore(paths, ro), paths, { worktree: true }),
      async gitCommit(repoId, taskId, co) {
        // Signing needs keys the browser does not have; `sign: 'config'` follows a config that never asks for it here.
        if (co.sign === true) throw new GitEditError('UNSUPPORTED', 'Signed commits are not available in the browser.', { details: { reason: 'web-signing' } });
        return gitTask(conn, repoId, taskId, co.signal, ['head', 'refs', 'index'], (w, op) => {
          op.onProgress({ phase: 'commit', message: 'Writing the commit' });
          return w.commit({
            message: co.message,
            ...(co.signoff !== undefined ? { signoff: co.signoff } : {}),
            ...(co.amend !== undefined ? { amend: co.amend } : {}),
            ...(co.only ? { only: co.only } : {}),
          });
        });
      },
      gitCreateBranch: (repoId, name, start) => gitWrite(conn, repoId, ['refs'], (w) => w.createBranch(name, start)),
      gitDeleteBranch: (repoId, name, d) => gitWrite(conn, repoId, ['refs', 'config'], (w) => w.deleteBranch(name, d)),
      gitCheckout: (repoId, taskId, target, co) =>
        gitTask(
          conn,
          repoId,
          taskId,
          co.signal,
          ['head', 'refs', 'index', 'config'],
          (w, op) => {
            op.onProgress({ phase: 'checkout', message: 'Switching branches' });
            return w.checkout(target, { localChanges: co.localChanges, signal: op.signal });
          },
          { worktree: true },
        ),
      gitFetch: (repoId, taskId, fo) =>
        gitTask(
          conn,
          repoId,
          taskId,
          fo?.signal,
          ['fetch', 'refs'],
          (w, op) => w.fetch({ ...(fo?.remote ? { remote: fo.remote } : {}), ...(fo?.prune !== undefined ? { prune: fo.prune } : {}), ...op }),
          { remote: true },
        ),
      gitPull: (repoId, taskId, po) =>
        gitTask(
          conn,
          repoId,
          taskId,
          po.signal,
          ['fetch', 'refs', 'head', 'index'],
          (w, op) =>
            w.pull({
              strategy: po.strategy,
              ...(po.remote ? { remote: po.remote } : {}),
              ...(po.override !== undefined ? { override: po.override } : {}),
              ...op,
            }),
          { worktree: true, remote: true },
        ),
      gitPush: (repoId, taskId, po) =>
        gitTask(
          conn,
          repoId,
          taskId,
          po?.signal,
          ['refs', 'config'],
          (w, op) =>
            w.push({
              ...(po?.remote ? { remote: po.remote } : {}),
              ...(po?.setUpstream !== undefined ? { setUpstream: po.setUpstream } : {}),
              ...(po?.branch ? { branch: po.branch } : {}),
              ...(po?.forceWithLease !== undefined ? { forceWithLease: po.forceWithLease } : {}),
              ...op,
            }),
          { remote: true },
        ),
      gitDeleteRemoteBranch: (repoId, taskId, name, ro) =>
        gitTask(conn, repoId, taskId, ro?.signal, ['refs'], (w, op) => w.deleteRemoteBranch(name, op), { remote: true }),
      // Merges and set-aside changes rewrite many files and the index at once: the next status walks everything.
      gitStashPush: (repoId, message, so) =>
        gitWrite(conn, repoId, ['refs', 'index'], (w, entry) => rescanAfter(entry, () => w.stashPush(message, so)), [], { worktree: true }),
      gitStashApply: (repoId, oid) => gitWrite(conn, repoId, ['index'], (w, entry) => rescanAfter(entry, () => w.stashApply(oid)), [], { worktree: true }),
      gitStashDrop: (repoId, oid) => gitWrite(conn, repoId, ['refs'], (w) => w.stashDrop(oid)),
      gitMerge: (repoId, taskId, theirs, mo) =>
        gitTask(
          conn,
          repoId,
          taskId,
          mo?.signal,
          ['head', 'refs', 'index', 'operation'],
          (w, op) => {
            op.onProgress({ phase: 'merge', message: `Merging ${theirs}` });
            return w.merge(theirs, { ...(mo?.message !== undefined ? { message: mo.message } : {}), signal: op.signal });
          },
          { worktree: true, rescan: true },
        ),
      gitResolve3: (repoId, path, r) => gitWrite(conn, repoId, ['index'], (w) => w.resolveConflict(path, r), [path], { worktree: true }),
      gitContinueOperation: (repoId, taskId, co) =>
        gitTask(conn, repoId, taskId, co?.signal, ['head', 'refs', 'index', 'operation'], (w, op) => {
          op.onProgress({ phase: 'commit', message: 'Creating the merge commit' });
          return w.continueOperation({ ...(co?.message !== undefined ? { message: co.message } : {}), signal: op.signal });
        }),
      gitAbortOperation: (repoId) =>
        gitWrite(conn, repoId, ['head', 'index', 'operation'], (w, entry) => rescanAfter(entry, () => w.abortOperation()), [], { worktree: true }),

      // app data: the other tabs read a key again when this one wrote it (the desktop's v9 rule between windows)
      appDataGet: async (key) => o.appData.get(key),
      async appDataSet(key, value) {
        await o.appData.set(key, value);
        o.tabs.post({ type: 'app-data-changed', key });
      },
      async appDataDelete(key) {
        await o.appData.delete(key);
        o.tabs.post({ type: 'app-data-changed', key });
      },
      appDataKeys: async (prefix) => o.appData.keys(prefix),
      draftGet: async (repoId, path) => o.appData.drafts.get(repoId, path),
      draftPut: async (draft) => o.appData.drafts.put(draft),
      draftDelete: async (repoId, path) => o.appData.drafts.delete(repoId, path),
      draftList: async (repoId) => o.appData.drafts.list(repoId),
      // The page reads a chosen file itself (a `File`); there is no system dialog behind a path.
      readPickedFile: async () => unsupported('Reading a chosen file by its path'),

      // checks and assets
      // English (US) ships with the app (the checks worker loads it itself); the other languages are downloaded on
      // demand into this origin's storage (`./dictionaries.ts`), shared by every tab.
      dictionaryList: async () => dictionaries.list(),
      dictionaryInstall: (lang, taskId, signal) =>
        dictionaryTask(conn, taskId, signal, async (s, progress) => {
          // A browser that keeps no files (a private window) says so instead of a language that never installs.
          await storageKeepsFiles();
          await dictionaries.install(String(lang), s, progress);
        }),
      dictionaryRemove: async (lang) => dictionaries.remove(String(lang)),
      dictionaryRead: async (lang) => dictionaries.read(String(lang)),
      // Other sites do not answer a web page's requests (CORS), so neither can work from the browser.
      checkExternalLinks: async () => unsupported('Checking external links'),
      downloadImage: async () => unsupported('Downloading images from other websites'),
    };
  }

  return {
    connect(endpoint) {
      if (disposed) throw new GitEditError('RPC_CLOSED', 'The repo worker is shutting down.');
      const id = nextConn++;
      const conn: Conn = { id, rpc: undefined as unknown as Conn['rpc'], opened: new Set(), watches: new Set() };
      const rpc = createRpc<Record<string, never>, AppGitHostApi, Record<string, never>, AppHostEvents>(endpoint, apiFor(conn), {
        name: 'repo-host',
        validate,
      });
      conn.rpc = rpc;
      conns.set(id, conn);
      rpc.onClose(() => {
        conns.delete(id);
        cursors.dropOwner(id);
        for (const repoId of conn.opened) {
          const entry = repos.get(repoId);
          if (entry) release(entry, conn);
        }
      });
      return rpc;
    },
    openRepositoryIds: () => [...repos.keys()],
    async dispose() {
      disposed = true;
      offTabs();
      for (const c of conns.values()) c.rpc.close();
      for (const entry of repos.values()) dropEntry(entry);
      repos.clear();
      cursors.dispose();
    },
  };
}
