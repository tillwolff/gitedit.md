import type { Disposable } from '@gitedit/platform';
import type { GitDirEvent, RepoChange, RepoChangeKind, RepoLocation } from '../types';
import { fnv1a, hostKey } from './util';

/**
 * Repository change detection (FR-GIT-13, FR-GIT-14, IMPLEMENTATION 3.7 "Turning file events into a change").
 * The file watching itself belongs to the host (`@gitedit/platform-node`); this module holds the logic:
 * {@link classifyGitDirEvents} (pure) and {@link RepoChangeTracker} (debounce, own-operation buffering, fingerprint
 * comparison).
 */

export type { GitDirEvent };

/** Per-kind fingerprint parts; the snapshot's opaque fingerprint is a hash of all parts. */
export type FingerprintParts = Readonly<Record<RepoChangeKind, string>>;

export const FINGERPRINT_KINDS: readonly RepoChangeKind[] = ['head', 'index', 'refs', 'config', 'operation', 'fetch', 'locks', 'worktree'];

export function fingerprintString(parts: FingerprintParts): string {
  return FINGERPRINT_KINDS.map((k) => `${k}:${fnv1a(parts[k])}`).join('|');
}

export function changedKinds(a: FingerprintParts | null, b: FingerprintParts): RepoChangeKind[] {
  if (!a) return [...FINGERPRINT_KINDS];
  return FINGERPRINT_KINDS.filter((k) => a[k] !== b[k]);
}

const OPERATION_FILES = new Set([
  'MERGE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'AUTO_MERGE',
  'BISECT_LOG',
  'BISECT_START',
]);
const OPERATION_DIRS = ['rebase-merge', 'rebase-apply', 'sequencer'];

/**
 * Classifies one git-dir path (relative to the git dir or common dir, `/`-separated) into the change kind it can
 * affect, or `null` for paths that never matter (`objects/`, `logs/`, hooks, temp files).
 */
export function classifyGitDirPath(rel: string): RepoChangeKind | null {
  const p = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (p.endsWith('.lock')) return 'locks';
  const top = p.split('/')[0]!;
  if (p === 'HEAD' || p === 'ORIG_HEAD') return 'head';
  if (p === 'index' || p === 'sharedindex' || top.startsWith('sharedindex.')) return 'index';
  if (top === 'refs' || p === 'packed-refs' || top === 'reftable') return 'refs';
  if (p === 'config' || p === 'config.worktree') return 'config';
  if (p === 'FETCH_HEAD') return 'fetch';
  if (OPERATION_FILES.has(p) || OPERATION_DIRS.includes(top)) return 'operation';
  if (p === 'info/sparse-checkout' || top === 'worktrees' || p === 'shallow') return 'worktree';
  return null;
}

export interface GitDirEventSummary {
  /** Kinds that may have changed (a fingerprint check decides). */
  readonly kinds: readonly RepoChangeKind[];
  /** A `*.lock` file disappeared: a "retry now" signal for waiting writes. */
  readonly lockReleased: boolean;
  /** At least one event needs a fingerprint check. */
  readonly relevant: boolean;
}

/**
 * Pure classification of a watcher batch (IMPLEMENTATION 3.7): newly created `*.lock` files are ignored (another tool
 * started writing; its result arrives as later events), a disappearing lock is a retry signal and a `locks` change,
 * `objects/` and `logs/` are ignored.
 */
export function classifyGitDirEvents(events: readonly GitDirEvent[]): GitDirEventSummary {
  const kinds = new Set<RepoChangeKind>();
  let lockReleased = false;
  for (const e of events) {
    const k = classifyGitDirPath(e.path);
    if (!k) continue;
    if (k === 'locks') {
      if (e.type === 'delete') {
        lockReleased = true;
        kinds.add('locks');
      }
      continue;
    }
    kinds.add(k);
  }
  return { kinds: [...kinds], lockReleased, relevant: kinds.size > 0 };
}

/**
 * Maps a watcher path to a git-dir-relative path, or `null` when it is outside the git dirs. Accepts absolute host
 * paths (inside `gitDir` or `commonDir`) and worktree-relative paths starting with `.git/` (the PAL watcher's form).
 */
export function toGitDirPath(location: Pick<RepoLocation, 'gitDir' | 'commonDir'>, path: string, caseInsensitive = false): string | null {
  const norm = path.replace(/\\/g, '/');
  if (norm.startsWith('.git/')) return norm.slice(5);
  const k = hostKey(norm, caseInsensitive);
  for (const dir of [location.gitDir, location.commonDir]) {
    const d = hostKey(dir, caseInsensitive);
    if (k.startsWith(`${d}/`)) return norm.slice(d.length + 1);
  }
  return null;
}

export interface TrackerTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

const defaultTimers: TrackerTimers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface RepoChangeTrackerOptions {
  /** Cheap, file-system-only fingerprint of HEAD, index, refs and state files. */
  readonly fingerprint: () => Promise<FingerprintParts>;
  /** Builds the change to emit (computes the snapshot) once the fingerprint differs. */
  readonly makeChange: (kinds: readonly RepoChangeKind[], parts: FingerprintParts, ownOperation: boolean) => Promise<RepoChange>;
  readonly onChange: (e: RepoChange) => void;
  readonly onLockReleased?: () => void;
  readonly onError?: (e: unknown) => void;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly timers?: TrackerTimers;
}

/**
 * Turns git-dir events into {@link RepoChange}s: debounce 200 ms trailing with 1 s maximum wait, compare the
 * fingerprint, emit only when it changed; while GitEdit's own operations run, events are buffered and one refresh
 * (flagged `ownOperation`) runs when the last one finishes.
 */
export class RepoChangeTracker implements Disposable {
  readonly #o: RepoChangeTrackerOptions;
  readonly #timers: TrackerTimers;
  #last: FingerprintParts | null = null;
  #timer: unknown = null;
  #firstAt = 0;
  #own = 0;
  #running: Promise<RepoChange | null> | null = null;
  #again = false;
  #disposed = false;

  constructor(o: RepoChangeTrackerOptions) {
    this.#o = o;
    this.#timers = o.timers ?? defaultTimers;
  }

  /** Sets the baseline (e.g. from the first snapshot) without emitting. */
  setBaseline(parts: FingerprintParts): void {
    this.#last = parts;
  }

  /** The state last reported (or the first one seen); a change still being built is not part of it. */
  get baseline(): FingerprintParts | null {
    return this.#last;
  }

  get ownOperationRunning(): boolean {
    return this.#own > 0;
  }

  /** Feeds a watcher batch. */
  ingest(events: readonly GitDirEvent[]): void {
    if (this.#disposed) return;
    const s = classifyGitDirEvents(events);
    if (s.lockReleased) this.#o.onLockReleased?.();
    if (!s.relevant) return;
    // While own operations run, events are dropped: one check runs when the last one ends.
    if (this.#own > 0) return;
    this.#schedule();
  }

  /** Marks the start of one of GitEdit's own operations; call the returned function when it ends. */
  beginOwnOperation(): () => void {
    this.#own++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#own--;
      if (this.#own === 0 && !this.#disposed) {
        void this.check(true).catch((e) => this.#o.onError?.(e));
      }
    };
  }

  /** Computes the fingerprint now and emits a change if it differs. Concurrent calls coalesce. */
  check(ownOperation = false): Promise<RepoChange | null> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    const run = async (): Promise<RepoChange | null> => {
      let result: RepoChange | null = null;
      do {
        this.#again = false;
        const parts = await this.#o.fingerprint();
        const kinds = changedKinds(this.#last, parts);
        if (this.#last === null) {
          this.#last = parts;
          continue;
        }
        if (kinds.length === 0) continue;
        // The baseline moves only once the change is reported: a CliRepo that takes over while it is being built
        // (`continueChangesFrom`) reports it again, and one that failed to build is found by the next check.
        const change = await this.#o.makeChange(kinds, parts, ownOperation);
        if (this.#disposed) break;
        this.#last = parts;
        this.#o.onChange(change);
        result = change;
      } while (this.#again && !this.#disposed);
      return result;
    };
    this.#running = run().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  #schedule(): void {
    const now = this.#timers.now();
    if (this.#timer === null) this.#firstAt = now;
    else this.#timers.clearTimeout(this.#timer);
    const debounce = this.#o.debounceMs ?? 200;
    const maxWait = this.#o.maxWaitMs ?? 1000;
    const due = Math.min(now + debounce, this.#firstAt + maxWait);
    this.#timer = this.#timers.setTimeout(
      () => {
        this.#timer = null;
        if (this.#own > 0) return;
        void this.check(false).catch((e) => this.#o.onError?.(e));
      },
      Math.max(0, due - now),
    );
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) this.#timers.clearTimeout(this.#timer);
    this.#timer = null;
  }
}
