import { useEffect, useRef, useState } from 'react';
import type { EditorController } from '@gitedit/editor';
import type { OutlineItem } from '@gitedit/render';
import { useServices } from '../../../services/context';
import type { AppServices, PageView } from '../../../services/types';
import type { PageModeViewProps } from '../../../shell/pageModes';
import { ContentWidthResizers } from '../ContentWidthResizers';
import { OutlineAside, outlineItems } from '../read/OutlineAside';
import type { SharedEditor } from './sharedEditor';
import { usePageEditor } from './usePageEditor';
import { useAiUiStore } from '../../../ai/store';
import './edit.css';

/**
 * Edit mode body (Edit.md §2.3-2.4; FR-EDIT-01 WYSIWYG, FR-EDIT-04..14, FR-EDIT-18): the WYSIWYG editor in the
 * content column (the editor scrolls itself and draws the 680px article, the block handle, the dark selection
 * toolbar, the slash menu, code / Mermaid / math / raw-block node views, link picker and table toolbar) and the
 * "On this page" panel, which follows the editor's scroll and is fed by a live render of the edited text. The header,
 * Ctrl S (write now, D-36), the status bar and the notices (write failures, changes made outside GitEdit.md) belong to
 * the page screen. Dragging the article's edges changes the page width (#180, `ContentWidthResizers`).
 */
export function EditView(props: PageModeViewProps) {
  const slot = useRef<HTMLDivElement>(null);
  const { editor, shared } = usePageEditor(props, slot);
  const services = useServices();
  const outline = useLiveOutline(services, props.page, shared);
  const items = outlineItems(outline);
  const active = useActiveHeading(editor, shared, items);
  // The chat beside the page takes the outline's room (AiChat board).
  const chatOpen = useAiUiStore((st) => st.chatOpen);
  // The editor's article once it is in the slot: the page width dividers follow its edges.
  const [column, setColumn] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setColumn(editor ? (slot.current?.querySelector<HTMLElement>('.ge-ed-article') ?? null) : null);
  }, [editor]);
  return (
    <div className="ge-pageedit" data-testid="page-edit-view">
      <div className="ge-pageedit__main">
        <div ref={slot} className="ge-pageeditor__slot" />
        {/* The article's `max-width: calc(100% - 112px)` is not zoomed: the text size only widens its width. */}
        <ContentWidthResizers column={column} room={(parent, zoom) => (parent - 112) / zoom} />
      </div>
      {chatOpen ? null : (
        <OutlineAside
          path={props.page.path}
          items={items}
          activeId={active.id}
          onSelect={(id) => {
            active.pin(id);
            editor?.scrollToHeading(id);
          }}
          lastCommit={undefined}
          onOpenHistory={() => {}}
        />
      )}
    </div>
  );
}

/** Outline of the text being edited: the page's outline, re-rendered (markdown worker) once typing pauses. */
export function useLiveOutline(services: AppServices, page: PageView, shared: SharedEditor, delayMs = 400): readonly OutlineItem[] {
  const [outline, setOutline] = useState<readonly OutlineItem[]>(page.rendered.outline);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    const run = () => {
      timer = null;
      controller?.abort();
      const c = new AbortController();
      controller = c;
      services.pages.render({ path: page.path, text: shared.doc.text, variant: 'page', signal: c.signal }).then(
        (r) => {
          if (!c.signal.aborted) setOutline(r.outline);
        },
        () => {},
      );
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, delayMs);
    };
    // Edits made before this view mounted (the page as read is not re-read while Edit has it) may differ from it.
    if (shared.doc.dirty) run();
    const off = shared.doc.changes.subscribe(schedule);
    return () => {
      off();
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }, [services, page, shared, delayMs]);
  return outline;
}

/**
 * Scroll-spy for the Edit outline (FR-MD-10): the last heading at or above the editor's top visible block. A click
 * pins its item until the user scrolls again.
 */
function useActiveHeading(editor: EditorController | null, shared: SharedEditor, items: readonly OutlineItem[]): { id: string | null; pin(id: string): void } {
  const [active, setActive] = useState<string | null>(null);
  const pinned = useRef<string | null>(null);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  });
  useEffect(() => {
    if (!editor) return;
    let raf = 0;
    const compute = () => {
      raf = 0;
      const list = itemsRef.current;
      if (pinned.current) return;
      const top = editor.topVisibleOffset();
      let id = list[0]?.id ?? null;
      for (const o of list) if (o.from <= top) id = o.id;
      setActive((prev) => (prev === id ? prev : id));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(compute);
    };
    const onUser = () => {
      pinned.current = null;
    };
    const el = shared.element;
    compute();
    el.addEventListener('scroll', onScroll, { capture: true, passive: true });
    el.addEventListener('wheel', onUser, { passive: true });
    el.addEventListener('keydown', onUser);
    el.addEventListener('pointerdown', onUser);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener('scroll', onScroll, { capture: true });
      el.removeEventListener('wheel', onUser);
      el.removeEventListener('keydown', onUser);
      el.removeEventListener('pointerdown', onUser);
    };
  }, [editor, shared]);
  const fallback = items[0]?.id ?? null;
  const id = active !== null && items.some((o) => o.id === active) ? active : fallback;
  return {
    id,
    pin: (next) => {
      pinned.current = next;
      setActive(next);
    },
  };
}
