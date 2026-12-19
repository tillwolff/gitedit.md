/**
 * The network-level backstop for "Images from other websites: Click to load" (B7, Q-28, FR-ASSET-01, NFR-08).
 *
 * The renderer holds remote images back itself (`@gitedit/render/dom` and the editor's image node view never give an
 * image its URL before the user pressed its placeholder). This is the second line: main's request filter
 * (`restrictNetwork`) lets an `https:` image request from the app's own frames through only when
 * - the setting of the window that asks is "Load" ({@link RemoteImageBackstop.setMode}; each window sends what it
 *   shows, so a window that could not read the settings changes no other window), or
 * - the user loaded an image from that host (a placeholder pressed, "Load all images on this page"): the app names
 *   those images ({@link RemoteImageBackstop.allow}) before it gives them their URLs. Hosts, not single URLs, because
 *   a pressed image also loads its `<picture>` sources and `srcset` on the host its placeholder names; or
 * - it continues an allowed request: a redirect (same request id, or the exact address an allowed request was
 *   redirected to).
 *
 * Any other image request waits for the app's word: until the mode is known (at start-up, before the settings are
 * read) and for the moment between the app's `allow` and its request, which travel on different paths to main. A
 * request still not allowed after {@link REMOTE_IMAGE_WAIT_MS} is cancelled, so an image the renderer let through by
 * mistake shows as broken and makes no request.
 *
 * What it does not cover: images an AI edit added wait for a press whatever the setting says (FR-AI-13), which only
 * the renderer enforces; with "Load", main lets every `https:` image through as before.
 */
export type RemoteImageMode = 'load' | 'click-to-load';

/** How long an image request that is not (yet) allowed waits for the app's word before it is cancelled. */
export const REMOTE_IMAGE_WAIT_MS = 3000;

/** Bounds of the remembered request ids and redirect targets (oldest go first). */
const MAX_REMEMBERED = 4096;
/** Bounds of the allowed hosts and of the requests waiting at once (more are cancelled at once). */
const MAX_HOSTS = 10_000;
const MAX_WAITING = 2000;

export interface RemoteImageRequest {
  /** Electron's request id (`details.id`), the same across redirects. */
  readonly id: number;
  readonly url: string;
  /** The window's `webContents` id (`details.webContentsId`); absent: the strictest mode of the windows applies. */
  readonly windowId?: number;
}

export interface RemoteImageBackstop {
  /** The setting "Images from other websites" a window shows (it sends it when it reads or changes the setting). */
  setMode(windowId: number, mode: RemoteImageMode): void;
  /** The window closed: its mode is forgotten. */
  forget(windowId: number): void;
  /** Images the user loaded: their hosts may serve images from now on (for the rest of the session). */
  allow(urls: readonly string[]): void;
  /** Whether an app image request to an `https:` URL may go ahead; `done` is called once, maybe later. */
  decide(request: RemoteImageRequest, done: (allow: boolean) => void): void;
  /** `webRequest.onBeforeRedirect`: an allowed request moved to `redirectUrl`. */
  redirected(request: RemoteImageRequest & { readonly redirectUrl: string }): void;
  /** The mode for `windowId` (absent: for a request without one); `null` until the window sent it. */
  modeOf(windowId?: number): RemoteImageMode | null;
}

export interface RemoteImageBackstopOptions {
  /** Default {@link REMOTE_IMAGE_WAIT_MS}. */
  readonly waitMs?: number;
  readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

/** The host a URL is allowed by (lower case, with a non-default port), `null` for anything but `http(s)`. */
export function remoteImageHostKey(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** A URL as compared for redirects: parsed, without its fragment (a request never has one). */
function urlKey(url: string): string | null {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

/** A set that forgets its oldest entries beyond `max`. */
class BoundedSet<T> {
  readonly #items = new Set<T>();
  constructor(private readonly max: number) {}
  add(v: T): void {
    this.#items.delete(v);
    this.#items.add(v);
    while (this.#items.size > this.max) {
      const oldest = this.#items.values().next();
      if (oldest.done) break;
      this.#items.delete(oldest.value);
    }
  }
  has(v: T): boolean {
    return this.#items.has(v);
  }
}

export function createRemoteImageBackstop(o: RemoteImageBackstopOptions = {}): RemoteImageBackstop {
  const waitMs = o.waitMs ?? REMOTE_IMAGE_WAIT_MS;
  const set = o.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = o.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const modes = new Map<number, RemoteImageMode>();
  const modeOf = (windowId?: number): RemoteImageMode | null => {
    if (windowId !== undefined) return modes.get(windowId) ?? null;
    if (modes.size === 0) return null;
    return [...modes.values()].every((m) => m === 'load') ? 'load' : 'click-to-load';
  };
  const hosts = new BoundedSet<string>(MAX_HOSTS);
  const ids = new BoundedSet<number>(MAX_REMEMBERED);
  const redirects = new BoundedSet<string>(MAX_REMEMBERED);
  const waiting = new Set<{ readonly request: RemoteImageRequest; readonly done: (allow: boolean) => void; timer: unknown }>();

  const allowedNow = (r: RemoteImageRequest): boolean => {
    if (modeOf(r.windowId) === 'load' || ids.has(r.id)) return true;
    const host = remoteImageHostKey(r.url);
    if (host !== null && hosts.has(host)) return true;
    const key = urlKey(r.url);
    return key !== null && redirects.has(key);
  };
  const release = () => {
    for (const w of waiting) {
      if (!allowedNow(w.request)) continue;
      waiting.delete(w);
      clear(w.timer);
      ids.add(w.request.id);
      w.done(true);
    }
  };

  return {
    modeOf,
    setMode(windowId, next) {
      modes.set(windowId, next);
      release();
    },
    forget(windowId) {
      modes.delete(windowId);
    },
    allow(urls) {
      for (const url of urls) {
        const host = remoteImageHostKey(url);
        if (host !== null) hosts.add(host);
      }
      release();
    },
    decide(request, done) {
      if (allowedNow(request)) {
        ids.add(request.id);
        done(true);
        return;
      }
      if (waiting.size >= MAX_WAITING) {
        done(false);
        return;
      }
      const entry = { request, done, timer: null as unknown };
      entry.timer = set(() => {
        if (!waiting.delete(entry)) return;
        done(false);
      }, waitMs);
      waiting.add(entry);
    },
    redirected(r) {
      if (!ids.has(r.id)) return;
      const key = urlKey(r.redirectUrl);
      if (key !== null) redirects.add(key);
    },
  };
}
