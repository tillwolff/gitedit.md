import type { KeyboardEvent, MouseEvent } from 'react';
import { Button, Icon, Spinner, cx } from '@gitedit/ui';
import { shortDate } from '../../services/format';
import type { PageHistoryEntry } from '../../services/types';
import { formatLocation, type Route } from '../../router';

/**
 * The History panel (History.md §2.2 "History aside"; FR-GIT-08): 320 wide, `History` + `Commits that changed this
 * page, following renames.`, then the CommitTimeline: a 1 px rail through 10 px dots, one row per entry, newest
 * first. Rows: message (13, 600 when selected), `Author · Sep 12`, optional `→ renamed from docs/deploy.md`, short
 * sha. The pending "Uncommitted changes" entry has a dashed dot and opens Changes. Selected: `#EFEFEF`, filled dot,
 * `aria-current="true"`. ↑/↓ move between rows.
 */
export function HistoryTimeline({
  entries,
  selectedSha,
  now,
  routeFor,
  onSelect,
  status,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  readonly entries: readonly PageHistoryEntry[];
  readonly selectedSha: string | null;
  readonly now: Date;
  /** Route of a row (`history?sha=` for commits, Changes for the pending entry). */
  readonly routeFor: (e: PageHistoryEntry) => Route;
  readonly onSelect: (e: PageHistoryEntry) => void;
  readonly status: 'loading' | 'ready' | 'error';
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly onLoadMore: () => void;
}) {
  const commits = entries.filter((e) => e.kind === 'commit').length;
  const onKeyDown = (e: KeyboardEvent<HTMLAnchorElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const list = e.currentTarget.closest('ol');
    const links = list ? [...list.querySelectorAll<HTMLAnchorElement>('a.ge-timeline__row')] : [];
    const i = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (i < 0) return;
    e.preventDefault();
    links[Math.min(links.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  };
  return (
    <aside aria-label="Page history" className="ge-history-panel" data-testid="history-panel">
      <div className="ge-history-panel__head">
        <h2>History</h2>
        <p>Commits that changed this page, following renames.</p>
      </div>
      <div className="ge-history-panel__scroller">
        {status === 'loading' && entries.length === 0 ? (
          <div className="ge-history-panel__state">
            <Spinner label="Loading history" />
            <span>Loading history…</span>
          </div>
        ) : null}
        {entries.length > 0 ? (
          <div className="ge-timeline">
            <span aria-hidden="true" className="ge-timeline__rail" />
            <ol className="ge-timeline__list">
              {entries.map((e) => {
                const selected = e.kind === 'commit' && !!e.sha && e.sha === selectedSha;
                const route = routeFor(e);
                const go = (ev: MouseEvent<HTMLAnchorElement>) => {
                  if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                  ev.preventDefault();
                  onSelect(e);
                };
                return (
                  <li key={e.sha ?? `pending:${e.pathAtCommit}`}>
                    <a
                      href={formatLocation({ route })}
                      aria-current={selected ? 'true' : 'false'}
                      className={cx('ge-timeline__row', selected && 'is-selected', e.kind === 'uncommitted' && 'is-pending')}
                      title={e.kind === 'uncommitted' ? 'Press to review the uncommitted changes' : `Press to see the page as of ${e.shortSha ?? ''}`}
                      onClick={go}
                      onKeyDown={onKeyDown}
                      data-sha={e.sha}
                    >
                      <span className="ge-timeline__dotcol" aria-hidden="true">
                        <span className="ge-timeline__dot" />
                      </span>
                      <span className="ge-timeline__text">
                        <span className="ge-timeline__subject">{e.subject}</span>
                        <span className="ge-timeline__meta">
                          {e.kind === 'uncommitted' ? (e.pendingSummary ?? 'Changed in the working tree') : metaLine(e, now)}
                        </span>
                        {e.renamedFrom ? (
                          <span className="ge-timeline__rename">
                            <Icon name="arrow-right" size={12} strokeWidth={2} />
                            renamed from {e.renamedFrom}
                          </span>
                        ) : null}
                      </span>
                      <span className="ge-timeline__sha">{e.shortSha ?? ''}</span>
                    </a>
                  </li>
                );
              })}
            </ol>
          </div>
        ) : null}
        {status === 'ready' && commits === 0 ? (
          <p className="ge-history-panel__empty" data-testid="history-empty">
            No commits yet. This page shows up here after its first commit.
          </p>
        ) : null}
        {hasMore ? (
          <div className="ge-history-panel__more">
            <Button size={30} variant="secondary" isDisabled={loadingMore} onPress={onLoadMore} hint="Press to load older commits of this page">
              {loadingMore ? 'Loading…' : 'Show older commits'}
            </Button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

/** `Maria Keller · Sep 12` (History.md §6). */
export function metaLine(e: Pick<PageHistoryEntry, 'authorName' | 'date'>, now: Date): string {
  const date = e.date ? shortDate(e.date, now) : '';
  return [e.authorName, date].filter(Boolean).join(' · ');
}
