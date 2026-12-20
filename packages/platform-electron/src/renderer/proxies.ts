import {
  throwIfAborted,
  type AppDataStore,
  type Disposable,
  type DraftStore,
  type FileKind,
  type FileSystem,
  type FsCaps,
  type RelPath,
  type RepoId,
  type WatchEvent,
  type Watcher,
} from '@gitedit/platform';
import type { Rpc } from '@gitedit/rpc';
import type { BlameRange, CommitInfo, GitCapabilities, LogOptions, Oid, Repo, RepoChange, RepoLocation } from '@gitedit/git';
import type { HostApi, HostEvents } from '../host-api';

/**
 * PAL proxies over {@link HostApi} (IMPLEMENTATION 2.3: "the workspace worker gets a MessagePort that connects it
 * directly to the host"). They work in any realm that has a host connection: the renderer main thread, the
 * workspace worker and the markdown worker. Nothing here touches the DOM or Electron.
 *
 * - {@link createHostFileSystem}: the repository-scoped `FileSystem` (paths are RelPaths of that repository).
 * - {@link createHostWatcher}: the PAL `Watcher` (`watchStart`/`watchStop` + `fs-events`).
 * - {@link createHostAppDataStore}: `AppDataStore` + `DraftStore` (userData, never the repository).
 * - {@link createHostRepo}: the full `@gitedit/git` `Repo` (includes the workspace `GitPort`), with `onDidChange` fed
 *   by `repo-change` events, paged iterables, and tasks with progress (`task-progress`) and cancellation.
 */

/**
 * Any RPC client whose remote is the HostApi (renderer `HostClient`, a worker's host connection). `onReconnect`: the
 * connection reached a restarted host (B3, `@gitedit/rpc`'s `SwitchableRpc`), which has none of the old one's watches.
 */
export type HostConnection = Pick<Rpc<HostApi, HostEvents>, 'remote' | 'on'> & { onReconnect?(listener: () => void): () => void };

/** Capabilities before the host reported the probed ones (conservative). */
export const UNKNOWN_FS_CAPS: FsCaps = {
  caseSensitive: 'unknown',
  unicodeNormalizing: false,
  symlinks: false,
  execBit: false,
  dirRename: 'atomic',
  watch: 'native',
  trash: false,
};

const WALK_PAGE = 2000;

/**
 * `FileSystem` for one open repository, backed by `HostApi.fs*`. Pass the `fsCaps` from `openRepository`.
 * `walk({ ignore })`: the predicate cannot cross RPC, so it runs here over the host's pages (the host itself always
 * skips `.git`); a folder it ignores hides everything below it.
 */
export function createHostFileSystem(host: HostConnection, repoId: RepoId, caps: FsCaps = UNKNOWN_FS_CAPS): FileSystem {
  const r = host.remote;
  return {
    caps,
    stat: (p) => r.fsStat(repoId, p),
    statMany: (ps) => r.fsStatMany(repoId, [...ps]),
    readFile: (p, o) => r.fsReadFile(repoId, p, o?.signal ? { signal: o.signal } : undefined),
    async readMany(ps, o) {
      const entries = await r.fsReadMany(repoId, [...ps], {
        ...(o?.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
      });
      return new Map(entries);
    },
    async writeFile(p, d, o) {
      throwIfAborted(o?.signal);
      return r.fsWriteFile(repoId, p, d, {
        ...(o?.mkdirp !== undefined ? { mkdirp: o.mkdirp } : {}),
        ...(o?.ifMtime !== undefined ? { ifMtime: o.ifMtime } : {}),
      });
    },
    readDir: (p) => r.fsReadDir(repoId, p),
    async *walk(p, o) {
      const ignored = new Map<RelPath, boolean>();
      const dirIgnored = (dir: RelPath): boolean => {
        if (!o?.ignore || dir === p || dir === '') return false;
        const hit = ignored.get(dir);
        if (hit !== undefined) return hit;
        const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
        const v = dirIgnored(parent) || o.ignore(dir, 'dir');
        ignored.set(dir, v);
        return v;
      };
      let cursor: string | null = null;
      do {
        throwIfAborted(o?.signal);
        const page: { paths: RelPath[]; kinds?: FileKind[]; cursor: string | null } = await r.fsWalk(repoId, p, {
          cursor,
          limit: WALK_PAGE,
          ...(o?.includeDirs ? { includeDirs: true } : {}),
        });
        for (let i = 0; i < page.paths.length; i++) {
          const path = page.paths[i]!;
          const kind: FileKind = page.kinds?.[i] ?? 'file';
          const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
          if (dirIgnored(parent)) continue;
          if (kind === 'dir') {
            if (dirIgnored(path)) continue;
          } else if (o?.ignore?.(path, kind)) continue;
          yield path;
        }
        cursor = page.cursor;
      } while (cursor !== null);
    },
    mkdir: (p, o) => r.fsMkdir(repoId, p, o),
    rename: (from, to, o) => r.fsRename(repoId, from, to, o),
    remove: (p, o) => r.fsRemove(repoId, p, o),
    trueCase: (p) => r.fsTrueCase(repoId, p),
  };
}

/**
 * PAL `Watcher` for one repository over `watchStart`/`watchStop`; batches arrive through `fs-events`. After the
 * connection reached a restarted host (B3) it watches again and reports an `overflow`, so the workspace rescans what
 * changed while nothing watched.
 */
export function createHostWatcher(host: HostConnection, repoId: RepoId): Watcher {
  return {
    async watch(o, cb): Promise<Disposable> {
      let watchId: string | null = null;
      let disposed = false;
      // Events can overtake the watchStart response: buffer this repository's batches until the id is known.
      let early: { watchId: string; events: readonly WatchEvent[] }[] = [];
      const off = host.on('fs-events', (e) => {
        if (disposed || e.repoId !== repoId) return;
        if (watchId === null) early.push(e);
        else if (e.watchId === watchId) cb([...e.events]);
      });
      const start = async () => (await host.remote.watchStart(repoId, { ignore: [...o.ignore], gitDir: o.gitDir })).watchId;
      const takeEarly = (id: string) => {
        for (const e of early.splice(0)) if (e.watchId === id) cb([...e.events]);
      };
      try {
        watchId = await start();
      } catch (err) {
        off();
        throw err;
      }
      takeEarly(watchId);
      let restarts = 0;
      const offReconnect =
        host.onReconnect?.(() => {
          if (disposed) return;
          const run = ++restarts;
          watchId = null;
          early = [];
          void start().then(
            (id) => {
              if (disposed || run !== restarts) {
                void host.remote.watchStop(id).catch(() => {});
                return;
              }
              watchId = id;
              takeEarly(id);
              cb([{ type: 'overflow' }]);
            },
            () => {
              // Not watched (the repository did not open again): a rescan still shows what is on disk now.
              if (!disposed && run === restarts) cb([{ type: 'overflow' }]);
            },
          );
        }) ?? (() => {});
      return {
        dispose() {
          if (disposed) return;
          disposed = true;
          off();
          offReconnect();
          if (watchId !== null) void host.remote.watchStop(watchId).catch(() => {});
        },
      };
    },
  };
}

/** `AppDataStore` (+ drafts) over `HostApi.appData*` / `draft*` (stored under Electron `userData` by the host). */
export function createHostAppDataStore(host: HostConnection): AppDataStore {
  const r = host.remote;
  const drafts: DraftStore = {
    get: (repoId, path) => r.draftGet(repoId, path),
    put: (draft) => r.draftPut(draft),
    delete: (repoId, path) => r.draftDelete(repoId, path),
    list: (repoId) => r.draftList(repoId),
  };
  return {
    get: async <T>(key: string) => (await r.appDataGet(key)) as T | undefined,
    set: (key, value) => r.appDataSet(key, value),
    delete: (key) => r.appDataDelete(key),
    keys: (prefix) => r.appDataKeys(prefix),
    drafts,
  };
}

let taskCounter = 0;
const newTaskId = (repoId: string) => `${repoId}:${Date.now().toString(36)}:${++taskCounter}`;

const PAGE = 1000;
const LOG_PAGE = 200;
const BLOB_BATCH = 500;

/**
 * The `@gitedit/git` `Repo` of an open repository over the HostApi (desktop). Use the `location` and `caps` returned
 * by `openRepository`. `onDidChange` listens to `repo-change` events (the host watches the git dir). Long operations
 * get a fresh `taskId`; `onProgress` / `onOutput` callbacks are fed from `task-progress` events.
 * `dispose()` only drops this proxy's listeners; close the repository with `HostApi.closeRepository`.
 */
export function createHostRepo(host: HostConnection, repoId: RepoId, init: { location: RepoLocation; caps: GitCapabilities }): Repo {
  const r = host.remote;
  const offs = new Set<() => void>();

  /** Runs `call(taskId)` while forwarding this task's progress events. */
  const withTask = async <T>(
    call: (taskId: string) => Promise<T>,
    on: { progress?: (p: { phase: string; percent?: number; message: string }) => void; output?: (line: string) => void },
  ): Promise<T> => {
    const taskId = newTaskId(repoId);
    const off =
      on.progress || on.output
        ? host.on('task-progress', (p) => {
            if (p.taskId !== taskId) return;
            if (p.line !== undefined) on.output?.(p.line);
            if (on.progress && (p.phase !== undefined || p.message !== undefined)) {
              on.progress({ phase: p.phase ?? '', message: p.message ?? '', ...(p.fraction !== undefined ? { percent: Math.round(p.fraction * 100) } : {}) });
            }
          })
        : () => {};
    try {
      return await call(taskId);
    } finally {
      off();
    }
  };

  const sig = (signal: AbortSignal | undefined) => (signal ? { signal } : {});

  const repo: Repo = {
    location: init.location,
    caps: init.caps,
    snapshot: () => r.gitSnapshot(repoId),
    onDidChange(cb: (e: RepoChange) => void): Disposable {
      const off = host.on('repo-change', (e) => {
        if (e.repoId === repoId) cb(e.change);
      });
      offs.add(off);
      return {
        dispose() {
          off();
          offs.delete(off);
        },
      };
    },
    operation: () => r.gitOperation(repoId),
    identity: () => r.gitIdentity(repoId),
    config: (key) => r.gitConfig(repoId, key),
    status: (o) => r.gitStatus(repoId, o ? { ...(o.pathspec ? { pathspec: [...o.pathspec] } : {}), ...sig(o.signal) } : undefined),
    stage: (paths) => r.gitStage(repoId, [...paths]),
    unstage: (paths) => r.gitUnstage(repoId, [...paths]),
    discard: (paths) => r.gitDiscard(repoId, [...paths]),
    move: (from, to) => r.gitMove(repoId, from, to),
    recordMoves: (moves) =>
      r.gitRecordMoves(
        repoId,
        moves.map((m) => ({ from: m.from, to: m.to })),
      ),
    async *indexEntries(prefix) {
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<HostApi['gitIndexEntries']>> = await r.gitIndexEntries(repoId, {
          ...(prefix !== undefined ? { prefix } : {}),
          cursor,
          limit: PAGE * 5,
        });
        yield* page.entries;
        cursor = page.cursor;
      } while (cursor !== null);
    },
    // `Repo.resolve` is overloaded: `resolve(rev)` resolves a revision, `resolve(path, resolution)` resolves a conflict
    // (two host methods, because RPC methods cannot be overloaded).
    resolve: ((a: string, b?: Parameters<HostApi['gitResolve3']>[2]) =>
      b === undefined ? r.gitResolve(repoId, a) : r.gitResolve3(repoId, a, b)) as Repo['resolve'],
    readBlob: (rev, path, o) => (o?.filters ? r.gitReadBlob(repoId, rev, path, { filters: true }) : r.gitReadBlob(repoId, rev, path)),
    async *readBlobs(oids, o) {
      const list = [...oids];
      for (let i = 0; i < list.length; i += BLOB_BATCH) {
        throwIfAborted(o?.signal);
        const batch = await r.gitReadBlobs(repoId, list.slice(i, i + BLOB_BATCH), sig(o?.signal));
        yield* batch;
      }
    },
    async *listTree(rev, prefix) {
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<HostApi['gitListTree']>> = await r.gitListTree(repoId, rev, {
          ...(prefix !== undefined ? { prefix } : {}),
          cursor,
          limit: PAGE * 5,
        });
        yield* page.entries;
        cursor = page.cursor;
      } while (cursor !== null);
    },
    async *log(o: LogOptions): AsyncGenerator<CommitInfo> {
      let remaining = o.limit ?? Number.POSITIVE_INFINITY;
      let cursor: string | undefined = o.cursor;
      while (remaining > 0) {
        throwIfAborted(o.signal);
        const { signal, ...rest } = o;
        const page = await r.gitLog(repoId, { ...rest, ...(cursor !== undefined ? { cursor } : {}), limit: Math.min(remaining, LOG_PAGE), ...sig(signal) });
        for (const c of page.items) {
          yield c;
          if (--remaining <= 0) return;
        }
        if (page.cursor === null || page.items.length === 0) return;
        cursor = page.cursor;
      }
    },
    diffTrees: (a, b, o) =>
      r.gitDiffTrees(
        repoId,
        a,
        b,
        o
          ? {
              ...(o.pathspec ? { pathspec: [...o.pathspec] } : {}),
              ...(o.renames !== undefined ? { renames: o.renames } : {}),
              ...(o.numstat !== undefined ? { numstat: o.numstat } : {}),
              ...sig(o.signal),
            }
          : undefined,
      ),
    mergeBase: (a, b) => r.gitMergeBase(repoId, a, b),
    countCommits: (from, to) => r.gitCountCommits(repoId, from, to),
    blame: (rev, path): Promise<BlameRange[]> => r.gitBlame(repoId, rev, path),
    commit: (o) => {
      const { onOutput, signal, ...rest } = o;
      return withTask(
        (taskId) => r.gitCommit(repoId, taskId, { ...rest, ...(rest.only ? { only: [...rest.only] } : {}), ...sig(signal) }),
        onOutput ? { output: onOutput } : {},
      );
    },
    branches: (o) => r.gitBranches(repoId, o),
    tags: () => r.gitTags(repoId),
    createBranch: (name, start) => r.gitCreateBranch(repoId, name, start),
    deleteBranch: (name, o) => {
      const { signal, ...rest } = o ?? {};
      return r.gitDeleteBranch(repoId, name, { ...rest, ...sig(signal) });
    },
    checkout: (target, o) => withTask((taskId) => r.gitCheckout(repoId, taskId, target, { localChanges: o.localChanges, ...sig(o.signal) }), {}),
    remotes: () => r.gitRemotes(repoId),
    fetch: (o) =>
      withTask(
        (taskId) =>
          r.gitFetch(repoId, taskId, { ...(o?.remote ? { remote: o.remote } : {}), ...(o?.prune !== undefined ? { prune: o.prune } : {}), ...sig(o?.signal) }),
        o?.onProgress ? { progress: o.onProgress } : {},
      ),
    pull: (o) =>
      withTask(
        (taskId) =>
          r.gitPull(repoId, taskId, {
            strategy: o.strategy,
            ...(o.remote ? { remote: o.remote } : {}),
            ...(o.override !== undefined ? { override: o.override } : {}),
            ...sig(o.signal),
          }),
        o.onProgress ? { progress: o.onProgress } : {},
      ),
    push: (o) =>
      withTask(
        (taskId) =>
          r.gitPush(repoId, taskId, {
            ...(o.remote ? { remote: o.remote } : {}),
            ...(o.setUpstream !== undefined ? { setUpstream: o.setUpstream } : {}),
            ...(o.forceWithLease !== undefined ? { forceWithLease: o.forceWithLease } : {}),
            ...(o.branch ? { branch: o.branch } : {}),
            ...sig(o.signal),
          }),
        o.onProgress ? { progress: o.onProgress } : {},
      ),
    deleteRemoteBranch: (name, o) =>
      withTask((taskId) => r.gitDeleteRemoteBranch(repoId, taskId, name, sig(o?.signal)), o?.onProgress ? { progress: o.onProgress } : {}),
    stashPush: (message, o) => r.gitStashPush(repoId, message, o),
    stashPop: (oid) => r.gitStashPop(repoId, oid),
    stashes: () => r.gitStashes(repoId),
    mergeTree: (ours, theirs) => r.gitMergeTree(repoId, ours, theirs),
    merge: (theirs, o) =>
      withTask((taskId) => r.gitMerge(repoId, taskId, theirs, { ...(o?.message !== undefined ? { message: o.message } : {}), ...sig(o?.signal) }), {}),
    conflicts: () => r.gitConflicts(repoId),
    conflictMarkerSizes: async (paths, o) => new Map(await r.gitConflictMarkerSizes(repoId, [...paths], sig(o?.signal))),
    dispose() {
      for (const off of offs) off();
      offs.clear();
    },
    restore: (paths, o) => r.gitRestore(repoId, [...paths], o),
    stashApply: (oid: Oid) => r.gitStashApply(repoId, oid),
    stashDrop: (oid: Oid) => r.gitStashDrop(repoId, oid),
    remoteUrl: (remote) => r.gitRemoteUrl(repoId, remote),
    logPage: (o) => {
      const { signal, ...rest } = o;
      return r.gitLog(repoId, { ...rest, ...sig(signal) });
    },
    refresh: () => r.gitRefresh(repoId),
    pruneWorktrees: () => r.gitPruneWorktrees(repoId),
    continueOperation: (o) => {
      const { onOutput, signal, ...rest } = o ?? {};
      return withTask((taskId) => r.gitContinueOperation(repoId, taskId, { ...rest, ...sig(signal) }), onOutput ? { output: onOutput } : {});
    },
    abortOperation: () => r.gitAbortOperation(repoId),
  };
  return repo;
}
