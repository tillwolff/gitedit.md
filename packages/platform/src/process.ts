/**
 * Process runner port. The git CLI driver (`@gitedit/git`) is plain TypeScript on top of this; only
 * `@gitedit/platform-node` implements it (desktop host). Web shells do not provide one.
 *
 * Rules for implementations:
 * - Never use a shell. `args` are passed verbatim (no quoting, no globbing).
 * - `env` is merged over a sanitized copy of the host environment; `LANGUAGE=C` etc. are the caller's job.
 * - Aborting `signal` kills the whole process tree (Windows: `taskkill /T /F`), then rejects with `CANCELLED`.
 * - Non-zero exit codes do NOT reject: the result carries `exitCode`. Spawn failures reject (`GIT_NOT_FOUND`
 *   is mapped by the git driver from `NOT_FOUND`).
 * - stdout is binary-safe (`Uint8Array`); stderr is decoded as UTF-8 (lossy is fine for messages).
 */

export interface SpawnOptions {
  /** Absolute working directory (host path, not a RelPath). */
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Written to stdin, then stdin is closed. */
  stdin?: Uint8Array | string;
  signal?: AbortSignal;
  /** Kill after this many ms with `TIMEOUT`. */
  timeoutMs?: number;
  /** Cap on buffered stdout; exceeding it rejects with `IO_ERROR`. Default 256 MiB. */
  maxBuffer?: number;
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly signal: string | null;
  readonly stdout: Uint8Array;
  readonly stderr: string;
  readonly durationMs: number;
}

/** A long-lived child with streaming I/O (e.g. `git cat-file --batch-command --buffer`). */
export interface ProcessHandle {
  readonly pid: number | undefined;
  write(data: Uint8Array | string): void;
  endInput(): void;
  onStdout(cb: (chunk: Uint8Array) => void): void;
  onStderr(cb: (text: string) => void): void;
  readonly exited: Promise<{ exitCode: number; signal: string | null }>;
  kill(): void;
}

export interface ProcessRunner {
  /** Runs to completion and buffers the output. */
  run(command: string, args: readonly string[], options: SpawnOptions): Promise<ProcessResult>;
  /** Starts a streaming child. The caller must `kill()` or `endInput()` it. */
  spawn(command: string, args: readonly string[], options: Omit<SpawnOptions, 'stdin' | 'maxBuffer'>): ProcessHandle;
  /** Resolves an executable on PATH (login-shell PATH on macOS/Linux, see IMPLEMENTATION 3.7). `null` if missing. */
  which(command: string): Promise<string | null>;
}
