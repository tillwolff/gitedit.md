import type { MouseEvent } from 'react';
import { Icon } from '@gitedit/ui';
import type { OutlineItem } from '@gitedit/render';
import { useServices } from '../../../services/context';
import { shortDate } from '../../../services/format';
import type { PageView, RepoPath } from '../../../services/types';
import { formatLocation, type Route } from '../../../router';

/**
 * The right panel of Read mode (Main.md §2.5): `<aside aria-label="On this page">` with the outline (FR-MD-10:
 * headings 2 and 3, level 3 indented 14px, scroll-spy marks the current section with a dot, ink 500 and
 * `aria-current="location"`) and the "Last change" box (FR-GIT-08: subject, "Author · Sep 24 · sha", "View page
 * history →").
 */
export function OutlineAside({
  path,
  items,
  activeId,
  onSelect,
  lastCommit,
  onOpenHistory,
}: {
  readonly path: RepoPath;
  readonly items: readonly OutlineItem[];
  readonly activeId: string | null;
  readonly onSelect: (id: string) => void;
  readonly lastCommit: PageView['lastCommit'] | undefined;
  readonly onOpenHistory: () => void;
}) {
  return (
    <aside aria-label="On this page" className="ge-read__aside">
      {items.length ? (
        <nav aria-label="Outline" className="ge-toc">
          <h2 className="ge-read__aside-title">On this page</h2>
          <ul>
            {items.map((o) => {
              const current = o.id === activeId;
              return (
                <li key={`${o.id}@${o.from}`}>
                  <a
                    href={formatLocation({ route: { screen: 'page', path, anchor: o.id } })}
                    className={`ge-toc__link${o.level >= 3 ? ' is-nested' : ''}`}
                    aria-current={current ? 'location' : undefined}
                    onClick={(e) => {
                      if (!plainClick(e)) return;
                      e.preventDefault();
                      onSelect(o.id);
                    }}
                  >
                    <span className={current ? 'ge-toc__dot' : 'ge-toc__spacer'} aria-hidden="true" />
                    <span className="ge-toc__text">{o.text}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>
      ) : null}
      {lastCommit !== undefined ? <LastChange path={path} lastCommit={lastCommit} onOpenHistory={onOpenHistory} /> : null}
    </aside>
  );
}

/** Outline items shown in the panel: levels 2 and 3 (Main.md §5 `OutlineItem.level: 2 | 3`). */
export function outlineItems(outline: readonly OutlineItem[]): OutlineItem[] {
  return outline.filter((o) => o.level === 2 || o.level === 3);
}

function LastChange({
  path,
  lastCommit,
  onOpenHistory,
}: {
  readonly path: RepoPath;
  readonly lastCommit: PageView['lastCommit'];
  readonly onOpenHistory: () => void;
}) {
  const services = useServices();
  const route: Route = { screen: 'history', path };
  return (
    <section className="ge-lastchange" aria-label="Last change">
      <h2 className="ge-read__aside-title">Last change</h2>
      {lastCommit ? (
        <>
          <div className="ge-lastchange__subject">{lastCommit.subject}</div>
          <div className="ge-lastchange__meta">
            {lastCommit.authorName} · {shortDate(lastCommit.date, services.app.info.now())} · <span className="ge-lastchange__sha">{lastCommit.shortSha}</span>
          </div>
        </>
      ) : (
        <div className="ge-lastchange__meta">Not committed yet</div>
      )}
      <a
        className="ge-lastchange__link"
        href={formatLocation({ route })}
        onClick={(e) => {
          if (!plainClick(e)) return;
          e.preventDefault();
          onOpenHistory();
        }}
      >
        View page history
        <Icon name="arrow-right" size={14} strokeWidth={1.9} />
      </a>
    </section>
  );
}

function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}
