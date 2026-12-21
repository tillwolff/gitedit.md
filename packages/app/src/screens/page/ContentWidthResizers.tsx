import { useEffect, useState } from 'react';
import { useObservable, useServices } from '../../services/context';
import { CONTENT_WIDTH_DEFAULT, CONTENT_WIDTH_MAX, CONTENT_WIDTH_MIN, clampContentWidth, contentWidthPatch } from '../../services/contentWidth';
import { contentZoom } from '../../shell/Appearance';
import { PanelResizer } from '../../shell/PanelResizer';
import './contentWidth.css';

export interface ContentWidthResizersProps {
  /** The text column (Read's article, the editor's `.ge-ed-article`); `null` while there is none (no handles then). */
  readonly column: HTMLElement | null;
  /**
   * The widest the column can be in stored px (at 100 % text size), as its CSS allows it: `parentWidth` is the width of
   * the element it is centred in, `zoom` the text size (`--ge-content-zoom`).
   */
  readonly room: (parentWidth: number, zoom: number) => number;
}

/** Where the handles sit, in px from the left of the element they are positioned in. */
interface Edges {
  readonly left: number;
  readonly right: number;
}

/**
 * The page width dividers (#180): a {@link PanelResizer} on each edge of the centred text column in Read and Edit.
 * Dragging either edge widens or narrows the column on both sides; the right one is the `separator` for the keyboard
 * (←/→, Home/End) and assistive technology; a double-click on either goes back to Default (680). A width set by
 * dragging or the keys is Custom in Settings, which keeps it (`contentWidthPatch`) to go back to. The width is the
 * `contentWidth` setting, applied as `--ge-content-width` by `AppearanceSync`, in px at 100 % text size: a drag at another
 * text size stores the width the column would have at 100 %.
 *
 * Render it inside a positioned element that holds the column's scroller (Read's `.ge-read__pane`, Edit's
 * `.ge-pageedit__main`): the handles span its height and follow the column's edges as it, its scroller or the window
 * change size (the edges are measured, so a scroll bar or the text size never puts them off the column).
 */
export function ContentWidthResizers({ column, room }: ContentWidthResizersProps) {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const width = clampContentWidth(settings.contentWidth);
  const zoom = contentZoom(settings.fontScale);
  const [edges, setEdges] = useState<Edges | null>(null);
  useEffect(() => {
    const host = column?.parentElement;
    if (!column || !host) return;
    const measure = () => {
      // The handles' positioned ancestor (the pane), not the scroller: they must not scroll with the page.
      const frame = column.closest('.ge-read__pane, .ge-pageedit__main');
      const base = frame?.getBoundingClientRect().left ?? 0;
      const r = column.getBoundingClientRect();
      setEdges({ left: r.left - base, right: r.right - base });
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(column);
    observer?.observe(host);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [column]);
  if (!column) return null;
  const common = {
    label: 'Page width',
    width,
    min: CONTENT_WIDTH_MIN,
    max: CONTENT_WIDTH_MAX,
    reset: CONTENT_WIDTH_DEFAULT,
    room: () => Math.max(CONTENT_WIDTH_MIN, Math.min(CONTENT_WIDTH_MAX, Math.floor(room(column.parentElement?.clientWidth ?? 0, zoom)))),
    panel: () => column,
    cssVar: '--ge-content-width',
    scale: () => zoom,
    centered: true,
    onChange: (px: number) => void services.settings.update(contentWidthPatch(px)),
  } as const;
  return (
    <>
      <div className="ge-contentwidth__edge is-left" style={edges ? { left: edges.left } : undefined}>
        <PanelResizer {...common} edge="left" mirror className="ge-contentwidth__resizer" testId="content-resizer-left" />
      </div>
      <div className="ge-contentwidth__edge is-right" style={edges ? { left: edges.right } : undefined}>
        <PanelResizer {...common} edge="right" className="ge-contentwidth__resizer" testId="content-resizer" />
      </div>
    </>
  );
}
