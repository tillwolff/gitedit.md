import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import picomatch from 'picomatch';
import { GitEditError, type Disposable, type RelPath, type WatchEvent, type WatchOptions, type Watcher } from '@gitedit/platform';
import { ATOMIC_TEMP_GLOB, isAtomicTempName } from './atomic';
import { createFsWatchBackend, ignoreMatcher } from './fs-watch-backend';
import { HOST_CASE_INSENSITIVE, hostKey, stripLongPrefix, toWorkspaceRelPath } from './paths';

/** The subset of `@parcel/watcher` we use (a test seam: tests inject a fake backend to simulate overflow). */
export interface WatchBackend {
  subscribe(
    dir: string,
    /** `isDir`, when the backend knows it, spares the watcher an `lstat` per created path (`@parcel/watcher` does not say). */
    fn: (err: Error | null, events: { path: string; type: 'create' | 'update' | 'delete'; isDir?: boolean }[]) => unknown,
    opts?: { ignore?: string[]; backend?: string },
  ): Promise<{ unsubscribe(): Promise<void> }>;
}

/**
 * The OS backend, named explicitly: without one `@parcel/watcher` first looks for Watchman by running
 * `cmd.exe /c watchman ...` on Windows, which flashes a console window on every repository open and costs a process
 * start. `undefined` (other platforms) keeps the library default.
 */
const NATIVE_BACKEND: string | undefined = ({ win32: 'windows', darwin: 'fs-events', linux: 'inotify' } as Partial<Record<NodeJS.Platform, string>>)[
  process.platform
];

export interface NodeWatcherOptions {
  /** Absolute per-worktree git dir. Default: `<root>/.git`, or the `gitdir:` of a `.git` file (linked worktree). */
  readonly gitDir?: string;
  /** Absolute common git dir (refs, packed-refs, config). Default: `<gitDir>/commondir`, else the git dir. */
  readonly commonDir?: string;
  /** Window that merges the working-tree and git-dir batches into one callback. Default 30 ms. */
  readonly batchMs?: number;
  /** A batch with more distinct paths than this is reported as `overflow` (the consumer rescans). Default 10,000. */
  readonly maxBatchPaths?: number;
  /** Default: Node's `fs.watch` on Windows (D-49), else `@parcel/watcher`, loaded on first use. */
  readonly backend?: WatchBackend;
  /**
   * After subscribing, create and delete a `.gitedit-watch-*` file in each watched folder and wait (up to 1 s) for its
   * event, so `watch()` resolves only once the OS watch is armed. Default: on for the real backend.
   */
  readonly readyProbe?: boolean;
  /**
   * New working-tree folders (see {@link createNodeWatcher}, "new folders"): `'list'` reports what is in them as
   * created, `'cover'` also watches the folders already inside them (Linux inotify), `false` neither. Default: `'cover'`
   * for the real backend on Linux, `'list'` for the real backend elsewhere, `false` for an injected backend.
   */
  readonly scanNewFolders?: 'list' | 'cover' | false;
}

const PROBE_PREFIX = '.gitedit-watch-';
const PROBE_TIMEOUT_MS = 1000;
/** How long the subscription above a new-folder cover keeps reporting the paths in it (`@parcel/watcher` debounces up to 500 ms). */
const COVER_HANDOVER_MS = 1000;
/**
 * New-folder covers at most: each is a `@parcel/watcher` watcher with its own copy of its folder's tree, and every
 * event below nested covers passes each of them. Past this the tree is subscribed again, which watches all folders.
 */
const MAX_COVERS = 32;

async function armProbe(dir: string, probes: Map<string, () => void>): Promise<void> {
  const name = `${PROBE_PREFIX}${randomBytes(6).toString('hex')}`;
  const file = nodePath.join(dir, name);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const seen = new Promise<void>((resolve) => {
    probes.set(name, resolve);
    timer = setTimeout(resolve, PROBE_TIMEOUT_MS);
  });
  try {
    await fsp.writeFile(file, '');
    await seen;
  } catch {
    // Read-only folder: nothing to probe with.
  } finally {
    clearTimeout(timer);
    probes.delete(name);
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

/** `watch()` result: `dispose()` stops delivery at once; `close()` also waits until the native subscriptions are gone. */
export interface NodeWatchHandle extends Disposable {
  close(): Promise<void>;
}

export interface NodeWatcher extends Watcher {
  watch(o: WatchOptions, cb: (batch: WatchEvent[]) => void): Promise<NodeWatchHandle>;
}

/** Git dir content that never matters for change detection (IMPLEMENTATION 3.7 "never objects/"). */
const GIT_DIR_IGNORES = ['objects', 'logs', 'lfs', 'hooks', 'modules', 'fsmonitor--daemon', 'rr-cache'];

/**
 * `@parcel/watcher` (Node's recursive `fs.watch` on Windows, D-49) over the working tree plus the git dir(s) (FR-REPO-09,
 * FR-GIT-13; IMPLEMENTATION 2.6, 3.8):
 *
 * - Working tree: `ignore` globs (picomatch, relative to the root) are applied natively; `.git` and our atomic-write
 *   temp files are always ignored.
 * - Git dir (`gitDir: true`): events are reported as `.git/<path relative to the git dir>` (`.git/HEAD`,
 *   `.git/refs/heads/main`); for a linked worktree both the per-worktree dir and the common dir are watched and
 *   mapped the same way (the form `@gitedit/git` `toGitDirPath` expects). `objects/`, `logs/`, `lfs/`, `hooks/` are
 *   ignored.
 * - Paths are NFC RelPaths. Events of both subscriptions within `batchMs` arrive as one batch, with repeated
 *   identical events per path collapsed (the order of different events per path is kept).
 * - `overflow`: when the OS reports dropped events (Windows buffer overflow, FSEvents "must scan subdirs") or a batch
 *   exceeds `maxBatchPaths`. Linux inotify queue overflows are swallowed by `@parcel/watcher` and cannot be seen.
 * - `watch()` resolves once the OS watches are armed (`readyProbe`), so a scan started afterwards misses nothing.
 * - New folders (`scanNewFolders`): a folder moved in from outside arrives as one event on every OS, without the
 *   files in it, and the workspace reacts to files only. So each new folder is listed and what is in it reported as
 *   created (FR-REPO-09). On Linux it is worse: `@parcel/watcher`'s inotify backend watches a new folder only once it
 *   handles the folder's create, and only that folder (parcel-bundler/watcher `InotifyBackend::handleSubscription`,
 *   unfixed in 2.6.0). Files written into it before then are never reported, and the folders inside it (`mkdir -p a/b`,
 *   a copy, an AI tool writing a new section) are never watched. So there (`'cover'`) a new folder that holds folders
 *   gets a subscription of its own (a "cover", which watches all of it) before it is listed. Each path is reported by
 *   the deepest cover above it that took over (else the tree subscription), so no change arrives twice; a deleted or
 *   moved folder ends the covers in it.
 */
export function createNodeWatcher(root: string, o: NodeWatcherOptions = {}): NodeWatcher {
  const batchMs = o.batchMs ?? 30;
  const maxBatchPaths = o.maxBatchPaths ?? 10_000;
  const readyProbe = o.readyProbe ?? o.backend === undefined;
  const scanNewFolders = o.scanNewFolders ?? (o.backend !== undefined ? false : NATIVE_BACKEND === 'inotify' ? 'cover' : 'list');
  return {
    async watch(opts: WatchOptions, cb: (batch: WatchEvent[]) => void): Promise<NodeWatchHandle> {
      const backend = o.backend ?? (process.platform === 'win32' ? createFsWatchBackend() : await loadParcel());
      let realRoot: string;
      try {
        realRoot = stripLongPrefix(await fsp.realpath(nodePath.resolve(root)));
      } catch (e) {
        throw new GitEditError('NOT_FOUND', 'The folder to watch does not exist.', { cause: e });
      }
      const gitDirs = opts.gitDir ? await resolveGitDirs(realRoot, o) : null;

      let disposed = false;
      let pending = new Map<RelPath, WatchEvent['type'][]>();
      let overflow = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const flush = () => {
        timer = null;
        if (disposed) return;
        const batch: WatchEvent[] = [];
        if (overflow || pending.size > maxBatchPaths) batch.push({ type: 'overflow' });
        else for (const [path, types] of pending) for (const type of types) batch.push({ type, path });
        pending = new Map();
        overflow = false;
        if (batch.length) cb(batch);
      };
      const schedule = () => {
        if (timer === null && !disposed) timer = setTimeout(flush, batchMs);
      };
      const push = (path: RelPath, type: 'create' | 'update' | 'delete') => {
        const types = pending.get(path);
        if (!types) pending.set(path, [type]);
        else if (types[types.length - 1] !== type) types.push(type);
        schedule();
      };
      const onError = () => {
        overflow = true;
        schedule();
      };

      type Sub = { unsubscribe(): Promise<void> };
      /** A new-folder cover (see the "new folders" note above); `armedAt` once its subscription is in place. */
      interface Cover {
        readonly rel: RelPath;
        armedAt?: number;
        sub: Promise<Sub | null>;
      }
      const subs: Sub[] = [];
      let treeSub: Sub | null = null;
      const probes = new Map<string, () => void>();
      const gitKey = hostKey(nodePath.join(realRoot, '.git'), HOST_CASE_INSENSITIVE);
      const treeIgnore = [...opts.ignore, ATOMIC_TEMP_GLOB, '.git'];
      const treeIgnored = ignoreMatcher(treeIgnore);

      const covers = new Map<RelPath, Cover>();
      /** Covers still unsubscribing, by folder: `@parcel/watcher` shares one watcher per folder, so a new one waits. */
      const ending = new Map<RelPath, Promise<void>>();
      /** `'list'`: when a walk listed each folder, so the creates the OS reports for them do not list them again. */
      let listedAt = new Map<RelPath, number>();
      /** Too many covers: the tree is subscribed again (see {@link MAX_COVERS}). */
      let rearming: Promise<void> | null = null;

      /**
       * Whether `from` (a cover, `null`: the tree) reports `rel`: it is still a cover, and no cover between it and `rel`
       * took over. A cover takes over {@link COVER_HANDOVER_MS} after it was armed; until then both report (repeats of a
       * path collapse in a batch), so an event that happened before the cover was armed but arrives after it is not lost.
       */
      const reports = (rel: RelPath, from: Cover | null): boolean => {
        const owner = from?.rel ?? '';
        if (from && covers.get(owner) !== from) return false;
        if (covers.size === 0) return true;
        const now = performance.now();
        for (let at = parentRel(rel); ; at = parentRel(at)) {
          if (at === owner) return true;
          if (at === '') return false;
          const armedAt = covers.get(at)?.armedAt;
          if (armedAt !== undefined && now - armedAt >= COVER_HANDOVER_MS) return false;
        }
      };
      const endCover = (cover: Cover) => {
        covers.delete(cover.rel);
        const done = cover.sub.then((sub) => sub?.unsubscribe()).catch(() => {});
        ending.set(cover.rel, done);
        void done.then(() => {
          if (ending.get(cover.rel) === done) ending.delete(cover.rel);
        });
      };
      /** The folder `rel` (or one above it) was deleted, moved away or replaced: its covers watch what is gone. */
      const uncover = (rel: RelPath) => {
        for (const [at, cover] of covers) if (rel === '' || at === rel || at.startsWith(`${rel}/`)) endCover(cover);
      };
      /** Native `ignore` for a cover on `rel`: the tree's entries that also hold below it (JS filtering does the rest). */
      const coverIgnore = (rel: RelPath): string[] =>
        treeIgnore.flatMap((entry) => {
          const p = entry.split('\\').join('/').replace(/^\.\//, '').replace(/\/+$/, '');
          if (picomatch.scan(p).isGlob) return p.startsWith('**/') ? [p] : [];
          return p.startsWith(`${rel}/`) ? [p.slice(rel.length + 1)] : [];
        });
      const addCover = (abs: string, rel: RelPath): Cover => {
        const cover: Cover = { rel, sub: Promise.resolve(null) };
        covers.set(rel, cover);
        const current = () => !disposed && covers.get(rel) === cover;
        cover.sub = (async () => {
          await ending.get(rel);
          if (!current()) return null;
          let sub: Sub;
          try {
            sub = await subscribe(abs, '', coverIgnore(rel), { cover });
          } catch {
            // Gone again (a short-lived folder): nothing was missed. Else the folders in it are not watched: rescan.
            if (current()) {
              covers.delete(rel);
              if (await isFolder(abs)) onError();
            }
            return null;
          }
          if (!current()) {
            void sub.unsubscribe().catch(() => {});
            return null;
          }
          cover.armedAt = performance.now();
          return sub;
        })();
        return cover;
      };
      /** More than {@link MAX_COVERS}: subscribe the tree again (which watches every folder) and rescan. */
      const rearm = () =>
        (rearming ??= (async () => {
          for (const cover of covers.values()) endCover(cover);
          const old = treeSub;
          treeSub = null;
          if (old) {
            subs.splice(subs.indexOf(old), 1);
            await old.unsubscribe().catch(() => {});
          }
          await Promise.all(ending.values());
          if (disposed) return;
          // Changes made meanwhile were not seen: the consumer rescans.
          onError();
          const sub = await subscribe(realRoot, '', treeIgnore, { cover: null }).catch(() => null);
          if (sub && disposed) await sub.unsubscribe().catch(() => {});
        })().finally(() => {
          rearming = null;
        }));

      /** The entries of folder `abs` that the tree reports (not ignored, no temp or probe files); `null` if unreadable. */
      const list = async (abs: string) => {
        const entries = await fsp.readdir(abs, { withFileTypes: true }).catch(() => null);
        return entries?.flatMap((d) => {
          const childAbs = nodePath.join(abs, d.name);
          const rel = safeRel(realRoot, childAbs);
          return rel !== null && !skipName(d.name) && !treeIgnored(rel) ? [{ abs: childAbs, rel, isFolder: d.isDirectory() }] : [];
        });
      };
      /**
       * A tree subscription reported `abs` (`rel`) as created, or updated (`replaced`: a folder deleted and created again
       * within one of `@parcel/watcher`'s debounce windows arrives as an update): if it is a folder (not a link to one),
       * report what is in it, see above.
       */
      const onNewFolder = async (abs: string, rel: RelPath, replaced: boolean) => {
        if (!(await isFolder(abs)) || disposed) return;
        if (replaced) uncover(rel);
        if (scanNewFolders === 'list' && !replaced) {
          const at = listedAt.get(rel);
          if (at !== undefined && performance.now() - at < COVER_HANDOVER_MS) return;
        }
        let inside = await list(abs);
        if (disposed || !inside) return;
        if (!inside.some((c) => c.isFolder)) {
          // Its own watch is armed (inotify arms it before reporting the create): later changes arrive as events.
          for (const c of inside) push(c.rel, 'create');
          return;
        }
        // `'list'`: recursive OS watches see the folders inside it already.
        if (scanNewFolders === 'cover') {
          if (rearming) return;
          let cover = covers.get(rel);
          if (!cover) {
            if (covers.size >= MAX_COVERS) return void rearm();
            cover = addCover(abs, rel);
          }
          if ((await cover.sub) === null) return;
          // Watched from here on: what is there now was written before.
          inside = (await list(abs)) ?? [];
        }
        if (listedAt.size > maxBatchPaths) listedAt = new Map();
        // Report everything in it, up to the overflow limit.
        let budget = maxBatchPaths;
        const walk = async (entries: NonNullable<Awaited<ReturnType<typeof list>>>): Promise<boolean> => {
          for (const c of entries) {
            if (disposed) return false;
            if (--budget < 0) {
              onError();
              return false;
            }
            push(c.rel, 'create');
            if (!c.isFolder) continue;
            listedAt.set(c.rel, performance.now());
            if (!(await walk((await list(c.abs)) ?? []))) return false;
          }
          return true;
        };
        await walk(inside);
      };

      /**
       * One subscription; `prefix` maps its paths (`''` for the tree, `.git/` for git dirs). `tree` marks a working-tree
       * subscription: the tree itself (`cover: null`) or a new-folder cover.
       */
      const subscribe = async (dir: string, prefix: string, ignore: string[], tree: { cover: Cover | null } | null): Promise<Sub> => {
        const base = tree ? realRoot : dir;
        const sub = await backend.subscribe(
          dir,
          (err, events) => {
            if (disposed) return;
            if (err) return onError();
            for (const e of events) {
              if (tree) {
                const k = hostKey(e.path, HOST_CASE_INSENSITIVE);
                if (k === gitKey || k.startsWith(gitKey + nodePath.sep)) continue;
              }
              const rel = safeRel(base, e.path);
              if (rel === null || (prefix && rel === '')) continue;
              const name = rel.slice(rel.lastIndexOf('/') + 1);
              if (name.startsWith(PROBE_PREFIX)) {
                probes.get(name)?.();
                continue;
              }
              if (isAtomicTempName(name)) continue;
              if (tree && scanNewFolders) {
                const self = tree.cover;
                if (self && rel === self.rel) {
                  // The cover's own folder (the tree reports it): deleted or moved away, the cover ends.
                  if (e.type === 'delete' && covers.get(rel) === self) endCover(self);
                  continue;
                }
                if (!reports(rel, self)) continue;
                // A cover's native ignore holds only part of the tree's (globs are relative to the watched folder).
                if (self && treeIgnored(rel)) continue;
                if (e.type === 'delete') uncover(rel);
                else if (e.isDir !== false && rel !== '') void onNewFolder(e.path, rel, e.type === 'update').catch(onError);
              }
              push(prefix + rel, e.type);
            }
          },
          { ignore, ...(NATIVE_BACKEND ? { backend: NATIVE_BACKEND } : {}) },
        );
        if (tree?.cover) return sub;
        subs.push(sub);
        if (tree) treeSub = sub;
        // The Windows backend arms ReadDirectoryChangesW asynchronously after subscribe() resolves: wait until a probe
        // file shows up, so no change made right after watch() resolves is lost.
        if (readyProbe) await armProbe(dir, probes);
        return sub;
      };
      try {
        await subscribe(realRoot, '', treeIgnore, { cover: null });
        for (const g of gitDirs ?? []) await subscribe(g.dir, '.git/', g.ignore, null);
      } catch (e) {
        disposed = true;
        await Promise.allSettled(subs.map((s) => s.unsubscribe()));
        throw new GitEditError('IO_ERROR', 'Could not watch the folder for changes.', { cause: e, retryable: true });
      }

      let closing: Promise<void> | null = null;
      const close = () => {
        disposed = true;
        if (timer !== null) clearTimeout(timer);
        timer = null;
        pending = new Map();
        for (const cover of covers.values()) endCover(cover);
        closing ??= Promise.allSettled([...subs.map((s) => s.unsubscribe()), ...ending.values(), rearming]).then(() => undefined);
        return closing;
      };
      return {
        dispose: () => void close(),
        close,
      };
    },
  };
}

async function loadParcel(): Promise<WatchBackend> {
  try {
    const mod = (await import('@parcel/watcher')) as unknown as WatchBackend & { default?: WatchBackend };
    return typeof mod.subscribe === 'function' ? mod : mod.default!;
  } catch (e) {
    throw new GitEditError('UNSUPPORTED', 'File watching is not available (the native watcher could not be loaded).', { cause: e });
  }
}

/** The folder of a RelPath (`''` for a top-level entry). */
function parentRel(rel: RelPath): RelPath {
  return rel.slice(0, Math.max(0, rel.lastIndexOf('/')));
}

/** Whether `abs` is a folder (not a link to one: neither backend follows links). */
async function isFolder(abs: string): Promise<boolean> {
  return (await fsp.lstat(abs).catch(() => null))?.isDirectory() === true;
}

/** Names the watcher never reports: its own probe files and atomic-write temp files. */
function skipName(name: string): boolean {
  return name.startsWith(PROBE_PREFIX) || isAtomicTempName(name);
}

function safeRel(root: string, abs: string): RelPath | null {
  try {
    return toWorkspaceRelPath(root, abs);
  } catch {
    return null;
  }
}

interface GitDirWatch {
  readonly dir: string;
  readonly ignore: string[];
}

/** Finds the git dirs to watch: the per-worktree dir and, for linked worktrees, the common dir. */
export async function resolveGitDirs(root: string, o: Pick<NodeWatcherOptions, 'gitDir' | 'commonDir'> = {}): Promise<GitDirWatch[]> {
  let gitDir = o.gitDir;
  if (gitDir === undefined) {
    const dotGit = nodePath.join(root, '.git');
    const st = await fsp.stat(dotGit).catch(() => null);
    if (!st) return [];
    if (st.isDirectory()) gitDir = dotGit;
    else {
      const text = await fsp.readFile(dotGit, 'utf8').catch(() => '');
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
      if (!m) return [];
      gitDir = nodePath.resolve(root, m[1]!);
    }
  }
  gitDir = stripLongPrefix(await fsp.realpath(gitDir).catch(() => gitDir!));
  let commonDir = o.commonDir;
  if (commonDir === undefined) {
    const text = await fsp.readFile(nodePath.join(gitDir, 'commondir'), 'utf8').catch(() => null);
    commonDir = text ? nodePath.resolve(gitDir, text.trim()) : gitDir;
  }
  commonDir = stripLongPrefix(await fsp.realpath(commonDir).catch(() => commonDir!));
  const same = hostKey(commonDir, HOST_CASE_INSENSITIVE) === hostKey(gitDir, HOST_CASE_INSENSITIVE);
  if (same) return [{ dir: gitDir, ignore: [...GIT_DIR_IGNORES] }];
  const out: GitDirWatch[] = [{ dir: gitDir, ignore: [...GIT_DIR_IGNORES] }];
  const commonIgnore = [...GIT_DIR_IGNORES];
  // The per-worktree dir usually lives in <common>/worktrees/<name>: watched already (as `.git/...`).
  const rel = safeRel(commonDir, gitDir);
  if (rel) commonIgnore.push(rel);
  out.push({ dir: commonDir, ignore: commonIgnore });
  return out;
}
