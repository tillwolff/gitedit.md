import { GitEditError, type Unsubscribe } from '@gitedit/platform';
import type { EventMap, RemoteApi, Rpc } from '@gitedit/rpc';

// oxlint-disable-next-line typescript/no-explicit-any -- any Rpc, whatever its API and events
type AnyRpc = Rpc<any, any, any>;

/** What {@link deferWorkers}' `start` returns: the workers' connections and when they have their host ports. */
export interface StartedWorkers<W extends Record<string, AnyRpc>> {
  readonly workers: W;
  /** Resolves once the workers that need the repo worker have their ports (`attachHost`). */
  readonly ready: Promise<void>;
}

/** {@link deferWorkers}' result. */
export interface DeferredWorkers<W extends Record<string, AnyRpc>> {
  /** Stand-ins for the workers' connections, to hand to the services; the first use of any of them starts them all. */
  readonly workers: W;
  /** Starts the workers now (once); resolves when they have their host ports. */
  start(): Promise<void>;
  /** Whether they were started. */
  readonly started: boolean;
}

/**
 * The web app's workspace, markdown and checks workers, started on first use instead of with the page (F58, the
 * first-load budget): the start page (WebStart, WebOpenRepo, WebSignIn) never calls them, so a first visit downloads
 * and runs only the repo worker. Opening a repository is their first use (`workspace.open`), and from then on they
 * run as before.
 *
 * `names` are the workers' keys; `start` creates the real connections; it runs once, at the first call, `notify` or `emit` on any stand-in (or
 * `start()`). Listeners added with `on` and `onClose` before that are attached to the real connections as soon as they
 * exist, before any call reaches a worker, so no event is missed. Calls wait for `ready` (the host ports), as the
 * services' own calls wait for `RealServicesDeps.ready`; so the services get no `ready` of their own and their calls on
 * the start page never start the workers. A stand-in closed before its worker started rejects its calls with
 * `RPC_CLOSED` and tells its close listeners at once, like a closed connection. When `start` throws, every call rejects
 * with its error and it is not run again.
 */
export function deferWorkers<W extends Record<string, AnyRpc>>(
  names: readonly (keyof W & string)[],
  start: () => StartedWorkers<W>,
  o: { onStart?: () => void } = {},
): DeferredWorkers<W> {
  let real: StartedWorkers<W> | null = null;
  const listeners = new Map<
    keyof W,
    { on: Set<[string, (payload: unknown) => void, { off?: Unsubscribe }]>; close: Set<[(reason: GitEditError) => void, { off?: Unsubscribe }]> }
  >();
  const closedEarly = new Set<keyof W>();
  /** Why `start` threw: it is not run again (each run would make more workers), and every call rejects with it. */
  let failed: { readonly error: unknown } | null = null;

  const boot = (): StartedWorkers<W> => {
    if (real) return real;
    if (failed) throw failed.error;
    try {
      real = start();
    } catch (error) {
      failed = { error };
      throw error;
    }
    real.ready.catch(() => {});
    for (const [key, l] of listeners) {
      const rpc = real.workers[key]!;
      for (const entry of l.on) entry[2].off = rpc.on(entry[0], entry[1]);
      for (const entry of l.close) entry[1].off = rpc.onClose(entry[0]);
    }
    // A stand-in closed before the start: its worker is made with the others and closed at once (its listeners heard it).
    for (const key of closedEarly) real.workers[key]!.close();
    o.onStart?.();
    return real;
  };
  const closedError = (key: keyof W) => new GitEditError('RPC_CLOSED', `The ${String(key)} worker's connection is closed.`);
  /** The real connection once it has its host port. */
  const whenReady = async (key: keyof W): Promise<AnyRpc> => {
    if (closedEarly.has(key)) throw closedError(key);
    const r = boot();
    await r.ready;
    return r.workers[key]!;
  };

  const standIn = (key: keyof W): AnyRpc => {
    const l = {
      on: new Set<[string, (payload: unknown) => void, { off?: Unsubscribe }]>(),
      close: new Set<[(reason: GitEditError) => void, { off?: Unsubscribe }]>(),
    };
    listeners.set(key, l);
    const remote = new Proxy({} as RemoteApi<unknown>, {
      get(_, method) {
        // Not a method: `then` (awaiting the proxy), symbols (inspection).
        if (typeof method !== 'string' || method === 'then') return undefined;
        return async (...args: unknown[]) => {
          const rpc = await whenReady(key);
          return (rpc.remote as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args);
        };
      },
    });
    return {
      remote,
      notify(method: string, ...args: unknown[]) {
        void whenReady(key).then(
          (rpc) => rpc.notify(method, ...(args as never[])),
          () => {},
        );
      },
      emit(event: string, payload: unknown) {
        void whenReady(key).then(
          (rpc) => rpc.emit(event, payload),
          () => {},
        );
      },
      on(event: string, listener: (payload: unknown) => void): Unsubscribe {
        const entry: [string, (payload: unknown) => void, { off?: Unsubscribe }] = [event, listener, {}];
        l.on.add(entry);
        if (real) entry[2].off = real.workers[key]!.on(event, listener);
        return () => {
          l.on.delete(entry);
          entry[2].off?.();
        };
      },
      get closed() {
        return real ? real.workers[key]!.closed : closedEarly.has(key);
      },
      onClose(listener: (reason: GitEditError) => void): Unsubscribe {
        const entry: [(reason: GitEditError) => void, { off?: Unsubscribe }] = [listener, {}];
        l.close.add(entry);
        if (real) entry[1].off = real.workers[key]!.onClose(listener);
        return () => {
          l.close.delete(entry);
          entry[1].off?.();
        };
      },
      close() {
        if (real) {
          real.workers[key]!.close();
          return;
        }
        if (closedEarly.has(key)) return;
        closedEarly.add(key);
        // As a real connection does: its close listeners hear it now, and no event reaches it any more.
        const reason = closedError(key);
        const heard = [...l.close];
        l.on.clear();
        l.close.clear();
        for (const [listener] of heard) listener(reason);
      },
    } satisfies Rpc<unknown, EventMap, EventMap> as AnyRpc;
  };

  const workers = {} as Record<keyof W, AnyRpc>;
  for (const name of names) workers[name] = standIn(name);
  return {
    workers: workers as W,
    start: () => {
      try {
        return boot().ready;
      } catch (err) {
        return Promise.reject(err);
      }
    },
    get started() {
      return real !== null;
    },
  };
}
