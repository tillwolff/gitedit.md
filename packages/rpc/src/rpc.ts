import { createBirpc } from 'birpc';
import { GitEditError, deserializeError, isSerializedError, serializeError, toGitEditError, type Unsubscribe } from '@gitedit/platform';
import type { RpcEndpoint } from './endpoints';

/**
 * Typed, bidirectional RPC over any {@link RpcEndpoint} (IMPLEMENTATION 2.3, 3.3: "birpc 4 over MessagePort").
 *
 * Semantics
 * - Every remote method returns a Promise. Arguments and results are structured-cloned (no functions, no class
 *   instances except `Uint8Array`/`Map`/`Set`/`Date`/errors-as-data).
 * - **Errors** thrown by a local function arrive at the caller as {@link GitEditError} with the same `code`,
 *   `retryable`, `details` and `cause` chain. Foreign errors become `INTERNAL`. Transport failures:
 *   `RPC_CLOSED` (port closed / remote gone), `RPC_TIMEOUT` (only if `timeout` is set), `UNSUPPORTED`
 *   (the remote has no such method).
 * - **AbortSignal bridging:** an `AbortSignal` passed as a top-level argument, or as a direct property of a
 *   top-level plain-object argument (the common `{ signal }` options bag), is replaced by a marker. Aborting it
 *   locally aborts a fresh signal on the remote side. When the call settles the bridge is released. If the
 *   connection closes, every remote-side signal of in-flight calls is aborted (so host work stops when a window
 *   reloads).
 * - **Transferables:** wrap a value with {@link transfer} (top-level argument, top-level result, or a direct
 *   property of either) to move its buffers/ports instead of copying. Electron `MessagePortMain` transports only
 *   move ports; buffers are copied there.
 * - **Events:** `emit(name, payload)` sends a fire-and-forget event; the other side receives it through
 *   `on(name, listener)`. Use them for progress, watcher batches and change notifications.
 * - Calls have **no timeout by default**; long operations use AbortSignal. Pass `timeout` for request/response
 *   channels where a hang must surface (e.g. `ping`).
 */

export type AnyFunction = (...args: never[]) => unknown;

/** The remote proxy type: every method returns a Promise of its awaited result. */
export type RemoteApi<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

export type EventMap = Record<string, unknown>;

export interface RpcOptions {
  /** Diagnostic name (appears in error details). */
  name?: string;
  /** Per-call timeout in ms. Default: none. */
  timeout?: number;
  /**
   * Called before a local function runs, with the method name and the revived arguments. Throw (ideally a
   * `GitEditError('INVALID_ARGUMENT' | 'OUTSIDE_WORKSPACE')`) to reject the call. The host uses this for
   * schema validation and path containment (IMPLEMENTATION 3.1 hardening).
   */
  validate?(method: string, args: unknown[]): void;
}

export interface Rpc<Remote, Incoming extends EventMap = EventMap, Outgoing extends EventMap = EventMap> {
  readonly remote: RemoteApi<Remote>;
  /** Fire-and-forget call of a remote method (no result, errors are only logged remotely). */
  notify<K extends keyof Remote & string>(method: K, ...args: Remote[K] extends (...a: infer A) => unknown ? A : never): void;
  emit<K extends keyof Outgoing & string>(event: K, payload: Outgoing[K]): void;
  on<K extends keyof Incoming & string>(event: K, listener: (payload: Incoming[K]) => void): Unsubscribe;
  readonly closed: boolean;
  onClose(listener: (reason: GitEditError) => void): Unsubscribe;
  /** Rejects pending calls with `RPC_CLOSED`, aborts remote-side signals and closes the endpoint. */
  close(): void;
}

const TRANSFER = '__rpcTransfer';
const SIGNAL = '__rpcSignal';

interface TransferMarker<T> {
  readonly [TRANSFER]: 1;
  readonly value: T;
  readonly list: readonly unknown[];
}

/**
 * Marks `value` so that `transferables` are moved, not copied. Returns the marker typed as `T` for ergonomic
 * use in argument and return positions: `return transfer(bytes, [bytes.buffer])`.
 */
export function transfer<T>(value: T, transferables: readonly unknown[]): T {
  const marker: TransferMarker<T> = { [TRANSFER]: 1, value, list: transferables };
  return marker as unknown as T;
}

interface SignalMarker {
  readonly [SIGNAL]: string;
  readonly aborted: boolean;
}

let signalCounter = 0;

export function createRpc<
  Remote extends object,
  Local extends object = Record<string, never>,
  Incoming extends EventMap = EventMap,
  Outgoing extends EventMap = EventMap,
>(endpoint: RpcEndpoint, local: Local, options: RpcOptions = {}): Rpc<Remote, Incoming, Outgoing> {
  const name = options.name ?? 'rpc';
  let pendingTransfer: unknown[] = [];
  /** Remote-side controllers for signals received from the other side, keyed by marker id. */
  const incomingSignals = new Map<string, AbortController>();
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const closeListeners = new Set<(reason: GitEditError) => void>();
  let closed = false;

  const builtins = {
    $abort(id: string): void {
      const c = incomingSignals.get(id);
      incomingSignals.delete(id);
      c?.abort(new GitEditError('CANCELLED', 'The caller cancelled the operation.'));
    },
    $event(event: string, payload: unknown): void {
      for (const l of Array.from(eventListeners.get(event) ?? [])) {
        try {
          l(payload);
        } catch (err) {
          console.error(`[${name}] event listener for "${event}" failed`, err);
        }
      }
    },
  };
  const functions: Record<string, unknown> = { ...(local as Record<string, unknown>), ...builtins };

  const unwrapTransfer = (value: unknown, depth = 0): unknown => {
    if (isTransferMarker(value)) {
      pendingTransfer.push(...value.list);
      return value.value;
    }
    if (depth === 0 && isPlainObject(value)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const u = unwrapTransfer(v, 1);
        if (u !== v) changed = true;
        out[k] = u;
      }
      return changed ? out : value;
    }
    return value;
  };

  const replaceSignals = (value: unknown, cleanups: (() => void)[], depth = 0): unknown => {
    if (isAbortSignal(value)) {
      const id = `${name}:${++signalCounter}`;
      const marker: SignalMarker = { [SIGNAL]: id, aborted: value.aborted };
      if (!value.aborted) {
        const onAbort = () => {
          if (!closed) void rpc.$callEvent('$abort', id).catch(() => {});
        };
        value.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => value.removeEventListener('abort', onAbort));
      }
      return marker;
    }
    if (depth === 0 && isPlainObject(value)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const r = replaceSignals(v, cleanups, 1);
        if (r !== v) changed = true;
        out[k] = r;
      }
      return changed ? out : value;
    }
    return value;
  };

  /** Marker id of each revived signal, so the bridge can be released when the call settles. */
  const revivedIds = new WeakMap<AbortSignal, string>();

  const reviveSignals = (value: unknown, depth = 0): unknown => {
    if (isSignalMarker(value)) {
      const c = new AbortController();
      if (value.aborted) c.abort(new GitEditError('CANCELLED', 'The caller cancelled the operation.'));
      else incomingSignals.set(value[SIGNAL], c);
      revivedIds.set(c.signal, value[SIGNAL]);
      return c.signal;
    }
    if (depth === 0 && isPlainObject(value)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const r = reviveSignals(v, 1);
        if (r !== v) changed = true;
        out[k] = r;
      }
      return changed ? out : value;
    }
    return value;
  };

  const releaseSignals = (args: unknown[]) => {
    const visit = (v: unknown, depth: number) => {
      if (isAbortSignal(v)) {
        const id = revivedIds.get(v);
        if (id !== undefined) incomingSignals.delete(id);
      } else if (depth === 0 && isPlainObject(v)) for (const x of Object.values(v)) visit(x, 1);
    };
    for (const a of args) visit(a, 0);
  };

  const rpc = createBirpc<Record<string, (...a: unknown[]) => unknown>, Record<string, unknown>>(functions, {
    post: (data) => {
      const t = pendingTransfer;
      pendingTransfer = [];
      endpoint.post(data, t);
    },
    on: (fn) => endpoint.on(fn),
    off: (fn) => endpoint.off(fn),
    timeout: options.timeout ?? -1,
    eventNames: ['$abort', '$event'],
    serialize: (msg: WireMessage) => {
      if (msg.t === 'q') return { ...msg, a: msg.a.map((a) => unwrapTransfer(a)) };
      if (msg.e !== undefined) return { t: msg.t, i: msg.i, e: serializeError(normalizeBirpcError(msg.e)) };
      return { ...msg, r: unwrapTransfer(msg.r) };
    },
    deserialize: (msg: WireMessage) => {
      if (msg.t === 'q') return { ...msg, a: msg.a.map((x) => reviveSignals(x)) };
      if (msg.e !== undefined) return { ...msg, e: isSerializedError(msg.e) ? deserializeError(msg.e) : toGitEditError(msg.e) };
      return msg;
    },
    onRequest: async (req, next) => {
      const cleanups: (() => void)[] = [];
      req.a = req.a.map((a: unknown) => replaceSignals(a, cleanups));
      try {
        await next(req);
      } finally {
        for (const c of cleanups) c();
      }
    },
    resolver: (method, fn) => {
      if (!fn) return undefined;
      if (method === '$abort' || method === '$event') return fn;
      return async function (this: unknown, ...args: unknown[]) {
        try {
          options.validate?.(method, args);
          return await (fn as (...a: unknown[]) => unknown).apply(this, args);
        } finally {
          releaseSignals(args);
        }
      };
    },
  });

  const mapCallError = (err: unknown, method: string): GitEditError => {
    if (err instanceof GitEditError) return err;
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('rpc is closed'))
      return new GitEditError('RPC_CLOSED', `Connection "${name}" is closed (calling "${method}").`, { cause: err, details: { method } });
    if (message.includes('timeout on calling'))
      return new GitEditError('RPC_TIMEOUT', `"${method}" timed out on "${name}".`, { cause: err, details: { method } });
    return toGitEditError(err);
  };

  const remote = new Proxy(
    {},
    {
      get(_target, method) {
        if (typeof method !== 'string' || method === 'then') return undefined;
        return (...args: unknown[]) =>
          (rpc.$call(method, ...args) as Promise<unknown>).catch((err: unknown) => {
            throw mapCallError(err, method);
          });
      },
    },
  ) as RemoteApi<Remote>;

  const close = (reason: GitEditError = new GitEditError('RPC_CLOSED', `Connection "${name}" was closed.`)) => {
    if (closed) return;
    closed = true;
    rpc.$close(reason);
    for (const c of incomingSignals.values()) c.abort(reason);
    incomingSignals.clear();
    try {
      endpoint.close?.();
    } catch {
      // ignore
    }
    for (const l of closeListeners) l(reason);
    closeListeners.clear();
  };

  endpoint.onClose?.(() => close(new GitEditError('RPC_CLOSED', `The other side of "${name}" went away.`)));

  return {
    remote,
    notify(method, ...args) {
      if (!closed) void rpc.$callEvent(method, ...(args as unknown[])).catch(() => {});
    },
    emit(event, payload) {
      if (!closed) void rpc.$callEvent('$event', event, payload).catch(() => {});
    },
    on(event, listener) {
      let set = eventListeners.get(event);
      if (!set) eventListeners.set(event, (set = new Set()));
      const l = listener as (p: unknown) => void;
      set.add(l);
      return () => {
        set.delete(l);
      };
    },
    get closed() {
      return closed;
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close: () => close(),
  };
}

type WireMessage = { t: 'q'; i?: string; m: string; a: unknown[]; o?: boolean } | { t: 's'; i: string; r?: unknown; e?: unknown };

function normalizeBirpcError(err: unknown): unknown {
  if (err instanceof Error && /\[birpc\] function ".*" not found/.test(err.message)) {
    return new GitEditError('UNSUPPORTED', err.message.replace('[birpc] ', ''), { cause: err });
  }
  return err;
}

function isTransferMarker(v: unknown): v is TransferMarker<unknown> {
  return typeof v === 'object' && v !== null && (v as Record<string, unknown>)[TRANSFER] === 1;
}

function isSignalMarker(v: unknown): v is SignalMarker {
  return typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>)[SIGNAL] === 'string';
}

function isAbortSignal(v: unknown): v is AbortSignal {
  return typeof AbortSignal !== 'undefined' && v instanceof AbortSignal;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}
