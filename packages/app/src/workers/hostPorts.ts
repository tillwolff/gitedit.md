import { toDisposable, type AppDataStore, type FileSystem, type FsCaps, type RelPath, type RepoId, type Watcher } from '@gitedit/platform';
import type { CommitInfo, GitCapabilities, LogOptions, RepoChange } from '@gitedit/git';
import type { GitPort } from '@gitedit/workspace';
import type { AppHostClient } from './host';

/**
 * PAL ports over the host connection (IMPLEMENTATION 2.3, 2.6): the workspace worker builds `@gitedit/workspace`'s
 * `WorkspacePorts` from these, so file bytes travel host ⇄ worker over the worker's own MessagePort and never cross
 * the renderer main thread. The same adapters serve the main thread's app data (settings, recent repositories).
 *
 * Streams (`walk`, `indexEntries`, `readBlobs`, `log`) map onto the host's paged calls.
 */

const PAGE = 2000;

export function createHostFileSystem(host: AppHostClient, repoId: RepoId, caps: FsCaps): FileSystem {
  const h = host.remote;
  return {
    caps,
    stat: (p) => h.fsStat(repoId, p),
    statMany: (ps) => h.fsStatMany(repoId, ps),
    readFile: (p, o) => h.fsReadFile(repoId, p, o?.signal ? { signal: o.signal } : undefined),
    async readMany(ps, o) {
      if (ps.length === 0) return new Map();
      const out = new Map<RelPath, Uint8Array>();
      for (let i = 0; i < ps.length; i += PAGE) {
        const chunk = ps.slice(i, i + PAGE);
        const opts: { maxBytes?: number; signal?: AbortSignal } = {};
        if (o?.maxBytes !== undefined) opts.maxBytes = o.maxBytes;
        if (o?.signal) opts.signal = o.signal;
        for (const [p, b] of await h.fsReadMany(repoId, chunk, opts)) out.set(p, b);
      }
      return out;
    },
    writeFile(p, d, o) {
      const opts: { mkdirp?: boolean; ifMtime?: number | null } = {};
      if (o?.mkdirp !== undefined) opts.mkdirp = o.mkdirp;
      if (o?.ifMtime !== undefined) opts.ifMtime = o.ifMtime;
      // Copied, not transferred: callers (the applier's journal, undo) keep using their buffers.
      return h.fsWriteFile(repoId, p, d, opts);
    },
    readDir: (p) => h.fsReadDir(repoId, p),
    async *walk(p, o) {
      let cursor: string | null = null;
      do {
        if (o?.signal?.aborted) return;
        const page: { paths: RelPath[]; cursor: string | null } = await h.fsWalk(repoId, p, { cursor, limit: PAGE });
        for (const path of page.paths) if (!o?.ignore?.(path, 'file')) yield path;
        cursor = page.cursor;
      } while (cursor !== null);
    },
    mkdir: (p, o) => h.fsMkdir(repoId, p, o),
    rename: (from, to, o) => h.fsRename(repoId, from, to, o),
    remove: (p, o) => h.fsRemove(repoId, p, o),
    trueCase: (p) => h.fsTrueCase(repoId, p),
  };
}

/**
 * Raw working-tree watcher over `watchStart` + `fs-events` (debounce, NFC and echo suppression happen in the
 * workspace pipeline). Git-dir changes reach the workspace through the git port's `onDidChange` (`repo-change`).
 */
export function createHostWatcher(host: AppHostClient, repoId: RepoId): Watcher {
  return {
    async watch(o, cb) {
      const pending: { watchId: string | null; buffered: Parameters<typeof cb>[0][] } = { watchId: null, buffered: [] };
      let disposed = false;
      const off = host.on('fs-events', (e) => {
        if (disposed || e.repoId !== repoId) return;
        if (pending.watchId === null) pending.buffered.push([...e.events]);
        else if (e.watchId === pending.watchId) cb([...e.events]);
      });
      const start = async () => (await host.remote.watchStart(repoId, { ignore: o.ignore, gitDir: o.gitDir })).watchId;
      try {
        pending.watchId = await start();
      } catch (err) {
        off();
        throw err;
      }
      for (const b of pending.buffered) cb(b);
      pending.buffered = [];
      // B3: a restarted host has none of the old host's watches. Watch again, then report an overflow so the workspace
      // rescans what changed while nothing watched.
      let restarts = 0;
      const offReconnect =
        host.onReconnect?.(() => {
          if (disposed) return;
          const run = ++restarts;
          pending.watchId = null;
          pending.buffered = [];
          void start().then(
            (id) => {
              if (disposed || run !== restarts) {
                void host.remote.watchStop(id).catch(() => {});
                return;
              }
              pending.watchId = id;
              for (const b of pending.buffered) cb(b);
              pending.buffered = [];
              cb([{ type: 'overflow' }]);
            },
            () => {
              if (!disposed && run === restarts) cb([{ type: 'overflow' }]);
            },
          );
        }) ?? (() => {});
      return toDisposable(() => {
        disposed = true;
        off();
        offReconnect();
        if (pending.watchId !== null) void host.remote.watchStop(pending.watchId).catch(() => {});
      });
    },
  };
}

/** The workspace's {@link GitPort} over the host's git calls. */
export function createHostGitPort(host: AppHostClient, repoId: RepoId, caps: GitCapabilities): GitPort {
  const h = host.remote;
  return {
    caps,
    snapshot: () => h.gitSnapshot(repoId),
    status: (o) => h.gitStatus(repoId, o),
    onDidChange(cb: (e: RepoChange) => void) {
      return toDisposable(
        host.on('repo-change', (e) => {
          if (e.repoId === repoId) cb(e.change);
        }),
      );
    },
    async *indexEntries(prefix) {
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof h.gitIndexEntries>> = await h.gitIndexEntries(repoId, { ...(prefix ? { prefix } : {}), cursor, limit: 5000 });
        yield* page.entries;
        cursor = page.cursor;
      } while (cursor !== null);
    },
    readBlob: (rev, path, o) => (o?.filters ? h.gitReadBlob(repoId, rev, path, { filters: true }) : h.gitReadBlob(repoId, rev, path)),
    async *readBlobs(oids, o) {
      for (let i = 0; i < oids.length; i += PAGE) {
        const got = await h.gitReadBlobs(repoId, oids.slice(i, i + PAGE), o?.signal ? { signal: o.signal } : undefined);
        yield* got;
      }
    },
    recordMoves: (moves) => h.gitRecordMoves(repoId, moves),
    move: (from, to) => h.gitMove(repoId, from, to),
    async *log(o: LogOptions) {
      const { signal, ...rest } = o;
      let cursor: string | undefined = rest.cursor;
      let left = rest.limit ?? Infinity;
      do {
        const limit = Math.min(left, 200);
        const page: Awaited<ReturnType<typeof h.gitLog>> = await h.gitLog(repoId, {
          ...rest,
          limit,
          ...(cursor ? { cursor } : {}),
          ...(signal ? { signal } : {}),
        });
        for (const c of page.items as readonly CommitInfo[]) {
          yield c;
          if (--left <= 0) return;
        }
        cursor = page.cursor ?? undefined;
      } while (cursor !== undefined);
    },
  };
}

/** App data and drafts in the host (Electron `userData`; never inside a repository). */
export function createHostAppData(host: AppHostClient): AppDataStore {
  const h = host.remote;
  return {
    get: async <T>(key: string) => (await h.appDataGet(key)) as T | undefined,
    set: (key, value) => h.appDataSet(key, value),
    delete: (key) => h.appDataDelete(key),
    keys: (prefix) => h.appDataKeys(prefix),
    drafts: {
      get: (repoId, path) => h.draftGet(repoId, path),
      put: (draft) => h.draftPut(draft),
      delete: (repoId, path) => h.draftDelete(repoId, path),
      list: (repoId) => h.draftList(repoId),
    },
  };
}
