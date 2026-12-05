import { StringDecoder } from 'node:string_decoder';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import type {
  CodexClientNotifications,
  CodexClientRequests,
  JsonRpcErrorResponse,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  RequestId,
} from './codex-protocol';

/**
 * A small JSON-RPC client over the stdio of the Codex app-server child process (D-42): one JSON object per line in
 * both directions, JSON-RPC 2.0 without the `"jsonrpc"` field (`codex-protocol.ts`).
 *
 * - Requests resolve with their `result` or reject with a `GitEditError` (`INTERNAL`, the server's message, the
 *   JSON-RPC code in `details.rpcCode`); the adapter maps them to what the chat says. A request's signal rejects it
 *   with `CANCELLED` and forgets it (the protocol has no cancellation; a late answer is dropped).
 * - Server → client requests go to `onRequest`; its promise may stay open as long as it needs (a tool call waits for
 *   GitEdit's agent loop), then its value is the result, a throw the JSON-RPC error.
 * - When the process ends, every open request rejects (`NETWORK` "Codex stopped unexpectedly.", or `CANCELLED` after
 *   {@link CodexRpc.close}) and `onClose` runs once. A process that does not start rejects with `IO_ERROR`. The end is
 *   `exit` or `close`, whichever comes first: a process that never started reports `error` and `close` but no `exit`.
 * - stderr goes to the log, line by line, never into results.
 */

/** The parts of a `ChildProcess` (spawned with three pipes) the client uses; tests pass a fake. */
export interface ChildProcessLike {
  readonly stdin: { write(chunk: string): unknown; end(): unknown; on(event: 'error', listener: (err: Error) => void): unknown };
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown };
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown };
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit' | 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export interface CodexRpcOptions {
  readonly child: ChildProcessLike;
  /** A notification (any method; the caller picks the ones it knows). */
  readonly onNotification?: (method: string, params: unknown) => void;
  /** A server request; resolves with the result or throws (answered as a JSON-RPC error). Default: method not found. */
  readonly onRequest?: (method: string, params: unknown, id: RequestId) => Promise<unknown>;
  /** The process ended (once): why, as the error open requests rejected with. */
  readonly onClose?: (reason: GitEditError) => void;
  readonly log?: (message: string, err?: unknown) => void;
}

export interface CodexRpc {
  request<M extends keyof CodexClientRequests>(
    method: M,
    params: CodexClientRequests[M]['params'],
    signal?: AbortSignal,
  ): Promise<CodexClientRequests[M]['result']>;
  notify<M extends keyof CodexClientNotifications>(method: M, params?: CodexClientNotifications[M]): void;
  /** `true` once the process ended (or {@link close} was called). */
  readonly closed: boolean;
  /**
   * Ends the process: closes its stdin (app-server shuts its threads down and exits on end of input), and kills it
   * outright (`SIGKILL`) when it is still running after `graceMs`. Resolves once it ended, or after twice `graceMs`
   * when it does not report its end even then (open requests are rejected with `CANCELLED` either way).
   */
  close(graceMs?: number): Promise<void>;
}

/** A line longer than this is not a protocol message (the largest we expect are tool calls with a whole page). */
const MAX_LINE_CHARS = 64 * 1024 * 1024;
/** Log lines of stderr are cut to this many characters. */
const MAX_LOG_LINE = 2000;
const DEFAULT_GRACE_MS = 2000;
// oxlint-disable-next-line no-control-regex -- the escape sequences of the runtime's coloured log lines
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** A JSON-RPC client over the app-server's stdio (D-42; see the module comment above). */
export function createCodexRpc(o: CodexRpcOptions): CodexRpc {
  const { child } = o;
  const log = o.log ?? (() => {});
  let nextId = 1;
  const pending = new Map<RequestId, { method: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  let closedReason: GitEditError | null = null;
  let closing = false;
  let exited = child.exitCode !== null || child.signalCode !== null;
  const exitWaiters: (() => void)[] = [];

  const write = (message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse | JsonRpcErrorResponse) => {
    if (closedReason) return;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      // The pipe is gone; the exit event follows and rejects what is open.
      log('codex: could not write to the app-server', err);
    }
  };

  const finish = (reason: GitEditError) => {
    if (closedReason) return;
    closedReason = reason;
    for (const p of pending.values()) p.reject(reason);
    pending.clear();
    try {
      o.onClose?.(reason);
    } catch (err) {
      log('codex: close handler failed', err);
    }
  };

  const onMessage = (msg: unknown) => {
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return;
    const m = msg as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    const hasId = typeof m.id === 'string' || typeof m.id === 'number';
    if (typeof m.method === 'string') {
      if (!hasId) {
        try {
          o.onNotification?.(m.method, m.params);
        } catch (err) {
          log(`codex: handling ${m.method} failed`, err);
        }
        return;
      }
      const id = m.id as RequestId;
      const method = m.method;
      const handler = o.onRequest ?? (() => Promise.reject(Object.assign(new Error(`${method} is not supported.`), { rpcCode: -32601 })));
      // The handler starts at once: what it reports must come before the messages that follow on the wire.
      let answer: Promise<unknown>;
      try {
        answer = handler(method, m.params, id);
      } catch (err) {
        answer = Promise.reject(err);
      }
      void answer.then(
        (result) => write({ id, result: result ?? null }),
        (err: unknown) => {
          const code = typeof (err as { rpcCode?: unknown })?.rpcCode === 'number' ? (err as { rpcCode: number }).rpcCode : -32603;
          write({ id, error: { code, message: err instanceof Error ? err.message : String(err) } });
        },
      );
      return;
    }
    if (!hasId) return;
    const p = pending.get(m.id as RequestId);
    if (!p) return;
    pending.delete(m.id as RequestId);
    if (m.error !== undefined && m.error !== null) {
      const e = m.error as { code?: unknown; message?: unknown; data?: unknown };
      const message = typeof e.message === 'string' && e.message ? e.message : `Codex refused ${p.method}.`;
      p.reject(new GitEditError('INTERNAL', message, { details: { method: p.method, rpcCode: typeof e.code === 'number' ? e.code : null } }));
    } else p.resolve(m.result);
  };

  // stdout: newline-delimited JSON. The decoder keeps a multi-byte character that a chunk boundary splits.
  const out = new StringDecoder('utf8');
  let buf = '';
  child.stdout.on('data', (chunk) => {
    const s = typeof chunk === 'string' ? chunk : out.write(chunk);
    let start = 0;
    for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', start)) {
      const line = (buf + s.slice(start, i)).trim();
      buf = '';
      start = i + 1;
      if (!line) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        log(`codex: not a protocol message: ${line.slice(0, 200)}`);
        continue;
      }
      onMessage(value);
    }
    buf += s.slice(start);
    if (buf.length > MAX_LINE_CHARS) {
      buf = '';
      log('codex: a message of the app-server was too long; stopping it');
      kill();
    }
  });

  const err = new StringDecoder('utf8');
  let errBuf = '';
  const logLines = (s: string, flush: boolean) => {
    errBuf += s;
    const lines = errBuf.split(/\r?\n/);
    errBuf = flush ? '' : (lines.pop() ?? '');
    for (const raw of lines) {
      const line = raw.replace(ANSI, '').trim();
      if (line) log(`codex: ${line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}…` : line}`);
    }
  };
  child.stderr.on('data', (chunk) => logLines(typeof chunk === 'string' ? chunk : err.write(chunk), false));

  child.stdin.on('error', (e) => log('codex: the app-server input closed', e));
  child.on('error', (e) => {
    log('codex: the app-server failed', e);
    // A process that never started (missing file, blocked by an anti-virus) reports `error` and `close`, no `exit`.
    if (!exited && !closing) finish(codexStartFailure(e));
  });
  const ended = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exited) return;
    exited = true;
    logLines('', true);
    if (!closing && !closedReason) log(`codex: the app-server stopped (${signal ?? `exit code ${code}`})`);
    finish(closing ? new GitEditError('CANCELLED', 'Codex was stopped.') : new GitEditError('NETWORK', 'Codex stopped unexpectedly.', { retryable: true }));
    for (const w of exitWaiters.splice(0)) w();
  };
  child.on('exit', ended);
  child.on('close', ended);

  /**
   * Kills the process outright. `SIGTERM` would not do: app-server takes it as the same graceful shutdown as the end of
   * its input, with a deadline of 45 seconds. (On Windows every kill is immediate.)
   */
  function kill() {
    try {
      child.kill('SIGKILL');
    } catch (e) {
      log('codex: could not stop the app-server', e);
    }
  }

  return {
    get closed() {
      return closedReason !== null || closing;
    },
    request(method, params, signal) {
      if (closedReason) return Promise.reject(closedReason);
      if (closing) return Promise.reject(new GitEditError('CANCELLED', 'Codex was stopped.'));
      if (signal?.aborted) return Promise.reject(new GitEditError('CANCELLED', 'Stopped.'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          if (!pending.delete(id)) return;
          reject(new GitEditError('CANCELLED', 'Stopped.'));
        };
        pending.set(id, {
          method,
          resolve: (v) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(v as CodexClientRequests[typeof method]['result']);
          },
          reject: (e) => {
            signal?.removeEventListener('abort', onAbort);
            reject(e);
          },
        });
        signal?.addEventListener('abort', onAbort, { once: true });
        write(params === undefined ? { id, method } : { id, method, params });
      });
    },
    notify(method, params) {
      write(params === undefined ? { method } : { method, params });
    },
    async close(graceMs = DEFAULT_GRACE_MS) {
      if (exited) {
        finish(new GitEditError('CANCELLED', 'Codex was stopped.'));
        return;
      }
      if (!closing) {
        closing = true;
        try {
          child.stdin.end();
        } catch {
          // already closed
        }
      }
      await new Promise<void>((resolve) => {
        if (exited) return resolve();
        // The process gets a moment to shut its threads down; after that it is killed, so a hung runtime never keeps
        // GitEdit from quitting. Nor does one that does not report its end even then (a process the system can not
        // end at once): it is given up on.
        const killTimer = setTimeout(() => {
          if (exited) return;
          log('codex: the app-server did not stop in time; killing it');
          kill();
        }, graceMs);
        const giveUpTimer = setTimeout(() => {
          log('codex: the app-server did not report its end; going on without it');
          finish(new GitEditError('CANCELLED', 'Codex was stopped.'));
          done();
        }, graceMs * 2);
        const done = () => {
          clearTimeout(killTimer);
          clearTimeout(giveUpTimer);
          resolve();
        };
        exitWaiters.push(done);
      });
    },
  };
}

/**
 * Why the Codex program did not start, in words: missing (`ENOENT`, security software may have removed it) or not
 * allowed to run (`EACCES`, `EPERM`; Windows reports a policy block or a quarantined file as `UNKNOWN` or `EFTYPE`).
 * The system's text, with the path in the user's folder, stays in `cause`.
 */
export function codexStartFailure(err: unknown): GitEditError {
  if (isGitEditError(err)) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR')
    return new GitEditError('NOT_FOUND', 'Codex is missing from this computer (security software may have removed it). Sign in again to install it.', {
      cause: err,
    });
  if (code === 'EACCES' || code === 'EPERM' || code === 'UNKNOWN' || code === 'EFTYPE')
    return new GitEditError('PERMISSION_DENIED', 'Codex could not start: this computer does not allow the program to run.', { cause: err });
  return new GitEditError('IO_ERROR', 'Codex could not start. Check that security software does not block it, then try again.', {
    cause: err,
    retryable: true,
  });
}
