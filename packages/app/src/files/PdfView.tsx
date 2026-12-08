import { useEffect, useRef, useState, type RefObject } from 'react';
import { IconButton, SearchField, Spinner, type SearchFieldProps } from '@gitedit/ui';
import { isAbortError } from '@gitedit/platform';
import { findInPage, type PdfTextMatch } from '@gitedit/preview';
import { openPdf, PDF_WORKER_URL, type PdfDocument, type PdfPage, type PdfTextLayer } from '@gitedit/preview/dom';
import { MODAL_OVERLAYS, useCommand } from '../shell/CommandLayer';
import { useLocation } from '../router';
import { trustedWorkerUrl } from '../lib/trusted';
import { describeError } from '../services/errors';
import { plural } from '../services/format';

/** Zoom steps of the File screen (CSS pixels per PDF point); `fit` follows the width of the view. */
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

type Zoom = 'fit' | (typeof ZOOMS)[number];

/** Gap around and between the pages. */
const PAD = 24;

/** How long typing pauses before the PDF is searched. */
const SEARCH_DELAY_MS = 150;

/** Search gives the main thread back after this much work (long PDFs stay responsive while they are searched). */
const SEARCH_SLICE_MS = 12;

type FindKeyEvent = Parameters<NonNullable<SearchFieldProps['onKeyDown']>>[0];

/** More matches than this are not counted on (search stops, the count says "10000+"). */
export const PDF_MATCH_LIMIT = 10_000;

/** Highlight names of the matches (`::highlight(...)` in files.css). */
const HIGHLIGHT_MATCH = 'ge-pdf-match';
const HIGHLIGHT_CURRENT = 'ge-pdf-match-current';

/** A finished search of one document's pages. */
interface SearchResult {
  readonly pages: readonly PdfPage[];
  readonly query: string;
  readonly matches: readonly PdfTextMatch[];
  /** More than {@link PDF_MATCH_LIMIT} matches: only that many are kept. */
  readonly capped: boolean;
}

/**
 * A PDF drawn with pdf.js (FR-ASSET-12, D-40): every page as a canvas, drawn when it scrolls into view and again
 * after a zoom, in pdf.js's own worker (its URL through the `gitedit-worker` Trusted Types policy), with pdf.js's text
 * layer over it so the text can be selected and copied (F37). The bytes come from the FileService: a PDF file, or a
 * Word document or presentation it typeset. `page` (the File screen) has a toolbar with the page count, find (Mod+F:
 * every match highlighted with the CSS Custom Highlight API, Enter / Shift+Enter go through them) and the zoom; `pane`
 * (a side of a diff or a merge) always fits its width.
 */
export function PdfView({ data, variant, label }: { readonly data: Uint8Array; readonly variant: 'page' | 'pane'; readonly label: string }) {
  const [state, setState] = useState<{ readonly doc: PdfDocument; readonly pages: readonly PdfPage[] } | { readonly error: unknown } | null>(null);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [current, setCurrent] = useState(0);
  /** The text layers laid out so far, by page index. */
  const [layers, setLayers] = useState<ReadonlyMap<number, PdfTextLayer>>(() => new Map());
  const pageEls = useRef(new Map<number, HTMLElement>());
  /**
   * A match to scroll into view: its page first (`pageShown`), then its line once the page's text is laid out. Set by
   * a finished search and by going to a match; cleared once the line is shown.
   */
  const reveal = useRef<{ readonly page: number; pageShown: boolean } | null>(null);
  /** Changes on every "go to match" (Enter with one match keeps `current` but still scrolls back to it). */
  const [revealTick, setRevealTick] = useState(0);
  const { overlay } = useLocation();
  const findBox = useRef<HTMLSpanElement>(null);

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

  const q = query.trim();
  /** `null`: nothing to find; `matches: null`: still searching. */
  const search = q === '' || !pages ? null : result?.pages === pages && result.query === q ? result : { query: q, matches: null, capped: false };

  // Search every page's text (fetched from pdf.js's worker once per page) a moment after typing stops.
  useEffect(() => {
    if (!pages || q === '') return;
    const ac = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        const found: PdfTextMatch[] = [];
        let slice = performance.now();
        for (const [i, p] of pages.entries()) {
          // A page whose text cannot be read is searched as empty; the rest still counts.
          const text = await p.text().catch(() => null);
          if (ac.signal.aborted) return;
          if (text) for (const m of findInPage(text, q, PDF_MATCH_LIMIT + 1 - found.length)) found.push({ page: i, ...m });
          if (found.length > PDF_MATCH_LIMIT) break;
          if (performance.now() - slice > SEARCH_SLICE_MS) {
            await new Promise((r) => setTimeout(r, 0));
            if (ac.signal.aborted) return;
            slice = performance.now();
          }
        }
        const capped = found.length > PDF_MATCH_LIMIT;
        const kept = capped ? found.slice(0, PDF_MATCH_LIMIT) : found;
        // Start at the first match from the page in view on, as a browser's find does (not back on page 1).
        const top = firstPageInView(pageEls.current, pages.length);
        const start = Math.max(
          0,
          kept.findIndex((m) => m.page >= top),
        );
        setResult({ pages, query: q, matches: kept, capped });
        setCurrent(start);
        const m = kept[start];
        reveal.current = m ? { page: m.page, pageShown: false } : null;
        setRevealTick((t) => t + 1);
      })();
    }, SEARCH_DELAY_MS);
    return () => {
      ac.abort();
      clearTimeout(timer);
    };
  }, [q, pages]);

  const matches = search?.matches ?? null;

  // Every match on a page with a text layer highlighted, the current one stronger (no change to the DOM).
  useEffect(() => {
    const registry = highlights();
    if (!registry || !matches || matches.length === 0) return;
    const all = new Highlight();
    const now = new Highlight();
    for (const [i, m] of matches.entries()) {
      const range = layers.get(m.page)?.range(m.from, m.to);
      if (range) (i === current ? now : all).add(range);
    }
    registry.set(HIGHLIGHT_MATCH, all);
    registry.set(HIGHLIGHT_CURRENT, now);
    return () => {
      registry.delete(HIGHLIGHT_MATCH);
      registry.delete(HIGHLIGHT_CURRENT);
    };
  }, [matches, current, layers]);

  // Bring the current match into view: its page first (once), then its line when the page's text is laid out. A page
  // whose text never comes (it could not be read) is not scrolled to again when other pages come and go.
  useEffect(() => {
    const m = matches?.[current];
    const want = reveal.current;
    if (!want || !m || want.page !== m.page) return;
    const el = layers.get(m.page)?.elementAt(m.from);
    if (el) {
      reveal.current = null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
    } else if (!want.pageShown) {
      want.pageShown = true;
      pageEls.current.get(m.page)?.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }, [matches, current, layers, revealTick]);

  const go = (dir: 1 | -1) => {
    if (!matches || matches.length === 0) return;
    const next = (current + dir + matches.length) % matches.length;
    setCurrent(next);
    reveal.current = { page: matches[next]!.page, pageShown: false };
    setRevealTick((t) => t + 1);
  };
  const onFindKey = (e: FindKeyEvent) => {
    // react-aria stops every key it hands to this handler: let the others reach the app's shortcuts (Mod+P, Mod+F).
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) {
      e.continuePropagation();
      return;
    }
    e.preventDefault();
    go(e.shiftKey ? -1 : 1);
  };
  const focusFind = () => {
    const input = findBox.current?.querySelector('input');
    input?.focus();
    input?.select();
  };
  useCommand({
    id: 'file.findInPdf',
    title: 'Find in PDF',
    keys: ['Mod+F'],
    enabled: () => variant === 'page' && pages !== null && !(overlay !== null && MODAL_OVERLAYS.has(overlay)),
    run: focusFind,
  });
  const onTextLayer = (index: number, layer: PdfTextLayer | null) =>
    setLayers((now) => {
      const next = new Map(now);
      if (layer) next.set(index, layer);
      else next.delete(index);
      return next;
    });
  const onPageEl = (index: number, el: HTMLElement | null) => {
    if (el) pageEls.current.set(index, el);
    else pageEls.current.delete(index);
  };
  const count =
    search === null ? '' : matches === null ? null : matches.length === 0 ? 'No results' : `${current + 1} of ${matches.length}${search.capped ? '+' : ''}`;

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
          <span ref={findBox} className="ge-fp-find">
            <SearchField variant="compact" label="Find in PDF" placeholder="Find in PDF" width={220} value={query} onChange={setQuery} onKeyDown={onFindKey} />
            <span className="ge-fp-find__count" aria-live="polite" data-testid="file-pdf-find-count">
              {count ?? <span aria-hidden="true">Searching…</span>}
            </span>
            <IconButton
              icon="arrow-up"
              size={28}
              iconSize={14}
              label="Previous match"
              hint="Press to go to the previous match (Shift Enter)"
              isDisabled={!matches || matches.length === 0}
              onPress={() => go(-1)}
            />
            <IconButton
              icon="arrow-down"
              size={28}
              iconSize={14}
              label="Next match"
              hint="Press to go to the next match (Enter)"
              isDisabled={!matches || matches.length === 0}
              onPress={() => go(1)}
            />
          </span>
          <span className="ge-fp-toolbar__sep" aria-hidden="true" />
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
          state.pages.map((p, i) => (
            <PdfPageCanvas
              key={i}
              page={p}
              number={i + 1}
              scale={scale}
              root={box}
              onTextLayer={(layer) => onTextLayer(i, layer)}
              onElement={(el) => onPageEl(i, el)}
            />
          ))
        )}
      </div>
    </div>
  );
}

/**
 * One page: its size right away, drawn once it comes near the view (and again when the scale changes), its text laid
 * out over the canvas once (and again for another scale).
 */
function PdfPageCanvas({
  page,
  number,
  scale,
  root,
  onTextLayer,
  onElement,
}: {
  readonly page: PdfPage;
  readonly number: number;
  readonly scale: number;
  readonly root: RefObject<HTMLDivElement | null>;
  readonly onTextLayer: (layer: PdfTextLayer | null) => void;
  readonly onElement: (el: HTMLElement | null) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const textBox = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  /** The page came near the view once: its text layer is laid out then and kept (a selection may run across it). */
  const [seen, setSeen] = useState(false);
  const [failed, setFailed] = useState(false);
  const layer = useRef<PdfTextLayer | null>(null);
  /** The scale the text layer should have (read when it is created). */
  const latestScale = useRef(scale);
  const notify = useRef(onTextLayer);
  useEffect(() => {
    latestScale.current = scale;
    notify.current = onTextLayer;
  });

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const near = entries.some((e) => e.isIntersecting);
        setVisible(near);
        if (near) setSeen(true);
      },
      { root: root.current, rootMargin: '600px 0px' },
    );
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

  // The text layer: laid out once the page has been near the view, kept while the page lives.
  useEffect(() => {
    const el = textBox.current;
    if (!el || !seen) return;
    const ac = new AbortController();
    let made: PdfTextLayer | null = null;
    const at = latestScale.current;
    page.renderText(el, at, ac.signal).then(
      (l) => {
        made = l;
        if (latestScale.current !== at) l.update(latestScale.current);
        layer.current = l;
        notify.current(l);
      },
      () => {
        // Without its text the page still shows; it just cannot be selected or searched visibly.
      },
    );
    return () => {
      ac.abort();
      if (made) {
        made.destroy();
        layer.current = null;
        notify.current(null);
      }
    };
  }, [page, seen]);

  useEffect(() => {
    layer.current?.update(scale);
  }, [scale]);

  const w = Math.floor(page.width * scale);
  const h = Math.floor(page.height * scale);
  return (
    <div ref={onElement} className="ge-fp-pdf__page" style={{ width: w, height: h }} data-testid="file-pdf-page">
      <canvas ref={canvas} aria-label={`Page ${number}`} role="img" style={{ width: w, height: h }} />
      <div ref={textBox} className="ge-fp-pdf__text" data-testid="file-pdf-text" />
      {failed ? <span className="ge-fp-pdf__failed">This page could not be drawn.</span> : null}
    </div>
  );
}

interface HighlightRegistry {
  set(name: string, highlight: Highlight): unknown;
  delete(name: string): boolean;
}

/** The CSS Custom Highlight API's registry (Chromium/Electron), or `null` (happy-dom): then nothing is highlighted. */
function highlights(): HighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return css?.highlights && typeof (globalThis as { Highlight?: unknown }).Highlight === 'function' ? css.highlights : null;
}

/** The index of the first page whose bottom is below the top of the window (the page being read), else 0. */
function firstPageInView(els: ReadonlyMap<number, HTMLElement>, count: number): number {
  for (let i = 0; i < count; i++) {
    const el = els.get(i);
    if (el && el.getBoundingClientRect().bottom > 0) return i;
  }
  return 0;
}
