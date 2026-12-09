import { GitEditError, throwIfAborted } from '@gitedit/platform';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { pdfPageText, runAt, type PdfPageText } from '../pdfText';

/**
 * PDF pages on a canvas with pdf.js (FR-ASSET-12, D-40). The renderer draws the pages itself instead of Chromium's
 * PDF viewer: the app's CSP allows no plugins and no frames for repository files (`object-src 'none'`), and pdf.js
 * needs no `eval` and writes no HTML (Trusted Types stay enforced). The canvas layer is drawn, and over it pdf.js's
 * text layer (F37): the page's text as invisible, selectable elements, built with `createElement` and `textContent`
 * only. No annotations, forms or scripts of the PDF.
 *
 * pdf.js parses in a worker of its own; the app creates it ({@link PdfOptions.createWorker}) so its URL goes through
 * the app's `gitedit-worker` Trusted Types policy. pdf.js itself is loaded on first use (its own chunk).
 */

/** The bundled pdf.js worker script (same origin as the app). */
export const PDF_WORKER_URL: string = pdfWorkerUrl;

export interface PdfOptions {
  /** Creates the pdf.js worker from {@link PDF_WORKER_URL}; called once per document. */
  readonly createWorker: () => Worker;
  readonly signal?: AbortSignal;
}

export interface PdfPage {
  /** Size at scale 1 in CSS pixels (PDF points). */
  readonly width: number;
  readonly height: number;
  /**
   * Draws the page into `canvas` at `scale` (CSS pixels per point), sharp on high-DPI screens. Cancelling (a newer
   * render, the view closing) rejects with `CANCELLED`.
   */
  render(canvas: HTMLCanvasElement, scale: number, signal?: AbortSignal): Promise<void>;
  /** The page's text for search (fetched from the worker once, shared with {@link renderText}). */
  text(): Promise<PdfPageText>;
  /**
   * Lays the page's text into `container` (placed over the canvas; the app styles it after pdf.js's `.textLayer`
   * rules), invisible but selectable, at `scale`. Cancelling rejects with `CANCELLED`.
   */
  renderText(container: HTMLElement, scale: number, signal?: AbortSignal): Promise<PdfTextLayer>;
}

/** A page's text layer ({@link PdfPage.renderText}). */
export interface PdfTextLayer {
  /** Lays the text out again for another scale (after a zoom). */
  update(scale: number): void;
  /** A DOM range over `[from, to)` of the page's {@link PdfPage.text}, or `null` when the layer does not hold it. */
  range(from: number, to: number): Range | null;
  /** The element of the run that holds `offset` (to scroll a match into view). */
  elementAt(offset: number): HTMLElement | null;
  /** Stops the layout and empties the container. */
  destroy(): void;
}

export interface PdfDocument {
  readonly pageCount: number;
  page(number: number): Promise<PdfPage>;
  /** Ends the worker and frees the pages. */
  destroy(): void;
}

type PdfJs = typeof import('pdfjs-dist');
type TextContent = import('pdfjs-dist/types/src/display/api').TextContent;
type TextItem = import('pdfjs-dist/types/src/display/api').TextItem;
let pdfjs: Promise<PdfJs> | undefined;
const loadPdfJs = () => (pdfjs ??= import('pdfjs-dist'));

/** Opens a PDF from its bytes. Damaged or encrypted files reject with `PARSE_ERROR` / `UNSUPPORTED`. */
export async function openPdf(data: Uint8Array, o: PdfOptions): Promise<PdfDocument> {
  const lib = await loadPdfJs();
  throwIfAborted(o.signal);
  const port = o.createWorker();
  // The types say `port?: null` (a JSDoc slip); pdf.js takes a Worker there.
  const worker = new lib.PDFWorker({ port: port as never });
  // pdf.js takes ownership of the buffer it is given; hand it a copy so the caller's bytes stay usable.
  const task = lib.getDocument({ data: data.slice(), worker, enableXfa: false, stopAtErrors: false });
  const onAbort = () => void task.destroy();
  o.signal?.addEventListener('abort', onAbort, { once: true });
  let doc: Awaited<typeof task.promise>;
  try {
    doc = await task.promise;
  } catch (err) {
    worker.destroy();
    port.terminate();
    throwIfAborted(o.signal);
    const name = (err as { name?: string } | null)?.name;
    if (name === 'PasswordException')
      throw new GitEditError('UNSUPPORTED', 'This PDF is protected with a password, so GitEdit cannot show it.', { cause: err });
    throw new GitEditError('PARSE_ERROR', 'This PDF could not be read: it is damaged or not a PDF.', { cause: err });
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
  }
  return {
    pageCount: doc.numPages,
    async page(number) {
      const p = await doc.getPage(number);
      const base = p.getViewport({ scale: 1 });
      // One fetch of the text content serves search and the text layer. Runs only: no marked content.
      let content: Promise<{ runs: TextContent; text: PdfPageText }> | undefined;
      const contentOf = () =>
        (content ??= p.getTextContent().then((c) => {
          const items = c.items.filter((i): i is TextItem => 'str' in i);
          return { runs: { ...c, items }, text: pdfPageText(items) };
        }));
      return {
        width: base.width,
        height: base.height,
        text: async () => (await contentOf()).text,
        async renderText(container, scale, signal) {
          throwIfAborted(signal);
          const { runs, text } = await contentOf();
          throwIfAborted(signal);
          container.replaceChildren();
          const setScale = (s: number) => {
            // pdf.js sizes the layer and its fonts from this variable (its viewer sets it on the page).
            container.style.setProperty('--total-scale-factor', String(s * base.userUnit));
            container.style.setProperty('--scale-round-x', '1px');
            container.style.setProperty('--scale-round-y', '1px');
          };
          setScale(scale);
          const layer = new lib.TextLayer({ textContentSource: runs, container, viewport: p.getViewport({ scale }) });
          const cancel = () => layer.cancel();
          signal?.addEventListener('abort', cancel, { once: true });
          try {
            await layer.render();
          } catch (err) {
            throwIfAborted(signal);
            throw new GitEditError('PARSE_ERROR', 'The text of this page of the PDF could not be laid out.', { cause: err });
          } finally {
            signal?.removeEventListener('abort', cancel);
          }
          throwIfAborted(signal);
          const listeners = new AbortController();
          bindSelection(container, listeners.signal);
          const divs = layer.textDivs;
          const point = (offset: number, side: 'start' | 'end'): [Node, number] | null => {
            const at = runAt(text, offset, side);
            const node = at ? divs[at.run]?.firstChild : null;
            return node && at && node.nodeType === Node.TEXT_NODE && at.offset <= (node.textContent ?? '').length ? [node, at.offset] : null;
          };
          return {
            update(s) {
              setScale(s);
              layer.update({ viewport: p.getViewport({ scale: s }) });
            },
            range(from, to) {
              const a = point(from, 'start');
              const b = point(to, 'end');
              if (!a || !b) return null;
              const r = document.createRange();
              r.setStart(a[0], a[1]);
              r.setEnd(b[0], b[1]);
              return r;
            },
            elementAt(offset) {
              const at = runAt(text, offset, 'start');
              return (at && divs[at.run]) || null;
            },
            destroy() {
              layer.cancel();
              listeners.abort();
              container.replaceChildren();
            },
          };
        },
        async render(canvas, scale, signal) {
          throwIfAborted(signal);
          const ratio = typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
          const viewport = p.getViewport({ scale: scale * ratio });
          // Draw into an offscreen canvas first, so the visible page never shows a half-drawn frame.
          const target = document.createElement('canvas');
          target.width = Math.max(1, Math.floor(viewport.width));
          target.height = Math.max(1, Math.floor(viewport.height));
          const job = p.render({ canvas: target, viewport });
          const cancel = () => job.cancel();
          signal?.addEventListener('abort', cancel, { once: true });
          try {
            await job.promise;
          } catch (err) {
            throwIfAborted(signal);
            throw new GitEditError('PARSE_ERROR', 'This page of the PDF could not be drawn.', { cause: err });
          } finally {
            signal?.removeEventListener('abort', cancel);
          }
          throwIfAborted(signal);
          canvas.width = target.width;
          canvas.height = target.height;
          canvas.style.width = `${Math.floor(base.width * scale)}px`;
          canvas.style.height = `${Math.floor(base.height * scale)}px`;
          canvas.getContext('2d')?.drawImage(target, 0, 0);
        },
      };
    },
    destroy() {
      // pdf.js keeps measuring canvases in the document while text layers live; drop them with the last document.
      lib.TextLayer.cleanup();
      void task.destroy();
      worker.destroy();
      port.terminate();
    },
  };
}

/**
 * Selecting across the gaps between runs (pdf.js's viewer does the same): an element after the text fills the layer
 * while the pointer is down, so dragging over empty paper extends the selection instead of selecting the whole page.
 */
function bindSelection(container: HTMLElement, signal: AbortSignal): void {
  const end = document.createElement('div');
  end.className = 'endOfContent';
  container.append(end);
  const reset = () => container.classList.remove('selecting');
  container.addEventListener('mousedown', () => container.classList.add('selecting'), { signal });
  document.addEventListener('pointerup', reset, { signal });
  globalThis.addEventListener('blur', reset, { signal });
}
