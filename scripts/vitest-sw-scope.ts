/**
 * A small fake of a service worker's global scope for running `src/sw.ts` in Node (#188): the Cache API in memory,
 * `fetch` from a table, and the scope's event listeners, so a test can send `install`, `activate` and `fetch` events and
 * see what the worker answered and kept. `sw.ts` runs its logic at the top level against `globalThis`, so the fakes are
 * installed as globals before each fresh import. Shared by apps/web and apps/web-sandbox (their `test/sw-scope.ts` bind
 * their own origin).
 */
import { vi } from 'vitest';

/** A whole answer of this origin, as `fetch` gives it (`Response.type` is `default` for one made in Node). */
export function basic(body: string, init: ResponseInit = {}, o: { readonly redirected?: boolean; readonly type?: ResponseType } = {}): Response {
  const r = new Response(body, { status: 200, ...init });
  Object.defineProperty(r, 'type', { value: o.type ?? 'basic' });
  Object.defineProperty(r, 'redirected', { value: o.redirected ?? false });
  return r;
}

const keyOf = (origin: string, request: Request | string): string => (typeof request === 'string' ? new URL(request, origin).href : request.url);

interface Kept {
  readonly body: ArrayBuffer;
  readonly status: number;
  readonly headers: [string, string][];
}

/** The Cache API in memory: caches listed in creation order, entries keyed by URL (queries count, as in browsers). */
export class FakeCaches {
  /** The service worker's origin: relative URLs resolve against it. */
  readonly origin: string;
  readonly stores = new Map<string, Map<string, Kept>>();
  readonly #pending: Promise<unknown>[] = [];
  /** `put` fails, as with a full quota. */
  failPuts = false;
  /** `keys` fails. */
  failKeys = false;

  constructor(origin: string) {
    this.origin = origin;
  }

  /** Fills cache `name` with `entries` (path or URL to body). */
  seed(cacheName: string, entries: Record<string, string>): this {
    const store = this.#store(cacheName);
    for (const [path, body] of Object.entries(entries))
      store.set(keyOf(this.origin, path), { body: new TextEncoder().encode(body).buffer as ArrayBuffer, status: 200, headers: [] });
    return this;
  }

  /** The URLs kept in cache `name` (paths of this origin), sorted. */
  paths(cacheName: string): string[] {
    return [...(this.stores.get(cacheName)?.keys() ?? [])]
      .map((u) => {
        const url = new URL(u);
        return url.origin === this.origin ? url.href.slice(url.origin.length) : u;
      })
      .sort();
  }

  /** Waits for the puts the worker started without waiting for them (`keep`). */
  async idle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
      await Promise.allSettled(this.#pending);
    }
  }

  #store(cacheName: string): Map<string, Kept> {
    let s = this.stores.get(cacheName);
    if (!s) this.stores.set(cacheName, (s = new Map()));
    return s;
  }

  #cache(cacheName: string) {
    const store = this.#store(cacheName);
    const match = async (request: Request | string) => {
      const k = store.get(keyOf(this.origin, request));
      return k ? basic(new TextDecoder().decode(k.body), { status: k.status, headers: k.headers }) : undefined;
    };
    const put = async (request: Request | string, response: Response) => {
      if (this.failPuts) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      const headers: [string, string][] = [];
      response.headers.forEach((value, name) => headers.push([name, value]));
      const kept: Kept = { body: await response.arrayBuffer(), status: response.status, headers };
      store.set(keyOf(this.origin, request), kept);
    };
    return {
      match,
      put: (request: Request | string, response: Response) => {
        const p = put(request, response);
        this.#pending.push(p);
        return p;
      },
      addAll: async (requests: readonly string[]) => {
        const answers = await Promise.all(requests.map((r) => (globalThis.fetch as (r: string) => Promise<Response>)(r)));
        if (answers.some((a) => !a.ok)) throw new TypeError('addAll: a request failed');
        await Promise.all(answers.map((a, i) => put(requests[i]!, a)));
      },
    };
  }

  readonly api = {
    open: async (cacheName: string) => this.#cache(cacheName),
    keys: async () => {
      if (this.failKeys) throw new DOMException('The operation is insecure.', 'SecurityError');
      return [...this.stores.keys()];
    },
    delete: async (cacheName: string) => this.stores.delete(cacheName),
    match: async (request: Request | string, o: { readonly cacheName?: string } = {}) => {
      for (const cacheName of o.cacheName !== undefined ? [o.cacheName] : [...this.stores.keys()]) {
        if (!this.stores.has(cacheName)) continue;
        const hit = await this.#cache(cacheName).match(request);
        if (hit) return hit;
      }
      return undefined;
    },
  };
}

export interface SwRequestOptions {
  readonly method?: string;
  readonly mode?: string;
  readonly destination?: string;
  readonly headers?: Record<string, string>;
}

/** A request to `origin` as a service worker sees it (Node's `Request` refuses `mode: 'navigate'`). */
export function swRequest(origin: string, path: string, o: SwRequestOptions = {}): Request {
  return {
    url: new URL(path, origin).href,
    method: o.method ?? 'GET',
    mode: o.mode ?? 'cors',
    destination: o.destination ?? '',
    headers: new Headers(o.headers),
  } as unknown as Request;
}

type Listener = (e: unknown) => void;

export interface Dispatched {
  /** What the worker answered (`respondWith`), `undefined` when it left the request to the browser. */
  readonly response: Promise<Response> | undefined;
  /** Everything it asked the browser to wait for (`waitUntil`), settled. */
  readonly done: Promise<PromiseSettledResult<unknown>[]>;
}

/**
 * Installs the fakes as globals (`globals`: the build-time constants and anything else) and imports `load()` afresh; the
 * worker runs at `caches.origin`.
 */
export async function startWorker(o: {
  readonly caches: FakeCaches;
  readonly network: (url: string, request: Request | string) => Response | Promise<Response>;
  readonly globals: Readonly<Record<string, unknown>>;
  readonly scope?: Readonly<Record<string, unknown>>;
  readonly load: () => Promise<unknown>;
}) {
  vi.resetModules();
  const { origin } = o.caches;
  const listeners = new Map<string, Listener[]>();
  const skipWaiting = vi.fn(async () => {});
  const fetch = vi.fn(async (input: Request | string) => o.network(keyOf(origin, input), input));
  for (const [global, value] of Object.entries(o.globals)) vi.stubGlobal(global, value);
  vi.stubGlobal('addEventListener', (type: string, l: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), l]));
  vi.stubGlobal('location', { origin });
  vi.stubGlobal('skipWaiting', skipWaiting);
  vi.stubGlobal('caches', o.caches.api);
  vi.stubGlobal('fetch', fetch);
  for (const [global, value] of Object.entries(o.scope ?? {})) vi.stubGlobal(global, value);
  await o.load();

  const dispatch = (type: string, fields: Record<string, unknown> = {}): Dispatched => {
    const waits: Promise<unknown>[] = [];
    let response: Promise<Response> | undefined;
    const e = {
      type,
      ...fields,
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
      respondWith: (r: Promise<Response>) => {
        if (response) throw new Error('respondWith called twice');
        response = r;
      },
    };
    for (const l of listeners.get(type) ?? []) l(e);
    return { response, done: Promise.allSettled(waits) };
  };

  return {
    fetch,
    skipWaiting,
    install: () => dispatch('install').done,
    activate: () => dispatch('activate').done,
    request: (req: Request, fields: Record<string, unknown> = {}) => dispatch('fetch', { request: req, ...fields }),
    message: (data: unknown) => dispatch('message', { data, origin }).done,
  };
}

/** A network that is down: every request fails as `fetch` does offline. */
export const offline = (): never => {
  throw new TypeError('Failed to fetch');
};
