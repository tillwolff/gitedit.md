import { useEffect, useRef, useState, type RefObject } from 'react';
import { findAnchorTarget } from '@gitedit/render/dom';

/**
 * Scroll-spy for the outline (FR-MD-10, Main.md §2.5) and the Read-mode scroll position (FR-EDIT-01).
 *
 * The active heading is the last outline heading whose top has passed a line a little below the top of the scroller
 * (`min(120px, 25%)`); before the first heading the first item is active (the board marks "Pipeline" at the top of
 * the page). At the very end of the page the last heading on screen wins, because short final sections never reach
 * the line. Headings in blocks the DOM commit has not filled yet fall back to their block wrapper (`data-src-from`).
 * Clicking an outline link pins that item until the user scrolls by hand (wheel, touch, pointer, keys), so a
 * jump near the end of the page keeps the clicked item marked.
 */
export interface SpyItem {
  readonly id: string;
  /** Canonical offset of the heading (outline `from`). */
  readonly from: number;
}

/** The block wrapper (`.ge-block[data-src-from][data-src-to]`) that contains `offset`, or the last one before it. */
export function blockAtOffset(content: ParentNode, offset: number): HTMLElement | null {
  let before: HTMLElement | null = null;
  for (const el of content.querySelectorAll<HTMLElement>('.ge-block[data-src-from]')) {
    const from = Number(el.dataset['srcFrom']);
    const to = Number(el.dataset['srcTo']);
    if (from <= offset && offset <= to) return el;
    if (from <= offset) before = el;
  }
  return before;
}

export function computeActiveHeading(scroller: HTMLElement, content: ParentNode, items: readonly SpyItem[]): string | null {
  const first = items[0];
  if (!first) return null;
  // Not laid out (hidden tab, tests without layout): nothing has scrolled past anything yet.
  if (scroller.clientHeight === 0) return first.id;
  const box = scroller.getBoundingClientRect();
  const threshold = box.top + Math.min(120, Math.max(24, scroller.clientHeight * 0.25));
  const bottom = box.top + scroller.clientHeight;
  const atEnd = scroller.scrollHeight > scroller.clientHeight + 1 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
  let active = first.id;
  let lastOnScreen: string | null = null;
  for (const item of items) {
    const el = findAnchorTarget(content, item.id) ?? blockAtOffset(content, item.from);
    if (!el) continue;
    const top = el.getBoundingClientRect().top;
    if (top <= threshold) active = item.id;
    if (top < bottom) lastOnScreen = item.id;
  }
  return atEnd && lastOnScreen ? lastOnScreen : active;
}

/**
 * Canonical offset of the first block whose bottom is below the top of the scroller; 0 while the page is scrolled to
 * the very top, where the page starts above its first block (the properties row of the front matter), so Edit and
 * Source open at the top too.
 */
export function topVisibleOffset(scroller: HTMLElement, content: ParentNode): number | null {
  const blocks = content.querySelectorAll<HTMLElement>('.ge-block[data-src-from]');
  if (blocks.length && scroller.scrollTop <= 0) return 0;
  const top = scroller.getBoundingClientRect().top;
  for (const el of blocks) {
    if (el.getBoundingClientRect().bottom > top + 1) return Number(el.dataset['srcFrom']);
  }
  return null;
}

/**
 * Wires scroll-spy and position reporting to a scroller. Returns the active id and `pin(id)` for outline clicks.
 * `content` is the element holding the rendered blocks; `version` changes when the blocks change (re-measure).
 */
export function useScrollSpy(o: {
  readonly scroller: RefObject<HTMLElement | null>;
  readonly content: RefObject<HTMLElement | null>;
  readonly items: readonly SpyItem[];
  readonly version: unknown;
  readonly onTopOffset?: (offset: number) => void;
}): { readonly active: string | null; pin(id: string): void } {
  const { items, version } = o;
  const [active, setActive] = useState<string | null>(items[0]?.id ?? null);
  const pinned = useRef<string | null>(null);
  const report = useRef(o.onTopOffset);
  useEffect(() => {
    report.current = o.onTopOffset;
  });
  const key = items.map((i) => `${i.id}@${i.from}`).join(' ');

  useEffect(() => {
    const scroller = o.scroller.current;
    if (!scroller) return;
    let frame = 0;
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16) as unknown as number;
    const caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : (id: number) => clearTimeout(id);
    const update = () => {
      frame = 0;
      const content = o.content.current ?? scroller;
      if (!pinned.current) setActive(computeActiveHeading(scroller, content, items));
      const offset = topVisibleOffset(scroller, content);
      if (offset !== null) report.current?.(offset);
    };
    const schedule = () => {
      if (!frame) frame = raf(update);
    };
    const release = () => {
      if (!pinned.current) return;
      pinned.current = null;
      schedule();
    };
    const userInput = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    scroller.addEventListener('scroll', schedule, { passive: true });
    for (const t of userInput) scroller.addEventListener(t, release, { passive: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    ro?.observe(scroller);
    if (o.content.current) ro?.observe(o.content.current);
    schedule();
    return () => {
      if (frame) caf(frame);
      scroller.removeEventListener('scroll', schedule);
      for (const t of userInput) scroller.removeEventListener(t, release);
      ro?.disconnect();
    };
    // `key` stands for `items`; refs are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version]);

  return {
    active: active !== null && items.some((i) => i.id === active) ? active : (items[0]?.id ?? null),
    pin(id) {
      pinned.current = id;
      setActive(id);
    },
  };
}
