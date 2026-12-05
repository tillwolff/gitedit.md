import { useEffect, useRef, useState, type RefObject } from 'react';
import { IconButton, Spinner } from '@gitedit/ui';
import { isAbortError } from '@gitedit/platform';
import { openPdf, PDF_WORKER_URL, type PdfDocument, type PdfPage } from '@gitedit/preview/dom';
import { trustedWorkerUrl } from '../lib/trusted';
import { describeError } from '../services/errors';
import { plural } from '../services/format';

/** Zoom steps of the File screen (CSS pixels per PDF point); `fit` follows the width of the view. */
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

type Zoom = 'fit' | (typeof ZOOMS)[number];

/** Gap around and between the pages. */
const PAD = 24;

/**
 * A PDF drawn with pdf.js (FR-ASSET-12, D-40): every page as a canvas, drawn when it scrolls into view and again
 * after a zoom, in pdf.js's own worker (its URL through the `gitedit-worker` Trusted Types policy). The bytes come from
 * the FileService: a PDF file, or a Word document or presentation it typeset. `page` (the File screen) has a toolbar
 * with the page count and the zoom; `pane` (a side of a diff or a merge) always fits its width.
 */
export function PdfView({ data, variant, label }: { readonly data: Uint8Array; readonly variant: 'page' | 'pane'; readonly label: string }) {
  const [state, setState] = useState<{ readonly doc: PdfDocument; readonly pages: readonly PdfPage[] } | { readonly error: unknown } | null>(null);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ac = new AbortController();
    let doc: PdfDocument | null = null;
    setState(null);
    void (async () => {
      try {
        doc = await openPdf(data, {
          createWorker: () => new Worker(trustedWorkerUrl(PDF_WORKER_URL), { type: 'module', name: 'pdf' }),
          signal: ac.signal,
        });
        const pages: PdfPage[] = [];
        for (let n = 1; n <= doc.pageCount; n++) pages.push(await doc.page(n));
        if (!ac.signal.aborted) setState({ doc, pages });
      } catch (error) {
        if (!ac.signal.aborted && !isAbortError(error)) setState({ error });
      }
    })();
    return () => {
      ac.abort();
      doc?.destroy();
    };
  }, [data]);

  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const pages = state && 'pages' in state ? state.pages : null;
  const widest = pages ? Math.max(...pages.map((p) => p.width)) : 0;
  const fitScale = widest > 0 && width > 0 ? Math.max(0.2, (width - 2 * PAD) / widest) : 1;
  const scale = zoom === 'fit' ? Math.min(fitScale, variant === 'pane' ? 2 : 3) : zoom;
  const step = (dir: 1 | -1) => {
    const now = zoom === 'fit' ? fitScale : zoom;
    const next = dir > 0 ? ZOOMS.find((z) => z > now + 0.01) : [...ZOOMS].reverse().find((z) => z < now - 0.01);
    if (next !== undefined) setZoom(next);
  };

  return (
    <div className={`ge-fp-pdf ge-fp-pdf--${variant}`} data-testid="file-pdf">
      {variant === 'page' && pages ? (
        <div className="ge-fp-toolbar" role="toolbar" aria-label="PDF">
          <span className="ge-fp-toolbar__info">{plural(pages.length, 'page')}</span>
          <span className="ge-grow" />
          <IconButton icon="minus" size={28} iconSize={14} appearance="bordered" label="Zoom out" hint="Press to zoom out" onPress={() => step(-1)} />
          <span className="ge-fp-toolbar__zoom" aria-live="polite">
            {zoom === 'fit' ? 'Fit width' : `${Math.round(zoom * 100)}%`}
          </span>
          <IconButton icon="plus" size={28} iconSize={14} appearance="bordered" label="Zoom in" hint="Press to zoom in" onPress={() => step(1)} />
          <IconButton
            icon="fit-corners"
            size={28}
            iconSize={14}
            appearance="toggle"
            pressed={zoom === 'fit'}
            label="Fit width"
            hint="Press to fit the pages to the width of the view"
            onPress={() => setZoom('fit')}
          />
        </div>
      ) : null}
      <div ref={box} className="ge-fp-pdf__pages" role="document" aria-label={label} aria-busy={state === null ? true : undefined}>
        {state === null ? (
          <div className="ge-fp-message">
            <Spinner size={16} label="Loading the PDF" />
            <span>Loading the PDF…</span>
          </div>
        ) : 'error' in state ? (
          <p className="ge-fp-message" role="alert">
            {describeError(state.error).message}
          </p>
        ) : (
          state.pages.map((p, i) => <PdfPageCanvas key={i} page={p} number={i + 1} scale={scale} root={box} />)
        )}
      </div>
    </div>
  );
}

/** One page: its size right away, drawn once it comes near the view (and again when the scale changes). */
function PdfPageCanvas({
  page,
  number,
  scale,
  root,
}: {
  readonly page: PdfPage;
  readonly number: number;
  readonly scale: number;
  readonly root: RefObject<HTMLDivElement | null>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver((entries) => setVisible(entries.some((e) => e.isIntersecting)), { root: root.current, rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    const el = canvas.current;
    if (!el || !visible) return;
    const ac = new AbortController();
    page.render(el, scale, ac.signal).then(
      () => setFailed(false),
      (err: unknown) => {
        if (!isAbortError(err)) setFailed(true);
      },
    );
    return () => ac.abort();
  }, [page, scale, visible]);

  const w = Math.floor(page.width * scale);
  const h = Math.floor(page.height * scale);
  return (
    <div className="ge-fp-pdf__page" style={{ width: w, height: h }} data-testid="file-pdf-page">
      <canvas ref={canvas} aria-label={`Page ${number}`} role="img" style={{ width: w, height: h }} />
      {failed ? <span className="ge-fp-pdf__failed">This page could not be drawn.</span> : null}
    </div>
  );
}
