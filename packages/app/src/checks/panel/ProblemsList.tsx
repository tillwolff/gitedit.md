'use no memo';
// TanStack Virtual keeps mutable state the React Compiler cannot see; this file opts out of the compiler.
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { Icon, cx, type IconName } from '@gitedit/ui';
import { stripDocsRoot } from '../../services/format';
import type { ProblemSeverity, ProblemView } from '../../services/types';
import { lineLabel, listMessage, problemAriaLabel, problemCount, problemRowKey, type ProblemRow } from './model';

/** Board row height (page rows and problem rows). */
export const ROW_HEIGHT = 28;
/** Board list padding: 4 above the first row, 8 below the last. */
const LIST_PADDING_START = 4;
const LIST_PADDING_END = 8;

export const SEVERITY_ICON: { readonly [S in ProblemSeverity]: { readonly icon: IconName; readonly strokeWidth: number } } = {
  error: { icon: 'x-circle', strokeWidth: 2.2 },
  warning: { icon: 'alert-triangle', strokeWidth: 2 },
  info: { icon: 'info', strokeWidth: 2 },
};

/** The page row that stays pinned at the top: the last page row at or above the first visible row. */
function stickyIndexFor(pageIndexes: readonly number[], startIndex: number): number {
  let sticky = -1;
  for (const i of pageIndexes) {
    if (i > startIndex) break;
    sticky = i;
  }
  return sticky;
}

export interface ProblemsListProps {
  readonly rows: readonly ProblemRow[];
  readonly docsRoot: string;
  readonly selectedId: string | null;
  /**
   * The store's `followNonce`: for each new value (and when the list mounts) the selected problem's row is scrolled
   * into view once it is in the list (the selection followed F8 or a reveal elsewhere; the panel remounts per screen).
   */
  readonly followNonce?: number;
  /** The row with the roving tab stop; falls back to the selected problem, then the first row. */
  readonly focusKey: string | null;
  readonly onFocusKey: (key: string) => void;
  /** Enter, Space or a click on a problem. */
  readonly onOpen: (p: ProblemView) => void;
  /** Collapses or expands a page (Enter, Space, ←/→ or a click on its row). */
  readonly onExpand: (page: string, expanded: boolean) => void;
}

/** The row element of `key` inside `tree`, if rendered. */
function rowElement(tree: HTMLElement | null, key: string): HTMLElement | null {
  return tree?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) ?? null;
}

/**
 * The Problems list (FR-CHECK-05, FR-CHECK-06; Problems board): pages with their problems, as a `tree` (pages are the
 * collapsible level 1, problems level 2; a flat DOM with `aria-level`, `aria-setsize` and `aria-posinset` because the
 * rows are virtualized; single selection: only the selected problem carries `aria-selected`). One roving tab stop:
 * ↑/↓ move, Home/End go to the first/last row, → expands a page or moves into it, ← collapses it or moves to the page
 * of a problem, Enter or Space toggles a page or opens a problem (so does a click). Keys act on the row that has the
 * focus, and a row that gets the focus some other way (assistive technology, a press released elsewhere) becomes the
 * tab stop. The page row of the rows in view stays pinned at the top while its problems scroll. When the focused row
 * goes away (fixed, filtered out, collapsed into its page) the focus moves to the new tab stop instead of falling to
 * the document.
 */
export function ProblemsList({ rows, docsRoot, selectedId, followNonce = 0, focusKey, onFocusKey, onOpen, onExpand }: ProblemsListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const treeRef = useRef<HTMLDivElement | null>(null);
  /** The row the keyboard moved the tab stop to: focused once a render has made it the tab stop. */
  const focusPending = useRef<string | null>(null);
  /** The row element that has the focus; kept when it is removed while focused (to hand the focus on). */
  const focusedRow = useRef<HTMLElement | null>(null);
  /** Index of the tab stop at the last render: a tab stop that went away hands over to the row now there. */
  const lastActive = useRef(-1);
  /** The `followNonce` the selected row was last scrolled into view for (`null`: not yet, so mounting scrolls to it). */
  const followed = useRef<number | null>(null);

  const indexOf = (key: string | null) => (key === null ? -1 : rows.findIndex((r) => r.key === key));
  let activeIndex = indexOf(focusKey);
  if (activeIndex < 0 && focusKey !== null && lastActive.current >= 0 && rows.length > 0) activeIndex = Math.min(lastActive.current, rows.length - 1);
  if (activeIndex < 0 && selectedId) activeIndex = indexOf(problemRowKey(selectedId));
  if (activeIndex < 0 && rows.length > 0) activeIndex = 0;
  const activeKey = rows[activeIndex]?.key ?? null;
  const pageIndexes = rows.flatMap((r, i) => (r.kind === 'page' ? [i] : []));

  // oxlint-disable-next-line react/incompatible-library -- this component opts out of the compiler ('use no memo').
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    paddingStart: LIST_PADDING_START,
    paddingEnd: LIST_PADDING_END,
    // Keyboard moves keep the row below the pinned page row.
    scrollPaddingStart: ROW_HEIGHT,
    // Lets tests (no layout) render rows; the real size is measured on mount.
    initialRect: { width: 1200, height: 400 },
    getItemKey: (i) => rows[i]?.key ?? i,
    rangeExtractor: (range) => {
      const out = new Set(defaultRangeExtractor(range));
      const sticky = stickyIndexFor(pageIndexes, range.startIndex);
      if (sticky >= 0) out.add(sticky);
      // Keep the tab stop mounted so Tab and screen readers always find it.
      if (activeIndex >= 0) out.add(activeIndex);
      return [...out].sort((a, b) => a - b);
    },
  });
  const virtualRows = virtualizer.getVirtualItems();
  const stickyIndex = stickyIndexFor(pageIndexes, virtualizer.range?.startIndex ?? 0);

  // The selection followed a problem made active elsewhere (F8, a reveal, the editor's card): show its row. Not on every
  // render, so scrolling the list by hand afterwards is not undone.
  const selectedIndex = selectedId === null ? -1 : indexOf(problemRowKey(selectedId));
  useEffect(() => {
    if (selectedIndex < 0 || followed.current === followNonce) return;
    followed.current = followNonce;
    virtualizer.scrollToIndex(selectedIndex, { align: 'auto' });
  });

  // The focus follows the tab stop the keyboard moved, and leaves a focused row that went away for the new tab stop. A
  // layout effect runs at the commit of its own render: a passive effect of an earlier render (the virtualizer
  // re-renders from its scroll and resize observers) can run late, after the next key press, and would focus the row
  // that was the tab stop then (the focus ring stays behind while the tab stop moves on).
  useLayoutEffect(() => {
    lastActive.current = activeIndex;
    if (activeKey === null) return;
    const active = document.activeElement;
    const lost = focusedRow.current !== null && !focusedRow.current.isConnected && (active === null || active === document.body);
    if (!lost && focusPending.current !== activeKey) return;
    focusPending.current = null;
    rowElement(treeRef.current, activeKey)?.focus({ preventScroll: true });
  });

  const moveTo = (index: number) => {
    const row = rows[Math.max(0, Math.min(rows.length - 1, index))];
    if (!row) return;
    if (row.key === activeKey) {
      // The tab stop stays (no render follows): focus its row now.
      focusPending.current = null;
      rowElement(treeRef.current, row.key)?.focus({ preventScroll: true });
    } else focusPending.current = row.key;
    onFocusKey(row.key);
    virtualizer.scrollToIndex(rows.indexOf(row), { align: 'auto' });
  };

  /** Index of the row `target` is in (the focused row: keys act on it), `-1` for the tree itself. */
  const rowIndexOf = (target: EventTarget | null): number => {
    const el = target instanceof Element ? target.closest('[data-key]') : null;
    return el && treeRef.current?.contains(el) ? indexOf(el.getAttribute('data-key')) : -1;
  };

  const activate = (row: ProblemRow) => {
    if (row.kind === 'page') onExpand(row.group.page, !row.expanded);
    else onOpen(row.problem);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    // The row with the focus, else (the tree itself has it) the tab stop.
    const focusedIndex = rowIndexOf(e.target);
    const index = focusedIndex >= 0 ? focusedIndex : activeIndex;
    const row = rows[index];
    if (!row) return;
    switch (e.key) {
      case 'ArrowDown':
        moveTo(index + 1);
        break;
      case 'ArrowUp':
        moveTo(index - 1);
        break;
      case 'Home':
        moveTo(0);
        break;
      case 'End':
        moveTo(rows.length - 1);
        break;
      case 'ArrowRight':
        if (row.kind !== 'page') return;
        if (row.expanded) moveTo(index + 1);
        else onExpand(row.group.page, true);
        break;
      case 'ArrowLeft':
        if (row.kind === 'page') {
          if (!row.expanded) return;
          onExpand(row.group.page, false);
        } else {
          moveTo(rows.findIndex((r) => r.kind === 'page' && r.group.page === row.group.page));
        }
        break;
      case 'Enter':
      case ' ':
        if (e.repeat) break;
        activate(row);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const onRowClick = (e: ReactMouseEvent<HTMLDivElement>, row: ProblemRow) => {
    e.currentTarget.focus({ preventScroll: true });
    onFocusKey(row.key);
    activate(row);
  };

  return (
    <div ref={scrollRef} className="ge-problems__scroll" data-testid="problems-list">
      <div
        ref={treeRef}
        role="tree"
        aria-label="Problems by page"
        // The rows carry the roving tab stop; the tree itself is focusable only by a click on its background.
        tabIndex={-1}
        className="ge-problems__tree"
        style={{ height: virtualizer.getTotalSize() }}
        onKeyDown={onKeyDown}
        onFocus={(e) => {
          focusedRow.current = e.target as HTMLElement;
          // A row that got the focus some other way (assistive technology, code, a press released elsewhere) becomes
          // the tab stop, so the keys and Tab go on from there.
          const at = rowIndexOf(e.target);
          const key = rows[at]?.key;
          if (key !== undefined && key !== activeKey) {
            focusPending.current = null;
            onFocusKey(key);
          }
        }}
        onBlur={(e) => {
          const row = e.target as HTMLElement;
          const to = e.relatedTarget as Node | null;
          if (to !== null) {
            if (!e.currentTarget.contains(to)) {
              focusedRow.current = null;
              focusPending.current = null;
            }
            return;
          }
          // No new focus: the user clicked outside (the row is still there), or the row was removed while focused.
          queueMicrotask(() => {
            if (row.isConnected && focusedRow.current === row) focusedRow.current = null;
          });
        }}
      >
        {virtualRows.map((v) => {
          const row = rows[v.index];
          if (!row) return null;
          const sticky = v.index === stickyIndex;
          const common = {
            'data-key': row.key,
            'data-index': v.index,
            role: 'treeitem',
            tabIndex: row.key === activeKey ? 0 : -1,
            'aria-setsize': row.size,
            'aria-posinset': row.pos,
            onClick: (e: ReactMouseEvent<HTMLDivElement>) => onRowClick(e, row),
            style: sticky ? { height: ROW_HEIGHT } : { height: ROW_HEIGHT, transform: `translateY(${v.start}px)` },
          } as const;
          if (row.kind === 'page') {
            const { group } = row;
            const path = stripDocsRoot(group.page, docsRoot);
            return (
              <div
                key={row.key}
                {...common}
                aria-level={1}
                aria-expanded={row.expanded}
                aria-label={`${group.title}, ${path}, ${problemCount(group.problems.length)}`}
                className={cx('ge-problems__row', 'ge-problems__page', sticky && 'is-sticky')}
              >
                <Icon name={row.expanded ? 'chevron-down' : 'chevron-right'} size={13} strokeWidth={2.2} className="ge-problems__chevron" />
                <Icon name="page" size={14} strokeWidth={1.8} className="ge-problems__page-icon" />
                <span className="ge-problems__page-title">{group.title}</span>
                <span className="ge-problems__page-path">{path}</span>
                <span className="ge-problems__count">{group.problems.length}</span>
              </div>
            );
          }
          const p = row.problem;
          const sev = SEVERITY_ICON[p.severity];
          const selected = p.id === selectedId;
          const outdated = p.status === 'outdated';
          return (
            <div
              key={row.key}
              {...common}
              aria-level={2}
              aria-selected={selected ? true : undefined}
              aria-label={problemAriaLabel(p)}
              data-problem-id={p.id}
              className={cx('ge-problems__row', 'ge-problems__problem', selected && 'is-selected', outdated && 'is-outdated')}
            >
              <Icon name={sev.icon} size={14} strokeWidth={sev.strokeWidth} className={`ge-problems__sev ge-problems__sev--${p.severity}`} />
              <span className="ge-problems__message">
                {listMessage(p.message)}
                {outdated ? <span className="ge-problems__outdated"> (outdated)</span> : null}
              </span>
              <span className="ge-problems__rule">{p.rule}</span>
              <span className="ge-problems__line">{lineLabel(p)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
