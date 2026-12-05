/**
 * Typed errors shared by every package (IMPLEMENTATION 2.5 "Tasks and errors").
 *
 * Rules:
 * - Every error that crosses a package boundary is a {@link GitEditError} with a stable {@link ErrorCode}.
 * - `retryable` says whether repeating the same call can succeed without user action (locks, network).
 * - `details` carries JSON-serializable context (paths, git exit codes, stderr excerpt). Never tokens or secrets.
 * - Errors survive RPC hops: `@gitedit/rpc` serializes with {@link serializeError} and revives with
 *   {@link deserializeError}, so `instanceof GitEditError` and `code` still work on the other side.
 * - The UI maps each code to a guided action (see `@gitedit/app` `describeError`).
 */

/** Stable error codes. Add new codes at the end of a group; never rename (they are persisted in logs and tests). */
export type ErrorCode =
  // generic
  | 'NOT_IMPLEMENTED'
  | 'UNSUPPORTED'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'INTERNAL'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'PERMISSION_DENIED'
  | 'READ_ONLY'
  /** An expectation did not hold: `ifMtime`, an expected content hash, or a stale plan. */
  | 'CONFLICT'
  | 'IO_ERROR'
  | 'PARSE_ERROR'
  | 'CONFIG_INVALID'
  // paths and files
  | 'INVALID_PATH'
  | 'OUTSIDE_WORKSPACE'
  | 'PATH_TOO_LONG'
  | 'CASE_CLASH'
  | 'ENCODING_UNSUPPORTED'
  | 'ENCODING_LOSSY'
  // repository and git
  | 'NO_REPOSITORY'
  | 'NOT_A_REPOSITORY'
  | 'GIT_NOT_FOUND'
  | 'GIT_TOO_OLD'
  | 'GIT_FAILED'
  | 'LOCKED'
  | 'OPERATION_IN_PROGRESS'
  | 'DUBIOUS_OWNERSHIP'
  | 'AUTH_REQUIRED'
  | 'AUTH_FAILED'
  | 'SIGNING_FAILED'
  | 'HOOK_FAILED'
  | 'NOTHING_TO_COMMIT'
  | 'DIRTY_WORKTREE'
  | 'MERGE_CONFLICT'
  | 'NON_FAST_FORWARD'
  | 'NO_UPSTREAM'
  | 'BRANCH_EXISTS'
  | 'INVALID_REF'
  | 'PROTECTED_BRANCH'
  | 'REMOTE_REJECTED'
  | 'LFS_MISSING'
  | 'NETWORK'
  // AI providers (FR-AI-33)
  /** The AI provider is busy or limits the rate, also after retrying. */
  | 'RATE_LIMITED'
  /** The request is too long for the model (the conversation and its context). */
  | 'TOO_LARGE'
  /** The branch is checked out in another worktree of the repository (`details.worktreePath`, `details.branch`). */
  | 'BRANCH_IN_WORKTREE'
  // workspace
  | 'STALE_PLAN'
  // transport
  | 'RPC_CLOSED'
  | 'RPC_TIMEOUT';

/** Codes whose failures are retryable by default (the thrower may override). */
const RETRYABLE_BY_DEFAULT: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['LOCKED', 'NETWORK', 'TIMEOUT', 'RPC_TIMEOUT', 'IO_ERROR', 'RATE_LIMITED']);

/** JSON-serializable detail bag. Keep values small; never put secrets here. */
export type ErrorDetails = Readonly<Record<string, unknown>>;

export interface GitEditErrorOptions {
  retryable?: boolean;
  details?: ErrorDetails;
  cause?: unknown;
}

/** The one error class used across GitEdit.md. */
export class GitEditError extends Error {
  override readonly name = 'GitEditError';
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details: ErrorDetails | undefined;

  constructor(code: ErrorCode, message: string, options: GitEditErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable ?? RETRYABLE_BY_DEFAULT.has(code);
    this.details = options.details;
  }

  /** `true` when `err` is a GitEditError, optionally with one of the given codes. Works across realms and RPC. */
  static is(err: unknown, ...codes: ErrorCode[]): err is GitEditError {
    return isGitEditError(err, ...codes);
  }
}

/** Structural check (works for errors revived by RPC or created in another realm). */
export function isGitEditError(err: unknown, ...codes: ErrorCode[]): err is GitEditError {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown; code?: unknown };
  if (e.name !== 'GitEditError' || typeof e.code !== 'string') return false;
  return codes.length === 0 || codes.includes(e.code as ErrorCode);
}

/** Wire form of an error. Produced by {@link serializeError}, consumed by {@link deserializeError}. */
export interface SerializedError {
  readonly __gitEditError: 1;
  readonly name: string;
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: ErrorDetails;
  readonly stack?: string;
  readonly cause?: SerializedError;
}

export function isSerializedError(value: unknown): value is SerializedError {
  return typeof value === 'object' && value !== null && (value as { __gitEditError?: unknown }).__gitEditError === 1;
}

/**
 * Converts any thrown value to a {@link SerializedError}. Non-GitEdit errors become `INTERNAL` unless they are
 * an `AbortError` (becomes `CANCELLED`). `details` are passed through `structuredClone`-safe JSON.
 */
export function serializeError(err: unknown, depth = 0): SerializedError {
  const e = toGitEditError(err);
  const out: {
    -readonly [K in keyof SerializedError]: SerializedError[K];
  } = {
    __gitEditError: 1,
    name: 'GitEditError',
    code: e.code,
    message: e.message,
    retryable: e.retryable,
  };
  if (e.details !== undefined) out.details = safeJson(e.details) as ErrorDetails;
  if (e.stack !== undefined) out.stack = e.stack;
  if (e.cause !== undefined && depth < 3) out.cause = serializeError(e.cause, depth + 1);
  return out;
}

/** Revives a {@link SerializedError} into a {@link GitEditError} (stack is preserved for debugging). */
export function deserializeError(s: SerializedError): GitEditError {
  const opts: GitEditErrorOptions = { retryable: s.retryable };
  if (s.details !== undefined) opts.details = s.details;
  if (s.cause !== undefined) opts.cause = deserializeError(s.cause);
  const err = new GitEditError(s.code, s.message, opts);
  if (s.stack !== undefined) err.stack = s.stack;
  return err;
}

/** Normalizes anything thrown into a {@link GitEditError} without losing the original as `cause`. */
export function toGitEditError(err: unknown): GitEditError {
  if (err instanceof GitEditError) return err;
  if (isGitEditError(err)) {
    const e = err as GitEditError;
    const opts: GitEditErrorOptions = { retryable: e.retryable };
    if (e.details !== undefined) opts.details = e.details;
    return new GitEditError(e.code, e.message, opts);
  }
  if (isAbortError(err)) return new GitEditError('CANCELLED', 'The operation was cancelled.', { cause: err });
  if (err instanceof Error) return new GitEditError('INTERNAL', err.message || err.name, { cause: err });
  return new GitEditError('INTERNAL', typeof err === 'string' ? err : 'Unknown error', { details: { value: String(err) } });
}

/** `true` for DOM/Node `AbortError`s and GitEdit `CANCELLED` errors. */
export function isAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === 'AbortError' || (e.name === 'GitEditError' && e.code === 'CANCELLED');
}

/** Throws the standard stub error. Every unimplemented public function body calls this. */
export function notImplemented(what: string): never {
  throw new GitEditError('NOT_IMPLEMENTED', `${what} is not implemented yet.`, { details: { what } });
}

/** Exhaustiveness helper for discriminated unions. */
export function assertNever(value: never, message = 'Unexpected value'): never {
  throw new GitEditError('INTERNAL', `${message}: ${JSON.stringify(value)}`);
}

/** Throws `CANCELLED` if the signal is aborted. Call at every await boundary of long operations. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new GitEditError('CANCELLED', 'The operation was cancelled.', { cause: signal.reason });
}

function safeJson(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return { unserializable: true };
  }
}
