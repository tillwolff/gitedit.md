import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { GitEditError, type ProcessHandle, type ProcessResult, type ProcessRunner, type SpawnOptions } from '@gitedit/platform';
import { isWindows } from './paths';

/**
 * Process runner for the desktop host (IMPLEMENTATION 3.7; FR-GIT-11..13). Rules:
 *
 * - No shell, ever: `args` go to the program verbatim. On Windows only `.exe`/`.com` programs can run this way
 *   (`.cmd`/`.bat` need a shell and are refused by Node).
 * - Environment: a sanitized copy of the host environment (no `NODE_OPTIONS`, `ELECTRON_*`, Node IPC variables) with
 *   `env` merged over it (`undefined` deletes; keys are case-insensitive on Windows). Locale variables such as
 *   `LANGUAGE=C` are the caller's job (the git driver sets them).
 * - Output: stdout is binary (`Uint8Array`), stderr UTF-8 text (kept up to 1 MiB). `run` rejects with `IO_ERROR`
 *   when stdout exceeds `maxBuffer` (default 256 MiB). Line callbacks split on `\n`, `\r\n` and `\r` (progress).
 * - Non-zero exit codes resolve (the result carries `exitCode` and `signal`). Spawn failures reject: `NOT_FOUND`
 *   (program missing), `INVALID_ARGUMENT` (working folder missing), `PERMISSION_DENIED`.
 * - Cancellation: aborting the signal or hitting `timeoutMs` kills the whole process tree (Windows
 *   `taskkill /T /F`; POSIX: the child leads its own process group, which gets `SIGTERM` and after a grace period
 *   `SIGKILL`), waits for the child to exit (so git can drop its `index.lock`), then rejects `CANCELLED` / `TIMEOUT`.
 * - `which` searches PATH (plus the login-shell PATH on macOS/Linux with `loginShellPath`, because GUI apps do not
 *   inherit it); spawned processes get the same merged PATH, which also keeps hooks such as husky working.
 */

export interface NodeProcessRunnerOptions {
  /** macOS/Linux: read the PATH of the user's login shell once and merge it in front of the inherited one. */
  readonly loginShellPath?: boolean;
  /** POSIX grace period between `SIGTERM` and `SIGKILL` of the process group. Default 2,000 ms. */
  readonly killGraceMs?: number;
  /** Cap on stderr text kept per `run`. Default 1 MiB. */
  readonly maxStderr?: number;
}

export interface NodeRunOptions extends SpawnOptions {
  /** Streams stdout while it is also buffered. */
  onStdout?(chunk: Uint8Array): void;
  onStderr?(text: string): void;
  /** Streams stdout/stderr as lines (UTF-8, without the terminator). */
  onStdoutLine?(line: string): void;
  onStderrLine?(line: string): void;
}

export interface NodeProcessHandle extends ProcessHandle {
  onStdoutLine(cb: (line: string) => void): void;
  onStderrLine(cb: (line: string) => void): void;
  /** Spawn failures (program missing, bad working folder); `exited` then resolves with exit code -1. */
  onError(cb: (err: GitEditError) => void): void;
  /** Kills the process tree and resolves once the child has exited. */
  killTree(): Promise<void>;
}

export interface NodeProcessRunner extends ProcessRunner {
  run(command: string, args: readonly string[], options: NodeRunOptions): Promise<ProcessResult>;
  spawn(command: string, args: readonly string[], options: Omit<SpawnOptions, 'stdin' | 'maxBuffer'>): NodeProcessHandle;
  /** The PATH given to children and used by `which` (after the login-shell lookup, if enabled). */
  searchPath(): Promise<string>;
}

const DEFAULT_MAX_BUFFER = 256 * 1024 * 1024;
const DEFAULT_MAX_STDERR = 1024 * 1024;
/** After `exit`, wait this long for the pipes to close (a grandchild may hold them) before resolving anyway. */
const CLOSE_GRACE_MS = 1000;
/** Upper bound for waiting on a killed child before giving up and rejecting anyway. */
const KILL_WAIT_MS = 5000;

const STRIPPED_ENV = [/^NODE_OPTIONS$/i, /^NODE_CHANNEL_FD$/i, /^NODE_CHANNEL_SERIALIZATION_MODE$/i, /^NODE_UNIQUE_ID$/i, /^ELECTRON_/i];

/** A sanitized copy of `base` with `extra` merged over it (Windows: case-insensitive keys). */
export function mergeEnv(base: NodeJS.ProcessEnv, extra?: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !STRIPPED_ENV.some((r) => r.test(k))) out[k] = v;
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (isWindows) for (const existing of Object.keys(out)) if (existing !== k && existing.toLowerCase() === k.toLowerCase()) delete out[existing];
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

function pathKey(env: Record<string, string>): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
}

/** Kills a process tree. Windows: `taskkill /T /F`. POSIX: signals the process group (the child must lead one). */
export async function killProcessTree(pid: number, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (isWindows) {
    const exe = nodePath.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise<void>((resolve) => {
      const k = nodeSpawn(existsSync(exe) ? exe : 'taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      k.on('error', () => resolve());
      k.on('exit', () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/**
 * Splits a byte or text stream into lines (`\n`, `\r\n`, `\r`). UTF-8 sequences split across chunks are decoded
 * correctly. `end()` flushes a trailing line without terminator.
 */
export function createLineSplitter(onLine: (line: string) => void): { push(chunk: Uint8Array | string): void; end(): void } {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let pendingCr = false;
  const feed = (text: string) => {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (pendingCr) {
        pendingCr = false;
        if (c === 10) {
          start = i + 1;
          continue;
        }
      }
      if (c === 10 || c === 13) {
        onLine(buf + text.slice(start, i));
        buf = '';
        start = i + 1;
        if (c === 13) pendingCr = true;
      }
    }
    buf += text.slice(start);
  };
  return {
    push(chunk) {
      feed(typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
    },
    end() {
      feed(decoder.end());
      if (buf !== '') onLine(buf);
      buf = '';
    },
  };
}

/** Creates the runner. Cheap; the login-shell PATH lookup (if enabled) runs once, on first use. */
export function createNodeProcessRunner(o: NodeProcessRunnerOptions = {}): NodeProcessRunner {
  const graceMs = o.killGraceMs ?? 2000;
  const maxStderr = o.maxStderr ?? DEFAULT_MAX_STDERR;
  let pathPromise: Promise<string> | null = null;
  let resolvedPath: string | null = null;

  const searchPath = (): Promise<string> => {
    pathPromise ??= (async () => {
      const inherited = process.env[pathKey(process.env as Record<string, string>)] ?? '';
      let merged = inherited;
      if (o.loginShellPath && !isWindows) {
        const login = await readLoginShellPath().catch(() => null);
        if (login) merged = dedupePath(`${login}${nodePath.delimiter}${inherited}`);
      }
      resolvedPath = merged;
      return merged;
    })();
    return pathPromise;
  };

  const childEnv = (extra?: Readonly<Record<string, string | undefined>>, path?: string | null) => {
    const env = mergeEnv(process.env, undefined);
    if (path) env[pathKey(env)] = path;
    return mergeEnv(env, extra);
  };

  const start = (command: string, args: readonly string[], cwd: string, env: Record<string, string>): ChildProcess =>
    nodeSpawn(command, [...args], { cwd, env, shell: false, windowsHide: true, detached: !isWindows, stdio: ['pipe', 'pipe', 'pipe'] });

  /** Kills the tree; POSIX: SIGTERM first, SIGKILL after the grace period. Resolves when the child exited (or gave up). */
  const terminate = async (child: ChildProcess, exited: Promise<unknown>) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    if (isWindows) await killProcessTree(child.pid);
    else {
      await killProcessTree(child.pid, 'SIGTERM');
      const t = setTimeout(() => void killProcessTree(child.pid!, 'SIGKILL'), graceMs);
      await Promise.race([exited, delay(graceMs + 500)]);
      clearTimeout(t);
    }
    await Promise.race([exited, delay(KILL_WAIT_MS)]);
  };

  const spawnError = (e: unknown, command: string, cwd: string): GitEditError => {
    const code = (e as { code?: string } | null)?.code;
    if (code === 'ENOENT' && !existsSync(cwd))
      return new GitEditError('INVALID_ARGUMENT', 'The working folder for the command does not exist.', { details: { command }, cause: e });
    if (code === 'ENOENT') return new GitEditError('NOT_FOUND', `The program "${command}" was not found.`, { details: { command }, cause: e });
    if (code === 'EACCES' || code === 'EPERM')
      return new GitEditError('PERMISSION_DENIED', `The program "${command}" could not be started: permission denied.`, { details: { command }, cause: e });
    if (code === 'EINVAL')
      return new GitEditError('INVALID_ARGUMENT', `The program "${command}" cannot be started without a shell.`, { details: { command }, cause: e });
    return new GitEditError('IO_ERROR', `The program "${command}" could not be started.`, { details: { command, errno: code ?? 'unknown' }, cause: e });
  };

  const runner: NodeProcessRunner = {
    searchPath,

    async run(command, args, opts) {
      if (opts.signal?.aborted) throw new GitEditError('CANCELLED', 'The operation was cancelled.', { cause: opts.signal.reason });
      const env = childEnv(opts.env, await searchPath());
      if (opts.signal?.aborted) throw new GitEditError('CANCELLED', 'The operation was cancelled.', { cause: opts.signal.reason });
      const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
      const started = performance.now();
      return new Promise<ProcessResult>((resolve, reject) => {
        let child: ChildProcess;
        try {
          child = start(command, args, opts.cwd, env);
        } catch (e) {
          reject(spawnError(e, command, opts.cwd));
          return;
        }
        const out: Buffer[] = [];
        let outBytes = 0;
        let stderr = '';
        let stderrTruncated = false;
        const errDecoder = new StringDecoder('utf8');
        const outLines = opts.onStdoutLine ? createLineSplitter(opts.onStdoutLine) : null;
        const errLines = opts.onStderrLine ? createLineSplitter(opts.onStderrLine) : null;
        let settled = false;
        let failure: GitEditError | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        const exited = new Promise<void>((r) => child.once('exit', () => r()));

        const cleanup = () => {
          if (timer) clearTimeout(timer);
          if (closeTimer) clearTimeout(closeTimer);
          opts.signal?.removeEventListener('abort', onAbort);
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          cleanup();
          outLines?.end();
          const tail = errDecoder.end();
          if (tail) appendErr(tail);
          errLines?.end();
          if (failure) return reject(failure);
          const info = exitInfo ?? { code: child.exitCode, signal: child.signalCode };
          // One copy into an ArrayBuffer of our own (Node's small-buffer pool must never be transferred over RPC).
          const stdout = new Uint8Array(outBytes);
          let off = 0;
          for (const c of out) {
            stdout.set(c, off);
            off += c.length;
          }
          resolve({
            exitCode: info.code ?? -1,
            signal: info.signal ?? null,
            stdout,
            stderr: stderrTruncated ? `${stderr}\n[output truncated]` : stderr,
            durationMs: Math.round(performance.now() - started),
          });
        };
        const fail = (err: GitEditError) => {
          if (failure || settled) return;
          failure = err;
          cleanup();
          void terminate(child, exited).finally(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish();
          });
        };
        const appendErr = (text: string) => {
          opts.onStderr?.(text);
          errLines?.push(text);
          if (stderrTruncated) return;
          if (stderr.length + text.length > maxStderr) {
            stderr += text.slice(0, Math.max(0, maxStderr - stderr.length));
            stderrTruncated = true;
          } else stderr += text;
        };
        const onAbort = () => fail(new GitEditError('CANCELLED', 'The operation was cancelled.', { cause: opts.signal?.reason }));

        child.stdout!.on('data', (d: Buffer) => {
          if (failure) return;
          outBytes += d.length;
          if (outBytes > maxBuffer) {
            fail(
              new GitEditError('IO_ERROR', `The output of "${command}" exceeded ${maxBuffer} bytes.`, { details: { command, maxBuffer }, retryable: false }),
            );
            return;
          }
          out.push(d);
          if (opts.onStdout) opts.onStdout(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
          outLines?.push(d);
        });
        child.stderr!.on('data', (d: Buffer) => appendErr(errDecoder.write(d)));
        child.on('error', (e) => {
          if (child.pid === undefined) {
            // The program never started.
            failure = spawnError(e, command, opts.cwd);
            finish();
          }
        });
        child.on('exit', (code, signal) => {
          exitInfo = { code, signal };
          if (!failure) closeTimer = setTimeout(finish, CLOSE_GRACE_MS);
        });
        child.on('close', () => {
          if (!failure) finish();
        });
        if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
        if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
          timer = setTimeout(
            () =>
              fail(
                new GitEditError('TIMEOUT', `"${command}" did not finish within ${opts.timeoutMs} ms.`, { details: { command, timeoutMs: opts.timeoutMs } }),
              ),
            opts.timeoutMs,
          );
        }
        child.stdin!.on('error', () => {}); // EPIPE when the child exits without reading
        if (opts.stdin !== undefined) child.stdin!.end(opts.stdin);
        else child.stdin!.end();
      });
    },

    spawn(command, args, opts) {
      const env = childEnv(opts.env, resolvedPath);
      const errorListeners: ((e: GitEditError) => void)[] = [];
      let child: ChildProcess | null = null;
      let startError: GitEditError | null = null;
      try {
        child = start(command, args, opts.cwd, env);
      } catch (e) {
        startError = spawnError(e, command, opts.cwd);
      }
      const exited = new Promise<{ exitCode: number; signal: string | null }>((resolve) => {
        if (!child) return resolve({ exitCode: -1, signal: null });
        let done = false;
        let exitInfo: { exitCode: number; signal: string | null } | null = null;
        const settle = (v: { exitCode: number; signal: string | null }) => {
          if (done) return;
          done = true;
          resolve(v);
        };
        child.on('error', (e) => {
          if (child!.pid === undefined) {
            const err = spawnError(e, command, opts.cwd);
            for (const l of errorListeners) l(err);
            startError = err;
            settle({ exitCode: -1, signal: null });
          }
        });
        child.on('exit', (code, signal) => {
          exitInfo = { exitCode: code ?? -1, signal: signal ?? null };
          setTimeout(() => settle(exitInfo!), CLOSE_GRACE_MS);
        });
        child.on('close', (code, signal) => settle(exitInfo ?? { exitCode: code ?? -1, signal: signal ?? null }));
      });
      if (child) {
        child.stdin!.on('error', () => {});
        child.stderr!.setEncoding('utf8');
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const killTree = async () => {
        if (child) await terminate(child, exited);
      };
      const onAbort = () => void killTree();
      if (opts.signal?.aborted) queueMicrotask(onAbort);
      else opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) timer = setTimeout(onAbort, opts.timeoutMs);
      void exited.then(() => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      });
      const handle: NodeProcessHandle = {
        pid: child?.pid,
        write(data) {
          if (child?.stdin?.writable) child.stdin.write(data);
        },
        endInput() {
          child?.stdin?.end();
        },
        onStdout(cb) {
          child?.stdout?.on('data', (d: Buffer) => cb(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)));
        },
        onStderr(cb) {
          child?.stderr?.on('data', (d: string) => cb(d));
        },
        onStdoutLine(cb) {
          const s = createLineSplitter(cb);
          child?.stdout?.on('data', (d: Buffer) => s.push(d));
          child?.stdout?.on('end', () => s.end());
        },
        onStderrLine(cb) {
          const s = createLineSplitter(cb);
          child?.stderr?.on('data', (d: string) => s.push(d));
          child?.stderr?.on('end', () => s.end());
        },
        onError(cb) {
          errorListeners.push(cb);
          if (startError) queueMicrotask(() => cb(startError!));
        },
        exited,
        kill() {
          void killTree();
        },
        killTree,
      };
      return handle;
    },

    async which(command) {
      const path = await searchPath();
      return whichIn(command, path);
    },
  };
  return runner;
}

/** Resolves `command` against a PATH string (Windows: `PATHEXT` limited to `.exe`/`.com`, the ones spawnable without a shell). */
export async function whichIn(command: string, searchPathValue: string): Promise<string | null> {
  if (!command) return null;
  const exts = isWindows ? windowsExtensions(command) : [''];
  const candidates: string[] = [];
  if (command.includes('/') || (isWindows && command.includes('\\'))) {
    for (const ext of exts) candidates.push(nodePath.resolve(command + ext));
  } else {
    for (const dir of searchPathValue.split(nodePath.delimiter)) {
      const d = dir.replace(/^"(.*)"$/, '$1');
      if (!d) continue;
      for (const ext of exts) candidates.push(nodePath.join(d, command + ext));
    }
  }
  for (const c of candidates) if (await isExecutable(c)) return c;
  return null;
}

function windowsExtensions(command: string): string[] {
  const ext = nodePath.extname(command).toLowerCase();
  if (ext === '.exe' || ext === '.com') return [''];
  const pathext = (process.env.PATHEXT ?? '.COM;.EXE').split(';').map((e) => e.toLowerCase());
  return ['.com', '.exe'].filter((e) => pathext.includes(e) || e === '.exe');
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    const st = await fsp.stat(p);
    if (!st.isFile()) return false;
    if (isWindows) return true;
    await fsp.access(p, fsp.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const LOGIN_MARKER = '__GITEDIT_PATH__';

/** Parses the output of the login-shell PATH probe (markers guard against noise printed by shell rc files). */
export function parseLoginShellOutput(output: string): string | null {
  const a = output.indexOf(LOGIN_MARKER);
  if (a < 0) return null;
  const b = output.indexOf(LOGIN_MARKER, a + LOGIN_MARKER.length);
  if (b < 0) return null;
  const value = output.slice(a + LOGIN_MARKER.length, b).trim();
  return value || null;
}

/** Runs `$SHELL -ilc` once to read the login PATH (macOS/Linux GUI apps do not inherit it). 5 s timeout. */
async function readLoginShellPath(): Promise<string | null> {
  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  const env = mergeEnv(process.env, { TERM: 'dumb' });
  return new Promise((resolve) => {
    let out = '';
    const child = nodeSpawn(shell, ['-ilc', `printf '%s%s%s' '${LOGIN_MARKER}' "$PATH" '${LOGIN_MARKER}'`], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
    });
    const timer = setTimeout(() => {
      if (child.pid !== undefined) void killProcessTree(child.pid, 'SIGKILL');
      resolve(null);
    }, 5000);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(parseLoginShellOutput(out));
    });
  });
}

function dedupePath(p: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of p.split(nodePath.delimiter)) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out.join(nodePath.delimiter);
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref?.());
}
