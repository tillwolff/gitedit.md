import { GitEditError } from '@gitedit/platform';
import { diagramPages } from './diagram';

/**
 * draw.io's JSON embed protocol as GitEdit uses it (IMPLEMENTATION 3.9 "URL parameters", "Protocol rules"). Our own
 * clean-room description: the editor runs in a cross-origin iframe, messages are JSON strings in both directions.
 */

/** The pinned draw.io release (D-17). Bump together with `drawio.json` and the fetch script. */
export const DRAWIO_VERSION = '32.6.1';

/** Entry page inside the webapp folder (our own page, no inline scripts). */
export const DRAWIO_ENTRY = 'gitedit.html';

/** Largest message accepted from the frame (IMPLEMENTATION 3.9: "a string under 64 MB"). */
export const MAX_MESSAGE_LENGTH = 64 * 1024 * 1024;

export interface DrawioUrlOptions {
  /** Base URL of the webapp folder, e.g. `gitedit-drawio://app/32.6.1/`. */
  readonly base: string;
  readonly dark: boolean;
  /** UI locale (`en`). */
  readonly lang?: string;
  /** draw.io UI theme: `simple` (default, shape sidebar and format panel) or `min` (Q-35). */
  readonly ui?: 'simple' | 'min' | 'kennedy';
}

/**
 * The editor URL. `noSaveBtn`, `saveAndExit=0` and `noExitBtn` remove draw.io's own embed buttons, so GitEdit owns
 * writing (every change, D-36) and Close; `pwa=0` keeps draw.io's service worker away; `lockdown`, `stealth` and `plugins=0` switch off
 * everything that would reach the network (the CSP enforces it, FR-DIO-08).
 */
export function drawioEditorUrl(o: DrawioUrlOptions): string {
  const params: [string, string][] = [
    ['embed', '1'],
    ['proto', 'json'],
    ['configure', '1'],
    ['lockdown', '1'],
    ['stealth', '1'],
    ['pwa', '0'],
    ['plugins', '0'],
    ['splash', '0'],
    ['noSaveBtn', '1'],
    ['saveAndExit', '0'],
    ['noExitBtn', '1'],
    ['spin', '1'],
    ['libraries', '1'],
    ['ui', o.ui ?? 'simple'],
    ['dark', o.dark ? '1' : '0'],
    ['lang', o.lang ?? 'en'],
  ];
  const base = o.base.endsWith('/') ? o.base : `${o.base}/`;
  return `${base}${DRAWIO_ENTRY}?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
}

/** Host of the hidden render instance on the desktop's `gitedit-drawio:` scheme ({@link drawioRenderBase}). */
export const DRAWIO_RENDER_HOST = 'render';

/**
 * Base URL of the hidden render instance (FR-DIO-06) for the editor's base. On the desktop's `gitedit-drawio:` scheme
 * it is the same webapp on its own host (`gitedit-drawio://render/<version>/` for `gitedit-drawio://app/<version>/`):
 * another site, so Chromium runs it in its own process, and its loads and exports (previews, the images of writes)
 * never hold up the open editor (slow-disk audit, D-36). Any other base is kept: dev:web serves draw.io from the app's
 * own origin (`/__drawio/<version>/`), where the editor and the render instance share the app's process.
 */
export function drawioRenderBase(editorBase: string): string {
  const m = /^gitedit-drawio:\/\/[^/]*\//.exec(editorBase);
  return m ? `gitedit-drawio://${DRAWIO_RENDER_HOST}/${editorBase.slice(m[0].length)}` : editorBase;
}

/** GitEdit commands draw.io hands back instead of handling them (`passThroughKeys`). */
export type DrawioCommand = 'save' | 'close' | 'quickOpen' | 'palette' | 'focusHeader';

export interface PassThroughKey {
  readonly key: string;
  readonly ctrl?: boolean;
  readonly shift?: boolean;
  readonly alt?: boolean;
  readonly command: DrawioCommand;
}

/** Ctrl/Cmd+S, Ctrl/Cmd+W, Ctrl/Cmd+P, Ctrl/Cmd+Shift+P and F6 go to GitEdit (IMPLEMENTATION 3.9 "Keyboard"). */
export const PASS_THROUGH_KEYS: readonly PassThroughKey[] = [
  { key: 's', ctrl: true, command: 'save' },
  { key: 'w', ctrl: true, command: 'close' },
  { key: 'p', ctrl: true, command: 'quickOpen' },
  { key: 'p', ctrl: true, shift: true, command: 'palette' },
  { key: 'F6', command: 'focusHeader' },
];

/**
 * The `configure` reply (sent before draw.io starts). `autoFocus: false` sets draw.io's `noAutoFocus`: in a frame,
 * draw.io calls `window.focus()` when it starts and after every `load`, which takes keyboard focus from wherever it
 * is, another draw.io frame included. The hidden render instance turns it off, so a write's image never takes focus
 * from the open editor (a label being typed, the canvas's copy and paste).
 */
export function drawioConfig(o: { readonly autoFocus?: boolean } = {}): Record<string, unknown> {
  return {
    compressXml: false,
    suppressNewWindows: true,
    passThroughKeys: PASS_THROUGH_KEYS,
    settingsName: 'gitedit',
    // draw.io's own AI features stay off (FR-AI-42): GitEdit's chat and AI tools change diagrams through the shim.
    enableAi: false,
    ...(o.autoFocus === false ? { noAutoFocus: true } : {}),
  };
}

// --- export requests ------------------------------------------------------------------------------------------------

/**
 * Which page an image export shows (FR-DIO-07): the first page, the page open in the editor, or a page by its id.
 *
 * draw.io's embed `export` action takes `pageId` and `currentPage` for `xmlpng` only: without them it renders the
 * first page, and any page other than the open one is drawn in a temporary graph, so the user's view never changes.
 * Its `xmlsvg` export always shows the open page; our shim (`webapp/gitedit/shim.js`) gives `xmlsvg` the same two
 * fields with the same meaning, using the same temporary-graph technique draw.io uses for `.svg` files. The fields are
 * always sent explicitly, so a message never relies on draw.io's per-format defaults.
 */
export type DrawioExportPage = 'first' | 'current' | { readonly id: string };

/**
 * Scale of `.drawio.png` exports (D-27): 1, one image pixel per diagram unit, no `pHYs` chunk (draw.io's embed export
 * writes none). Browsers, GitHub included, size a PNG by its pixels and ignore `pHYs`, so a 2× export would show at
 * twice the size of the same diagram as `.drawio.svg`.
 */
export const DRAWIO_PNG_SCALE = 1;

export interface DrawioSvgExportOptions extends DrawioExportSize {
  /** Border around the diagram in px (default 0). */
  readonly border?: number;
  /** Colour scheme of the image; never follows the UI (Q-36). Default `light`. */
  readonly theme?: 'light' | 'dark' | 'auto';
  /** No background, not even the page's own colour (FR-DIO-09; repo config `diagrams.transparent`). */
  readonly transparent?: boolean;
  /** Default `first` (FR-DIO-07). */
  readonly page?: DrawioExportPage;
}

/** How large draw.io draws an export of the open page. */
export interface DrawioExportSize {
  /**
   * Draw the open page at 100 % (draw.io's "Actual size") before exporting it: our shim (`webapp/gitedit/shim.js`)
   * zooms the editor's view to 1 first. draw.io draws the open page at the view's zoom and rounds the image's size at
   * that zoom, so the same diagram exported at another zoom can be a pixel larger or smaller. The hidden render
   * instance sends it for every export: its images do not depend on the zoom draw.io picked when it fitted the diagram
   * into its frame, and are byte for byte what the editor exports at 100 % (or for a page that is not open, which
   * draw.io always draws at 100 %). Pages that are not open are not affected.
   */
  readonly actualSize?: boolean;
}

export interface DrawioPngExportOptions extends DrawioExportSize {
  readonly border?: number;
  /** Default {@link DRAWIO_PNG_SCALE}. */
  readonly scale?: number;
  /** Default `first` (FR-DIO-07). */
  readonly page?: DrawioExportPage;
  /** @deprecated Use `page: { id }`. Kept for callers of the first version. */
  readonly pageId?: string;
  /**
   * Background colour when the exported page is not the open one (draw.io's temporary graph has none); the page's
   * own `mxGraphModel@background` ({@link imageExportPage}). Without it such pages export transparent.
   */
  readonly background?: string;
  /** No background, not even the page's own colour (FR-DIO-09); `background` is not sent then. */
  readonly transparent?: boolean;
}

function pageFields(page: DrawioExportPage): Record<string, unknown> {
  if (page === 'current') return { currentPage: true };
  if (page === 'first') return { currentPage: false };
  return { pageId: page.id, currentPage: false };
}

/**
 * The `export` message for a `.drawio.svg` image (`xmlsvg`: SVG with the XML embedded; fonts and images inlined).
 *
 * Export messages carry no `spin` / `spinKey`: draw.io runs such an export only when it can show its spinner, and while
 * any other spinner is up (a file dropped or pasted into the editor, an image being resampled) it drops the message
 * without an answer, which would hold the client's one request slot until the timeout (slow-disk audit, D-36).
 */
export function drawioSvgExportRequest(o: DrawioSvgExportOptions = {}): Record<string, unknown> {
  return {
    action: 'export',
    format: 'xmlsvg',
    border: o.border ?? 0,
    theme: o.theme ?? 'light',
    embedImages: true,
    embedFonts: true,
    // draw.io takes the open page's background unless the message names one; `none` draws none.
    ...(o.transparent ? { background: 'none' } : {}),
    ...pageFields(o.page ?? 'first'),
    ...(o.actualSize ? { gitEditActualSize: true } : {}),
  };
}

/** The `export` message for a `.drawio.png` image (`xmlpng`: PNG with the XML in a `tEXt mxfile` chunk); no spinner either. */
export function drawioPngExportRequest(o: DrawioPngExportOptions = {}): Record<string, unknown> {
  return {
    action: 'export',
    format: 'xmlpng',
    border: o.border ?? 0,
    scale: o.scale ?? DRAWIO_PNG_SCALE,
    ...pageFields(o.page ?? (o.pageId ? { id: o.pageId } : 'first')),
    // draw.io fills the canvas with `background` even when `transparent` is set, so a transparent image sends none.
    ...(o.transparent ? { transparent: true } : o.background ? { background: o.background } : {}),
    ...(o.actualSize ? { gitEditActualSize: true } : {}),
  };
}

/** Where a diagram's image comes from (FR-DIO-07), resolved against the XML that is being saved. */
export interface ImageExportPage {
  /** What to ask draw.io for. */
  readonly page: DrawioExportPage;
  /** Index of that page in the XML; `null` for `current` (draw.io reports it with the export). */
  readonly index: number | null;
  /** That page's background colour, for PNG exports of a page that is not open. */
  readonly background: string | null;
}

/**
 * Resolves the export page setting (repo config `diagrams.exportPage`, an index, or `current`) against the diagram:
 * an index past the last page falls back to the first page; a page without an id (only possible for hand-written
 * files) is asked for as `first` when it is the first one, else `current`.
 */
export function imageExportPage(xml: string, setting: number | 'current'): ImageExportPage {
  if (setting === 'current') return { page: 'current', index: null, background: null };
  const pages = diagramPages(xml);
  const index = Number.isInteger(setting) && setting >= 0 && setting < pages.length ? setting : 0;
  const p = pages[index];
  if (!p) return { page: 'first', index: 0, background: null };
  const page: DrawioExportPage = index === 0 ? 'first' : p.id !== null ? { id: p.id } : 'current';
  return { page, index: page === 'current' ? null : index, background: p.background };
}

/** Events draw.io sends (only the ones GitEdit handles; everything else is dropped). */
export type DrawioEvent =
  | { readonly event: 'configure' }
  | { readonly event: 'init' }
  | { readonly event: 'load'; readonly xml?: string; readonly containerHeight?: number }
  | { readonly event: 'fit' }
  /** Answer to the `layout` action (FR-AI-26: a layout pass in the hidden instance before AI XML is used). */
  | { readonly event: 'layout' }
  /** Answer to the `merge` action (`error` when draw.io could not merge the file). */
  | { readonly event: 'merge'; readonly error?: string }
  /** A change (`currentPage`: index of the page open when it was made). */
  | { readonly event: 'autosave'; readonly xml: string; readonly currentPage?: number }
  | { readonly event: 'save'; readonly xml?: string }
  | { readonly event: 'exit'; readonly modified?: boolean }
  | {
      readonly event: 'export';
      readonly format: string;
      readonly data?: string;
      readonly xml?: string;
      /**
       * The request as draw.io ran it: `scale` is the scale it drew a PNG at, smaller than the one asked for when the
       * image would have been larger than its canvas limit (`maxCanvasExportArea`, 64 megapixels; B6).
       */
      readonly message?: { readonly gitEditId?: string; readonly scale?: number };
      /** Index of the page open in the editor when it exported. */
      readonly currentPage?: number;
    }
  | { readonly event: 'shortcut'; readonly command: string }
  | { readonly event: 'openLink'; readonly href: string; readonly target?: string };

/**
 * Parses and validates one message from the frame (IMPLEMENTATION 3.9 "An incoming message is accepted only if…";
 * the source and origin checks are the caller's). Returns `null` for anything that is not a known, well-formed event.
 */
export function parseDrawioMessage(data: unknown): DrawioEvent | null {
  if (typeof data !== 'string' || data.length > MAX_MESSAGE_LENGTH) return null;
  let m: unknown;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  const o = m as Record<string, unknown>;
  const str = (k: string) => typeof o[k] === 'string';
  const optStr = (k: string) => o[k] === undefined || typeof o[k] === 'string';
  switch (o['event']) {
    case 'configure':
    case 'init':
      return { event: o['event'] };
    case 'load': {
      if (!optStr('xml')) return null;
      const size = o['containerSize'];
      const h = typeof size === 'object' && size !== null ? (size as Record<string, unknown>)['height'] : undefined;
      return { event: 'load', ...(str('xml') ? { xml: o['xml'] as string } : {}), ...(typeof h === 'number' ? { containerHeight: h } : {}) };
    }
    case 'fit':
      return { event: 'fit' };
    case 'layout':
      return { event: 'layout' };
    case 'merge': {
      const err = o['error'];
      return { event: 'merge', ...(err !== undefined && err !== null ? { error: typeof err === 'string' ? err : 'The diagram could not be merged.' } : {}) };
    }
    case 'autosave':
      return str('xml') ? { event: 'autosave', xml: o['xml'] as string, ...pageIndexOf(o['currentPage']) } : null;
    case 'save':
      return { event: 'save', ...(str('xml') ? { xml: o['xml'] as string } : {}) };
    case 'exit':
      return { event: 'exit', ...(typeof o['modified'] === 'boolean' ? { modified: o['modified'] } : {}) };
    case 'export': {
      if (!str('format') || !optStr('data') || !optStr('xml')) return null;
      const msg = typeof o['message'] === 'object' && o['message'] !== null ? (o['message'] as Record<string, unknown>) : {};
      const id = typeof msg['gitEditId'] === 'string' ? msg['gitEditId'] : undefined;
      const scale = typeof msg['scale'] === 'number' && Number.isFinite(msg['scale']) && msg['scale'] > 0 ? msg['scale'] : undefined;
      return {
        event: 'export',
        format: o['format'] as string,
        ...(str('data') ? { data: o['data'] as string } : {}),
        ...(str('xml') ? { xml: o['xml'] as string } : {}),
        ...(id !== undefined || scale !== undefined
          ? { message: { ...(id !== undefined ? { gitEditId: id } : {}), ...(scale !== undefined ? { scale } : {}) } }
          : {}),
        ...pageIndexOf(o['currentPage']),
      };
    }
    case 'shortcut':
      return str('command') ? { event: 'shortcut', command: o['command'] as string } : null;
    case 'openLink':
      return str('href') ? { event: 'openLink', href: o['href'] as string, ...(str('target') ? { target: o['target'] as string } : {}) } : null;
    default:
      return null;
  }
}

function pageIndexOf(v: unknown): { readonly currentPage?: number } {
  return Number.isInteger(v) && (v as number) >= 0 ? { currentPage: v as number } : {};
}

/** Decodes the `data:` URI of an `xmlsvg` export to SVG text. */
export function svgFromDataUri(uri: string): string {
  if (uri.startsWith('data:image/svg+xml;base64,')) return new TextDecoder('utf-8').decode(fromBase64(uri.slice('data:image/svg+xml;base64,'.length)));
  if (uri.startsWith('data:image/svg+xml;utf8,')) return uri.slice('data:image/svg+xml;utf8,'.length);
  if (uri.startsWith('data:image/svg+xml,')) return decodeURIComponent(uri.slice('data:image/svg+xml,'.length));
  if (uri.trimStart().startsWith('<')) return uri;
  throw new GitEditError('INVALID_ARGUMENT', 'The diagram editor returned an unexpected SVG export.');
}

/** Decodes the `data:` URI of an `xmlpng` export to PNG bytes. */
export function pngFromDataUri(uri: string): Uint8Array {
  const prefix = 'data:image/png;base64,';
  if (!uri.startsWith(prefix)) throw new GitEditError('INVALID_ARGUMENT', 'The diagram editor returned an unexpected PNG export.');
  return fromBase64(uri.slice(prefix.length));
}

/**
 * Base64 to bytes: the platform's native decoder where there is one (`Uint8Array.fromBase64`, Chromium 140+), so an
 * export of several MB is decoded without a JavaScript loop on the app's main thread (slow-disk audit, D-36).
 */
function fromBase64(b64: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (typeof native === 'function') return native.call(Uint8Array, b64);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// --- AI requests to our shim (webapp/gitedit/ai.js; FR-AI-26, FR-AI-41 to FR-AI-43) -------------------------------------

/** What the AI shim answers ({@link parseDrawioAiMessage}). */
export type DrawioAiMessage =
  | { readonly kind: 'reply'; readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly kind: 'reply'; readonly id: string; readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
  /** The page shown or the selection changed (pushed by the shim). */
  | { readonly kind: 'view'; readonly view: { readonly pageId: string | null; readonly pageName: string | null; readonly selected: number } };

/**
 * Parses a message of our AI shim: a plain object `{ gitedit: 1, … }` (draw.io's own messages are JSON strings, so
 * the two never mix). The caller checks the source window and origin. `null` for anything else.
 */
export function parseDrawioAiMessage(data: unknown): DrawioAiMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const o = data as Record<string, unknown>;
  if (o['gitedit'] !== 1) return null;
  if (o['event'] === 'view') {
    const v = o['view'];
    if (typeof v !== 'object' || v === null) return null;
    const r = v as Record<string, unknown>;
    return {
      kind: 'view',
      view: {
        pageId: typeof r['pageId'] === 'string' ? r['pageId'] : null,
        pageName: typeof r['pageName'] === 'string' ? r['pageName'] : null,
        selected: typeof r['selected'] === 'number' ? r['selected'] : 0,
      },
    };
  }
  if (typeof o['id'] !== 'string' || typeof o['ok'] !== 'boolean') return null;
  if (o['ok']) return { kind: 'reply', id: o['id'], ok: true, result: o['result'] };
  const e = o['error'];
  const er = typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : {};
  return {
    kind: 'reply',
    id: o['id'],
    ok: false,
    error: { code: typeof er['code'] === 'string' ? er['code'] : 'INTERNAL', message: typeof er['message'] === 'string' ? er['message'] : 'draw.io failed.' },
  };
}
