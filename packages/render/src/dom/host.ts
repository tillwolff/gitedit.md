import { GitEditError, type Disposable } from '@gitedit/platform';
import { hashString, LruCache } from '../hash';
import {
  describeMermaid,
  isMermaidSandboxResponse,
  MERMAID_CONNECT,
  MERMAID_MAX_SOURCE,
  MERMAID_VERSION,
  type MermaidSandboxError,
  type MermaidSandboxRequest,
  type MermaidSandboxResponse,
} from '../mermaid';
import type { MermaidRenderer, MermaidRenderRequest, MermaidRenderResult, Theme } from '../types';
import { purifySvg } from './purify';

/**
 * The app side of the Mermaid sandbox (FR-MD-04, NFR-07, D-16): a hidden cross-origin
 * iframe on the render scheme (desktop: `gitedit-render://mermaid/index.html`) that receives one end of a
 * MessageChannel through a single `postMessage` addressed to the frame's exact origin (never `'*'`). Requests and
 * replies are validated; SVG from the frame goes through DOMPurify in this realm before anyone inserts it (into a
 * shadow root, see `mountMermaidFigure`). Results are cached by hash of code + theme + Mermaid version.
 *
 * The frame is created lazily on the first render and kept warm; requests are queued until it reports `ready`.
 * Every request has a timeout (default 10 s); a frame that never becomes ready fails all requests with a readable
 * error instead of hanging.
 */
export interface MermaidHostOptions {
  /** URL of the sandbox page, e.g. `gitedit-render://mermaid/index.html`. */
  readonly url: string;
  /** Per-request timeout. Default 10,000 ms. */
  readonly timeoutMs?: number;
  /** Where the hidden iframe goes. Default `document.body`. */
  readonly container?: HTMLElement;
  /** Cached diagrams (LRU). Default 200. */
  readonly cacheSize?: number;
}

interface Pending {
  readonly resolve: (r: MermaidSandboxResponse) => void;
  readonly reject: (e: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Origin of the sandbox URL; custom schemes registered as standard have a real origin in Chromium. */
export function frameOrigin(url: string): string {
  const u = new URL(url);
  return u.origin !== 'null' ? u.origin : `${u.protocol}//${u.host}`;
}

/** Schemes a sandbox page may come from: desktop's render scheme, the web sandbox origin, a local test server. */
const SANDBOX_PROTOCOLS: ReadonlySet<string> = new Set(['gitedit-render:', 'https:', 'http:']);

/**
 * Whether `url` may be loaded into the sandbox frame (FR-MD-04, NFR-07): an absolute `gitedit-render:` or http(s) URL
 * without credentials. Anything else (`javascript:`, `data:`, `blob:`, unparsable) never reaches the frame's `src`.
 */
export function isAllowedSandboxUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return SANDBOX_PROTOCOLS.has(u.protocol) && u.host !== '' && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

export function createMermaidHost(o: MermaidHostOptions): MermaidRenderer & Disposable & { readonly frame: HTMLIFrameElement | null } {
  const timeoutMs = o.timeoutMs ?? 10_000;
  const origin = frameOrigin(o.url);
  const cache = new LruCache<string, MermaidRenderResult>(o.cacheSize ?? 200);
  const inflight = new Map<string, Promise<MermaidRenderResult>>();
  const pending = new Map<number, Pending>();
  let frame: HTMLIFrameElement | null = null;
  let port: MessagePort | null = null;
  let ready: Promise<MessagePort> | null = null;
  let nextId = 1;
  let disposed = false;

  const connect = (): Promise<MessagePort> => {
    if (ready) return ready;
    ready = new Promise<MessagePort>((resolve, reject) => {
      const doc = (o.container ?? document.body).ownerDocument;
      const f = doc.createElement('iframe');
      frame = f;
      f.title = 'Diagram renderer';
      f.setAttribute('aria-hidden', 'true');
      f.tabIndex = -1;
      f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      f.setAttribute('referrerpolicy', 'no-referrer');
      f.className = 'ge-mermaid-sandbox';
      // Laid out (Mermaid measures text) but invisible and off screen.
      f.style.cssText = 'position:fixed;left:-10000px;top:0;width:1200px;height:800px;border:0;visibility:hidden;pointer-events:none';
      const timer = setTimeout(() => fail(new GitEditError('TIMEOUT', 'The diagram renderer did not start.', { retryable: true })), timeoutMs);
      const fail = (e: unknown) => {
        clearTimeout(timer);
        ready = null;
        f.remove();
        frame = null;
        reject(e);
      };
      f.addEventListener('load', () => {
        if (disposed) return;
        const channel = new MessageChannel();
        const p = channel.port1;
        p.addEventListener('message', (e: MessageEvent) => {
          const msg = e.data as unknown;
          if (!isMermaidSandboxResponse(msg)) return;
          if ('type' in msg && msg.type === 'ready') {
            clearTimeout(timer);
            port = p;
            resolve(p);
            return;
          }
          if (!('id' in msg)) return;
          const entry = pending.get(msg.id);
          if (!entry) return;
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        });
        p.start();
        f.contentWindow?.postMessage({ type: MERMAID_CONNECT }, origin, [channel.port2]);
      });
      // The frame runs scripts with its own origin: only a sandbox URL, and never this document's origin, where
      // `allow-scripts allow-same-origin` would let the frame reach into the app.
      const src = o.url;
      if (!isAllowedSandboxUrl(src) || origin === doc.defaultView?.location.origin) {
        fail(new GitEditError('INVALID_ARGUMENT', 'The diagram renderer address is not allowed.'));
        return;
      }
      f.src = src;
      (o.container ?? doc.body).append(f);
    });
    // Keep the rejection observable by callers only.
    ready.catch(() => undefined);
    return ready;
  };

  const request = async (
    req: MermaidSandboxRequest extends infer R ? (R extends unknown ? Omit<R, 'id'> : never) : never,
    signal?: AbortSignal,
  ): Promise<MermaidSandboxResponse> => {
    const p = await connect();
    const id = nextId++;
    return new Promise<MermaidSandboxResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new GitEditError('TIMEOUT', 'The diagram took too long to render.', { retryable: true }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      signal?.addEventListener(
        'abort',
        () => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          reject(new GitEditError('CANCELLED', 'Diagram rendering was cancelled.'));
        },
        { once: true },
      );
      p.postMessage({ ...req, id } as MermaidSandboxRequest);
    });
  };

  const toPage = (e: MermaidSandboxError, startLine: number): NonNullable<MermaidRenderResult['error']> => {
    const line = Math.max(1, startLine) + e.line - 1;
    return e.column === undefined ? { message: e.message, line, diagramLine: e.line } : { message: e.message, line, column: e.column, diagramLine: e.line };
  };

  const renderUncached = async (req: MermaidRenderRequest, signal?: AbortSignal): Promise<MermaidRenderResult> => {
    const ariaLabel = describeMermaid(req.source);
    if (req.source.length > MERMAID_MAX_SOURCE) {
      return { width: 0, height: 0, ariaLabel, error: { message: 'The diagram is too large to render.', line: req.startLine } };
    }
    const res = await request({ type: 'render', source: req.source, theme: req.theme }, signal);
    if ('type' in res) throw new GitEditError('INTERNAL', 'Unexpected reply from the diagram renderer.');
    if (!res.ok) return { width: 0, height: 0, ariaLabel, error: toPage(res.error, req.startLine) };
    const svg = res.svg ? purifySvg(res.svg) : undefined;
    return svg
      ? { svg, width: res.width ?? 0, height: res.height ?? 0, ariaLabel: res.ariaLabel || ariaLabel }
      : { width: 0, height: 0, ariaLabel, error: { message: 'The diagram renderer returned no image.', line: req.startLine } };
  };

  return {
    get frame() {
      return frame;
    },
    async render(req, opts = {}) {
      if (disposed) throw new GitEditError('CANCELLED', 'The diagram renderer was closed.');
      const key = mermaidCacheKey(req.source, req.theme);
      // Results are keyed by source; the page line of an error depends on where the fence is now.
      const atLine = (r: MermaidRenderResult): MermaidRenderResult =>
        r.error?.diagramLine !== undefined ? { ...r, error: { ...r.error, line: Math.max(1, req.startLine) + r.error.diagramLine - 1 } } : r;
      const hit = cache.get(key);
      if (hit) return atLine(hit);
      let p = inflight.get(key);
      if (!p) {
        p = renderUncached(req, opts.signal).finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      const result = await p;
      if (!result.error || result.error.diagramLine !== undefined) cache.set(key, result);
      return atLine(result);
    },
    async validate(source) {
      const res = await request({ type: 'parse', source });
      if ('type' in res || res.ok) return null;
      return { message: res.error.message, line: res.error.line, ...(res.error.column !== undefined ? { column: res.error.column } : {}) };
    },
    dispose() {
      disposed = true;
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new GitEditError('CANCELLED', 'The diagram renderer was closed.'));
      }
      pending.clear();
      port?.close();
      frame?.remove();
      frame = null;
      port = null;
      ready = null;
    },
  };
}

/** Cache key of a rendered diagram: hash of code + theme + Mermaid version. */
export function mermaidCacheKey(source: string, theme: Theme): string {
  return hashString(`${MERMAID_VERSION}\u0000${theme}\u0000${source}`);
}
