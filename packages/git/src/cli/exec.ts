import { GitEditError, isGitEditError, throwIfAborted, type ErrorCode, type ProcessHandle, type ProcessRunner } from '@gitedit/platform';
import { gitFailure } from './errors';
import { sleep, utf8 } from './util';

/** Environment every git call gets (stable output; never prompts). */
export const GIT_STABLE_ENV: Readonly<Record<string, string>> = Object.freeze({
  LANGUAGE: 'C',
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
});

/**
 * Variables removed from every git call's environment: they would make git operate on another repository, index or
 * object store than the one GitEdit opened (a host started from a git hook or a shell with `GIT_DIR` exported), or
 * add trace output to the stderr GitEdit parses. `undefined` deletes the variable (ProcessRunner contract).
 */
export const GIT_SCRUBBED_ENV: Readonly<Record<string, undefined>> = Object.freeze(
  Object.fromEntries(
    [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_COMMON_DIR',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_NAMESPACE',
      'GIT_PREFIX',
      'GIT_IMPLICIT_WORK_TREE',
      'GIT_QUARANTINE_PATH',
      'GIT_INTERNAL_SUPER_PREFIX',
      'GIT_SHALLOW_FILE',
      'GIT_GRAFT_FILE',
      'GIT_REPLACE_REF_BASE',
      'GIT_NO_REPLACE_OBJECTS',
      'GIT_TRACE',
      'GIT_TRACE2',
      'GIT_TRACE2_EVENT',
      'GIT_TRACE2_PERF',
      'GIT_TRACE_PACKET',
      'GIT_TRACE_PERFORMANCE',
      'GIT_TRACE_SETUP',
      'GIT_TRACE_CURL',
      'GIT_EXTERNAL_DIFF',
    ].map((k) => [k, undefined]),
  ),
);

/**
 * Config overrides prepended to every git call (`-c k=v`). The last three keep repository config from running programs
 * or remote helpers behind the user's back: `core.fsmonitor` names a program that every `git status` runs, so a folder
 * someone else prepared could run code just by being opened; `ext::` and `fd::` remotes run commands or use inherited
 * file descriptors. git already defaults `ext` to never; the override keeps it so under a permissive user config.
 * Hooks, `core.sshCommand` and filters remain honoured (IMPLEMENTATION 3.11, Q-20 workspace trust).
 *
 * `core.longpaths`: Git for Windows opens no file beyond MAX_PATH (260 characters) unless it is on, which is not its
 * default, while GitEdit writes files through Node, which has no such limit; without it, pages in deep folders would be
 * on disk but missing from status, the page tree, Changes and Commit all (NFR-10). The setting only lifts that limit,
 * and git elsewhere ignores the key.
 */
export const GIT_STABLE_CONFIG: readonly string[] = [
  '-c',
  'color.ui=never',
  '-c',
  'core.quotePath=false',
  '-c',
  'log.showSignature=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'protocol.fd.allow=never',
  '-c',
  'core.longpaths=true',
];

/** Backoff for "Unable to create '…lock'" (FR-GIT-12, IMPLEMENTATION 3.7). */
export const LOCK_RETRY_DELAYS_MS: readonly number[] = Object.freeze([100, 250, 500, 1000, 2000]);

/** How often a failure {@link GitExecOptions.briefLock} recognizes runs again while no lock file is seen. */
export const UNSEEN_LOCK_RETRIES = 2;

export interface GitExecOptions {
  readonly cwd: string;
  readonly stdin?: Uint8Array | string;
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Exit codes that count as success (default `[0]`). */
  readonly okExit?: readonly number[];
  /** Streaming stderr (forces a streaming child): called with each chunk as it arrives. */
  readonly onStderr?: (text: string) => void;
  /** Retry lock failures with backoff (default `true`). */
  readonly retryLocks?: boolean;
  /**
   * Recognizes a held lock that git reports without its usual "Unable to create '…lock': File exists", e.g. `stash
   * apply` printing only "could not write index" or `merge` "Unable to write index." (git 2.49 on Windows). Consulted
   * only for failures {@link isLockHeld} does not match; such messages can also mean a full disk or missing
   * permissions, so the predicate should check that the lock file actually exists.
   */
  readonly lockHeld?: (r: GitExecResult) => boolean | Promise<boolean>;
  /**
   * Recognizes a failure that a lock held for a moment causes, after which git has changed nothing, for failures that
   * neither {@link isLockHeld} nor {@link lockHeld} match: git takes the lock once, when it starts, and another tool's
   * `git status` holds `index.lock` for a few milliseconds, so it is usually released before `lockHeld` looks. Such a
   * failure runs again with the lock backoff, at most {@link UNSEEN_LOCK_RETRIES} times; when it stays, it is returned
   * (the caller reports git's own message, never `LOCKED`). Only for messages printed before git changes anything.
   */
  readonly briefLock?: (r: GitExecResult) => boolean | Promise<boolean>;
  /**
   * Tells whether git changed nothing before it failed on a lock, for a command that changes something before it takes
   * a lock (`stash push` stores its entry, then resets the working tree). Consulted before any lock failure runs again
   * or ends as `LOCKED`; `false` returns the failure as is, for the caller to finish what git left (FR-GIT-12).
   */
  readonly unchanged?: (r: GitExecResult) => boolean | Promise<boolean>;
  /** Called before a lock retry runs the command again (streaming consumers reset their per-attempt state). */
  readonly onRetry?: () => void;
  /** Override the classified error code for a failure (e.g. hook failures found in trace2 output). */
  readonly classify?: (r: GitExecResult) => ErrorCode | undefined;
}

export interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface GitExecutorOptions {
  readonly runner: ProcessRunner;
  readonly gitPath: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly trace?: (e: { args: readonly string[]; durationMs: number; exitCode: number }) => void;
  readonly lockRetryDelaysMs?: readonly number[];
  /** Resolves when a watched lock file disappears (early retry). */
  readonly lockReleased?: () => Promise<void>;
  /**
   * How many times a watched lock file disappeared so far: a release seen while git still ran (after it found the lock,
   * before {@link lockReleased} was asked) retries at once, once per call, instead of waiting out the backoff (FR-GIT-12).
   */
  readonly lockReleases?: () => number;
}

/**
 * Runs git with the stable flags and environment (IMPLEMENTATION 3.7 "Stable output", "Credentials"), retries lock
 * failures, maps failures to typed errors and kills the child on cancel.
 */
export class GitExecutor {
  readonly gitPath: string;
  readonly #o: GitExecutorOptions;

  constructor(o: GitExecutorOptions) {
    this.#o = o;
    this.gitPath = o.gitPath;
  }

  get runner(): ProcessRunner {
    return this.#o.runner;
  }

  env(extra?: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
    return { ...GIT_SCRUBBED_ENV, ...this.#o.env, ...GIT_STABLE_ENV, ...extra };
  }

  fullArgs(args: readonly string[]): string[] {
    return [...GIT_STABLE_CONFIG, ...args];
  }

  /** Runs git; throws a typed error unless the exit code is in `okExit`. Lock failures are retried by {@link raw}. */
  async run(args: readonly string[], o: GitExecOptions): Promise<GitExecResult> {
    const r = await this.raw(args, o);
    if ((o.okExit ?? [0]).includes(r.exitCode)) return r;
    const code = o.classify?.(r);
    throw gitFailure(args, r.exitCode, r.stderr, { ...(code ? { code } : {}), stdout: utf8(r.stdout).slice(0, 4096) });
  }

  /**
   * Runs git and returns the result whatever the exit code, except that a lock held by another process ("Unable to
   * create '…lock': File exists", or a failure `o.lockHeld` recognizes) is retried with backoff (FR-GIT-12) and then
   * rejects `LOCKED` (retryable, with `details.attempts`). This covers every call, including write commands whose exit
   * code the caller inspects itself (commit, merge, stash apply, mv, pull, push). A failure `o.briefLock` or
   * {@link isLockReleasing} recognizes (a lock released before it could be seen) runs again a few times, then is
   * returned. A failure after which `o.unchanged` says git changed something is returned without either. Spawn
   * failures and cancellation reject.
   */
  async raw(args: readonly string[], o: GitExecOptions): Promise<GitExecResult> {
    const delays = this.#o.lockRetryDelaysMs ?? LOCK_RETRY_DELAYS_MS;
    let unseen = 0;
    // A release seen while git ran retries at once, but only once per call: the count also moves for other locks (git's
    // own index.lock on rollback, a fetch's ref locks), which must not use up the backoff.
    let earlyRetried = false;
    for (let attempt = 0; ; attempt++) {
      const releasesBefore = this.#o.lockReleases?.();
      const r = await this.#once(args, o);
      if (r.exitCode === 0 || o.retryLocks === false) return r;
      if (!isLockHeld(r.stderr) && !(await o.lockHeld?.(r))) {
        if (unseen >= UNSEEN_LOCK_RETRIES || attempt >= delays.length || !(isLockReleasing(r.stderr) || (await o.briefLock?.(r)))) return r;
        unseen++;
      }
      if (o.unchanged && !(await o.unchanged(r))) return r;
      if (attempt < delays.length) {
        const releasedMeanwhile = !earlyRetried && releasesBefore !== undefined && this.#o.lockReleases?.() !== releasesBefore;
        if (releasedMeanwhile) earlyRetried = true;
        else await sleep(delays[attempt]!, o.signal, this.#o.lockReleased?.());
        o.onRetry?.();
        continue;
      }
      const err = gitFailure(args, r.exitCode, r.stderr, { code: 'LOCKED' });
      throw new GitEditError('LOCKED', err.message, { retryable: true, details: { ...err.details, attempts: attempt + 1 } });
    }
  }

  /** Runs git once and returns the result whatever the exit code. Spawn failures and cancellation reject. */
  async #once(args: readonly string[], o: GitExecOptions): Promise<GitExecResult> {
    throwIfAborted(o.signal);
    const full = this.fullArgs(args);
    const env = this.env(o.env);
    const started = Date.now();
    let r: GitExecResult;
    try {
      if (o.onStderr) r = await this.#streaming(full, { ...o, env });
      else {
        const res = await this.#o.runner.run(this.gitPath, full, {
          cwd: o.cwd,
          env,
          ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
        });
        r = { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, durationMs: res.durationMs };
      }
    } catch (err) {
      throw mapSpawnError(err, o.signal, this.gitPath);
    }
    this.#o.trace?.({ args, durationMs: Date.now() - started, exitCode: r.exitCode });
    return r;
  }

  /** Starts a long-lived git child (cat-file batch). */
  spawn(args: readonly string[], o: { cwd: string; env?: Readonly<Record<string, string | undefined>>; signal?: AbortSignal }): ProcessHandle {
    return this.#o.runner.spawn(this.gitPath, this.fullArgs(args), { cwd: o.cwd, env: this.env(o.env), ...(o.signal ? { signal: o.signal } : {}) });
  }

  async #streaming(full: string[], o: GitExecOptions & { env: Record<string, string | undefined> }): Promise<GitExecResult> {
    const started = Date.now();
    const h = this.#o.runner.spawn(this.gitPath, full, { cwd: o.cwd, env: o.env, ...(o.signal ? { signal: o.signal } : {}) });
    const out: Uint8Array[] = [];
    let err = '';
    h.onStdout((c) => out.push(c));
    h.onStderr((t) => {
      err += t;
      try {
        o.onStderr?.(t);
      } catch {
        // listener errors never break the git call
      }
    });
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      if (!o.signal) return;
      onAbort = () => {
        h.kill();
        reject(new GitEditError('CANCELLED', 'The operation was cancelled.'));
      };
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      if (o.stdin !== undefined) h.write(o.stdin);
      h.endInput();
      const exit = await Promise.race([h.exited, aborted]);
      return { exitCode: exit.exitCode, stdout: concat(out), stderr: err, durationMs: Date.now() - started };
    } finally {
      if (onAbort) o.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * `true` when git failed because another process holds a lock file. Only "File exists" (EEXIST) means the lock is
 * held; other reasons ("Invalid argument" for ref names the file system cannot store) are not locks and are not
 * retried, and "Permission denied" runs again only a few times ({@link isLockReleasing}).
 */
export function isLockHeld(stderr: string): boolean {
  return /Unable to create '[^']*\.lock': File exists|Another git process seems to be running/i.test(stderr);
}

/**
 * `true` when git could not create a lock file because it was denied access to it. On Windows that is what git sees
 * while another process's lock file is still being deleted (a handle held open by a virus scanner or indexer keeps
 * it "delete pending", and creating a file at that path fails with access denied), so {@link GitExecutor.raw} runs
 * the command again a few times like a {@link GitExecOptions.briefLock} failure (FR-GIT-12). A real permission problem
 * stays and is then returned with git's own message, never as `LOCKED`.
 */
export function isLockReleasing(stderr: string): boolean {
  return /Unable to create '[^']*\.lock': Permission denied/i.test(stderr);
}

function mapSpawnError(err: unknown, signal: AbortSignal | undefined, gitPath: string): GitEditError {
  if (signal?.aborted || isGitEditError(err, 'CANCELLED')) return new GitEditError('CANCELLED', 'The operation was cancelled.', { cause: err });
  if (isGitEditError(err, 'NOT_FOUND', 'GIT_NOT_FOUND') || (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT')) {
    return new GitEditError('GIT_NOT_FOUND', 'git was not found on this computer.', { cause: err, details: { path: gitPath } });
  }
  if (isGitEditError(err)) return err as GitEditError;
  return new GitEditError('GIT_FAILED', 'git could not be started.', { cause: err, details: { path: gitPath } });
}

export function concat(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
