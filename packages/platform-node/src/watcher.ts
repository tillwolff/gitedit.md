import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { GitEditError, type Disposable, type RelPath, type WatchEvent, type WatchOptions, type Watcher } from '@gitedit/platform';
import { ATOMIC_TEMP_GLOB, isAtomicTempName } from './atomic';
import { createFsWatchBackend } from './fs-watch-backend';
import { HOST_CASE_INSENSITIVE, hostKey, stripLongPrefix, toWorkspaceRelPath } from './paths';

/** The subset of `@parcel/watcher` we use (a test seam: tests inject a fake backend to simulate overflow). */
export interface WatchBackend {
  subscribe(
    dir: string,
    fn: (err: Error | null, events: { path: string; type: 'create' | 'update' | 'delete' }[]) => unknown,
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
}

const PROBE_PREFIX = '.gitedit-watch-';
const PROBE_TIMEOUT_MS = 1000;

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
 */
export function createNodeWatcher(root: string, o: NodeWatcherOptions = {}): NodeWatcher {
  const batchMs = o.batchMs ?? 30;
  const maxBatchPaths = o.maxBatchPaths ?? 10_000;
  const readyProbe = o.readyProbe ?? o.backend === undefined;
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

      const subs: { unsubscribe(): Promise<void> }[] = [];
      const probes = new Map<string, () => void>();
      const gitKey = hostKey(nodePath.join(realRoot, '.git'), HOST_CASE_INSENSITIVE);
      /** One subscription; `prefix` maps its paths (`''` for the tree, `.git/` for git dirs). */
      const subscribe = async (dir: string, prefix: string, ignore: string[], skipGit: boolean) => {
        const sub = await backend.subscribe(
          dir,
          (err, events) => {
            if (disposed) return;
            if (err) return onError();
            for (const e of events) {
              if (skipGit) {
                const k = hostKey(e.path, HOST_CASE_INSENSITIVE);
                if (k === gitKey || k.startsWith(gitKey + nodePath.sep)) continue;
              }
              const rel = safeRel(dir, e.path);
              if (rel === null || (prefix && rel === '')) continue;
              const name = rel.slice(rel.lastIndexOf('/') + 1);
              if (name.startsWith(PROBE_PREFIX)) {
                probes.get(name)?.();
                continue;
              }
              if (isAtomicTempName(name)) continue;
              push(prefix + rel, e.type);
            }
          },
          { ignore, ...(NATIVE_BACKEND ? { backend: NATIVE_BACKEND } : {}) },
        );
        subs.push(sub);
        // The Windows backend arms ReadDirectoryChangesW asynchronously after subscribe() resolves: wait until a probe
        // file shows up, so no change made right after watch() resolves is lost.
        if (readyProbe) await armProbe(dir, probes);
      };
      try {
        await subscribe(realRoot, '', [...opts.ignore, ATOMIC_TEMP_GLOB, '.git'], true);
        for (const g of gitDirs ?? []) await subscribe(g.dir, '.git/', g.ignore, false);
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
        closing ??= Promise.allSettled(subs.map((s) => s.unsubscribe())).then(() => undefined);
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
