import { isViewerEvent, OFFICE_VIEWER_CONNECT, type ViewerEvent, type ViewerRequest, type ViewerZoom } from '@gitedit/preview/viewer';
import type { OfficeFormat } from '@gitedit/preview';

/**
 * The app side of the Word and PowerPoint viewer (D-40): a pool of sandboxed frames on the viewer page
 * (`gitedit-render://office/index.html` on the desktop; another origin, its own process, no network). A view acquires
 * a frame for its slot, the frame moves there with `Element.moveBefore()` (its document stays alive) and goes back to
 * a parking spot when the view closes. Each frame keeps what it rendered under the file's content key, so opening an
 * unchanged file again is instant while the app runs; a changed file has another key. The pool prefers the frame that
 * already has the document, then the least recently used idle one; it keeps at most {@link MAX_IDLE_FRAMES} idle.
 *
 * The connection is the Mermaid sandbox's: one `postMessage` to the frame's exact origin hands over a MessageChannel
 * port; every event from the frame is validated. Without `moveBefore` (other browsers, test DOMs) a moved frame
 * reloads, forgets what it kept and connects again.
 */

export interface OfficeProgress {
  readonly stage: 'starting' | 'reading' | 'rendering';
  /** Slides rendered so far and in all (presentations); `null` while unknown. */
  readonly done: number | null;
  readonly total: number | null;
}

export interface OfficeHandlers {
  onProgress(p: OfficeProgress): void;
  onShown(r: { readonly pages: number }): void;
  onFailed(message: string): void;
  onScrolled?(ratio: number): void;
  onLink(url: string): void;
}

export interface OfficeShowRequest {
  readonly format: OfficeFormat;
  readonly key: string;
  readonly name: string;
  readonly data: Uint8Array;
}

/** One frame lent to a view. */
export interface OfficeSlot {
  show(req: OfficeShowRequest, handlers: OfficeHandlers): void;
  zoom(zoom: ViewerZoom): void;
  scroll(ratio: number): void;
  /** Gives the frame back (it keeps what it rendered). */
  release(): void;
}

export interface OfficeViewerHost {
  /** Lends a frame for `parent`, the one that already has `key` when there is one. */
  acquire(parent: HTMLElement, key: string): OfficeSlot;
  dispose(): void;
}

/** Idle frames kept warm (each with what it rendered). */
export const MAX_IDLE_FRAMES = 3;
const START_TIMEOUT_MS = 20_000;

type MovableParent = ParentNode & { moveBefore?: (node: Node, child: Node | null) => void };

function frameOrigin(url: string): string {
  const u = new URL(url, location.href);
  return u.origin !== 'null' ? u.origin : `${u.protocol}//${u.host}`;
}

interface Frame {
  readonly el: HTMLIFrameElement;
  port: MessagePort | null;
  /** Requests waiting for the connection. */
  queue: ViewerRequest[];
  kept: Set<string>;
  busy: boolean;
  lastUsed: number;
  handlers: OfficeHandlers | null;
  currentId: number;
  current: OfficeShowRequest | null;
  startTimer: ReturnType<typeof setTimeout> | null;
}

export function createOfficeViewerHost(url: string): OfficeViewerHost {
  const origin = frameOrigin(url);
  const frames: Frame[] = [];
  let parking: HTMLElement | null = null;
  let nextId = 1;
  let disposed = false;

  const park = (): HTMLElement => {
    if (parking?.isConnected) return parking;
    const p = document.createElement('div');
    p.className = 'ge-office-parking';
    p.setAttribute('aria-hidden', 'true');
    p.style.cssText = 'position:fixed;left:-20000px;top:0;width:1200px;height:900px;overflow:hidden;visibility:hidden;pointer-events:none';
    document.body.append(p);
    parking = p;
    return p;
  };

  const send = (f: Frame, req: ViewerRequest, transfer: Transferable[] = []) => {
    if (f.port) f.port.postMessage(req, transfer);
    else f.queue.push(req);
  };

  const onEvent = (f: Frame, e: ViewerEvent) => {
    switch (e.type) {
      case 'ready': {
        if (f.startTimer) clearTimeout(f.startTimer);
        f.startTimer = null;
        return;
      }
      case 'progress':
        if (e.id === f.currentId) f.handlers?.onProgress({ stage: e.stage, done: e.done, total: e.total });
        return;
      case 'shown':
        f.kept = new Set(e.kept);
        if (e.id === f.currentId) f.handlers?.onShown({ pages: e.pages });
        return;
      case 'missing':
        // The frame let the document go since: send it the bytes.
        f.kept.delete(e.key);
        if (e.id === f.currentId && f.current) sendShow(f, f.current, true);
        return;
      case 'failed':
        if (e.id === f.currentId) f.handlers?.onFailed(e.message);
        return;
      case 'link':
        f.handlers?.onLink(e.url);
        return;
      case 'scrolled':
        f.handlers?.onScrolled?.(e.ratio);
        return;
    }
  };

  const connect = (f: Frame) => {
    f.port?.close();
    f.port = null;
    f.kept = new Set();
    const channel = new MessageChannel();
    const port = channel.port1;
    port.addEventListener('message', (ev: MessageEvent) => {
      const msg = ev.data as unknown;
      if (!isViewerEvent(msg)) return;
      if (msg.type === 'ready' && !f.port) {
        f.port = port;
        const queued = f.queue;
        f.queue = [];
        for (const r of queued) port.postMessage(r);
      }
      onEvent(f, msg);
    });
    port.start();
    f.el.contentWindow?.postMessage({ type: OFFICE_VIEWER_CONNECT }, origin, [channel.port2]);
  };

  /** Starts (again) the time the frame has to say `ready`; a `ready` clears it. */
  const armStart = (f: Frame) => {
    if (f.startTimer) clearTimeout(f.startTimer);
    f.startTimer = setTimeout(() => {
      f.startTimer = null;
      if (!f.port) f.handlers?.onFailed('The document viewer did not start.');
    }, START_TIMEOUT_MS);
  };

  const create = (): Frame => {
    const el = document.createElement('iframe');
    el.title = 'Document viewer';
    el.className = 'ge-office-frame';
    el.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    el.setAttribute('referrerpolicy', 'no-referrer');
    const f: Frame = { el, port: null, queue: [], kept: new Set(), busy: false, lastUsed: 0, handlers: null, currentId: 0, current: null, startTimer: null };
    // Every load (the first, and a reload when the frame could not be moved) connects anew.
    el.addEventListener('load', () => {
      if (!disposed) connect(f);
    });
    armStart(f);
    el.src = url;
    park().append(el);
    frames.push(f);
    return f;
  };

  const move = (parent: HTMLElement, f: Frame) => {
    if (f.el.parentNode === parent) return;
    const p = parent as MovableParent;
    if (typeof p.moveBefore === 'function' && parent.isConnected && f.el.isConnected) {
      try {
        p.moveBefore(f.el, null);
        return;
      } catch {
        /* falls back to a plain insert below */
      }
    }
    // A plain insert reloads the frame: it reconnects on load and has kept nothing, and has the start time again to say
    // `ready` (a reload that never does would leave the view starting for ever).
    f.port?.close();
    f.port = null;
    f.kept = new Set();
    armStart(f);
    parent.append(f.el);
  };

  const sendShow = (f: Frame, req: OfficeShowRequest, withData: boolean) => {
    // A copy: the view keeps its bytes, the frame gets its own.
    const data = withData ? req.data.slice().buffer : null;
    send(f, { type: 'show', id: f.currentId, format: req.format, key: req.key, name: req.name, data }, data ? [data] : []);
  };

  const trim = () => {
    const idle = frames.filter((f) => !f.busy).sort((a, b) => b.lastUsed - a.lastUsed);
    for (const f of idle.slice(MAX_IDLE_FRAMES)) {
      frames.splice(frames.indexOf(f), 1);
      f.port?.close();
      if (f.startTimer) clearTimeout(f.startTimer);
      f.el.remove();
    }
  };

  return {
    acquire(parent, key) {
      const idle = frames.filter((f) => !f.busy);
      const f = idle.find((x) => x.kept.has(key)) ?? idle.sort((a, b) => a.lastUsed - b.lastUsed)[0] ?? create();
      f.busy = true;
      f.lastUsed = Date.now();
      move(parent, f);
      let released = false;
      return {
        show(req, handlers) {
          if (released) return;
          f.handlers = handlers;
          f.currentId = nextId++;
          f.current = req;
          handlers.onProgress({ stage: f.port ? 'reading' : 'starting', done: null, total: null });
          sendShow(f, req, !f.kept.has(req.key));
        },
        zoom(zoom) {
          if (!released) send(f, { type: 'zoom', zoom });
        },
        scroll(ratio) {
          if (!released) send(f, { type: 'scroll', ratio: Math.min(1, Math.max(0, ratio)) });
        },
        release() {
          if (released) return;
          released = true;
          send(f, { type: 'hide' });
          f.handlers = null;
          f.current = null;
          f.currentId = 0;
          f.busy = false;
          f.lastUsed = Date.now();
          if (!disposed) move(park(), f);
          trim();
        },
      };
    },
    dispose() {
      disposed = true;
      for (const f of frames) {
        f.port?.close();
        if (f.startTimer) clearTimeout(f.startTimer);
        f.el.remove();
      }
      frames.length = 0;
      parking?.remove();
    },
  };
}

const hosts = new Map<string, OfficeViewerHost>();

/** The one pool of the viewer at `url` for this window. */
export function officeViewerHost(url: string): OfficeViewerHost {
  let h = hosts.get(url);
  if (!h) {
    h = createOfficeViewerHost(url);
    hosts.set(url, h);
  }
  return h;
}
