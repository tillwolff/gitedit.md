import { GitEditError, type Unsubscribe } from '@gitedit/platform';
import type { EventMap, RemoteApi, Rpc } from './rpc';

/**
 * A connection that outlives the {@link Rpc} under it (B3, NFR-05: the desktop host process is restarted after a crash
 * and every window reconnects to the new one). Calls, events and listeners go to the rpc attached last:
 *
 * - **Calls** go to the current rpc while it is open. Calls made before the first one or after it closed wait for the
 *   next {@link SwitchableRpc.attach} (at most `waitMs`, then `RPC_CLOSED`; an AbortSignal among the arguments ends
 *   the wait with `CANCELLED`), or reject at once after {@link SwitchableRpc.fail}. Calls that were running when the rpc
 *   closed reject with its `RPC_CLOSED`: they are not sent again (a write or a commit may have happened).
 * - **Listeners** added with `on` stay subscribed across every rpc attached later.
 * - **Events** sent with `emit` / `notify` while no rpc is open are dropped (they are fire-and-forget anyway).
 * - `onDisconnect` fires when the current rpc closes by itself (the other side went away), not when `attach` replaces
 *   it; `onReconnect` after every `attach` but the first.
 */
export interface SwitchableRpc<Remote, Incoming extends EventMap = EventMap, Outgoing extends EventMap = EventMap> {
  readonly remote: RemoteApi<Remote>;
  notify<K extends keyof Remote & string>(method: K, ...args: Remote[K] extends (...a: infer A) => unknown ? A : never): void;
  emit<K extends keyof Outgoing & string>(event: K, payload: Outgoing[K]): void;
  on<K extends keyof Incoming & string>(event: K, listener: (payload: Incoming[K]) => void): Unsubscribe;
  /** The rpc in use, `null` before the first {@link attach}. It may be closed (waiting for the next one). */
  readonly current: Rpc<Remote, Incoming, Outgoing> | null;
  /** Whether calls can go out now (an rpc is attached and open). */
  readonly connected: boolean;
  /** Uses `rpc` from now on; the one before is closed (its running calls reject with `RPC_CLOSED`). */
  attach(rpc: Rpc<Remote, Incoming, Outgoing>): void;
  /** Rejects the calls that wait with `reason`, and every later one until the next {@link attach}. */
  fail(reason: GitEditError): void;
  onDisconnect(listener: (reason: GitEditError) => void): Unsubscribe;
  onReconnect(listener: () => void): Unsubscribe;
  /** Closes the current rpc for good: waiting and later calls reject with `RPC_CLOSED`, `attach` is ignored. */
  close(): void;
}

export interface SwitchableRpcOptions {
  /** Diagnostic name (in error messages). */
  readonly name?: string;
  /** How long a call waits for a connection before it rejects with `RPC_CLOSED`. Default 30 s. */
  readonly waitMs?: number;
}

/** Default wait for the next connection: a restarted host is up in about a second, a loaded PC may take longer. */
export const SWITCHABLE_WAIT_MS = 30_000;

interface Waiter {
  resolve(rpc: Rpc<unknown, EventMap, EventMap>): void;
  reject(err: GitEditError): void;
}

export function createSwitchableRpc<Remote extends object, Incoming extends EventMap = EventMap, Outgoing extends EventMap = EventMap>(
  o: SwitchableRpcOptions = {},
): SwitchableRpc<Remote, Incoming, Outgoing> {
  type R = Rpc<Remote, Incoming, Outgoing>;
  const name = o.name ?? 'rpc';
  const waitMs = o.waitMs ?? SWITCHABLE_WAIT_MS;
  let current: R | null = null;
  let attachments = 0;
  let failure: GitEditError | null = null;
  let closedForGood = false;
  const waiters = new Set<Waiter>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  /** Per event name, the dispatcher on the current rpc. */
  let offs: Unsubscribe[] = [];
  let offClose: Unsubscribe = () => {};
  const disconnectListeners = new Set<(reason: GitEditError) => void>();
  const reconnectListeners = new Set<() => void>();

  const dispatch = (event: string) => (payload: unknown) => {
    for (const l of Array.from(listeners.get(event) ?? [])) {
      try {
        l(payload);
      } catch (err) {
        console.error(`[${name}] event listener for "${event}" failed`, err);
      }
    }
  };
  const subscribe = (rpc: R, event: string) => offs.push((rpc as unknown as Rpc<unknown, EventMap>).on(event, dispatch(event)));

  const closedError = (method: string) => new GitEditError('RPC_CLOSED', `Connection "${name}" is closed (calling "${method}").`, { details: { method } });

  /** The rpc to call: the open one now, or the next one attached. */
  const connection = (method: string, args: readonly unknown[]): Promise<R> => {
    if (current && !current.closed) return Promise.resolve(current);
    if (closedForGood) return Promise.reject(closedError(method));
    if (failure) return Promise.reject(failure);
    const signal = signalIn(args);
    if (signal?.aborted) return Promise.reject(new GitEditError('CANCELLED', 'The caller cancelled the operation.'));
    return new Promise<R>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        waiters.delete(waiter);
      };
      const waiter: Waiter = {
        resolve: (rpc) => {
          done();
          resolve(rpc as unknown as R);
        },
        reject: (err) => {
          done();
          reject(err);
        },
      };
      const onAbort = () => waiter.reject(new GitEditError('CANCELLED', 'The caller cancelled the operation.'));
      const timer = setTimeout(
        () => waiter.reject(new GitEditError('RPC_CLOSED', `Connection "${name}" did not come back in time (calling "${method}").`, { details: { method } })),
        waitMs,
      );
      signal?.addEventListener('abort', onAbort, { once: true });
      waiters.add(waiter);
    });
  };

  const remote = new Proxy(
    {},
    {
      get(_t, method) {
        if (typeof method !== 'string' || method === 'then') return undefined;
        return async (...args: unknown[]) => {
          const rpc = await connection(method, args);
          return (rpc.remote as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args);
        };
      },
    },
  ) as RemoteApi<Remote>;

  return {
    remote,
    notify(method, ...args) {
      if (current && !current.closed) current.notify(method, ...args);
    },
    emit(event, payload) {
      if (current && !current.closed) current.emit(event, payload);
    },
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        listeners.set(event, (set = new Set()));
        if (current) subscribe(current, event);
      }
      const l = listener as (payload: unknown) => void;
      set.add(l);
      return () => {
        set.delete(l);
      };
    },
    get current() {
      return current;
    },
    get connected() {
      return current !== null && !current.closed;
    },
    attach(rpc) {
      if (closedForGood) {
        rpc.close();
        return;
      }
      const before = current;
      offClose();
      for (const off of offs) off();
      offs = [];
      current = rpc;
      failure = null;
      for (const event of listeners.keys()) subscribe(rpc, event);
      offClose = rpc.onClose((reason) => {
        if (current !== rpc) return;
        for (const l of Array.from(disconnectListeners)) l(reason);
      });
      if (before && before !== rpc) before.close();
      if (!rpc.closed) for (const w of Array.from(waiters)) w.resolve(rpc as unknown as Rpc<unknown, EventMap, EventMap>);
      if (++attachments > 1) for (const l of Array.from(reconnectListeners)) l();
    },
    fail(reason) {
      failure = reason;
      for (const w of Array.from(waiters)) w.reject(reason);
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => {
        disconnectListeners.delete(listener);
      };
    },
    onReconnect(listener) {
      reconnectListeners.add(listener);
      return () => {
        reconnectListeners.delete(listener);
      };
    },
    close() {
      if (closedForGood) return;
      closedForGood = true;
      offClose();
      for (const off of offs) off();
      offs = [];
      current?.close();
      for (const w of Array.from(waiters)) w.reject(new GitEditError('RPC_CLOSED', `Connection "${name}" was closed.`));
      disconnectListeners.clear();
      reconnectListeners.clear();
    },
  };
}

/** The AbortSignal among the arguments where {@link createRpc} bridges one: top level, or a property of a top-level object. */
function signalIn(args: readonly unknown[]): AbortSignal | undefined {
  for (const a of args) {
    if (isAbortSignal(a)) return a;
    if (typeof a === 'object' && a !== null && !Array.isArray(a)) {
      for (const v of Object.values(a)) if (isAbortSignal(v)) return v;
    }
  }
  return undefined;
}

function isAbortSignal(v: unknown): v is AbortSignal {
  return typeof AbortSignal !== 'undefined' && v instanceof AbortSignal;
}
