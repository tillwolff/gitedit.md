import { GitEditError, isAbortError, toGitEditError } from './errors';
import { ValueStore, type Observable } from './events';

/**
 * Long-running operations (IMPLEMENTATION 2.5): clone, fetch, pull, push, commit (hooks), merge, tree builds,
 * index builds. They return a {@link Task}: `{ result, progress, cancel }` and honour an `AbortSignal`.
 *
 * Semantics:
 * - `result` resolves with the value or rejects with a {@link GitEditError}. Cancelling rejects with `CANCELLED`.
 * - `progress` is an observable of the latest {@link TaskProgress}; it never goes backwards within one phase.
 * - `cancel()` is idempotent and safe after completion. Cancellation is cooperative: the executor must watch
 *   `ctx.signal` (and kill child processes; the git driver kills the whole process tree).
 * - `state` moves `running -> succeeded | failed | cancelled` exactly once.
 */

export interface TaskProgress {
  /** Machine-readable phase, e.g. `'counting'`, `'receiving'`, `'resolving'`, `'checkout'`, `'hook:pre-commit'`. */
  readonly phase?: string;
  /** Human-readable, already localized line, e.g. "Receiving objects 42%". */
  readonly message?: string;
  /** Units done / total within the phase (objects, files, bytes). */
  readonly completed?: number;
  readonly total?: number;
  /** 0..1 across the whole task when known. */
  readonly fraction?: number;
  /** Streaming output lines (hooks, git stderr). Only the most recent ~200 lines are kept. */
  readonly log?: readonly string[];
}

export type TaskState = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface Task<T> {
  readonly id: string;
  /** Short title for the task list, e.g. "Cloning acme/platform". */
  readonly title: string;
  readonly result: Promise<T>;
  readonly progress: Observable<TaskProgress>;
  readonly state: Observable<TaskState>;
  /** Aborted when `cancel()` is called. */
  readonly signal: AbortSignal;
  /** Whether cancel has an effect (some phases, e.g. writing refs, are not interruptible). */
  readonly cancellable: boolean;
  cancel(reason?: string): void;
}

export interface TaskContext {
  readonly signal: AbortSignal;
  report(progress: TaskProgress): void;
  /** Appends one output line to `progress.log` (keeps the last 200). */
  log(line: string): void;
}

export interface RunTaskOptions {
  id?: string;
  cancellable?: boolean;
  /** An outer signal (e.g. from an RPC caller). Aborting it cancels the task. */
  signal?: AbortSignal;
}

let taskCounter = 0;

/** Runs `executor` as a {@link Task}. The executor's rejection is normalized to a {@link GitEditError}. */
export function runTask<T>(title: string, executor: (ctx: TaskContext) => Promise<T>, options: RunTaskOptions = {}): Task<T> {
  const controller = new AbortController();
  const progress = new ValueStore<TaskProgress>({});
  const state = new ValueStore<TaskState>('running');
  const id = options.id ?? `task-${++taskCounter}`;
  const cancellable = options.cancellable ?? true;

  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason);
    else options.signal.addEventListener('abort', () => controller.abort(options.signal?.reason), { once: true });
  }

  const ctx: TaskContext = {
    signal: controller.signal,
    report: (p) => progress.set({ ...p, log: p.log ?? progress.get().log }),
    log: (line) => {
      const prev = progress.get();
      const log = [...(prev.log ?? []), line].slice(-200);
      progress.set({ ...prev, log });
    },
  };

  const result = (async () => {
    try {
      if (controller.signal.aborted) throw new GitEditError('CANCELLED', `${title} was cancelled.`);
      const value = await executor(ctx);
      state.set('succeeded');
      return value;
    } catch (err) {
      const e = controller.signal.aborted || isAbortError(err) ? new GitEditError('CANCELLED', `${title} was cancelled.`, { cause: err }) : toGitEditError(err);
      state.set(e.code === 'CANCELLED' ? 'cancelled' : 'failed');
      throw e;
    }
  })();
  // Avoid unhandled-rejection noise for fire-and-forget tasks; callers still observe `result`.
  result.catch(() => {});

  return {
    id,
    title,
    result,
    progress,
    state,
    signal: controller.signal,
    cancellable,
    cancel(reason) {
      if (!cancellable || state.get() !== 'running') return;
      controller.abort(reason ?? 'cancelled');
    },
  };
}

/** A task that is already finished (useful in mocks and for trivial operations). */
export function completedTask<T>(title: string, value: T): Task<T> {
  return runTask(title, async () => value, { cancellable: false });
}
