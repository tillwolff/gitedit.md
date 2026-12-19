import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { Key } from 'react-aria-components';
import { EmptyState, HighlightedText, Icon, IconTile, Kbd, KeyHint, KeyHintBar, Modal, Select, cx } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../services/context';
import { describeError } from '../services/errors';
import { plural } from '../services/format';
import type { FullTextFilters, FullTextHit, TextRange, TreeSnapshot } from '../services/types';
import { navigate, type ViewMode } from '../router';
import './Search.css';

export interface SearchProps {
  /** The page the user is on: results on it keep its mode. */
  readonly currentPage: string | null;
  readonly currentMode?: ViewMode;
  /** Query to start with (`o.q`: quick open's "Search page text" row). */
  readonly initialQuery?: string;
  readonly onClose: () => void;
}

const ANY = '';
/** Hits shown; the count in the footer covers every match. */
const LIMIT = 50;

/**
 * Search · Ctrl/⌘ Shift F (FR-SRCH-01; no design board, built in the language of Quick open): a modal palette over
 * the text of every page in the docs root. The caret stays in the field (ARIA combobox), ↑/↓ move the active hit, ↵
 * opens the page at the section of its snippet, Esc or a scrim click closes. Filters under the field narrow by folder,
 * front matter tag and status; with an empty query, a filter lists every page it matches. Query syntax (words match
 * as prefixes, other word forms and small typos, F36; `"…"` phrases, `-word` excludes) is the index's, see
 * `search.fullText`.
 */
export function Search({ currentPage, currentMode, initialQuery = '', onClose }: SearchProps) {
  const services = useServices();
  const tree = useObservable(services.workspace.tree);
  const [query, setQuery] = useState(initialQuery);
  const [folder, setFolder] = useState<string>(ANY);
  const [tag, setTag] = useState<string>(ANY);
  const [status, setStatus] = useState<string>(ANY);
  const [active, setActive] = useState(0);
  const filters: FullTextFilters = {
    ...(folder ? { folder } : {}),
    ...(tag ? { tags: [tag] } : {}),
    ...(status ? { statuses: [status] } : {}),
  };
  const result = useQuery((signal) => services.search.fullText(query, { filters, limit: LIMIT, signal }), [query, folder, tag, status]);
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const optionId = (i: number) => `${listboxId}-option-${i}`;

  const r = result.status === 'ready' ? result.value : null;
  const hits = r?.hits ?? [];
  const activeIndex = hits.length === 0 ? -1 : Math.min(Math.max(active, 0), hits.length - 1);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    if (activeIndex < 0) return;
    document.getElementById(optionId(activeIndex))?.scrollIntoView?.({ block: 'nearest' });
    // optionId is derived from the stable listbox id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, r]);

  const open = (hit: FullTextHit | undefined) => {
    if (!hit) return;
    void services.search.recordVisit(hit.path).catch(() => undefined);
    navigate({
      screen: 'page',
      path: hit.path,
      ...(hit.path === currentPage && currentMode ? { mode: currentMode } : {}),
      ...(hit.heading ? { anchor: hit.heading.anchor } : {}),
    });
  };

  /** ↵ before the results for the typed query arrived: search once more, then open the first hit. */
  const openFresh = async () => {
    try {
      const fresh = await services.search.fullText(query, { filters, limit: 1 });
      open(fresh.hits[0]);
    } catch {
      // The error shows with the results.
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (hits.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((Math.max(activeIndex, 0) + step + hits.length) % hits.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (result.status !== 'ready' || result.refreshing) void openFresh();
      else open(hits[activeIndex]);
    }
  };

  const folders = folderOptions(tree);
  const tagOptions = [{ id: ANY, label: 'Any tag' }, ...(r?.facets.tags ?? []).map((t) => ({ id: t.value, label: `${t.value} (${t.count})` }))];
  const statusOptions = [{ id: ANY, label: 'Any status' }, ...(r?.facets.statuses ?? []).map((s) => ({ id: s.value, label: `${s.value} (${s.count})` }))];
  // Keep a chosen value selectable even when the facets no longer list it.
  if (tag && !tagOptions.some((o) => o.id === tag)) tagOptions.push({ id: tag, label: tag });
  if (status && !statusOptions.some((o) => o.id === status)) statusOptions.push({ id: status, label: status });
  const pick = (set: (v: string) => void) => (key: Key | null) => {
    set(key === null ? ANY : String(key));
    setActive(0);
  };

  const hasFilters = folder !== ANY || tag !== ANY || status !== ANY;
  const idle = r !== null && !r.searched;
  const noResults = r !== null && r.searched && r.total === 0;
  const countLabel = !r ? '' : r.indexing ? 'Indexing pages…' : r.searched ? plural(r.total, 'page') : '';

  return (
    <Modal
      isOpen
      aria-label="Search"
      width={720}
      top={92}
      className="ge-search-overlay"
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <div data-testid="overlay-search" className="ge-search-overlay__frame">
        <label className="ge-search ge-search--palette ge-search-overlay__field">
          <Icon name="search" size={18} strokeWidth={2} />
          <span className="ge-visually-hidden">Search the text of every page</span>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            placeholder="Search page text"
            className="ge-search__input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            autoComplete="off"
            spellCheck={false}
          />
          <span aria-hidden="true">
            <Kbd variant="field">Esc</Kbd>
          </span>
        </label>
        <div className="ge-search-overlay__filters" role="group" aria-label="Filters">
          <Select aria-label="Folder" variant="ghost" options={folders} selectedKey={folder} onSelectionChange={pick(setFolder)} />
          {tagOptions.length > 1 ? <Select aria-label="Tag" variant="ghost" options={tagOptions} selectedKey={tag} onSelectionChange={pick(setTag)} /> : null}
          {statusOptions.length > 1 ? (
            <Select aria-label="Status" variant="ghost" options={statusOptions} selectedKey={status} onSelectionChange={pick(setStatus)} />
          ) : null}
        </div>
        <div
          role="listbox"
          id={listboxId}
          aria-label="Results"
          aria-busy={result.status === 'loading' || (result.status === 'ready' && result.refreshing)}
          className="ge-search-overlay__list"
        >
          {hits.map((hit, i) => (
            <HitOption
              key={hit.path}
              hit={hit}
              id={optionId(i)}
              isActive={i === activeIndex}
              onHover={() => i !== activeIndex && setActive(i)}
              onOpen={() => open(hit)}
            />
          ))}
          {idle ? (
            <p className="ge-search-overlay__hint">
              Type to search the text of every page. Use <code>"quotes"</code> for a phrase and <code>-word</code> to leave pages out.
            </p>
          ) : null}
          {noResults ? (
            <EmptyState variant="picker">
              {r.query.trim() ? (
                <>
                  No page contains “{r.query.trim()}”{hasFilters ? ' with these filters' : ''}.
                </>
              ) : (
                'No page matches these filters.'
              )}
            </EmptyState>
          ) : null}
          {result.status === 'error' ? (
            <p role="alert" className="ge-search-overlay__error">
              {describeError(result.error).message}
            </p>
          ) : null}
        </div>
        <KeyHintBar end={<span aria-live="polite">{countLabel}</span>}>
          <KeyHint keys="↑↓">Navigate</KeyHint>
          <KeyHint keys="↵">Open</KeyHint>
          <KeyHint keys={'"…"'}>Phrase</KeyHint>
        </KeyHintBar>
      </div>
    </Modal>
  );
}

function HitOption({
  hit,
  id,
  isActive,
  onHover,
  onOpen,
}: {
  readonly hit: FullTextHit;
  readonly id: string;
  readonly isActive: boolean;
  readonly onHover: () => void;
  readonly onOpen: () => void;
}) {
  return (
    // The combobox field keeps focus and handles the keys (aria-activedescendant); options only take the pointer.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={isActive}
      className={cx('ge-option ge-search-overlay__option', isActive && 'is-active')}
      onMouseMove={onHover}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onOpen}
    >
      <IconTile icon="file" />
      <span className="ge-option__text">
        <span className="ge-search-overlay__head">
          <span className="ge-option__label ge-search-overlay__title">
            <HighlightedText text={hit.title} ranges={ranges(hit.titleMarks)} />
          </span>
          <span className="ge-option__description is-mono ge-search-overlay__path">{hit.path}</span>
        </span>
        {hit.snippet || hit.heading ? (
          <span className="ge-search-overlay__snippet">
            {hit.heading ? (
              <span className="ge-search-overlay__section">
                <HighlightedText text={hit.heading.text} ranges={ranges(hit.heading.marks)} />
                {' · '}
              </span>
            ) : null}
            <HighlightedText text={hit.snippet} ranges={ranges(hit.marks)} />
          </span>
        ) : null}
      </span>
      {isActive ? (
        <span aria-hidden="true">
          <Kbd variant="row">↵</Kbd>
        </span>
      ) : null}
    </div>
  );
}

const ranges = (marks: readonly TextRange[]): [number, number][] => marks.map((m) => [m.from, m.to]);

/** "All folders" plus every folder of the docs root that holds pages (asset folders left out), by path. */
function folderOptions(tree: TreeSnapshot | null): { id: string; label: string }[] {
  const out = [{ id: ANY, label: 'All folders' }];
  if (!tree) return out;
  const root = tree.docsRoot;
  const folders: string[] = [];
  for (const n of tree.nodes.values()) {
    if (n.id === tree.rootId) continue;
    if (n.kind === 'plainFolder' || n.kind === 'folderPage') folders.push(n.path);
  }
  folders.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  for (const f of folders) out.push({ id: f, label: `${root && f.startsWith(`${root}/`) ? f.slice(root.length + 1) : f}/` });
  return out;
}
