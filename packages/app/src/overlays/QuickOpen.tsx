import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { EmptyState, HighlightedText, Icon, IconTile, Kbd, KeyHint, KeyHintBar, Modal, cx } from '@gitedit/ui';
import { useQuery, useServices } from '../services/context';
import { describeError } from '../services/errors';
import { plural } from '../services/format';
import type { QuickOpenHeadingResult, QuickOpenPageResult, QuickOpenResult } from '../services/types';
import { navigate, setOverlay, type ViewMode } from '../router';
import { useCommand } from '../shell/CommandLayer';
import { formatChord } from '../shell/commands';
import { focusEditorOnOpen } from '../shell/pageModes';
import { indicesToRanges } from '../dialogs/repo/helpers';
import './QuickOpen.css';

export interface QuickOpenProps {
  /** The page the user is on: decides the create target ("in guides/") and keeps its mode for results on it. */
  readonly currentPage: string | null;
  /** Mode asked for in the current page's URL (results on the same page keep it; others open in the app-wide mode). */
  readonly currentMode?: ViewMode;
  readonly onClose: () => void;
}

type ResultItem =
  | { readonly kind: 'page'; readonly page: QuickOpenPageResult }
  | { readonly kind: 'heading'; readonly heading: QuickOpenHeadingResult }
  | { readonly kind: 'create'; readonly title: string; readonly folder: string; readonly label: string }
  | { readonly kind: 'searchText'; readonly query: string };

/** The flat option list (pages, then headings; or the create and "search page text" rows when nothing matches). */
function itemsOf(r: QuickOpenResult | null): ResultItem[] {
  if (!r) return [];
  const items: ResultItem[] = [
    ...r.pages.map((page) => ({ kind: 'page', page }) as const),
    ...r.headings.map((heading) => ({ kind: 'heading', heading }) as const),
  ];
  const title = r.query.trim();
  // No results → "Create page “…” in guides/". Not offered in headings-only mode (QuickOpen.md §4.2, proposed).
  if (items.length === 0 && title && r.mode !== 'headings') {
    if (r.createTarget) items.push({ kind: 'create', title, folder: r.createTarget.folder, label: r.createTarget.label });
    // The words may be in a page's text (FR-SRCH-01).
    items.push({ kind: 'searchText', query: title });
  }
  return items;
}

/**
 * Quick open · Ctrl/⌘ P (design-specs/QuickOpen.md; FR-LINK-01, FR-EDIT-10, NFR-11). A modal palette over the app
 * (scrim, focus trapped, background inert, focus restored on close) with an ARIA combobox: the caret stays in the
 * search field, ↑/↓ move the active option (`aria-activedescendant`, wrapping), ↵ opens it, Esc or a scrim click
 * closes. Hover moves the active option too. Results come from `search.quickOpen`:
 * - empty query → "Recent pages" (no highlight);
 * - otherwise "Pages" (top 5, title match highlighted, path-only matches plain) and "Headings" (top 4, "in {page}");
 * - a leading `#` searches headings only;
 * - nothing found → "No page or heading matches “…”." plus "Create page “…” in {folder}" (FR-TREE-06) and "Search page
 *   text for “…”" (FR-SRCH-01).
 * Opening a page records the visit (recent pages). Ctrl/⌘ Shift F (hinted in the key bar) moves the query over to
 * full-text search (FR-SRCH-01).
 */
export function QuickOpen({ currentPage, currentMode, onClose }: QuickOpenProps) {
  const services = useServices();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const result = useQuery((signal) => services.search.quickOpen(query, { currentPage, signal }), [query, currentPage]);
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const optionId = (i: number) => `${listboxId}-option-${i}`;

  const r = result.status === 'ready' ? result.value : null;
  const items = itemsOf(r);
  const activeIndex = items.length === 0 ? -1 : Math.min(Math.max(active, 0), items.length - 1);
  const pageCount = r?.pages.length ?? 0;
  const headingCount = r?.headings.length ?? 0;
  const noResults = r !== null && r.total === 0 && (r.query.trim() !== '' || r.mode === 'headings');

  // The field owns focus while the palette is open (the dialog would otherwise focus itself on mount).
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (activeIndex < 0) return;
    const el = document.getElementById(optionId(activeIndex));
    el?.scrollIntoView?.({ block: 'nearest' });
    // optionId is derived from the stable listbox id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, r]);

  // Search the text of every page for the same words (replaces quick open; Esc then closes search).
  useCommand({
    id: 'quickOpen.searchText',
    title: 'Search page text',
    keys: ['Mod+Shift+F'],
    priority: 10,
    hidden: true,
    run: () => setOverlay('search', query.trim() && !query.startsWith('#') ? { q: query.trim() } : {}, { replace: true }),
  });

  const modeFor = (path: string): { mode?: ViewMode } => (path === currentPage && currentMode ? { mode: currentMode } : {});

  const activate = async (item: ResultItem | undefined) => {
    if (!item || busy) return;
    setFailure(null);
    if (item.kind === 'page') {
      void services.search.recordVisit(item.page.path).catch(() => undefined);
      navigate({ screen: 'page', path: item.page.path, ...modeFor(item.page.path) });
      return;
    }
    if (item.kind === 'heading') {
      const h = item.heading;
      void services.search.recordVisit(h.pagePath).catch(() => undefined);
      navigate({ screen: 'page', path: h.pagePath, ...modeFor(h.pagePath), anchor: h.anchor });
      return;
    }
    if (item.kind === 'searchText') {
      setOverlay('search', { q: item.query }, { replace: true });
      return;
    }
    setBusy(true);
    try {
      const plan = await services.workspace.plan({ kind: 'createPage', folder: item.folder, title: item.title });
      const applied = await services.workspace.apply(plan.id);
      const path = applied.resultPath ?? plan.resultPath;
      if (path) {
        void services.search.recordVisit(path).catch(() => undefined);
        focusEditorOnOpen(path);
        navigate({ screen: 'page', path, mode: 'edit' });
      } else onClose();
    } catch (err) {
      setFailure(describeError(err).message);
      setBusy(false);
    }
  };

  /** ↵ before the results for the typed query arrived: search once more, then open the first option. */
  const activateFresh = async () => {
    try {
      const fresh = await services.search.quickOpen(query, { currentPage });
      await activate(itemsOf(fresh)[0]);
    } catch (err) {
      setFailure(describeError(err).message);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((Math.max(activeIndex, 0) + step + items.length) % items.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (r && r.query !== query) void activateFresh();
      else void activate(items[activeIndex]);
    }
  };

  const onQueryChange = (value: string) => {
    setQuery(value);
    setActive(0);
    setFailure(null);
  };

  const option = (item: ResultItem, i: number) => {
    const isActive = i === activeIndex;
    const common = {
      id: optionId(i),
      role: 'option' as const,
      'aria-selected': isActive,
      onMouseMove: () => {
        if (!isActive) setActive(i);
      },
      onMouseDown: (e: { preventDefault(): void }) => e.preventDefault(),
      onClick: () => void activate(item),
    };
    if (item.kind === 'searchText')
      return (
        <div key="search-text" {...common} className={cx('ge-empty-action has-tile ge-quickopen__create', isActive && 'is-active')}>
          <IconTile icon="search" />
          <span>Search page text for “{item.query}”</span>
        </div>
      );
    if (item.kind === 'create')
      return (
        <div
          key="create"
          {...common}
          aria-disabled={busy || undefined}
          className={cx('ge-empty-action has-tile ge-quickopen__create', isActive && 'is-active')}
        >
          <IconTile icon="plus" inverse />
          <span>
            Create page “{item.title}” in {item.label}
          </span>
        </div>
      );
    const title = item.kind === 'page' ? item.page.title : item.heading.text;
    const highlight = item.kind === 'page' ? item.page.highlight : item.heading.highlight;
    return (
      <div
        key={item.kind === 'page' ? `p:${item.page.path}` : `h:${item.heading.pagePath}#${item.heading.anchor}`}
        {...common}
        className={cx('ge-option ge-option--result ge-quickopen__option', isActive && 'is-active')}
      >
        <IconTile icon={item.kind === 'page' ? 'file' : 'hash'} />
        <span className="ge-option__text">
          <span className="ge-option__label">
            <HighlightedText text={title} ranges={indicesToRanges(highlight)} />
          </span>
          {item.kind === 'page' ? (
            <span className="ge-option__description is-mono">{item.page.path}</span>
          ) : (
            <span className="ge-option__description">in {item.heading.pageTitle}</span>
          )}
        </span>
        {isActive ? (
          <span aria-hidden="true">
            <Kbd variant="row">↵</Kbd>
          </span>
        ) : null}
      </div>
    );
  };

  const countLabel = r ? (r.indexing ? 'Indexing pages…' : plural(r.total, 'result')) : '';

  return (
    <Modal
      isOpen
      aria-label="Quick open"
      width={640}
      top={108}
      className="ge-quickopen"
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div data-testid="overlay-quick-open" className="ge-quickopen__frame">
        <label className="ge-search ge-search--palette ge-quickopen__field">
          <Icon name="search" size={18} strokeWidth={2} />
          <span className="ge-visually-hidden">Search pages and headings</span>
          <input
            ref={inputRef}
            autoFocus
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            placeholder="Search pages and headings"
            className="ge-search__input"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={onKeyDown}
            autoComplete="off"
            spellCheck={false}
          />
          <span aria-hidden="true">
            <Kbd variant="field">Esc</Kbd>
          </span>
        </label>
        <div role="listbox" id={listboxId} aria-label="Results" aria-busy={result.status === 'loading' || busy} className="ge-quickopen__list">
          {pageCount > 0 ? (
            <div role="group" aria-labelledby={`${listboxId}-pages`} className="ge-listbox-section">
              <div role="presentation" id={`${listboxId}-pages`} className="ge-listbox-section__header ge-listbox-section__header--group">
                {r?.mode === 'recent' ? 'Recent pages' : 'Pages'}
              </div>
              {items.slice(0, pageCount).map((item, i) => option(item, i))}
            </div>
          ) : null}
          {headingCount > 0 ? (
            <div role="group" aria-labelledby={`${listboxId}-headings`} className="ge-listbox-section">
              <div role="presentation" id={`${listboxId}-headings`} className="ge-listbox-section__header ge-listbox-section__header--group">
                Headings
              </div>
              {items.slice(pageCount, pageCount + headingCount).map((item, i) => option(item, pageCount + i))}
            </div>
          ) : null}
          {noResults ? (
            <div className="ge-quickopen__empty">
              <EmptyState variant="picker">No page or heading matches “{r.query}”.</EmptyState>
              {items.map((item, i) => (item.kind === 'create' || item.kind === 'searchText' ? option(item, i) : null))}
            </div>
          ) : null}
          {result.status === 'error' ? (
            <p role="alert" className="ge-quickopen__error">
              {describeError(result.error).message}
            </p>
          ) : null}
          {failure ? (
            <p role="alert" className="ge-quickopen__error">
              {failure}
            </p>
          ) : null}
        </div>
        <KeyHintBar end={<span aria-live="polite">{countLabel}</span>}>
          <KeyHint keys="↑↓">Navigate</KeyHint>
          <KeyHint keys="↵">Open</KeyHint>
          <KeyHint keys="#">Headings only</KeyHint>
          <KeyHint keys={formatChord(services.app.info.os, 'Mod+Shift+F')}>Search text</KeyHint>
        </KeyHintBar>
      </div>
    </Modal>
  );
}
