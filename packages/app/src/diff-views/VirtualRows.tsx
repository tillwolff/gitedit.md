'use no memo';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { measureElement, observeElementRect, useVirtualizer } from '@tanstack/react-virtual';

const INITIAL_RECT = { width: 1200, height: 900 };

/**
 * Above this many rows a diff view mounts only the rows in and near the visible part of its scroll container (NFR-04:
 * the diff of a long page has thousands of blocks or lines; rendering them all took seconds). Fewer rows render all
 * at once.
 */
export const VIRTUAL_MIN_ROWS = 400;

/** Props a windowed row spreads onto its outermost element (measured for its real height). */
export interface RowSlot {
  readonly ref: (el: HTMLElement | null) => void;
  readonly 'data-index': number;
}

/** "Scroll this row into view"; a new object per request. */
export interface ScrollRequest {
  readonly id: string;
  readonly n: number;
}

export interface VirtualRowsProps {
  readonly count: number;
  readonly keyOf: (index: number) => string;
  /** Height estimate of a row before it was measured (px). */
  readonly estimate: (index: number) => number;
  /** The row element; `slot` is `null` when every row renders. */
  readonly render: (index: number, slot: RowSlot | null) => ReactNode;
  /** The element that scrolls the rows. Without it every row renders. */
  readonly scrollParent?: (() => HTMLElement | null) | undefined;
  /** Brings the row holding `id` (see `indexOf`) into the middle of the view, mounting it first. */
  readonly scrollTo?: ScrollRequest | null | undefined;
  readonly indexOf: (id: string) => number;
}

/**
 * The rows of a diff view, windowed when there are many (TanStack Virtual over the view's scroll container). The rows
 * stay in normal flow between two spacers, so the views' CSS (margins, grid rows, `:first-child`) applies unchanged;
 * each mounted row is measured. `'use no memo'`: the virtualizer instance reads fresh state in its methods.
 */
export function VirtualRows(props: VirtualRowsProps) {
  const { count, keyOf, render, scrollParent } = props;
  if (!scrollParent || count < VIRTUAL_MIN_ROWS) {
    return (
      <>
        {Array.from({ length: count }, (_, i) => (
          <Fragment key={keyOf(i)}>{render(i, null)}</Fragment>
        ))}
      </>
    );
  }
  return <Windowed {...props} scrollParent={scrollParent} />;
}

function Windowed({ count, keyOf, estimate, render, scrollParent, scrollTo, indexOf }: VirtualRowsProps & { readonly scrollParent: () => HTMLElement | null }) {
  // Where the rows start in the scroll container (its padding and what precedes them, such as the property table).
  const [margin, setMargin] = useState(0);
  const rowEls = useRef(new Map<number, HTMLElement>());
  // oxlint-disable-next-line react/incompatible-library -- this component opts out of the compiler ('use no memo').
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: scrollParent,
    estimateSize: estimate,
    getItemKey: keyOf,
    overscan: 6,
    scrollMargin: margin,
    // Rows on the first paint, before the scroll element was measured, and while it has no size (a hidden panel; no
    // layout in tests): with a zero height the virtualizer would mount no row at all.
    initialRect: INITIAL_RECT,
    observeElementRect: (instance, cb) => observeElementRect(instance, (rect) => cb(rect.height > 0 ? rect : INITIAL_RECT)),
    // A row without layout (a hidden panel, tests) measures 0: keep its estimate.
    measureElement: (el, entry, instance) => measureElement(el, entry, instance) || estimate(Number(el.getAttribute('data-index'))),
  });
  const items = virtualizer.getVirtualItems();
  const firstIndex = items[0]?.index ?? -1;
  const firstStart = items[0]?.start ?? 0;

  useLayoutEffect(() => {
    const scroller = scrollParent();
    const el = rowEls.current.get(firstIndex);
    if (!scroller || !el) return;
    const box = scroller.getBoundingClientRect();
    // No layout (a hidden panel, tests): nothing to measure.
    if (box.height === 0) return;
    // The first row sits below the spacer that stands for the rows before it: what is above that is the margin.
    const top = el.getBoundingClientRect().top - box.top + scroller.scrollTop;
    const next = Math.round(top - (firstStart - margin));
    if (Math.abs(next - margin) > 1) setMargin(next);
  }, [scrollParent, firstIndex, firstStart, margin]);

  // Only a new request scrolls (not a new row list): the latest `indexOf` is read through a ref.
  const find = useRef(indexOf);
  useLayoutEffect(() => {
    find.current = indexOf;
  });
  useEffect(() => {
    if (!scrollTo) return;
    const index = find.current(scrollTo.id);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' });
  }, [scrollTo, virtualizer]);

  const last = items[items.length - 1];
  const before = items[0] ? items[0].start - margin : 0;
  const after = last ? virtualizer.getTotalSize() - (last.end - margin) : 0;
  return (
    <>
      {before > 0 ? <div className="ge-dv-vspace" aria-hidden="true" style={{ height: before }} /> : null}
      {items.map((it) => {
        const slot: RowSlot = {
          'data-index': it.index,
          ref: (el) => {
            if (el) rowEls.current.set(it.index, el);
            else rowEls.current.delete(it.index);
            virtualizer.measureElement(el);
          },
        };
        return <Fragment key={it.key}>{render(it.index, slot)}</Fragment>;
      })}
      {after > 0 ? <div className="ge-dv-vspace" aria-hidden="true" style={{ height: after }} /> : null}
    </>
  );
}
