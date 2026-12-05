/**
 * Tiny, dependency-free reactive primitives used by every package and by the AppServices contract.
 *
 * - {@link Disposable}: something to release (watchers, subscriptions, sessions).
 * - {@link EventSource}: a stream of discrete events (no current value).
 * - {@link Observable}: a current value plus change notifications. `get()` returns an immutable snapshot that
 *   stays referentially identical until the value changes, so it plugs straight into React's
 *   `useSyncExternalStore(obs.subscribe, obs.get)`.
 *
 * Listeners are called synchronously, in subscription order. A listener that throws does not stop the others
 * (the error is reported through `reportListenerError`).
 */

export interface Disposable {
  dispose(): void;
}

export type Unsubscribe = () => void;

export interface EventSource<T> {
  subscribe(listener: (event: T) => void): Unsubscribe;
}

export interface Observable<T> {
  /** Current immutable snapshot. Identity changes only when the value changes. */
  get(): T;
  /** Called after every change with the new value. Not called on subscribe. */
  subscribe(listener: (value: T) => void): Unsubscribe;
}

let listenerErrorHandler: (err: unknown) => void = (err) => {
  console.error('[gitedit] listener failed', err);
};

/** Replaces the handler for errors thrown by listeners (tests use this to fail loudly). */
export function setListenerErrorHandler(handler: (err: unknown) => void): void {
  listenerErrorHandler = handler;
}

/** A multicast event emitter. */
export class Emitter<T> implements EventSource<T>, Disposable {
  #listeners = new Set<(event: T) => void>();
  #disposed = false;

  subscribe = (listener: (event: T) => void): Unsubscribe => {
    if (this.#disposed) return () => {};
    const wrapped = (e: T) => listener(e);
    this.#listeners.add(wrapped);
    return () => {
      this.#listeners.delete(wrapped);
    };
  };

  emit(event: T): void {
    for (const l of Array.from(this.#listeners)) {
      try {
        l(event);
      } catch (err) {
        listenerErrorHandler(err);
      }
    }
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  dispose(): void {
    this.#disposed = true;
    this.#listeners.clear();
  }
}

/** A mutable holder that implements {@link Observable}. Values should be treated as immutable. */
export class ValueStore<T> implements Observable<T> {
  #value: T;
  #emitter = new Emitter<T>();
  readonly #equals: (a: T, b: T) => boolean;

  constructor(initial: T, equals: (a: T, b: T) => boolean = Object.is) {
    this.#value = initial;
    this.#equals = equals;
  }

  get = (): T => this.#value;

  subscribe = (listener: (value: T) => void): Unsubscribe => this.#emitter.subscribe(listener);

  set(value: T): void {
    if (this.#equals(this.#value, value)) return;
    this.#value = value;
    this.#emitter.emit(value);
  }

  update(fn: (current: T) => T): void {
    this.set(fn(this.#value));
  }
}

/** A derived read-only observable. Recomputes lazily; `get()` is memoized on the source snapshot identity. */
export function mapObservable<S, T>(source: Observable<S>, project: (value: S) => T): Observable<T> {
  let lastSource: S | typeof UNSET = UNSET;
  let lastValue: T;
  const get = (): T => {
    const s = source.get();
    if (s !== lastSource) {
      lastSource = s;
      lastValue = project(s);
    }
    return lastValue;
  };
  return {
    get,
    subscribe(listener) {
      return source.subscribe(() => listener(get()));
    },
  };
}

/** A constant observable. */
export function constantObservable<T>(value: T): Observable<T> {
  return { get: () => value, subscribe: () => () => {} };
}

/** Collects disposables and releases them in reverse order. */
export class DisposableStore implements Disposable {
  #items: Disposable[] = [];
  #disposed = false;

  add<D extends Disposable>(d: D): D {
    if (this.#disposed) d.dispose();
    else this.#items.push(d);
    return d;
  }

  addUnsubscribe(fn: Unsubscribe): void {
    this.add({ dispose: fn });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const d of this.#items.reverse()) {
      try {
        d.dispose();
      } catch (err) {
        listenerErrorHandler(err);
      }
    }
    this.#items = [];
  }
}

/** Wraps a function as a {@link Disposable}. */
export function toDisposable(fn: () => void): Disposable {
  let done = false;
  return {
    dispose() {
      if (done) return;
      done = true;
      fn();
    },
  };
}

const UNSET: unique symbol = Symbol('unset');
