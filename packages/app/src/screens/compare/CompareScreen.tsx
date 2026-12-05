import { useEffect, useState } from 'react';
import { Button, Checkbox, DiffStat, FileRow, Icon, IconButton, SegmentedControl, Spinner, TreeRow, type TreeNodeKind } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { shortDate, sizeLabel } from '../../services/format';
import type { ChangedFile, ChangedTreeNode, RevisionSummary } from '../../services/types';
import { navigate, setOverlay, useLocation } from '../../router';
import { AppShell } from '../../shell/AppShell';
import { PageDiffPanel } from '../../diff-views/PageDiffPanel';
import { DiffSidePanel } from '../../diff-views/SidePanel';
import { treeRowKeyDown } from '../../components/treeKeys';
import { changedTreeRows, compareSummary, fileGroups, isSelectableNode, initialSelection } from './model';
import { resolveSides, revisionCardLabel, specKey, swappedParams } from './revisions';
import { sameAssetPath } from '../../services/assetVersions';
import './compare.css';

/**
 * Compare revisions (design-specs/Compare.md; FR-DIFF-01..05, FR-DIFF-08, FR-DIFF-10..13, FR-TREE-10, NFR-04).
 *
 * Left: the base and compare revision cards (each opens the commit picker for its side, FR-DIFF-01), Swap, the
 * summary "6 files changed across 3 commits", the changed files as a list (Pages · n / Assets · n) or inside the
 * docs-root page tree (FR-DIFF-03; "Show unchanged pages"), renames as `R old → new` (FR-DIFF-12).
 * Main: the selected page's rendered or source diff, inline or side by side, with change navigation, ignore
 * whitespace and collapse unchanged (FR-DIFF-04..11), Mermaid/math before/after with "Show TeX source diff"
 * (FR-DIFF-08) and the front matter property table (FR-DIFF-10).
 *
 * The route is the deep link (FR-DIFF-13): `#/compare?base=main&compare=docs%2Fdeploy-guide&path=docs%2F…`; revision
 * parameters are documented in `./revisions.ts`.
 */
export function CompareScreen({ base, compare, scope }: { readonly base?: string; readonly compare?: string; readonly scope?: string }) {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const git = useObservable(services.git.state);
  const { route } = useLocation();
  const routePath = route.screen === 'compare' ? route.path : undefined;
  const sides = resolveSides({ ...(base !== undefined ? { base } : {}), ...(compare !== undefined ? { compare } : {}), ...(scope ? { scope } : {}) }, git);
  const sessionKey = `${specKey(sides.base)}|${specKey(sides.compare)}|${scope ?? ''}`;
  const session = useQuery(
    () => services.compare.open({ base: sides.base, compare: sides.compare, ...(scope ? { scope } : {}) }),
    [sessionKey],
    (i) => i.scope === 'compare',
  );
  const s = session.status === 'ready' ? session.value : null;
  const sessionId = s?.id ?? null;
  useEffect(() => {
    if (!sessionId) return;
    return () => void services.compare.close(sessionId).catch(() => {});
  }, [services, sessionId]);

  const inTree = (p: string, nodes: readonly ChangedTreeNode[]): boolean => nodes.some((n) => n.path === p || (n.children ? inTree(p, n.children) : false));
  const selected = s
    ? routePath && (s.files.some((f) => f.path === routePath) || inTree(routePath, s.tree))
      ? routePath
      : initialSelection(s.files, undefined, s.initialPath)
    : null;
  const select = (path: string) => {
    if (route.screen === 'compare') navigate({ ...route, path }, { replace: true });
  };

  const ws = settings.diff.ignoreWhitespace;
  const diff = useQuery(
    (signal) => (sessionId && selected ? services.compare.pageDiff(sessionId, selected, { ignoreWhitespace: ws, signal }) : Promise.resolve(null)),
    [sessionId, selected, ws],
    // A comparison with the working tree shows the file as it is now (FR-REPO-09).
    (i) => i.scope === 'page' && selected !== null && sameAssetPath(i.path, selected),
  );
  const diffValue = diff.status === 'ready' && diff.value && diff.value.path === selected ? diff.value : null;

  const fileView = settings.diff.compareFileView;
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const now = services.app.info.now();

  const swap = () => {
    if (!s || route.screen !== 'compare') return;
    const p = swappedParams(s.base, s.compare);
    navigate({ screen: 'compare', base: p.base, compare: p.compare, ...(scope ? { scope } : {}), ...(selected ? { path: selected } : {}) });
  };

  const side = (
    <DiffSidePanel label="Compare" backTo={selected}>
      <div className="ge-cmp-head">
        <h2 className="ge-dsp__h2">Compare</h2>
      </div>
      <div className="ge-cmp-revs">
        <div className="ge-cmp-revs__label">Base commit</div>
        <RevisionCard side="base" summary={s?.base ?? null} now={now} />
        <div className="ge-cmp-revs__with">
          <span className="ge-cmp-revs__label">Compare with</span>
          <IconButton
            icon="swap"
            size={24}
            iconSize={14}
            label="Swap base and compare commits"
            hint="Press to swap base and compare commits"
            isDisabled={!s}
            onPress={swap}
          />
        </div>
        <RevisionCard side="compare" summary={s?.compare ?? null} now={now} />
      </div>
      {s ? (
        <>
          <div className="ge-cmp-summary">
            <span className="ge-cmp-summary__text" data-testid="compare-summary">
              {compareSummary(s.files.length, s.commitCount)}
            </span>
            <SegmentedControl<'list' | 'tree'>
              variant="icon"
              size="sm"
              label="Show changed files as"
              value={fileView}
              onChange={(v) => void services.settings.update({ diff: { ...settings.diff, compareFileView: v } })}
              options={[
                { value: 'list', label: 'List', icon: 'list', hint: 'Press to show changed files as a list' },
                { value: 'tree', label: 'Page tree', icon: 'list-tree', hint: 'Press to show changed files in the page tree' },
              ]}
            />
          </div>
          {fileView === 'tree' ? (
            <div className="ge-cmp-unchanged" title={showUnchanged ? 'Press to hide unchanged pages' : 'Press to show unchanged pages'}>
              <Checkbox isSelected={showUnchanged} onChange={setShowUnchanged}>
                Show unchanged pages
              </Checkbox>
            </div>
          ) : null}
          <div className="ge-dsp__scroll ge-cmp-files">
            {s.files.length === 0 ? (
              <p className="ge-dsp__empty" data-testid="compare-no-files">
                No files changed between these revisions.
              </p>
            ) : fileView === 'list' ? (
              <FileList files={s.files} selected={selected} onSelect={select} />
            ) : (
              <ChangedTree
                nodes={s.tree}
                showUnchanged={showUnchanged}
                toggled={toggled}
                onToggle={(p) => setToggled((t) => (t.has(p) ? new Set([...t].filter((x) => x !== p)) : new Set([...t, p])))}
                selected={selected}
                onSelect={select}
              />
            )}
          </div>
        </>
      ) : session.status === 'error' ? null : (
        <div className="ge-dsp__empty">
          <Spinner label="Comparing the revisions" />
        </div>
      )}
    </DiffSidePanel>
  );

  let main;
  if (session.status === 'error' && !s) {
    const g = describeError(session.error);
    main = (
      <div className="ge-dv-message" role="alert">
        <strong>{g.title}</strong>
        {g.message}
        <div style={{ marginTop: 12 }}>
          <Button size={32} onPress={() => session.refresh()}>
            Retry
          </Button>
        </div>
      </div>
    );
  } else if (s && s.files.length === 0) {
    main = (
      <p className="ge-dv-message" data-testid="compare-identical">
        <strong>No differences</strong>
        The two revisions have the same pages and assets.
      </p>
    );
  } else {
    main = (
      <PageDiffPanel
        key={selected ?? ''}
        variant="compare"
        titlebar
        diff={diffValue}
        status={diff.status === 'error' ? 'error' : diffValue ? 'ready' : 'loading'}
        error={diff.status === 'error' ? diff.error : undefined}
        onRetry={() => diff.refresh()}
      />
    );
  }

  return (
    <AppShell side={side}>
      <div data-testid="screen-compare" className="ge-cmp-main">
        {main}
      </div>
    </AppShell>
  );
}

/** Revision card (Compare.md §3 RevisionCard): opens the commit picker for its side (FR-DIFF-01). */
function RevisionCard({ side, summary: r, now }: { readonly side: 'base' | 'compare'; readonly summary: RevisionSummary | null; readonly now: Date }) {
  if (!r)
    return (
      <div className="ge-cmp-card is-loading" aria-hidden="true">
        <span className="ge-cmp-card__row" />
      </div>
    );
  const pseudo = r.sha === null;
  return (
    <button
      type="button"
      className="ge-cmp-card"
      aria-haspopup="dialog"
      aria-label={revisionCardLabel(side, r)}
      title="Press to choose a branch and commit"
      data-testid={`revision-card-${side}`}
      onClick={() => setOverlay('commit-picker', { side })}
    >
      <span className="ge-cmp-card__row">
        <Icon name="git-branch" size={14} strokeWidth={2} />
        <span className="ge-cmp-card__branch">{r.branch ?? r.label}</span>
        {r.shortSha ? <span className="ge-cmp-card__sha">{r.shortSha}</span> : null}
      </span>
      {r.subject ? (
        <span className="ge-cmp-card__subject">{r.subject}</span>
      ) : pseudo ? (
        <span className="ge-cmp-card__subject">{pseudoDescription(r)}</span>
      ) : null}
      {r.authorName && r.date ? (
        <span className="ge-cmp-card__meta">
          {r.authorName} · {shortDate(r.date, now)}
        </span>
      ) : null}
    </button>
  );
}

function pseudoDescription(r: RevisionSummary): string {
  switch (r.spec.kind) {
    case 'workingTree':
      return 'Your files as they are now';
    case 'staged':
      return 'Changes staged for the next commit';
    default:
      return '';
  }
}

function FileList({
  files,
  selected,
  onSelect,
}: {
  readonly files: readonly ChangedFile[];
  readonly selected: string | null;
  readonly onSelect: (p: string) => void;
}) {
  return (
    <div className="ge-cmp-list">
      {fileGroups(files).map((g, gi) => (
        <div key={g.title} role="group" aria-label={g.title} className={gi > 0 ? 'ge-cmp-list__group is-next' : 'ge-cmp-list__group'}>
          <h3 className="ge-dsp__group-heading">
            {g.title} · {g.files.length}
          </h3>
          {g.files.map((f) => (
            <FileRow
              key={f.path}
              title={f.title}
              path={f.displayPath}
              mark={{ kind: 'status', status: f.status }}
              selected={f.path === selected}
              trailing={
                f.kind === 'asset' && f.sizeBytes !== undefined ? (
                  <DiffStat size={sizeLabel(f.sizeBytes)} />
                ) : f.additions || f.deletions ? (
                  <DiffStat {...(f.additions ? { added: f.additions } : {})} {...(f.deletions ? { removed: f.deletions } : {})} />
                ) : undefined
              }
              onPress={() => onSelect(f.path)}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

const TREE_KIND: Readonly<Record<ChangedTreeNode['kind'], TreeNodeKind>> = {
  home: 'home',
  page: 'page',
  folderpage: 'folder-page',
  folder: 'folder',
  assetfolder: 'asset-folder',
  asset: 'asset',
};

function ChangedTree({
  nodes,
  showUnchanged,
  toggled,
  onToggle,
  selected,
  onSelect,
}: {
  readonly nodes: readonly ChangedTreeNode[];
  readonly showUnchanged: boolean;
  readonly toggled: ReadonlySet<string>;
  readonly onToggle: (path: string) => void;
  readonly selected: string | null;
  readonly onSelect: (p: string) => void;
}) {
  const rows = changedTreeRows(nodes, { showUnchanged, toggled });
  if (rows.length === 0) return <p className="ge-dsp__empty">No pages changed.</p>;
  // One tab stop: the selected row while it is shown (not inside a closed folder), else the first row (NFR-11).
  const hasSelected = rows.some((r) => r.node.path === selected);
  return (
    <div role="tree" aria-label="Changed pages" className="ge-cmp-tree">
      {rows.map(({ node, depth, hasChildren, open }, i) => {
        const selectable = isSelectableNode(node);
        const isSel = node.path === selected;
        const activate = () => (selectable ? onSelect(node.path) : hasChildren ? onToggle(node.path) : undefined);
        return (
          <TreeRow
            key={node.path}
            role="treeitem"
            aria-level={depth + 1}
            aria-selected={isSel}
            aria-current={isSel ? 'true' : undefined}
            {...(hasChildren ? { 'aria-expanded': open } : {})}
            tabIndex={isSel || (!hasSelected && i === 0) ? 0 : -1}
            density="compact"
            depth={depth}
            kind={TREE_KIND[node.kind]}
            label={node.title}
            tooltip={node.tooltip}
            hasChildren={hasChildren}
            expanded={open}
            onToggle={() => onToggle(node.path)}
            selected={isSel}
            dimmed={!node.changed}
            {...(node.status ? { status: node.status } : {})}
            stats={
              node.sizeBytes !== undefined && node.status ? (
                <DiffStat size={sizeLabel(node.sizeBytes)} />
              ) : node.additions || node.deletions ? (
                <DiffStat {...(node.additions ? { added: node.additions } : {})} {...(node.deletions ? { removed: node.deletions } : {})} />
              ) : undefined
            }
            className={selectable ? 'ge-cmp-tree__row is-selectable' : 'ge-cmp-tree__row'}
            onClick={activate}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                activate();
              } else treeRowKeyDown(e, { hasChildren, open, toggle: () => onToggle(node.path) });
            }}
          />
        );
      })}
    </div>
  );
}
