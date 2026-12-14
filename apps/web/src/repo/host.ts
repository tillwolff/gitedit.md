import picomatch from 'picomatch';
import { GitEditError, notImplemented, type AppDataStore, type FileKind, type FileSystem, type RelPath, type RepoId, type WatchEvent } from '@gitedit/platform';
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
import { createPingHandler, createRpc, type Rpc, type RpcEndpoint } from '@gitedit/rpc';
import type { RepoChangeKind, RepoLocation, RepoSnapshot } from '@gitedit/git';
import {
  createIsoGitFs,
  createLocalIsoGitFs,
  createWebRepoReader,
  fetchBlobs,
  inspectLocalRepository,
  lineEndingOnlyChanges,
  looksLikeCrlfCheckout,
  type WebRepoReader,
} from '@gitedit/git/web';
import type { AppHostEvents, HostFolderInspection } from '@gitedit/app/workers/core';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import { DICTIONARY_CATALOGUE } from '@gitedit/spell/catalogue';
import { decode } from '@gitedit/text';
import { Cursors } from './cursors';
import {
  cloneInto,
  cloneProgressText,
  cloneUrlOf,
  readLeftOut,
  repositoryNameOf,
  WEB_GIT_CAPS,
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
 * read when the tab is online. Git writes fail with `READ_ONLY` until phase 3 (`WEB_READ_ONLY_REASON`); creating a
 * repository, dictionaries and the checks that need the network fail with `NOT_IMPLEMENTED`, and what the web app will
 * never do (a git program, the system's file dialog) with `UNSUPPORTED`.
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
   * Refuse the working tree's writes (`fsWriteFile`, `fsMkdir`, `fsRename`, `fsRemove`) with `READ_ONLY`, as git's:
   * repositories are read-only in the browser until editing comes (phase 3 of the web plan, D-60). Default: writable.
   */
  readonly readOnly?: boolean;
  /** Folders of the user's computer the page picked (`/local/<id>`); absent: none open. */
  readonly localFolders?: LocalFolders;
  /** Watches a local folder (tests pass a fake); default `watchLocalFolder`. */
  readonly watchLocalFolder?: typeof watchLocalFolder;
}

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
  locking: Promise<WriterLock | null> | null;
  /** The web engine's reads, made on the first git call. */
  reader: WebRepoReader | null;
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

/** Methods whose second argument (and, for `fsRename`, third) are working-tree paths or lists of them. */
const PATH_METHODS = new Set([
  'fsStat',
  'fsStatMany',
  'fsReadFile',
  'fsReadMany',
  'fsWriteFile',
  'fsReadDir',
  'fsWalk',
  'fsMkdir',
  'fsRename',
  'fsRemove',
  'fsTrueCase',
]);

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
  if (!PATH_METHODS.has(method)) return;
  if (typeof args[0] !== 'string') throw new GitEditError('INVALID_ARGUMENT', `${method}: the repository id is missing.`);
  const paths = method === 'fsRename' ? [args[1], args[2]] : Array.isArray(args[1]) ? args[1] : [args[1]];
  for (const p of paths) {
    if (typeof p !== 'string') throw new GitEditError('INVALID_PATH', `${method}: "${String(p)}" is not a repository-relative path.`);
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

  /** This tab changed files: its own watches and the other tabs hear of it. */
  function changed(entry: RepoEntry, events: readonly WatchEvent[]): void {
    if (events.length === 0) return;
    deliver(entry, events);
    o.tabs.post({ type: 'fs-changed', repoId: entry.id, events });
  }

  const offTabs = o.tabs.subscribe((m) => {
    if (m.type === 'fs-changed') {
      const entry = repos.get(m.repoId);
      if (entry) deliver(entry, m.events);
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
        const dir = (await isIncomplete(name)) ? null : await repoFolder(name);
        if (!dir || !(await hasGitFolder(dir))) throw new GitEditError('NOT_A_REPOSITORY', 'This folder is not a git repository.', { details: { path: root } });
        const entry: RepoEntry = {
          id,
          location: locationOf(root),
          fs: createOpfsFileSystem(dir),
          openers: new Set(),
          watches: new Map(),
          lock: null,
          locking: null,
          reader: null,
          local: null,
        };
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
    if (entry.openers.size === 0) dropEntry(entry);
  }

  function dropEntry(entry: RepoEntry): void {
    if (repos.get(entry.id) === entry) repos.delete(entry.id);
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
    return entry;
  }

  const unsupported = (what: string): never => {
    throw new GitEditError('UNSUPPORTED', `${what} is not available in the web app.`, { details: { what } });
  };

  const readOnly = async (): Promise<never> => {
    throw readOnlyError();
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

  function readerOf(entry: RepoEntry): WebRepoReader {
    if (entry.reader) return entry.reader;
    const local = entry.local;
    if (local) {
      // The whole history is in the folder (desktop git cloned it): nothing to fetch, nothing to write.
      const fs = createLocalIsoGitFs(createIsoGitFs(entry.fs), { autocrlf: () => local.autocrlf, readOnly: true });
      entry.reader = createWebRepoReader({ fs, location: entry.location });
      return entry.reader;
    }
    const fs = createIsoGitFs(entry.fs);
    entry.reader = createWebRepoReader({
      fs,
      location: entry.location,
      // Old versions of files and files outside the checkout come from the git host on first read, when online.
      fetchMissing: async (oids, signal) => {
        if (o.online && !o.online()) return;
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
      if (await isIncomplete(name)) await repos.removeEntry(name, { recursive: true }).catch(() => {});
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
      if (started) {
        await repos.removeEntry(name, { recursive: true }).catch(() => {});
        await markIncomplete(name, false);
      }
      throw err;
    } finally {
      tasks.delete(taskId);
      signal?.removeEventListener('abort', onAbort);
      lock.release();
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
          if (entry.openers.size === 0) dropEntry(entry);
          throw new GitEditError('RPC_CLOSED', 'The connection closed while the repository opened.');
        }
        entry.openers.add(conn.id);
        conn.opened.add(entry.id);
        return {
          repoId: entry.id,
          location: entry.location,
          caps: entry.local ? LOCAL_GIT_CAPS : WEB_GIT_CAPS,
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
        const before = await entry.fs.stat(path);
        const st = await entry.fs.writeFile(path, bytes, opts);
        changed(entry, [{ type: before ? 'update' : 'create', path }]);
        return st;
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
        const before = await entry.fs.stat(path);
        await entry.fs.mkdir(path, opts);
        if (!before) changed(entry, [{ type: 'create', path }]);
      },
      async fsRename(repoId, from, to, opts) {
        const entry = getRepo(repoId, conn);
        await requireWritable(entry);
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
      },
      async fsRemove(repoId, path, opts) {
        const entry = getRepo(repoId, conn);
        await requireWritable(entry);
        const before = await entry.fs.stat(path);
        // OPFS has no trash; deleted pages stay in git history.
        await entry.fs.remove(path, { recursive: opts?.recursive === true });
        if (before) changed(entry, before.kind === 'dir' ? [{ type: 'overflow' }] : [{ type: 'delete', path }]);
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

      // git reads: the web engine's reader (`@gitedit/git/web`); writes wait for the web plan's phase 3
      async gitSnapshot(repoId) {
        const entry = getRepo(repoId, conn);
        return entry.local ? localSnapshot(entry) : readerOf(entry).snapshot();
      },
      async gitStatus(repoId, opts) {
        const entry = getRepo(repoId, conn);
        if (entry.local) return localStatus(entry, opts?.pathspec);
        return readerOf(entry).status(opts?.pathspec ? { pathspec: opts.pathspec } : {});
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
      gitIdentity: async (repoId) => readerOf(getRepo(repoId, conn)).identity(),
      // GitEdit is the only writer of an OPFS repository and runs no merge or rebase yet. A local folder's merge that
      // desktop git left open shows as conflicted files in the status; the web app does not continue it.
      gitOperation: async (repoId) => (getRepo(repoId, conn), null),
      gitConflicts: async (repoId) => (getRepo(repoId, conn), []),
      gitConflictMarkerSizes: async (repoId) => (getRepo(repoId, conn), []),
      gitStashes: async (repoId) => (getRepo(repoId, conn), []),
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
      gitMove: readOnly,
      gitRecordMoves: readOnly,
      gitStage: readOnly,
      gitUnstage: readOnly,
      gitDiscard: readOnly,
      gitCommit: readOnly,
      gitCreateBranch: readOnly,
      gitDeleteBranch: readOnly,
      gitCheckout: readOnly,
      gitFetch: readOnly,
      gitPull: readOnly,
      gitPush: readOnly,
      gitDeleteRemoteBranch: readOnly,
      gitStashPush: readOnly,
      gitStashApply: readOnly,
      gitStashDrop: readOnly,
      gitMergeTree: readOnly,
      gitMerge: readOnly,
      gitResolve3: readOnly,
      gitContinueOperation: readOnly,
      gitAbortOperation: readOnly,
      gitRestore: readOnly,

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
      // English (US) ships with the app (the checks worker loads it itself); other languages are not installed, and
      // installing them comes later in the web app.
      dictionaryList: async () =>
        DICTIONARY_CATALOGUE.map((d) => ({ lang: d.lang, installed: d.bundled === true, bundled: d.bundled === true, bytes: d.aff.bytes + d.dic.bytes })),
      dictionaryInstall: async () => notImplemented('web.dictionaryInstall'),
      dictionaryRemove: async () => notImplemented('web.dictionaryRemove'),
      dictionaryRead: async (lang) => {
        throw new GitEditError('NOT_FOUND', 'This dictionary is not installed in the web app.', { details: { lang: String(lang) } });
      },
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
      for (const entry of repos.values()) {
        entry.lock?.release();
        stopLocal(entry);
      }
      repos.clear();
      cursors.dispose();
    },
  };
}
