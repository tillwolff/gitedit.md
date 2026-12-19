import { GitEditError, isAbortError } from '@gitedit/platform';
import { MAX_CANVAS_SIDE, pngExportDownscaled } from '../png';
import { drawioEditorUrl, imageExportPage, type DrawioExportPage, type ImageExportPage } from '../protocol';
import type { ShapeIndexEntry } from '../shapes';
import { DrawioClient, drawioRequestTimeoutMs } from './client';

/**
 * The hidden draw.io **render instance** (IMPLEMENTATION 3.9 "Lifecycle", FR-DIO-06, FR-DIO-10): turns diagram XML
 * into images without showing an editor. Reusable for anything that needs a picture of a diagram that is not stored
 * as an image: plain `.drawio` files in pages and the diagram viewer, side-by-side previews of recovery drafts
 * against the disk version (D-28), and the visual diagram diff later.
 *
 * - One {@link DrawioClient} in an offscreen, `aria-hidden`, inert container (laid out at 1024×768 so draw.io never
 *   measures 0×0). It is the same sandboxed webapp as the editor, with its CSP, so rendering never reaches the network
 *   (FR-DIO-08, NFR-07); on the desktop from its own host (`base` is `drawioRenderBase` of the editor's), so it
 *   runs in its own process and never holds up the open editor (dev:web: the dev server, one origin). It never takes
 *   keyboard focus (`autoFocus: false`): draw.io focuses its frame when it starts and after every load, which took the
 *   keyboard from the open editor at each write (a label being typed, copy and paste).
 * - Started lazily on the first request, **disposed after `idleMs` without work** (default 60 s; not while
 *   {@link DrawioRenderer.keepAlive} holds it) and recycled after `maxLoads` diagrams (default 50) or after any failure
 *   (a crashed or timed-out instance is never reused).
 * - Requests run one at a time (`load` then `export` must not interleave); identical requests share one render, and
 *   results are cached by content hash (LRU, `cacheSize` entries), so re-rendering an unchanged diagram is free.
 * - The image shows the **first page** of the diagram unless asked for another (FR-DIO-07), drawn at 100 %
 *   (`DrawioExportSize.actualSize`), with the light theme (exports never follow the UI theme, Q-36) and no border
 *   unless asked. So it is byte for byte what the editor exports of that page at 100 %: the diagram editor's writes of
 *   `.drawio.svg` / `.drawio.png` render their image here (D-36), and so do conversions and AI writes.
 *
 * ```ts
 * const renderer = new DrawioRenderer({ base: services.diagrams.editorBase! });
 * const { svg } = await renderer.renderSvg(xml, { signal });
 * img.src = svgDataUrl(svg);
 * renderer.dispose();
 * ```
 */
export interface DrawioRendererOptions {
  /**
   * Base URL of the bundled webapp: on the desktop the render instance's own host (`gitedit-drawio://render/<version>/`,
   * `drawioRenderBase`), in dev:web the editor's (`/__drawio/<version>/`).
   */
  readonly base: string;
  /** Document that hosts the offscreen frame (default: the global `document`). */
  readonly document?: Document;
  /** Dispose the instance after this long without requests (ms, default 60 000; `0` keeps it until {@link DrawioRenderer.dispose}). */
  readonly idleMs?: number;
  /** Recycle the instance after this many loaded diagrams (default 50). */
  readonly maxLoads?: number;
  /** Rendered images kept in memory (default 64). */
  readonly cacheSize?: number;
  /** Boot timeout of a new instance (default 30 s). */
  readonly bootTimeoutMs?: number;
  /**
   * Timeout of one load, export, {@link DrawioRenderer.aiPrepare} or {@link DrawioRenderer.aiReference} (default:
   * {@link drawioRequestTimeoutMs} of the diagram's size, 30 s for a reference). Conversions and the shape index keep
   * their own.
   */
  readonly requestTimeoutMs?: number;
  /** Creates the instance (default: a {@link DrawioClient} in an offscreen container). Tests pass a fake. */
  readonly createClient?: () => DrawioRendererClient;
}

/** What the renderer needs from a draw.io instance (the subset of {@link DrawioClient} it uses). */
export interface DrawioRendererClient {
  ready(): Promise<void>;
  load(xml: string): Promise<string>;
  exportSvg(o: {
    readonly border?: number;
    readonly theme?: 'light' | 'dark' | 'auto';
    readonly transparent?: boolean;
    readonly page?: DrawioExportPage;
    readonly actualSize?: boolean;
  }): Promise<{ svg: string; xml: string }>;
  exportPng(o: {
    readonly border?: number;
    readonly scale?: number;
    readonly page?: DrawioExportPage;
    readonly background?: string;
    readonly transparent?: boolean;
    readonly actualSize?: boolean;
  }): Promise<{ png: Uint8Array; xml: string; scale?: number }>;
  /** The loaded diagram as uncompressed `mxfile` XML (AI writes of plain `.drawio` files). Optional for fakes. */
  getXml?(): Promise<string>;
  /** A layout pass on the loaded diagram (embed action `layout`). Optional for fakes. */
  layout?(spec: string): Promise<void>;
  /** A request to the AI shim (`webapp/gitedit/ai.js`). Optional for fakes. */
  ai?<T>(type: string, payload?: Readonly<Record<string, unknown>>, timeoutMs?: number): Promise<T>;
  dispose(): void;
}

export interface DrawioRenderOptions {
  /**
   * Export theme of an SVG (default `light`; exports never follow the UI theme, Q-36): `auto` draws draw.io's
   * adaptive `light-dark()` colours, which follow the reader's colour scheme (GitHub's dark mode; FR-DIO-09). PNGs are
   * always light.
   */
  readonly theme?: 'light' | 'dark' | 'auto';
  /** Border around the drawing in px (default 0). */
  readonly border?: number;
  /** No background, not even the page's own colour (default `false`; FR-DIO-09). */
  readonly transparent?: boolean;
  /** Stops waiting (`CANCELLED`). A render that already started still completes and is cached. */
  readonly signal?: AbortSignal;
  /**
   * Index of the page the image shows (default 0, the first page; FR-DIO-07). A page that is not the first is drawn
   * with its own background, as the editor exports it ({@link imageExportPage}); an index past the last page shows the
   * first page.
   */
  readonly page?: number;
  /** Keep the result in the cache (default `true`). Writes render every change once and never ask again: `false`. */
  readonly cache?: boolean;
}

/** An SVG render: the image (draw.io's `xmlsvg` export, so it embeds the diagram) and the XML it embeds. */
export interface DrawioSvgRender {
  readonly svg: string;
  readonly xml: string;
}

/** A PNG render (`xmlpng`, first page, the diagram in a text chunk) and the XML it embeds. */
export interface DrawioPngRender {
  readonly png: Uint8Array;
  readonly xml: string;
  /**
   * draw.io drew the image smaller than asked: it was over the browser's canvas limit (64 megapixels, or 16,384 px per
   * side) and draw.io lowered the scale without a word (B6). Only `true` is set.
   */
  readonly downscaled?: true;
}

type Job =
  | { readonly kind: 'svg'; readonly theme: 'light' | 'dark' | 'auto'; readonly border: number; readonly transparent: boolean; readonly page: number }
  | { readonly kind: 'png'; readonly border: number; readonly transparent: boolean; readonly scale: number; readonly page: number };

export class DrawioRenderer {
  readonly #o: DrawioRendererOptions;
  readonly #cache = new Map<string, DrawioSvgRender | DrawioPngRender>();
  readonly #inflight = new Map<string, Promise<DrawioSvgRender | DrawioPngRender>>();
  #client: DrawioRendererClient | null = null;
  #loads = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #pending = 0;
  #idle: ReturnType<typeof setTimeout> | null = null;
  /** {@link DrawioRenderer.keepAlive} holds. */
  #held = 0;
  #disposed = false;

  constructor(o: DrawioRendererOptions) {
    this.#o = o;
  }

  /** SVG of the diagram's first page (`xmlsvg`: the image embeds the XML, so it can be stored as `.drawio.svg`). */
  renderSvg(xml: string, o: DrawioRenderOptions = {}): Promise<DrawioSvgRender> {
    return this.#render(
      xml,
      { kind: 'svg', theme: o.theme ?? 'light', border: o.border ?? 0, transparent: o.transparent === true, page: o.page ?? 0 },
      o,
    ) as Promise<DrawioSvgRender>;
  }

  /** PNG of the diagram's first page (`xmlpng`: the XML travels in a text chunk, so it can be stored as `.drawio.png`). */
  renderPng(xml: string, o: DrawioRenderOptions & { readonly scale?: number } = {}): Promise<DrawioPngRender> {
    return this.#render(
      xml,
      { kind: 'png', border: o.border ?? 0, transparent: o.transparent === true, scale: o.scale ?? 1, page: o.page ?? 0 },
      o,
    ) as Promise<DrawioPngRender>;
  }

  /**
   * Keeps the instance running until the returned function is called (no idle disposal), and starts it now when none
   * runs (`start`, default `true`): an open diagram editor whose writes render their image here (`.drawio.svg` /
   * `.drawio.png`, D-36) holds it, so its first write, and a write after a long pause, do not wait for draw.io to boot.
   */
  keepAlive(o: { readonly start?: boolean } = {}): () => void {
    if (this.#disposed) return () => {};
    this.#held++;
    this.#stopIdleTimer();
    try {
      if (o.start !== false) this.#ensureClient();
    } catch {
      // No document to host the frame: the first render reports it.
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held--;
      if (this.#held === 0 && this.#pending === 0 && !this.#disposed) this.#startIdleTimer();
    };
  }

  /**
   * What draw.io writes for `xml` (FR-AI-26: a plain `.drawio` file the AI changed is loaded once and the XML draw.io
   * returns is written, uncompressed, as the editor's writes do).
   */
  exportXml(xml: string): Promise<string> {
    return this.#enqueue(async () => {
      const client = await this.#loaded(xml);
      if (!client.getXml) return xml;
      return client.getXml();
    });
  }

  /**
   * Lays out diagram XML (FR-AI-26, drawio-mcp's `postLayout` / `routing`): an ELK preset (`verticalFlow`,
   * `horizontalFlow`) and/or `libavoid` edge routing, run by the bundled draw.io; resolves with the new XML.
   */
  layout(xml: string, specs: readonly string[]): Promise<string> {
    return this.#enqueue(async () => {
      const client = await this.#loaded(xml);
      if (!client.layout || !client.getXml) throw new GitEditError('UNSUPPORTED', 'Layouts are not available here.');
      for (const spec of specs) await client.layout(spec);
      return client.getXml();
    });
  }

  /** draw.io's reference for writing diagrams (`webapp/gitedit/ai/`, FR-AI-42); `TIMEOUT` after 30 s (or `requestTimeoutMs`). */
  aiReference(topic: 'xml' | 'style' | 'mermaid' | 'csv'): Promise<string> {
    return this.#aiCall<string>('reference', { topic }, this.#o.requestTimeoutMs ?? 30_000);
  }

  /** The shape index of the bundled draw.io's sidebar libraries (FR-AI-42): built once per instance, a few seconds. */
  aiShapes(): Promise<readonly ShapeIndexEntry[]> {
    return this.#aiCall<readonly ShapeIndexEntry[]>('shapes', {}, 120_000);
  }

  /**
   * A page's `mxGraphModel` XML that an AI wrote, made ready the way draw.io's official MCP servers make theirs (D-43):
   * for `cells` null (a new diagram) draw.io's own `normalizeModel` on the whole page, otherwise its rules on `cells`
   * only (the cells an edit adds or changes), then `labelPerimeter` and the edge label gap and placement on those cells.
   * Edges move and containers grow here (the open diagram's own prepare leaves that to its `patch`, `live: true` in the
   * shim). Rejects with `PARSE_ERROR` when draw.io can not read the XML, `INVALID_ARGUMENT` when it is not
   * one page's model and `TIMEOUT` after the time a load of `xml` may take ({@link drawioRequestTimeoutMs}); otherwise
   * best effort: what draw.io cannot prepare comes back as it was, and XML that needs nothing byte for byte.
   */
  aiPrepare(xml: string, cells: readonly string[] | null): Promise<string> {
    return this.#aiCall<string>('prepare', { xml, cells }, this.#o.requestTimeoutMs ?? drawioRequestTimeoutMs(xml.length));
  }

  /** Mermaid or CSV to `mxGraphModel` XML, converted by the bundled draw.io (FR-AI-43). */
  aiConvert(source: { readonly mermaid: string } | { readonly csv: string }): Promise<string> {
    return this.#aiCall<string>('convert', source, 60_000);
  }

  #aiCall<T>(type: string, payload: Readonly<Record<string, unknown>>, timeoutMs?: number): Promise<T> {
    if (this.#disposed) return Promise.reject(cancelled());
    return this.#enqueue(async () => {
      if (this.#disposed) throw cancelled();
      const client = this.#ensureClient();
      if (!client.ai) throw new GitEditError('UNSUPPORTED', 'The diagram renderer has no AI support.');
      try {
        await client.ready();
        return await client.ai<T>(type, payload, timeoutMs);
      } catch (err) {
        if (err instanceof GitEditError && (err.code === 'TIMEOUT' || err.code === 'INTERNAL') && this.#client === client) this.#shutdown();
        throw err;
      }
    });
  }

  /** The instance with `xml` loaded (a recycled or failed instance is replaced first). */
  async #loaded(xml: string): Promise<DrawioRendererClient> {
    if (this.#disposed) throw cancelled();
    const max = this.#o.maxLoads ?? 50;
    if (this.#client && this.#loads >= max) this.#shutdown();
    const client = this.#ensureClient();
    try {
      await client.ready();
      await client.load(xml);
      this.#loads++;
      return client;
    } catch (err) {
      if (this.#client === client) this.#shutdown();
      throw err instanceof GitEditError ? err : new GitEditError('INTERNAL', 'The diagram could not be loaded.', { cause: err });
    }
  }

  /** Whether an instance is running right now (tests, diagnostics). */
  get running(): boolean {
    return this.#client !== null;
  }

  /** Stops the instance and drops the cache; pending requests reject with `CANCELLED`. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stopIdleTimer();
    this.#cache.clear();
    this.#inflight.clear();
    this.#shutdown();
  }

  #render(xml: string, job: Job, o: DrawioRenderOptions): Promise<DrawioSvgRender | DrawioPngRender> {
    const signal = o.signal;
    if (this.#disposed) return Promise.reject(cancelled());
    if (signal?.aborted) return Promise.reject(cancelled());
    const key = `${job.kind}|${job.kind === 'svg' ? job.theme : job.scale}|${job.border}|${job.transparent ? 't' : ''}|${job.page}|${contentKey(xml)}`;
    const hit = this.#cache.get(key);
    if (hit) {
      // Least recently used goes first.
      this.#cache.delete(key);
      this.#cache.set(key, hit);
      return Promise.resolve(hit);
    }
    let run = this.#inflight.get(key);
    if (!run) {
      run = this.#enqueue(() => this.#run(xml, job)).then((r) => {
        if (!this.#disposed && o.cache !== false) this.#remember(key, r);
        return r;
      });
      const shared = run;
      this.#inflight.set(key, shared);
      void shared.then(
        () => this.#inflight.delete(key),
        () => this.#inflight.delete(key),
      );
    }
    return signal ? raceAbort(run, signal) : run;
  }

  #remember(key: string, r: DrawioSvgRender | DrawioPngRender): void {
    this.#cache.set(key, r);
    const max = Math.max(1, this.#o.cacheSize ?? 64);
    while (this.#cache.size > max) this.#cache.delete(this.#cache.keys().next().value!);
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.#pending++;
    this.#stopIdleTimer();
    const next = this.#queue.then(fn, fn);
    this.#queue = next.then(
      () => this.#done(),
      () => this.#done(),
    );
    return next;
  }

  #done(): void {
    this.#pending--;
    if (this.#pending === 0 && !this.#disposed) this.#startIdleTimer();
  }

  async #run(xml: string, job: Job): Promise<DrawioSvgRender | DrawioPngRender> {
    if (this.#disposed) throw cancelled();
    const max = this.#o.maxLoads ?? 50;
    if (this.#client && this.#loads >= max) this.#shutdown();
    const client = this.#ensureClient();
    try {
      await client.ready();
      await client.load(xml);
      this.#loads++;
      const target = exportPageOf(xml, job.page);
      if (job.kind === 'svg') {
        const r = await client.exportSvg({
          theme: job.theme,
          border: job.border,
          ...(job.transparent ? { transparent: true } : {}),
          page: target.page,
          actualSize: true,
        });
        return { svg: r.svg, xml: r.xml };
      }
      const r = await client.exportPng({
        border: job.border,
        scale: job.scale,
        page: target.page,
        ...(job.transparent ? { transparent: true } : target.background ? { background: target.background } : {}),
        actualSize: true,
      });
      const downscaled = pngExportDownscaled(r.png, { asked: job.scale, ...(r.scale !== undefined ? { used: r.scale } : {}), maxSide: maxCanvasSide() });
      return { png: r.png, xml: r.xml, ...(downscaled ? { downscaled: true as const } : {}) };
    } catch (err) {
      // Never reuse an instance that failed (timed out, crashed, or got an XML it could not load).
      if (this.#client === client) this.#shutdown();
      if (this.#disposed && !isAbortError(err)) throw cancelled();
      throw err instanceof GitEditError ? err : new GitEditError('INTERNAL', 'The diagram could not be rendered.', { cause: err });
    }
  }

  #ensureClient(): DrawioRendererClient {
    if (this.#client) return this.#client;
    this.#loads = 0;
    this.#client = this.#o.createClient ? this.#o.createClient() : this.#createDomClient();
    return this.#client;
  }

  #createDomClient(): DrawioRendererClient {
    const doc = this.#o.document ?? globalThis.document;
    if (!doc) throw new GitEditError('UNSUPPORTED', 'Diagrams cannot be rendered here.');
    const host = doc.createElement('div');
    host.className = 'ge-drawio-renderer';
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    // Offscreen but laid out (never display:none / 0×0, or draw.io fits the diagram into nothing).
    Object.assign(host.style, { position: 'fixed', left: '-12000px', top: '0', width: '1024px', height: '768px', pointerEvents: 'none', opacity: '0' });
    (doc.body ?? doc.documentElement).appendChild(host);
    const client = new DrawioClient({
      url: drawioEditorUrl({ base: this.#o.base, dark: false }),
      container: host,
      title: 'Diagram renderer',
      // draw.io focuses its frame after every load: this frame would take focus from the open editor at each write.
      autoFocus: false,
      ...(this.#o.bootTimeoutMs !== undefined ? { bootTimeoutMs: this.#o.bootTimeoutMs } : {}),
      ...(this.#o.requestTimeoutMs !== undefined ? { requestTimeoutMs: this.#o.requestTimeoutMs } : {}),
    });
    client.iframe.tabIndex = -1;
    Object.assign(client.iframe.style, { width: '100%', height: '100%', border: '0' });
    return {
      ready: () => client.ready(),
      load: (xml) => client.load(xml),
      exportSvg: (o) => client.exportSvg(o),
      exportPng: (o) => client.exportPng(o),
      getXml: () => client.getXml(),
      layout: (spec) => client.layout(spec),
      ai: (type, payload, timeoutMs) => client.ai(type, payload, timeoutMs),
      dispose: () => {
        client.dispose();
        host.remove();
      },
    };
  }

  #shutdown(): void {
    const c = this.#client;
    this.#client = null;
    this.#loads = 0;
    c?.dispose();
  }

  #startIdleTimer(): void {
    const ms = this.#o.idleMs ?? 60_000;
    if (ms <= 0 || !this.#client || this.#held > 0) return;
    this.#idle = setTimeout(() => {
      this.#idle = null;
      if (this.#pending === 0) this.#shutdown();
    }, ms);
  }

  #stopIdleTimer(): void {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
  }
}

/** `data:` URL of SVG text for an `<img>` (an image context: scripts and external loads in the SVG never run). */
export function svgDataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/svg+xml;base64,${btoa(bin)}`;
}

/**
 * Content key of diagram XML for caches: two independent 32-bit FNV-1a-style hashes plus the length. Not a
 * security hash; collisions only cost a wrong cached picture, and 64 bits make them practically impossible.
 */
export function contentKey(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
    h2 ^= h2 >>> 15;
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}-${text.length.toString(36)}`;
}

/**
 * The export page for page index `index` (FR-DIO-07) and its background, as the editor asked for it: the first page
 * (open after `load`) or a page by id. A page without an id, or XML that cannot be read here, shows the first page.
 */
function exportPageOf(xml: string, index: number): { readonly page: DrawioExportPage; readonly background: string | null } {
  let target: ImageExportPage | null = null;
  try {
    target = imageExportPage(xml, Math.max(0, index));
  } catch {
    target = null;
  }
  return target && target.page !== 'current' ? target : { page: 'first', background: null };
}

/** The canvas side limit of the browser the render instance runs in (draw.io: 8,192 in Firefox, else 16,384). */
function maxCanvasSide(): number {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return /firefox\//i.test(ua) ? 8_192 : MAX_CANVAS_SIDE;
}

function cancelled(): GitEditError {
  return new GitEditError('CANCELLED', 'The diagram render was cancelled.');
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
