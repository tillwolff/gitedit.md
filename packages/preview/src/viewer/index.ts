import { checkPackageSize } from '../ooxml';
import { isViewerRequest, OFFICE_VIEWER_CONNECT, OFFICE_VIEWER_VERSION, type ViewerEvent, type ViewerRequest, type ViewerZoom } from '../viewer';
import type { OfficeFormat } from '../types';

/**
 * The Word and PowerPoint viewer page (D-40), loaded in a sandboxed cross-origin frame (`gitedit-render://office/` on
 * the desktop: its own process, a CSP without network, framed only by the app). Word documents render with
 * **docx-preview** (pages, styles, fonts, numbering, tables, headers and footers, pictures; page breaks where Word put
 * them), presentations with **pptx-renderer** (themes, masters, shapes, fills, tables, charts, SmartArt). What a
 * document rendered into is kept under its content key while the frame lives, so showing it again is instant.
 *
 * Hardening on top of the CSP: docx-preview gets no alt chunks (they would be HTML in a frame), pictures and fonts as
 * `data:` URLs, and is called through `parseAsync` / `renderDocument` (no `innerHTML` of ours); pptx-renderer blocks
 * external media and has no pdf.js. Every link goes to the app, which decides whether it opens.
 */

declare const __GITEDIT_APP_ORIGINS__: readonly string[] | undefined;

function allowedOrigins(): ReadonlySet<string> {
  try {
    if (typeof __GITEDIT_APP_ORIGINS__ !== 'undefined' && Array.isArray(__GITEDIT_APP_ORIGINS__)) return new Set(__GITEDIT_APP_ORIGINS__);
  } catch {
    /* not built with a list: dev:web serves the page on the app's own origin */
  }
  return new Set([location.origin]);
}

interface Entry {
  readonly format: OfficeFormat;
  readonly el: HTMLElement;
  readonly size: number;
  readonly pages: number;
  readonly destroy: () => void;
  scrollTop: number;
}

/** What the frame keeps: at most this many documents and this many bytes of their files. */
const MAX_KEPT = 8;
const MAX_KEPT_BYTES = 256 * 1024 * 1024;
/** Slides drawn before a presentation shows; the rest are drawn as they scroll into view. */
const FIRST_SLIDES = 4;

const DOCX_OPTIONS = {
  inWrapper: true,
  ignoreWidth: false,
  ignoreHeight: false,
  ignoreFonts: false,
  breakPages: true,
  ignoreLastRenderedPageBreak: false,
  experimental: false,
  trimXmlDeclaration: true,
  useBase64URL: true,
  renderHeaders: true,
  renderFooters: true,
  renderFootnotes: true,
  renderEndnotes: true,
  renderChanges: false,
  renderComments: false,
  renderAltChunks: false,
  className: 'docx',
};

export function startOfficeViewer(root: HTMLElement): { stop(): void } {
  const allowed = allowedOrigins();
  const kept = new Map<string, Entry>();
  let port: MessagePort | null = null;
  let current: { key: string; entry: Entry } | null = null;
  let zoom: ViewerZoom = { mode: 'fit' };
  let chain: Promise<unknown> = Promise.resolve();
  let applyingScroll = false;
  let pptxController: AbortController | null = null;

  const post = (e: ViewerEvent) => port?.postMessage(e);

  // --- zoom ------------------------------------------------------------------------------------------------------
  const applyZoom = async () => {
    const c = current;
    if (!c) return;
    if (c.entry.format === 'pptx') {
      const viewer = (c.entry.el as HTMLElement & { viewer?: PptxViewerLike }).viewer;
      if (!viewer) return;
      if (zoom.mode === 'fit') await viewer.setFitMode('contain');
      else {
        await viewer.setFitMode('none');
        await viewer.setZoom(zoom.percent);
      }
      return;
    }
    const pages = [...c.entry.el.querySelectorAll<HTMLElement>('section.docx')];
    const widest = Math.max(1, ...pages.map((p) => p.offsetWidth));
    const scale = zoom.mode === 'fit' ? Math.min(2, Math.max(0.25, (root.clientWidth - 48) / widest)) : zoom.percent / 100;
    c.entry.el.style.zoom = String(scale);
  };
  const resize = new ResizeObserver(() => {
    if (zoom.mode === 'fit') void applyZoom();
  });
  resize.observe(root);

  // --- scrolling together ------------------------------------------------------------------------------------------
  let scrollFrame = 0;
  root.addEventListener('scroll', () => {
    if (current) current.entry.scrollTop = root.scrollTop;
    if (applyingScroll) {
      applyingScroll = false;
      return;
    }
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      const range = root.scrollHeight - root.clientHeight;
      post({ type: 'scrolled', ratio: range > 0 ? Math.min(1, root.scrollTop / range) : 0 });
    });
  });

  // --- links -------------------------------------------------------------------------------------------------------
  root.addEventListener(
    'click',
    (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href') ?? '';
      if (href.startsWith('#')) {
        const id = decodeURIComponent(href.slice(1));
        (document.getElementById(id) ?? document.querySelector(`[name="${CSS.escape(id)}"]`))?.scrollIntoView({ block: 'start' });
        return;
      }
      post({ type: 'link', url: href });
    },
    true,
  );
  // pptx-renderer opens hyperlinks with window.open: hand them to the app instead.
  window.open = ((url?: string | URL) => {
    if (url) post({ type: 'link', url: String(url) });
    return null;
  }) as typeof window.open;

  // --- keeping ------------------------------------------------------------------------------------------------------
  const keep = (key: string, entry: Entry) => {
    kept.delete(key);
    kept.set(key, entry);
    let bytes = [...kept.values()].reduce((n, x) => n + x.size, 0);
    for (const [k, v] of kept) {
      if ((kept.size <= MAX_KEPT && bytes <= MAX_KEPT_BYTES) || k === key || k === current?.key) continue;
      kept.delete(k);
      bytes -= v.size;
      v.destroy();
      v.el.remove();
    }
  };

  const showEntry = async (key: string, entry: Entry) => {
    if (current && current.entry !== entry) current.entry.el.remove();
    if (!entry.el.isConnected) root.append(entry.el);
    current = { key, entry };
    await applyZoom();
    applyingScroll = true;
    root.scrollTop = entry.scrollTop;
  };

  // --- rendering ---------------------------------------------------------------------------------------------------
  const renderDocx = async (id: number, data: ArrayBuffer, el: HTMLElement): Promise<{ pages: number; destroy(): void }> => {
    post({ type: 'progress', id, stage: 'reading', done: null, total: null });
    const docx = await import('docx-preview');
    const doc = await docx.parseAsync(data, DOCX_OPTIONS);
    post({ type: 'progress', id, stage: 'rendering', done: null, total: null });
    const nodes = await docx.renderDocument(doc, DOCX_OPTIONS);
    el.append(...nodes);
    return { pages: el.querySelectorAll('section.docx').length, destroy: () => {} };
  };

  const renderPptx = async (id: number, data: ArrayBuffer, el: HTMLElement): Promise<{ pages: number; destroy(): void }> => {
    post({ type: 'progress', id, stage: 'reading', done: null, total: null });
    const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = await import('@aiden0z/pptx-renderer');
    pptxController?.abort();
    const ac = new AbortController();
    pptxController = ac;
    let done = 0;
    const viewer = new PptxViewer(el, {
      fitMode: 'contain',
      scrollContainer: root,
      zipLimits: RECOMMENDED_ZIP_LIMITS,
      lazyMedia: true,
      lazySlides: true,
      pdfjs: false,
      externalMedia: 'block',
      // Progress of the first slides: the deck shows once they are drawn.
      onSlideRendered: () => post({ type: 'progress', id, stage: 'rendering', done: ++done, total: Math.min(viewer.slideCount, FIRST_SLIDES) || null }),
    });
    await viewer.open(data, { renderMode: 'list', listOptions: { windowed: true, initialSlides: FIRST_SLIDES, batchSize: 4 }, signal: ac.signal });
    (el as HTMLElement & { viewer?: PptxViewerLike }).viewer = viewer;
    return { pages: viewer.slideCount, destroy: () => viewer.destroy() };
  };

  const handle = async (req: ViewerRequest): Promise<void> => {
    switch (req.type) {
      case 'zoom':
        zoom = req.zoom;
        await applyZoom();
        return;
      case 'scroll': {
        const range = root.scrollHeight - root.clientHeight;
        applyingScroll = true;
        root.scrollTop = req.ratio * Math.max(0, range);
        return;
      }
      case 'hide':
        pptxController?.abort();
        current?.entry.el.remove();
        current = null;
        return;
      case 'show': {
        const hit = kept.get(req.key);
        if (hit && hit.format === req.format) {
          keep(req.key, hit);
          await showEntry(req.key, hit);
          post({ type: 'shown', id: req.id, key: req.key, pages: hit.pages, kept: [...kept.keys()] });
          return;
        }
        if (!req.data) {
          post({ type: 'missing', id: req.id, key: req.key });
          return;
        }
        const el = document.createElement('div');
        el.className = `ge-office ge-office--${req.format}`;
        el.setAttribute('aria-label', req.name);
        if (current) current.entry.el.remove();
        root.append(el);
        current = null;
        try {
          checkPackageSize(new Uint8Array(req.data));
          const r = req.format === 'docx' ? await renderDocx(req.id, req.data, el) : await renderPptx(req.id, req.data, el);
          const entry: Entry = { format: req.format, el, size: req.data.byteLength, pages: r.pages, destroy: r.destroy, scrollTop: 0 };
          keep(req.key, entry);
          await showEntry(req.key, entry);
          post({ type: 'shown', id: req.id, key: req.key, pages: r.pages, kept: [...kept.keys()] });
        } catch (err) {
          el.remove();
          const message = err instanceof Error && err.message ? err.message : 'This file could not be shown.';
          post({ type: 'failed', id: req.id, message: (err as { name?: string } | null)?.name === 'AbortError' ? 'Cancelled.' : message });
        }
        return;
      }
    }
  };

  const onPortMessage = (e: MessageEvent) => {
    const req = e.data as unknown;
    if (!isViewerRequest(req)) return;
    // Zoom and scroll apply at once; documents are shown one after the other.
    if (req.type === 'zoom' || req.type === 'scroll') void handle(req);
    else chain = chain.then(() => handle(req)).catch(() => {});
  };

  const onWindowMessage = (e: MessageEvent) => {
    if (e.source !== window.parent || !allowed.has(e.origin)) return;
    const data = e.data as { type?: unknown } | null;
    if (!data || data.type !== OFFICE_VIEWER_CONNECT || !e.ports[0]) return;
    port?.close();
    port = e.ports[0];
    port.addEventListener('message', onPortMessage);
    port.start();
    post({ type: 'ready', version: OFFICE_VIEWER_VERSION });
  };
  window.addEventListener('message', onWindowMessage);

  return {
    stop() {
      window.removeEventListener('message', onWindowMessage);
      resize.disconnect();
      port?.close();
      for (const v of kept.values()) v.destroy();
    },
  };
}

/** The part of pptx-renderer's viewer the zoom uses. */
interface PptxViewerLike {
  setFitMode(mode: 'contain' | 'none'): Promise<void>;
  setZoom(percent: number): Promise<void>;
}
