import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { RenderResult } from '@gitedit/render';
import type { CommitHandle } from '@gitedit/render/dom';
import { Rendered } from '../../../components/Rendered';
import type { PageView, RepoPath } from '../../../services/types';
import { navigate } from '../../../router';
import type { PagePosition } from '../../../shell/pageModes';
import { ContentWidthResizers } from '../ContentWidthResizers';
import { OutlineAside, outlineItems } from './OutlineAside';
import { PropertiesRow } from './PropertiesRow';
import { ReadFind } from './ReadFind';
import { revealInRendered, revealTop, type ReadReveal } from './readReveal';
import { useScrollSpy } from './scrollSpy';
import './read.css';

/**
 * Read mode body (Main.md §2.3-2.5; FR-EDIT-01 Read, FR-MD-01..10): the scrolling content column with the 680px
 * article (properties row + rendered blocks; width and size follow the FR-UX-03 settings through
 * `--ge-content-width` / `--ge-content-zoom`) and the fixed 232px "On this page" panel, which does not scroll with
 * the content. Below ~1000px of main width the panel hides. Dragging the article's edges changes the page width (#180,
 * `ContentWidthResizers`).
 *
 * Slots for other screens (History, time travel FR-GIT-09):
 * - `banner`: above the article inside the content column (History's black "Old version · … · read-only" bar);
 * - `aside`: replaces the outline panel (History's commit list); `null` removes it;
 * - `rev`: images resolve at that revision;
 * - `reveal`: a checks problem to scroll to and highlight (FR-CHECK-06/07, the page screen's "go to problem").
 *
 * Mod+F finds text on the page (F49, `ReadFind`), here and in History's old versions.
 */
export interface ReadLayoutProps {
  readonly result: RenderResult;
  /** Page the links and images resolve against. */
  readonly path: RepoPath;
  /** Revision of the content (time travel); `null`/absent = working tree. */
  readonly rev?: string | null;
  /** "Last change" box; `undefined` hides it, `null` shows "Not committed yet". */
  readonly lastCommit?: PageView['lastCommit'];
  readonly banner?: ReactNode;
  readonly aside?: ReactNode | null;
  /** Scroll target (mode switch, quick-open heading, `#anchor` link). A new object scrolls again. */
  readonly target?: PagePosition | null;
  /** Reports the first visible block's offset (FR-EDIT-01: the next mode starts there). */
  readonly onPositionChange?: (position: PagePosition) => void;
  /** "Page history" from the Last change box. Default: the History screen for `path`. */
  readonly onOpenHistory?: () => void;
  /** Start with the properties panel expanded. */
  readonly propertiesOpen?: boolean;
  /**
   * A problem to reveal once the blocks are there: scroll to its range and highlight it (CSS Custom Highlight API; an
   * outline of the nearest element where the words cannot be found or the API is missing). A new `nonce` reveals
   * again; the highlight stays until the next reveal.
   */
  readonly reveal?: ReadReveal | null;
  /** After `reveal` was shown. */
  readonly onRevealed?: (nonce: number) => void;
}

const SEVERITY_LABEL = { error: 'Error', warning: 'Warning', info: 'Info' } as const;

export function ReadLayout({
  result,
  path,
  rev,
  lastCommit,
  banner,
  aside,
  target,
  onPositionChange,
  onOpenHistory,
  propertiesOpen,
  reveal,
  onRevealed,
}: ReadLayoutProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLElement | null>(null);
  const article = useRef<HTMLElement>(null);
  // The article as state too: the page width dividers follow its edges.
  const [articleEl, setArticleEl] = useState<HTMLElement | null>(null);
  const handle = useRef<CommitHandle | null>(null);
  const [version, setVersion] = useState(0);
  const revealed = useRef<{ readonly nonce: number; clear(): void } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const latestRevealed = useRef(onRevealed);
  useEffect(() => {
    latestRevealed.current = onRevealed;
  });

  // FR-CHECK-06: reveal a problem once every block of this commit has its content (the words are searched for); an
  // empty page has nothing to place, so its top. `version` changes with every commit (the handle is a ref).
  const blocks = result.blocks.length;
  useEffect(() => {
    const committed = version > 0 ? { h: handle.current, el: content.current } : null;
    if (!reveal || revealed.current?.nonce === reveal.nonce) return;
    const place = blocks > 0 && committed?.h && committed.el ? { h: committed.h, el: committed.el } : null;
    if (blocks > 0 && !place) return;
    let live = true;
    void (place ? place.h.settled : Promise.resolve()).then(() => {
      if (!live) return;
      revealed.current?.clear();
      const r = place ? revealInRendered(place.h, place.el, scroller.current, reveal) : revealTop(scroller.current);
      revealed.current = { nonce: reveal.nonce, clear: r.clear };
      setAnnouncement(reveal.message ? `${SEVERITY_LABEL[reveal.severity]}: ${reveal.message}` : '');
      latestRevealed.current?.(reveal.nonce);
    });
    return () => {
      live = false;
    };
  }, [reveal, version, blocks]);
  useEffect(
    () => () => {
      revealed.current?.clear();
      revealed.current = null;
    },
    [],
  );

  // Offset 0 is the page top (the properties row sits above the first block), once per target with its blocks there.
  const toppedFor = useRef<PagePosition | null>(null);
  useEffect(() => {
    if (!target || target === toppedFor.current || target.anchor || target.topOffset !== 0 || blocks === 0 || !scroller.current) return;
    toppedFor.current = target;
    scroller.current.scrollTop = 0;
  }, [target, blocks]);
  const items = outlineItems(result.outline);
  const spy = useScrollSpy({
    scroller,
    content,
    items,
    version: `${version}:${result.blocks.length}`,
    ...(onPositionChange ? { onTopOffset: (topOffset: number) => onPositionChange({ topOffset }) } : {}),
  });

  const onCommit = (h: CommitHandle, el: HTMLElement) => {
    handle.current = h;
    content.current = el;
    setVersion((v) => v + 1);
  };
  const select = (id: string) => {
    spy.pin(id);
    handle.current?.scrollToAnchor(id, { behavior: 'smooth' });
  };

  return (
    <div className="ge-read">
      <div className="ge-read__main">
        {banner}
        <div className="ge-read__pane">
          {/* Focusable from code only: after find closes, the arrow keys and Page Down scroll the page. */}
          <div ref={scroller} className="ge-read__scroller" data-testid="read-scroller" tabIndex={-1}>
            <article
              ref={(el) => {
                article.current = el;
                setArticleEl(el);
              }}
              className="ge-read__article"
            >
              <PropertiesRow frontMatter={result.frontMatter} {...(propertiesOpen ? { defaultOpen: true } : {})} />
              <Rendered result={result} path={path} rev={rev ?? null} target={target ?? null} onCommit={onCommit} onAnchor={(id) => spy.pin(id)} viewDiagrams />
            </article>
          </div>
          {/* The article's `max-width: calc(100% - 48px)` is zoomed with it (text size): 24 px a side at 100 %. */}
          <ContentWidthResizers column={articleEl} room={(parent, zoom) => parent / zoom - 48} />
          <ReadFind article={article} scroller={scroller} />
        </div>
        <span className="ge-visually-hidden" aria-live="polite" aria-atomic="true" data-testid="read-announcer">
          {announcement}
        </span>
      </div>
      {aside === undefined ? (
        <OutlineAside
          path={path}
          items={items}
          activeId={spy.active}
          onSelect={select}
          lastCommit={lastCommit}
          onOpenHistory={onOpenHistory ?? (() => navigate({ screen: 'history', path }))}
        />
      ) : (
        aside
      )}
    </div>
  );
}
