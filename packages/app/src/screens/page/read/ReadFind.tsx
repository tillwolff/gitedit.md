import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { IconButton } from '@gitedit/ui';
import { MODAL_OVERLAYS, useCommand } from '../../../shell/CommandLayer';
import { useLocation } from '../../../router';
import { READ_MATCH_LIMIT, collectText, findMatches, highlightMatches, matchRange, scrollRangeIntoView, type PageText, type TextMatch } from './readFind';

/** How long typing (or the page changing under an open find) pauses before the page is searched again. */
const SEARCH_DELAY_MS = 80;

/** Longest selection that Mod+F puts into the field. */
const MAX_PREFILL = 200;

interface Search {
  readonly query: string;
  readonly matches: readonly TextMatch[];
  readonly ranges: readonly (Range | null)[];
  readonly capped: boolean;
}

/**
 * Find in page for Read mode (F49, FR-EDIT-17), the Read side of the editor's find bar: Mod+F opens a small bar at the
 * top right of the page (the words selected on the page go into it), every match is highlighted (CSS Custom Highlight
 * API, `readFind.ts`), Enter / Shift+Enter or the arrows go to the next / previous match and bring it into view, Esc
 * closes the bar and removes the highlights. The query stays for the next Mod+F on this page. While the bar is open,
 * the page is searched again when its content changes (a diagram or formula finished, the file changed on disk).
 *
 * `article`: the element whose text is searched; `scroller`: the box that scrolls it.
 */
export function ReadFind({ article, scroller }: { readonly article: RefObject<HTMLElement | null>; readonly scroller: RefObject<HTMLElement | null> }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<Search | null>(null);
  const [current, setCurrent] = useState(0);
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  /** Focus before the bar opened, given back when it closes from inside the bar. */
  const before = useRef<HTMLElement | null>(null);
  /** The page's text, collected once and kept until the page changes (typing only searches again). */
  const pageText = useRef<PageText | null>(null);
  const { overlay } = useLocation();
  const q = query.trim();

  const focusInput = () => {
    const el = input.current;
    el?.focus();
    el?.select();
  };

  useCommand({
    id: 'page.findInPage',
    title: 'Find on this page',
    keys: ['Mod+F'],
    // Not behind a dialog: a modal overlay in the URL or any other modal dialog (they make the page inert).
    enabled: () => article.current !== null && !(overlay !== null && MODAL_OVERLAYS.has(overlay)) && document.querySelector('[aria-modal="true"]') === null,
    run: () => {
      const selected = selectedText(article.current);
      if (selected) setQuery(selected);
      if (!open) {
        const active = document.activeElement;
        before.current = active instanceof HTMLElement && active !== document.body ? active : null;
        setOpen(true);
      }
      // The field is there after this render (the bar mounts with `open`).
      requestAnimationFrame(focusInput);
    },
  });

  const close = () => {
    const hadFocus = bar.current?.contains(document.activeElement) ?? false;
    setOpen(false);
    setSearch(null);
    pageText.current = null;
    const back = before.current;
    before.current = null;
    // Focus goes back only from the bar (Esc in the chat closes nothing, so focus is never taken from elsewhere).
    if (!hadFocus) return;
    if (back?.isConnected) back.focus({ preventScroll: true });
    else scroller.current?.focus({ preventScroll: true });
  };
  // Esc also closes the bar while the reader is in the page (focus on it or nowhere), not from the chat or a dialog.
  useCommand({
    id: 'page.closeFind',
    title: 'Close find',
    keys: ['Escape'],
    hidden: true,
    enabled: () => {
      if (!open || overlay !== null) return false;
      const active = document.activeElement;
      return !active || active === document.body || (bar.current?.parentElement?.contains(active) ?? false);
    },
    run: close,
  });

  /**
   * Searches the page for the query. `fresh` (a new query, the bar just opened): start at the first match from the top
   * of the view on and bring it into view, as a browser's find does; else (the page changed under the bar) stay on the
   * same match, wherever it moved, and leave the reader where they are.
   */
  const runSearch = (fresh: boolean) => {
    const el = article.current;
    if (!el || q === '') return;
    const page = (pageText.current ??= collectText(el));
    const found = findMatches(page, q, READ_MATCH_LIMIT + 1);
    const capped = found.length > READ_MATCH_LIMIT;
    const matches = capped ? found.slice(0, READ_MATCH_LIMIT) : found;
    const ranges = matches.map((m) => matchRange(page, m));
    if (fresh) {
      const first = firstInView(ranges, scroller.current);
      setCurrent(first);
      const range = ranges[first];
      if (range) reveal(range, scroller.current);
    } else {
      // The old match's range moved with the DOM's changes: the first match from there on.
      const was = search?.query === q ? search.ranges[current] : null;
      setCurrent(was ? Math.max(0, firstFrom(ranges, was)) : Math.min(current, Math.max(0, matches.length - 1)));
    }
    setSearch({ query: q, matches, ranges, capped });
  };
  const latestSearch = useRef(runSearch);
  useEffect(() => {
    latestSearch.current = runSearch;
  });

  // A moment after typing stops (and when the bar opens with a query).
  useEffect(() => {
    if (!open || q === '') return;
    const timer = setTimeout(() => latestSearch.current(true), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [open, q]);

  // Again when the rendered page changes under the open bar (blocks commit, diagrams and formulas fill in, the file
  // changed on disk).
  useEffect(() => {
    const el = article.current;
    if (!open || !el || typeof MutationObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const mo = new MutationObserver(() => {
      pageText.current = null;
      clearTimeout(timer);
      timer = setTimeout(() => latestSearch.current(false), SEARCH_DELAY_MS);
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      mo.disconnect();
      clearTimeout(timer);
    };
  }, [open, article]);

  // While a new query is searched, the last result stays (no blinking count and highlights while typing).
  const shownSearch = open && q !== '' ? search : null;
  const matches = shownSearch?.matches ?? null;

  // Every match highlighted, the current one stronger.
  useEffect(() => {
    if (!shownSearch || shownSearch.ranges.length === 0) return;
    return highlightMatches(shownSearch.ranges, current);
  }, [shownSearch, current]);

  const go = (dir: 1 | -1) => {
    if (!shownSearch || shownSearch.matches.length === 0) return;
    const n = shownSearch.matches.length;
    const next = (Math.min(current, n - 1) + dir + n) % n;
    setCurrent(next);
    const range = shownSearch.ranges[next];
    if (range) reveal(range, scroller.current);
  };

  // Esc from the bar's buttons reaches `page.closeFind`.
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      go(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  if (!open) return null;
  const count =
    q === '' ? '' : matches === null ? '' : matches.length === 0 ? 'No results' : `${current + 1} of ${matches.length}${shownSearch?.capped ? '+' : ''}`;
  const none = !matches || matches.length === 0;
  return (
    <div ref={bar} className="ge-read-find" role="search" aria-label="Find on this page" data-testid="read-find">
      <input
        ref={input}
        type="text"
        className="ge-read-find__input"
        aria-label="Find on this page"
        placeholder="Find on this page"
        spellCheck={false}
        autoComplete="off"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
        data-testid="read-find-input"
      />
      <span className="ge-read-find__count" aria-live="polite" data-testid="read-find-count">
        {count}
      </span>
      <IconButton
        icon="arrow-up"
        size={28}
        iconSize={14}
        label="Previous match"
        hint="Press to go to the previous match (Shift Enter)"
        isDisabled={none}
        onPress={() => go(-1)}
      />
      <IconButton
        icon="arrow-down"
        size={28}
        iconSize={14}
        label="Next match"
        hint="Press to go to the next match (Enter)"
        isDisabled={none}
        onPress={() => go(1)}
      />
      <IconButton icon="close" size={28} iconSize={12} label="Close find" hint="Press to close find (Esc)" onPress={close} />
    </div>
  );
}

/** The words selected inside `root`, when they are short and on one line (Mod+F starts with them). */
function selectedText(root: HTMLElement | null): string | null {
  const sel = root?.ownerDocument.getSelection();
  if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const text = sel.toString().trim();
  return text !== '' && text.length <= MAX_PREFILL && !/[\r\n]/.test(text) ? text : null;
}

/** Scrolls to a match, and again after the blocks around it took their real height (they render on the way, D-08). */
function reveal(range: Range, scroller: HTMLElement | null): void {
  scrollRangeIntoView(range, scroller);
  requestAnimationFrame(() => requestAnimationFrame(() => scrollRangeIntoView(range, scroller)));
}

/** The first match whose bottom is below the top of the view (the reader is there), else 0. Matches are in page order. */
function firstInView(ranges: readonly (Range | null)[], scroller: HTMLElement | null): number {
  if (!scroller) return 0;
  const top = scroller.getBoundingClientRect().top;
  const below = (i: number) => {
    const r = ranges[i];
    return r !== null && r !== undefined && r.getBoundingClientRect().bottom > top;
  };
  const i = lowerBound(ranges.length, below);
  return i < ranges.length ? i : 0;
}

/** The first match that starts at or after `at`'s start (-1 when none). */
function firstFrom(ranges: readonly (Range | null)[], at: Range): number {
  const after = (i: number) => {
    const r = ranges[i];
    return r !== null && r !== undefined && r.compareBoundaryPoints(Range.START_TO_START, at) >= 0;
  };
  const i = lowerBound(ranges.length, after);
  return i < ranges.length ? i : -1;
}

/** The first index in `[0, n)` for which `test` holds, `test` being false then true in order (`n` when never). */
function lowerBound(n: number, test: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (test(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
