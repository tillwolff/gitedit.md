import type { Disposable, EventSource, FileSystem, RelPath, Watcher } from '@gitedit/platform';
import { createWatchPipelineImpl } from './watch/pipeline';
import { ECHO_DELETED as ECHO_DELETED_VALUE } from './watch/constants';

/**
 * Watch pipeline (FR-REPO-09, FR-GIT-13, IMPLEMENTATION 3.8 "Watch pipeline").
 *
 * - Raw events are NFC-normalized and debounced: 100-150 ms trailing, 1 s maximum wait.
 * - **Echo suppression:** the applier and page saves register `{ path, hash, expiresAt }` for their own writes; a
 *   matching event is dropped (hash of the bytes now on disk equals the registered hash).
 * - Events are classified as `content` (a known file changed), `structure` (files added/removed/renamed) or `git`
 *   (paths under the git dir; the git engine's own fingerprint logic decides what changed).
 * - **Storm mode:** more than ~200 events in one batch, an `overflow`, or a HEAD change triggers one `rescan`
 *   instead of many small updates.
 * - Open files: the page service reacts — an open file takes the change at once (D-36: every edit is written as it is
 *   made, so there is no unsaved buffer to protect; edits of the last moment are merged).
 */
export type WorkspaceChange =
  | { readonly kind: 'content'; readonly paths: readonly RelPath[] }
  | { readonly kind: 'structure'; readonly added: readonly RelPath[]; readonly removed: readonly RelPath[] }
  | { readonly kind: 'git'; readonly paths: readonly RelPath[] }
  | { readonly kind: 'rescan'; readonly reason: 'overflow' | 'storm' | 'head-change' | 'docs-root-change' };

/** The `hash` to register (and match) for an own delete. */
export const ECHO_DELETED: string = ECHO_DELETED_VALUE;

export interface EchoRegistry {
  /**
   * Registers an own write (`hash` = git blob oid of the bytes written, or {@link ECHO_DELETED}); expires after `ttlMs`
   * (default 5 s). A write that can take long passes `Infinity` and calls {@link settle} when it finished, so a slow
   * disk cannot expire the entry before the watcher reports the write (slow-disk audit, D-36).
   */
  expect(path: RelPath, hash: string, ttlMs?: number): void;
  /** Starts the expiry of the entries for `path` and `hash` now (`ttlMs`, default 5 s): call it when the write ended. */
  settle(path: RelPath, hash: string, ttlMs?: number): void;
  /**
   * Keeps every entry registered from now on alive until the returned release is called, which starts their 5 s. For
   * a change of many files (an apply or undo, with the watch pipeline paused): the pipeline matches its writes only
   * after it resumes, however long the change took on a slow disk (slow-disk audit, D-36). Holds nest: the entries
   * settle when the last one is released. Entries registered with `Infinity` are left to their writer's `settle`.
   */
  hold(): () => void;
  /**
   * `true` if an event for `path` with content `hash` is our own echo. The matching entry stays until it expires (one
   * write can be reported in several batches, and a later event can see the bytes of an own write registered after
   * the one it reports); finished writes registered before it are dropped, since the disk has moved past them. A hash
   * that matches nothing drops every finished write of `path`: someone else wrote after them, and their bytes coming
   * back (a stash put back, an undo in another program) are a change.
   */
  consume(path: RelPath, hash: string): boolean;
  /** `true` if an unexpired entry exists for `path` (lets the pipeline skip hashing files nobody expects). */
  has?(path: RelPath): boolean;
}

export function createEchoRegistry(now: () => number = Date.now): EchoRegistry {
  const entries = new Map<RelPath, { hash: string; expiresAt: number }[]>();
  const live = (path: RelPath) => {
    const t = now();
    const list = (entries.get(path) ?? []).filter((e) => e.expiresAt > t);
    if (list.length) entries.set(path, list);
    else entries.delete(path);
    return list;
  };
  const settle = (path: RelPath, hash: string, ttlMs = 5000) => {
    const expiresAt = now() + ttlMs;
    for (const e of live(path)) if (e.hash === hash) e.expiresAt = expiresAt;
  };
  let holds = 0;
  let held: [RelPath, string][] = [];
  return {
    expect(path, hash, ttlMs = 5000) {
      const list = live(path);
      const keep = holds > 0 && ttlMs !== Infinity;
      list.push({ hash, expiresAt: keep ? Infinity : now() + ttlMs });
      entries.set(path, list);
      if (keep) held.push([path, hash]);
    },
    settle,
    hold() {
      holds++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--holds > 0) return;
        const done = held;
        held = [];
        for (const [path, hash] of done) settle(path, hash);
      };
    },
    consume(path, hash) {
      const list = live(path);
      const i = list.findLastIndex((e) => e.hash === hash);
      // Writes still in flight stay: they land later.
      const kept = list.filter((e, j) => (i >= 0 && j >= i) || e.expiresAt === Infinity);
      if (kept.length) entries.set(path, kept);
      else entries.delete(path);
      return i >= 0;
    },
    has(path) {
      return live(path).length > 0;
    },
  };
}

export interface WatchPipelineOptions {
  /** Picomatch globs (repo-relative) whose events are dropped, e.g. `**\/node_modules/**`. Git-dir paths are never dropped. */
  readonly ignore: readonly string[];
  /** Trailing debounce (default 120 ms; IMPLEMENTATION 3.8: 100-150 ms). */
  readonly debounceMs?: number;
  /** Maximum wait from the first event of a window (default 1 s). */
  readonly maxWaitMs?: number;
  /** More events than this in one window → one `rescan` (default 200). */
  readonly stormThreshold?: number;
  readonly echoes: EchoRegistry;
  /**
   * Hash of the current bytes of a path (for echo matching); `null` if deleted (`NOT_FOUND`). Other errors reject: the
   * file exists but cannot be read now, so its event is reported as a change, never as a deletion.
   */
  readonly hashOf: (path: RelPath) => Promise<string | null>;
  /** Whether a path is already known (a `create` of a known file is a content change). Default: unknown. */
  readonly known?: (path: RelPath) => boolean;
  /** Repo-relative git dir as the watcher reports it (default `.git`). */
  readonly gitDirPrefix?: string;
  /** Clock for the max-wait window (tests). Default `Date.now`. */
  readonly now?: () => number;
}

export interface WatchPipeline extends Disposable {
  readonly changes: EventSource<readonly WorkspaceChange[]>;
  start(): Promise<void>;
  /** Buffer events while an own operation runs; flush once at the end (IMPLEMENTATION 3.7). Nests. */
  pause(): void;
  resume(): void;
  /** Flushes buffered events now (skipping the debounce) and resolves when they are processed. */
  flushNow(): Promise<void>;
}

/**
 * Creates the pipeline over a raw {@link Watcher} (NFC normalization, debounce 100-150 ms trailing / 1 s max wait,
 * echo suppression, classification, storm mode). `fs` is not needed by the pipeline itself (hashing goes through
 * `hashOf`) and is accepted for symmetry with the other ports.
 */
export function createWatchPipeline(ports: { watcher: Watcher; fs?: FileSystem }, options: WatchPipelineOptions): WatchPipeline {
  return createWatchPipelineImpl(ports, options);
}

// --- open files (FR-REPO-09) -------------------------------------------------------------------------------------

/** What an open editor learns when its file changed on disk (FR-REPO-09, D-36). */
export type OpenFileReaction =
  /** The file has another blob than the editor loaded or last wrote: the editor takes it. */
  | { readonly kind: 'changed'; readonly path: RelPath; readonly diskOid: string }
  /** The file is gone. */
  | { readonly kind: 'deleted'; readonly path: RelPath };

/** The open-file policy: nothing when the disk still has the editor's blob; another blob → changed; none → deleted. */
export function decideOpenFileReaction(path: RelPath, state: { readonly oid: string | null }, diskOid: string | null): OpenFileReaction | null {
  if (diskOid === null) return state.oid === null ? null : { kind: 'deleted', path };
  if (diskOid === state.oid) return null;
  return { kind: 'changed', path, diskOid };
}
