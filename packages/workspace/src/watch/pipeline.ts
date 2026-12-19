import { Emitter, type Disposable, type FileSystem, type RelPath, type WatchEvent, type Watcher } from '@gitedit/platform';
import { trimTrailing } from '@gitedit/text';
import picomatch from 'picomatch';
import type { WatchPipeline, WatchPipelineOptions, WorkspaceChange } from '../watch';
import { ECHO_DELETED } from './constants';

/**
 * Watch pipeline implementation (IMPLEMENTATION 3.8): NFC → coalesce per path → debounce (trailing, max wait) →
 * storm/overflow/HEAD → rescan, else echo suppression and classification (content / structure / git).
 */
export function createWatchPipelineImpl(ports: { watcher: Watcher; fs?: FileSystem }, options: WatchPipelineOptions): WatchPipeline {
  const debounceMs = options.debounceMs ?? 120;
  const maxWaitMs = options.maxWaitMs ?? 1000;
  const stormThreshold = options.stormThreshold ?? 200;
  const gitDir = trimTrailing(options.gitDirPrefix ?? '.git', '/');
  const ignored = options.ignore.length ? picomatch(options.ignore as string[], { dot: true }) : () => false;
  const now = options.now ?? Date.now;
  const changes = new Emitter<readonly WorkspaceChange[]>();

  /** Net event per path within one window (first and last type). */
  let pending = new Map<RelPath, { first: WatchEvent['type']; last: WatchEvent['type'] }>();
  let overflow = false;
  let rawCount = 0;
  let firstAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paused = 0;
  let disposed = false;
  let subscription: Disposable | null = null;
  let chain: Promise<void> = Promise.resolve();

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const schedule = () => {
    if (paused || disposed) return;
    clearTimer();
    const t = now();
    if (firstAt === null) firstAt = t;
    const wait = Math.max(0, Math.min(debounceMs, firstAt + maxWaitMs - t));
    timer = setTimeout(flush, wait);
  };

  const onBatch = (batch: WatchEvent[]) => {
    if (disposed) return;
    for (const e of batch) {
      if (e.type === 'overflow') {
        overflow = true;
        continue;
      }
      const path = e.path.normalize('NFC').replace(/\\/g, '/').replace(/^\.\//, '');
      if (path === '' || isNoise(path, gitDir) || (ignored(path) && !isGitPath(path, gitDir))) continue;
      rawCount++;
      const prev = pending.get(path);
      pending.set(path, prev ? { first: prev.first, last: e.type } : { first: e.type, last: e.type });
    }
    if (overflow || pending.size) schedule();
  };

  const flush = () => {
    clearTimer();
    if (disposed || paused) return;
    const batch = pending;
    const wasOverflow = overflow;
    const count = rawCount;
    pending = new Map();
    overflow = false;
    rawCount = 0;
    firstAt = null;
    if (!batch.size && !wasOverflow) return;
    chain = chain.then(() => process(batch, wasOverflow, count)).catch((err) => console.error('[gitedit] watch pipeline failed', err));
  };

  const process = async (batch: Map<RelPath, { first: WatchEvent['type']; last: WatchEvent['type'] }>, wasOverflow: boolean, count: number) => {
    if (wasOverflow) return emit([{ kind: 'rescan', reason: 'overflow' }]);
    const gitPaths: RelPath[] = [];
    const work: { path: RelPath; type: 'create' | 'update' | 'delete' }[] = [];
    for (const [path, ev] of batch) {
      if (isGitPath(path, gitDir)) {
        gitPaths.push(path);
        continue;
      }
      // Net effect: create → … → delete within one window is nothing; delete → … → create is an update.
      if (ev.first === 'create' && ev.last === 'delete') continue;
      const type = ev.last === 'delete' ? 'delete' : ev.first === 'delete' ? 'update' : ev.last === 'create' || ev.first === 'create' ? 'create' : 'update';
      work.push({ path, type });
    }
    const headChanged = gitPaths.includes(`${gitDir}/HEAD`);
    if (count > stormThreshold || batch.size > stormThreshold) {
      await dropPassedEchoes(work);
      return emit([...(gitPaths.length ? [{ kind: 'git' as const, paths: gitPaths }] : []), { kind: 'rescan', reason: 'storm' }]);
    }
    if (headChanged) {
      await dropPassedEchoes(work);
      return emit([
        { kind: 'git', paths: gitPaths },
        { kind: 'rescan', reason: 'head-change' },
      ]);
    }

    // Echo suppression: our own writes registered {path, hash, expiresAt} are dropped (IMPLEMENTATION 3.8).
    const content: RelPath[] = [];
    const added: RelPath[] = [];
    const removed: RelPath[] = [];
    for (const w of work) {
      if (options.echoes.has?.(w.path) !== false) {
        const hash = w.type === 'delete' ? null : await safeHash(options.hashOf, w.path);
        // Unreadable (locked by a virus scanner or a sync client, no permission): not a deletion, and the echo
        // cannot be told apart, so the event is reported as it came and the echo entry stays (slow-disk audit).
        if (hash !== undefined) {
          if (options.echoes.consume(w.path, hash ?? ECHO_DELETED)) continue;
          if (hash === null && w.type !== 'delete') {
            // Gone again by now: report what is on disk.
            if (options.known?.(w.path) !== false) removed.push(w.path);
            continue;
          }
        }
      }
      if (w.type === 'delete') removed.push(w.path);
      else if (w.type === 'create' && options.known?.(w.path) !== true) added.push(w.path);
      else content.push(w.path);
    }
    const out: WorkspaceChange[] = [];
    if (content.length) out.push({ kind: 'content', paths: content });
    if (added.length || removed.length) out.push({ kind: 'structure', added, removed });
    if (gitPaths.length) out.push({ kind: 'git', paths: gitPaths });
    if (out.length) emit(out);
  };

  /**
   * A window that becomes a rescan reports no single change, but the echo registry still learns where the disk is for
   * the paths in it that expect an own write: an own write the file no longer holds is dropped, so its bytes coming
   * back later (a stash put back within the entry's 5 s) are reported as a change, not taken for that write's echo.
   * Only paths with live entries are hashed, so a storm of build output costs nothing here.
   */
  const dropPassedEchoes = async (work: readonly { path: RelPath; type: 'create' | 'update' | 'delete' }[]) => {
    for (const w of work) {
      // Without `has` nothing tells which paths expect a write: hashing a whole storm is not worth it here.
      if (options.echoes.has?.(w.path) !== true) continue;
      const hash = w.type === 'delete' ? null : await safeHash(options.hashOf, w.path);
      if (hash !== undefined) options.echoes.consume(w.path, hash ?? ECHO_DELETED);
    }
  };

  const emit = (out: WorkspaceChange[]) => {
    if (!disposed) changes.emit(out);
  };

  return {
    changes,
    async start() {
      if (subscription || disposed) return;
      subscription = await ports.watcher.watch({ ignore: options.ignore, gitDir: true }, onBatch);
      if (disposed) subscription.dispose();
    },
    pause() {
      paused++;
      clearTimer();
    },
    resume() {
      if (paused === 0) return;
      paused--;
      if (paused === 0 && (pending.size || overflow)) flush();
    },
    flushNow() {
      flush();
      return chain;
    },
    dispose() {
      disposed = true;
      clearTimer();
      subscription?.dispose();
      subscription = null;
      changes.dispose();
    },
  };
}

function isGitPath(path: RelPath, gitDir: string): boolean {
  return path === gitDir || path.startsWith(`${gitDir}/`);
}

/** Paths inside the git dir that never matter to the workspace (objects, logs, hooks). */
function isNoise(path: RelPath, gitDir: string): boolean {
  if (!isGitPath(path, gitDir)) return false;
  const rest = path.slice(gitDir.length + 1);
  return rest.startsWith('objects/') || rest.startsWith('logs/') || rest.startsWith('hooks/') || rest.startsWith('lfs/') || rest === 'FETCH_HEAD.lock';
}

/** The hash, `null` when the file is gone (`hashOf` maps `NOT_FOUND`), `undefined` when it could not be read. */
async function safeHash(hashOf: (p: RelPath) => Promise<string | null>, path: RelPath): Promise<string | null | undefined> {
  try {
    return await hashOf(path);
  } catch {
    return undefined;
  }
}
