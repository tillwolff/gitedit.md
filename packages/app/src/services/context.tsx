import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AppServices, Invalidation, Observable } from './types';

/**
 * Services are injected through React context so the same app runs with the mock (dev:web, tests, gallery) and the
 * real desktop implementation.
 */
const ServicesContext = createContext<AppServices | null>(null);

export function ServicesProvider({ services, children }: { services: AppServices; children: ReactNode }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): AppServices {
  const s = useContext(ServicesContext);
  if (!s) throw new Error('useServices() outside <ServicesProvider>');
  return s;
}

/** Subscribes to an {@link Observable} (identity-stable snapshots → no extra renders). */
export function useObservable<T>(obs: Observable<T>): T {
  return useSyncExternalStore(obs.subscribe, obs.get, obs.get);
}

export type QueryState<T> =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly value: T;
      /** A refetch (an invalidation or `refresh()`) is in flight: `value` may be stale until it settles. */
      readonly refreshing: boolean;
    }
  | { readonly status: 'error'; readonly error: unknown };

/** The services' clock, read again every 30 s so relative times ("2 min ago", "Fetched 4 min ago") stay current. */
export function useNow(services: AppServices): Date {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);
  return clock(services, tick);
}

/** Reads the clock; `tick` makes the dependency explicit for the React Compiler. */
function clock(services: AppServices, tick: number): Date {
  void tick;
  return services.app.info.now();
}

/**
 * Fetches on-demand data and refetches when a matching invalidation arrives. `key` changes restart the query. While a
 * refetch or a restart runs the last value stays (`refreshing` is true from the render that starts it).
 * Usage: `const page = useQuery(() => services.pages.view(path), [path], (i) => i.scope === 'page' && i.path === path)`.
 */
export function useQuery<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  invalidatedBy?: (i: Invalidation) => boolean,
): QueryState<T> & { refresh(): void } {
  const services = useServices();
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  // The state remembers the deps and refetch it settled for, so `refreshing` is known without an extra render.
  const key = [...deps, tick];
  const [state, setState] = useState<{ readonly q: Settled<T>; readonly key: readonly unknown[] | null }>({ q: { status: 'loading' }, key: null });

  useEffect(() => {
    const controller = new AbortController();
    setState((s) => (s.q.status === 'ready' ? s : { q: { status: 'loading' }, key: s.key }));
    fetcher(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setState({ q: { status: 'ready', value }, key });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ q: { status: 'error', error }, key });
      },
    );
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  useEffect(() => {
    if (!invalidatedBy) return;
    return services.invalidations.subscribe((i) => {
      if (i.scope === 'all' || invalidatedBy(i)) refresh();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [services, refresh, ...deps]);

  const { q } = state;
  return q.status === 'ready' ? { ...q, refreshing: !sameKey(state.key, key), refresh } : { ...q, refresh };
}

const sameKey = (a: readonly unknown[] | null, b: readonly unknown[]) => a !== null && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

type Settled<T> = { readonly status: 'loading' } | { readonly status: 'ready'; readonly value: T } | { readonly status: 'error'; readonly error: unknown };
