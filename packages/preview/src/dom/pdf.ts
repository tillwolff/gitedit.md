import { GitEditError, throwIfAborted } from '@gitedit/platform';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

/**
 * PDF pages on a canvas with pdf.js (FR-ASSET-12, D-40). The renderer draws the pages itself instead of Chromium's
 * PDF viewer: the app's CSP allows no plugins and no frames for repository files (`object-src 'none'`), and pdf.js
 * needs no `eval` and writes no HTML (Trusted Types stay enforced). Only the canvas layer is drawn: no text layer,
 * annotations, forms or scripts of the PDF.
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
}

export interface PdfDocument {
  readonly pageCount: number;
  page(number: number): Promise<PdfPage>;
  /** Ends the worker and frees the pages. */
  destroy(): void;
}

type PdfJs = typeof import('pdfjs-dist');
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
      return {
        width: base.width,
        height: base.height,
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
      void task.destroy();
      worker.destroy();
      port.terminate();
    },
  };
}
