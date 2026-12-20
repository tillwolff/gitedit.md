import { Emitter, GitEditError, type ErrorCode, type EventSource } from '@gitedit/platform';
import {
  drawioConfig,
  drawioPngExportRequest,
  drawioSvgExportRequest,
  parseDrawioAiMessage,
  parseDrawioMessage,
  pngFromDataUri,
  svgFromDataUri,
  type DrawioEvent,
  type DrawioPngExportOptions,
  type DrawioSvgExportOptions,
} from '../protocol';

/**
 * One draw.io instance in a cross-origin iframe (IMPLEMENTATION 3.9 `DrawioClient`, D-16, D-17, NFR-07). Clean-room
 * implementation of the JSON embed protocol:
 *
 * - The frame loads our entry page (`gitedit.html`) from the isolated draw.io origin with `sandbox="allow-scripts
 *   allow-same-origin"` and only `clipboard-write`. It asks for its configuration (`configure`), then says `init`.
 * - Incoming messages are accepted only when `event.source` is this frame, `event.origin` is the draw.io origin and
 *   the data parses as a known event ({@link parseDrawioMessage}); everything else is dropped.
 * - Outgoing messages go to the explicit origin, never `'*'`. Exports carry our own `gitEditId`, which draw.io echoes
 *   back; one request is in flight at a time, with a timeout that grows with the diagram
 *   ({@link drawioRequestTimeoutMs}), so a reply that never comes does not hold the next requests for long.
 * - draw.io's own `save` and `exit` events are only requests to GitEdit ({@link DrawioClient.events}): `save` (also
 *   Ctrl/Cmd+S) writes the diagram now, `exit` closes the editor (D-36: every change is written anyway).
 */
export type DrawioClientState = 'booting' | 'idle' | 'loading' | 'ready' | 'crashed' | 'disposed';

export type DrawioClientEvent =
  | { readonly type: 'state'; readonly state: DrawioClientState }
  /**
   * The diagram changed (draw.io `autosave`, sent with every change: uncompressed `mxfile` XML, the same as `getXml`
   * then). `currentPage`: index of the page open when it changed.
   */
  | { readonly type: 'change'; readonly xml: string; readonly currentPage?: number }
  /** draw.io asked to save (its own save action: GitEdit writes now) or a pass-through key asked for a GitEdit command. */
  | { readonly type: 'command'; readonly command: string }
  | { readonly type: 'open-link'; readonly href: string; readonly target?: string }
  /** The page shown or the selection changed (our AI shim, FR-AI-30 context chips). */
  | { readonly type: 'view'; readonly pageId: string | null; readonly pageName: string | null; readonly selected: number }
  | { readonly type: 'error'; readonly error: GitEditError };

export interface DrawioClientOptions {
  /** Full editor URL ({@link drawioEditorUrl}). */
  readonly url: string;
  /** Where the iframe is appended. */
  readonly container: HTMLElement;
  /** Accessible name of the frame. */
  readonly title?: string;
  /** Time until `init` (default 30 s; a cold boot takes 2–3 s). */
  readonly bootTimeoutMs?: number;
  /** Time per load / export request (default: {@link drawioRequestTimeoutMs} of the diagram's size). */
  readonly requestTimeoutMs?: number;
  /**
   * Whether draw.io focuses its frame itself when it starts and after each `load` (default `true`, the editor). A
   * frame nobody sees passes `false` ({@link drawioConfig}): it must never take focus from the open editor.
   */
  readonly autoFocus?: boolean;
}

/**
 * How long a load, merge or export may take before it fails with `TIMEOUT`: 10 s plus 1 s per 10 000 characters of
 * the diagram (a 20 KB diagram 12 s, 1 MB about 2 min; draw.io loads 100 KB in about 2 s on a fast computer). Requests
 * run one at a time, so a reply that never comes holds every request behind it until then (slow-disk audit, D-36).
 */
export function drawioRequestTimeoutMs(chars: number): number {
  return 10_000 + Math.ceil(Math.max(0, chars) / 10_000) * 1000;
}

/** Origin of the frame URL (relative URLs resolve against `base`); custom standard schemes have a real origin in Chromium. */
export function frameOrigin(url: string, base?: string): string {
  const u = new URL(url, base);
  return u.origin !== 'null' ? u.origin : `${u.protocol}//${u.host}`;
}

interface Pending {
  readonly id: string;
  readonly match: (e: DrawioEvent) => boolean;
  resolve(e: DrawioEvent): void;
  reject(err: GitEditError): void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class DrawioClient {
  readonly iframe: HTMLIFrameElement;
  readonly #origin: string;
  readonly #events = new Emitter<DrawioClientEvent>();
  readonly #requestTimeoutMs: number | null;
  readonly #autoFocus: boolean;
  /** Characters of the diagram draw.io holds (the last load, merge or change): what the timeouts scale with. */
  #size = 0;
  #state: DrawioClientState = 'booting';
  #pending: Pending | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #ready: Promise<void>;
  #seq = 0;
  readonly #ai = new Map<string, { resolve(v: unknown): void; reject(e: GitEditError): void; timer: ReturnType<typeof setTimeout> }>();
  readonly #onMessage = (e: MessageEvent) => this.#receive(e);

  constructor(o: DrawioClientOptions) {
    const doc = o.container.ownerDocument;
    this.#origin = frameOrigin(o.url, doc.baseURI);
    this.#requestTimeoutMs = o.requestTimeoutMs ?? null;
    this.#autoFocus = o.autoFocus ?? true;
    const f = doc.createElement('iframe');
    f.className = 'ge-drawio__frame';
    f.title = o.title ?? 'Diagram editor';
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    f.setAttribute('allow', 'clipboard-write');
    f.setAttribute('referrerpolicy', 'no-referrer');
    this.iframe = f;
    (doc.defaultView ?? window).addEventListener('message', this.#onMessage);
    this.#ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A late `init` finds nothing waiting: the client stays crashed (a crashed client is never reused).
        if (this.#pending?.timer === timer) this.#pending = null;
        this.#setState('crashed');
        reject(new GitEditError('TIMEOUT', 'The diagram editor did not start.', { retryable: true }));
      }, o.bootTimeoutMs ?? 30_000);
      this.#pending = {
        id: 'init',
        match: (e) => e.event === 'init',
        resolve: () => {
          clearTimeout(timer);
          this.#setState('idle');
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer,
      };
    });
    this.#ready.catch(() => {});
    f.src = o.url;
    o.container.appendChild(f);
  }

  get state(): DrawioClientState {
    return this.#state;
  }

  get events(): EventSource<DrawioClientEvent> {
    return this.#events;
  }

  /** Resolves once draw.io said `init` (rejects with `TIMEOUT` after the boot timeout). */
  ready(): Promise<void> {
    return this.#ready;
  }

  /** Loads a diagram (`mxfile` XML) with autosave events on; resolves with the XML draw.io loaded (its baseline). */
  load(xml: string): Promise<string> {
    return this.#enqueue(async () => {
      await this.#ready;
      this.#setState('loading');
      this.#size = xml.length;
      const e = await this.#request({ action: 'load', xml, autosave: 1 }, (m) => m.event === 'load');
      // draw.io fits the view to its container on load; a load that raced its first layout fits into 0 px (1% zoom).
      if (e.event === 'load' && e.containerHeight === 0) {
        await new Promise((r) => setTimeout(r, 100));
        await this.#request({ action: 'fit', maxScale: 1 }, (m) => m.event === 'fit').catch(() => {});
      }
      this.#setState('ready');
      return e.event === 'load' && e.xml !== undefined ? e.xml : xml;
    });
  }

  /**
   * Replaces the diagram with `xml` the way draw.io applies a remote change (embed action `merge`): the diff against
   * what was loaded is patched in, so the open page and the view stay where they are (FR-REPO-09 reload, D-28, D-36).
   * With local edits draw.io combines both; GitEdit wants the disk version then and falls back to
   * {@link DrawioClient.load}, as it does when this rejects (`CONFLICT`: draw.io cannot merge).
   */
  merge(xml: string): Promise<void> {
    return this.#enqueue(async () => {
      await this.#ready;
      this.#size = Math.max(this.#size, xml.length);
      const e = await this.#request({ action: 'merge', xml }, (m) => m.event === 'merge');
      if (e.event === 'merge' && e.error !== undefined) throw new GitEditError('CONFLICT', `The diagram editor could not take the new version: ${e.error}`);
    });
  }

  /** The current diagram as uncompressed `mxfile` XML (export format `xml`). */
  getXml(): Promise<string> {
    return this.#export({ format: 'xml' }).then((e) => {
      if (e.xml === undefined) throw new GitEditError('INTERNAL', 'The diagram editor returned no diagram.');
      return e.xml;
    });
  }

  /**
   * SVG with the diagram embedded (`xmlsvg`), plus the XML it embeds (all pages). The image shows `page` (default the
   * first page, FR-DIO-07) without switching the page the user sees; `currentPage` is the page open at export time.
   * The theme never follows the UI (Q-36).
   */
  async exportSvg(o: DrawioSvgExportOptions = {}): Promise<{ svg: string; xml: string; currentPage?: number }> {
    const msg = drawioSvgExportRequest(o);
    const e = await this.#export(msg);
    if (e.data === undefined || e.xml === undefined) throw new GitEditError('INTERNAL', 'The diagram editor returned no image.');
    return { svg: svgFromDataUri(e.data), xml: e.xml, ...(e.currentPage !== undefined ? { currentPage: e.currentPage } : {}) };
  }

  /**
   * PNG with the diagram embedded (`xmlpng`, scale {@link DRAWIO_PNG_SCALE}), plus the XML it embeds (all pages). The
   * image shows `page` (default the first page; `pageId` still works) without switching the visible page (FR-DIO-07).
   * `scale` is the scale draw.io drew it at: smaller than the one asked for when the image would have been over its
   * 64 megapixel canvas limit (B6).
   */
  async exportPng(o: DrawioPngExportOptions = {}): Promise<{ png: Uint8Array; xml: string; currentPage?: number; scale?: number }> {
    const msg = drawioPngExportRequest(o);
    const e = await this.#export(msg);
    if (e.data === undefined || e.xml === undefined) throw new GitEditError('INTERNAL', 'The diagram editor returned no image.');
    return {
      png: pngFromDataUri(e.data),
      xml: e.xml,
      ...(e.currentPage !== undefined ? { currentPage: e.currentPage } : {}),
      ...(e.message?.scale !== undefined ? { scale: e.message.scale } : {}),
    };
  }

  /**
   * Switches the editor between light and dark at once (Q-36, F24), through our shim (`webapp/gitedit/ai.js`,
   * draw.io's `EditorUi.setDarkMode`): the diagram, its undo history and the open page stay as they are. Rejects with
   * `UNSUPPORTED` when this draw.io cannot (the caller boots an instance with the other theme instead).
   */
  async setDark(dark: boolean): Promise<void> {
    await this.ai('theme', { dark });
  }

  /**
   * Runs a layout pass on the loaded diagram (embed action `layout`: an ELK preset such as `verticalFlow`, or
   * `libavoid` for edge routing; FR-AI-26) and resolves when it is done.
   */
  layout(spec: string): Promise<void> {
    return this.#enqueue(async () => {
      await this.#ready;
      await this.#request({ action: 'layout', layouts: spec }, (m) => m.event === 'layout');
    });
  }

  /**
   * A request to our AI shim (`webapp/gitedit/ai.js`): `read`, `patch`, `convert`, `prepare`, `shapes`, `reference`,
   * `hello`. Runs beside the embed protocol (plain-object messages, matched by id); rejects with the shim's error code
   * (`BUSY`, `NOT_FOUND`, `PARSE_ERROR`, `UNSUPPORTED`, …) as a {@link GitEditError}, and with `TIMEOUT` after
   * `timeoutMs`. Its default is a flat 30 s (or the client's `requestTimeoutMs`), whatever the request's size: callers
   * pass their own, e.g. {@link drawioRequestTimeoutMs} of the XML for requests that work on a whole page.
   */
  async ai<T>(type: string, payload: Readonly<Record<string, unknown>> = {}, timeoutMs = this.#requestTimeoutMs ?? 30_000): Promise<T> {
    await this.#ready;
    if (this.#state === 'disposed') throw new GitEditError('CANCELLED', 'The diagram editor was closed.');
    const id = `ai-${++this.#seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#ai.delete(id);
        reject(new GitEditError('TIMEOUT', 'The diagram editor did not answer in time.', { retryable: true }));
      }, timeoutMs);
      this.#ai.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      this.iframe.contentWindow?.postMessage({ ...payload, gitedit: 1, id, type }, this.#origin);
    });
  }

  /** Moves keyboard focus into the editor. */
  focus(): void {
    this.iframe.focus();
    this.iframe.contentWindow?.focus();
  }

  dispose(): void {
    if (this.#state === 'disposed') return;
    this.#setState('disposed');
    const p = this.#pending;
    this.#pending = null;
    if (p) {
      clearTimeout(p.timer);
      p.reject(new GitEditError('CANCELLED', 'The diagram editor was closed.'));
    }
    for (const p of this.#ai.values()) {
      clearTimeout(p.timer);
      p.reject(new GitEditError('CANCELLED', 'The diagram editor was closed.'));
    }
    this.#ai.clear();
    (this.iframe.ownerDocument.defaultView ?? window).removeEventListener('message', this.#onMessage);
    this.iframe.remove();
    this.#events.dispose();
  }

  #export(msg: Record<string, unknown>): Promise<Extract<DrawioEvent, { event: 'export' }>> {
    return this.#enqueue(async () => {
      await this.#ready;
      const id = `ge-${++this.#seq}`;
      const e = await this.#request({ action: 'export', ...msg, gitEditId: id }, (m) => m.event === 'export' && m.message?.gitEditId === id);
      return e as Extract<DrawioEvent, { event: 'export' }>;
    });
  }

  /** Runs requests one after another (one in flight per instance). */
  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => {});
    return next;
  }

  #request(msg: Record<string, unknown>, match: (e: DrawioEvent) => boolean): Promise<DrawioEvent> {
    if (this.#state === 'disposed') return Promise.reject(new GitEditError('CANCELLED', 'The diagram editor was closed.'));
    return new Promise<DrawioEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending?.timer === timer) this.#pending = null;
        reject(new GitEditError('TIMEOUT', 'The diagram editor did not answer in time.', { retryable: true }));
      }, this.#timeoutMs());
      this.#pending = { id: String(msg['gitEditId'] ?? msg['action']), match, resolve, reject, timer };
      this.#post(msg);
    });
  }

  #timeoutMs(): number {
    return this.#requestTimeoutMs ?? drawioRequestTimeoutMs(this.#size);
  }

  #post(msg: Record<string, unknown>): void {
    this.iframe.contentWindow?.postMessage(JSON.stringify(msg), this.#origin);
  }

  #setState(state: DrawioClientState): void {
    if (this.#state === state || this.#state === 'disposed') return;
    this.#state = state;
    this.#events.emit({ type: 'state', state });
  }

  #receive(evt: MessageEvent): void {
    if (this.#state === 'disposed') return;
    if (evt.source === null || evt.source !== this.iframe.contentWindow || evt.origin !== this.#origin) return;
    const ai = parseDrawioAiMessage(evt.data);
    if (ai) {
      if (ai.kind === 'view') {
        this.#events.emit({ type: 'view', ...ai.view });
        return;
      }
      const p = this.#ai.get(ai.id);
      if (!p) return;
      this.#ai.delete(ai.id);
      clearTimeout(p.timer);
      if (ai.ok) p.resolve(ai.result);
      else p.reject(new GitEditError(aiErrorCode(ai.error.code), ai.error.message, { retryable: ai.error.code === 'BUSY' }));
      return;
    }
    const e = parseDrawioMessage(evt.data);
    if (!e) return;
    if (e.event === 'configure') {
      this.#post({ action: 'configure', config: drawioConfig({ autoFocus: this.#autoFocus }) });
      return;
    }
    const p = this.#pending;
    if (p && p.match(e)) {
      this.#pending = null;
      clearTimeout(p.timer);
      p.resolve(e);
      return;
    }
    switch (e.event) {
      case 'autosave':
        this.#size = e.xml.length;
        this.#events.emit({ type: 'change', xml: e.xml, ...(e.currentPage !== undefined ? { currentPage: e.currentPage } : {}) });
        return;
      case 'save':
        this.#events.emit({ type: 'command', command: 'save' });
        return;
      case 'exit':
        this.#events.emit({ type: 'command', command: 'close' });
        return;
      case 'shortcut':
        this.#events.emit({ type: 'command', command: e.command });
        return;
      case 'openLink':
        this.#events.emit({ type: 'open-link', href: e.href, ...(e.target !== undefined ? { target: e.target } : {}) });
        return;
      default:
        return;
    }
  }
}

/** The app's error code for a code of the AI shim. */
function aiErrorCode(code: string): ErrorCode {
  switch (code) {
    case 'BUSY':
      return 'CONFLICT';
    case 'NOT_FOUND':
    case 'PARSE_ERROR':
    case 'UNSUPPORTED':
    case 'INVALID_ARGUMENT':
    case 'TIMEOUT':
      return code;
    default:
      return 'INTERNAL';
  }
}
