import { useEffect, useRef, useState } from 'react';
import type { EditorController } from '@gitedit/editor';
import type { RenderResult } from '@gitedit/render';
import type { CommitHandle } from '@gitedit/render/dom';
import { Icon } from '@gitedit/ui';
import { useObservable, useServices } from '../../../services/context';
import type { AppServices, PageView } from '../../../services/types';
import type { PageModeViewProps } from '../../../shell/pageModes';
import { Rendered } from '../../../components/Rendered';
import type { SharedEditor } from '../edit/sharedEditor';
import { usePageEditor } from '../edit/usePageEditor';
import '../edit/edit.css';
import './source.css';

/**
 * Source mode body (Source.md §2.4-2.5; FR-EDIT-01 Source + split preview, FR-EDIT-02, FR-EDIT-03, FR-EDIT-16): the
 * Markdown source in CodeMirror (the shared editor in Source mode: line numbers, active line, monochrome tokens, soft
 * wrap in the view only) under a 32px file bar ("guides/deploy.md … Line wrap: preserve"), and, with Split on, the
 * live compact preview (markdown worker, `variant: 'preview'`) whose scroll follows the source by canonical offsets
 * ("Scroll synced"). Source is a sub-mode of Edit: the header pill, Split toggle, notices and Ctrl S are the page
 * screen's. Split on: 600px source pane; off: full width.
 */
export function SourceView(props: PageModeViewProps) {
  const slot = useRef<HTMLDivElement>(null);
  const { editor, shared } = usePageEditor(props, slot);
  const services = useServices();
  const config = useObservable(services.workspace.config);
  const docsRoot = config?.docsRoot ?? services.repositories.current.get()?.docsRoot ?? '';
  const path = props.page.path;
  const displayPath = docsRoot && path.startsWith(`${docsRoot}/`) ? path.slice(docsRoot.length + 1) : path;
  const wrap = config?.markdown.lineWrap ?? 'preserve';
  return (
    <div className={`ge-pagesource${props.split ? ' is-split' : ''}`} data-testid="page-source-view">
      <section className="ge-pagesource__src" aria-label="Markdown source">
        <div className="ge-panebar">
          <span className="ge-panebar__path">{displayPath}</span>
          <span className="ge-panebar__spacer" />
          <span>Line wrap: {typeof wrap === 'number' ? `${wrap} columns` : wrap}</span>
        </div>
        <div ref={slot} className="ge-pageeditor__slot" />
      </section>
      {props.split ? <SourcePreview services={services} page={props.page} shared={shared} editor={editor} /> : null}
    </div>
  );
}

/** Live preview of the source, re-rendered once typing pauses, scrolled to the source's top visible block. */
function SourcePreview({
  services,
  page,
  shared,
  editor,
}: {
  readonly services: AppServices;
  readonly page: PageView;
  readonly shared: SharedEditor;
  readonly editor: EditorController | null;
}) {
  const result = useLivePreview(services, page, shared);
  const scroller = useRef<HTMLDivElement>(null);
  const handle = useRef<CommitHandle | null>(null);

  const sync = () => {
    const sc = scroller.current;
    const h = handle.current;
    if (!sc || !h || !editor) return;
    const offset = editor.topVisibleOffset();
    const el = h.elementAtOffset(offset);
    if (!el) return;
    // Rects, not offsetTop/offsetHeight: the preview article is zoomed by the text size, and only rects are in the
    // scroller's (unzoomed) pixels.
    const box = el.getBoundingClientRect();
    const top = box.top - sc.getBoundingClientRect().top + sc.scrollTop;
    // Within a long block, follow proportionally (source offsets map linearly enough inside one block).
    const from = Number(el.dataset['srcFrom'] ?? NaN);
    const to = Number(el.dataset['srcTo'] ?? NaN);
    const frac = Number.isFinite(from) && Number.isFinite(to) && to > from ? Math.min(1, Math.max(0, (offset - from) / (to - from))) : 0;
    sc.scrollTop = Math.max(0, top + frac * box.height - 8);
  };
  const syncRef = useRef(sync);
  useEffect(() => {
    syncRef.current = sync;
  });

  // FR-EDIT-01 "Scroll synced": the preview follows the source scroll by canonical offsets.
  useEffect(() => {
    if (!editor) return;
    let raf = 0;
    const onScroll = () => {
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0;
          syncRef.current();
        });
    };
    const el = shared.element;
    el.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [editor, shared]);

  return (
    <section className="ge-pagesource__preview" aria-label="Preview">
      <div className="ge-panebar">
        <span className="ge-panebar__title">Preview</span>
        <span className="ge-panebar__spacer" />
        <Icon name="arrow-down" size={13} strokeWidth={2} />
        <span>Scroll synced</span>
      </div>
      <div ref={scroller} className="ge-pagesource__preview-scroller" data-testid="source-preview-scroller">
        {result ? (
          <Rendered
            result={result}
            path={page.path}
            className="ge-markdown--preview"
            onCommit={(h) => {
              handle.current = h;
              requestAnimationFrame(() => syncRef.current());
            }}
          />
        ) : null}
      </div>
    </section>
  );
}

/** The preview render of the canonical text: immediately on mount, then 150 ms after the last change. */
function useLivePreview(services: AppServices, page: PageView, shared: SharedEditor, delayMs = 150): RenderResult | null {
  const [result, setResult] = useState<RenderResult | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    const run = () => {
      timer = null;
      controller?.abort();
      const c = new AbortController();
      controller = c;
      services.pages.render({ path: page.path, text: shared.doc.text, variant: 'preview', signal: c.signal }).then(
        (r) => {
          if (!c.signal.aborted) setResult(r);
        },
        () => {},
      );
    };
    run();
    const off = shared.doc.changes.subscribe(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, delayMs);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }, [services, page.path, shared, delayMs]);
  return result;
}
