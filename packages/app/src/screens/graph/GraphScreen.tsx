import { shortOid } from '@gitedit/text';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { Button, DiffStat, FileRow, Icon, IconButton, SearchField, Spinner, withHint } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { agoLabel, plural, shortDate, sizeLabel } from '../../services/format';
import type { AppServices, ChangeEntry, ChangeGroup, GitGraphView, GraphBranchView, GraphCommitView, GraphRefView } from '../../services/types';
import { formatLocation, navigate } from '../../router';
import { AppShell } from '../../shell/AppShell';
import { DiffSidePanel } from '../../diff-views/SidePanel';
import { openBranchDialog, pushPullDisabled, runGitOperation, useGitOpsStore, type GitOpKind } from '../../dialogs/branch';
import { showError } from '../../dialogs/structure/flow';
import { GRAPH_GEOMETRY, edgePath, graphColumnWidth, laneX, rowY } from './layout';
import { branchGroups, branchMeta, graphModel, graphSummary, initials, laneColor, laneOfSha, refLabel, type GraphModel, type GraphRow } from './model';
import { commitTime, useCommitChanges } from './commitChanges';
import './graph.css';

/**
 * Git graph · all branches (Git graph board; FR-GIT-16, FR-GIT-17, FR-GIT-03, FR-GIT-04, FR-GIT-09).
 *
 * - Left: the branch list (Local, Remote · origin, Tags) with a filter; a row selects its branch's tip. "← Pages"
 *   goes back to the page tree.
 * - Main: header (All branches, counts, Fetch / Pull / Push with the behind and ahead counts, disabled where the Branch
 *   menu disables them, such as while a pull is stopped at conflicts / New branch), then one row per commit
 *   of every branch, newest first: branch and tag labels (local, remote, both, checked out), the graph (lanes per
 *   branch, merges, branch starts; `layout.ts`), message, author and date. Uncommitted changes show as a dashed
 *   pending row on top of HEAD. ↑ / ↓ move the selection. "Show older commits" loads the next page.
 * - Right: the selected commit (sha with copy, the message clamped with "Show more", author, the merge note, and the
 *   changed files with line counts → the commit diff: the files are the panel's focus), or the pending row's changes
 *   ("Review and commit" opens Changes).
 *
 * The selection is in the route (`#/graph?sha=…`, `sha=wip`); without one, HEAD is selected.
 */
export function GraphScreen({ sha }: { readonly sha?: string }) {
  const services = useServices();
  const git = useObservable(services.git.state);
  const changes = useObservable(services.git.changes);
  const graph = useQuery(
    (signal) => services.git.graph({ signal }),
    [git?.headSha, git?.branch],
    (i) => i.scope === 'branches' || i.scope === 'history',
  );
  const view = graph.status === 'ready' ? graph.value : null;
  const older = useOlderCommits(view);
  const commits = view ? [...view.commits, ...older.commits] : [];
  const cursor = older.loaded ? older.cursor : (view?.cursor ?? null);
  const model = view ? graphModel(view, commits, changes) : null;
  const selected = model ? (model.rows.find((r) => r.sha === (sha ?? view?.headSha)) ?? model.rows.find((r) => r.kind === 'commit') ?? null) : null;
  const select = (s: string) => navigate({ screen: 'graph', sha: s }, { replace: true });

  const side = view ? (
    <BranchPanel view={view} model={model!} selectedSha={selected?.sha ?? null} onSelect={select} />
  ) : (
    <DiffSidePanel label="Branches">{null}</DiffSidePanel>
  );

  let body: ReactNode;
  if (graph.status === 'error' && !view) {
    const g = describeError(graph.error);
    body = (
      <ScreenState
        title="The git graph could not be loaded"
        message={g.message}
        action={
          <Button size={36} onPress={() => graph.refresh()}>
            Retry
          </Button>
        }
      />
    );
  } else if (!view || !model) {
    body = <ScreenState busy title="Loading the git graph…" />;
  } else if (model.rows.length === 0) {
    body = <ScreenState title="No commits yet" message="After the first commit, every branch of this repository shows up here." />;
  } else {
    body = (
      <div className="ge-graph-screen__body">
        <main className="ge-graph-main">
          <GraphHeader view={view} loaded={commits.length} more={cursor !== null} />
          <CommitList
            model={model}
            selectedSha={selected?.sha ?? null}
            onSelect={select}
            footer={
              cursor !== null ? (
                <Button size={32} isDisabled={older.loading} onPress={() => older.load(services, cursor)}>
                  {older.loading ? 'Loading older commits…' : 'Show older commits'}
                </Button>
              ) : (
                <span className="ge-graph-list__end">
                  <Icon name="git-commit" size={13} strokeWidth={2} />
                  Beginning of history
                </span>
              )
            }
          />
        </main>
        <aside aria-label={selected?.kind === 'wip' ? 'Uncommitted changes' : 'Selected commit'} className="ge-graph-aside">
          {/* Desktop frame: the header row continues above the panel and holds the window buttons (window-frame.css). */}
          <div className="ge-graph-aside__titlebar ge-titlebar ge-titlebar--end" aria-hidden="true" />
          {selected?.kind === 'wip' ? (
            <PendingDetails count={model.pending} branch={view.branch} />
          ) : selected ? (
            <CommitDetails key={selected.sha} commit={selected} model={model} />
          ) : null}
        </aside>
      </div>
    );
  }

  return (
    <AppShell side={side}>
      <div data-testid="screen-graph" className="ge-graph-screen">
        {body}
      </div>
    </AppShell>
  );
}

// ---------------------------------------------------------------------------------------------------- side panel

function BranchPanel({
  view,
  model,
  selectedSha,
  onSelect,
}: {
  readonly view: GitGraphView;
  readonly model: GraphModel;
  readonly selectedSha: string | null;
  readonly onSelect: (sha: string) => void;
}) {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const [filter, setFilter] = useState('');
  const groups = branchGroups(view.branches, filter);
  const groupIcon = { local: 'monitor', remote: 'cloud', tag: 'tag' } as const;
  return (
    <DiffSidePanel label="Branches">
      <div className="ge-graph-side__title">
        <h2 className="ge-dsp__h2">Git graph</h2>
        <p>Every local and remote branch of {repo?.displayName ?? 'this repository'}.</p>
      </div>
      <SearchField label="Filter branches and tags" variant="compact" value={filter} onChange={setFilter} className="ge-graph-side__filter" />
      <div className="ge-dsp__scroll ge-graph-side__list">
        {groups.map((g) => (
          <section key={g.id} aria-label={g.title} className="ge-graph-side__group">
            <h3 className="ge-dsp__group-heading ge-graph-side__heading">
              <Icon name={groupIcon[g.kind]} size={13} strokeWidth={2} />
              <span className="ge-grow">{g.title}</span>
              <span className="ge-graph-side__count">{g.items.length}</span>
            </h3>
            {g.items.map((b) => (
              <BranchRow key={`${b.kind}:${b.ref}`} branch={b} lane={laneOfSha(model, b.tipSha)} selected={b.tipSha === selectedSha} onSelect={onSelect} />
            ))}
          </section>
        ))}
        {groups.length === 0 ? <p className="ge-dsp__empty">No branch or tag matches “{filter.trim()}”.</p> : null}
      </div>
    </DiffSidePanel>
  );
}

function BranchRow({
  branch: b,
  lane,
  selected,
  onSelect,
}: {
  readonly branch: GraphBranchView;
  readonly lane: number;
  readonly selected: boolean;
  readonly onSelect: (sha: string) => void;
}) {
  const meta = branchMeta(b);
  return withHint(
    <AriaButton
      aria-pressed={selected}
      className={`ge-graph-branch${selected ? ' is-selected' : ''}${b.isCurrent ? ' is-current' : ''}`}
      onPress={() => onSelect(b.tipSha)}
    >
      <span aria-hidden="true" className="ge-graph-branch__dot" style={{ background: laneColor(lane) }} />
      <span className="ge-graph-branch__name">{b.name}</span>
      {b.isCurrent ? <Icon name="check" size={13} strokeWidth={2.4} label="Checked out" /> : null}
      {meta ? <span className="ge-graph-branch__meta">{meta}</span> : null}
    </AriaButton>,
    `Press to select the tip of ${b.kind === 'remote' ? b.ref : b.name}, ${shortOid(b.tipSha)}`,
    'right',
  );
}

// ---------------------------------------------------------------------------------------------------- header

function GraphHeader({ view, loaded, more }: { readonly view: GitGraphView; readonly loaded: number; readonly more: boolean }) {
  const services = useServices();
  const git = useObservable(services.git.state);
  const running = useGitOpsStore((s) => s.running);
  const ahead = git?.upstream && !git.upstream.gone ? git.upstream.ahead : 0;
  const behind = git?.upstream && !git.upstream.gone ? git.upstream.behind : 0;
  // As in the Branch menu: a pull stopped at conflicts keeps its counts, but neither can run until it is finished.
  const disabled = git ? pushPullDisabled(git, running !== null) : { push: true, pull: true };
  const now = services.app.info.now();
  const op = (kind: GitOpKind) => void runGitOperation(services, kind);
  const busy = (kind: GitOpKind) => running?.kind === kind;
  return (
    <header className="ge-graph-head ge-titlebar">
      <div className="ge-graph-head__title">
        <span className="ge-graph-head__name">All branches</span>
        <span className="ge-graph-head__summary">{graphSummary(view, loaded, more)}</span>
      </div>
      <Button
        size={32}
        icon="refresh"
        iconSize={14}
        isDisabled={running !== null}
        onPress={() => op('fetch')}
        hint={`Press to fetch every branch from the remote (fetched ${agoLabel(git?.lastFetchedAt ?? null, now)})`}
      >
        {busy('fetch') ? 'Fetching…' : 'Fetch'}
      </Button>
      <Button
        size={32}
        icon="arrow-down"
        iconSize={14}
        isDisabled={disabled.pull}
        onPress={() => op('pull')}
        hint="Press to pull the commits of this branch from the remote"
      >
        {busy('pull') ? 'Pulling…' : 'Pull'}
        {behind ? <span className="ge-graph-head__count">{behind}</span> : null}
      </Button>
      <Button size={32} icon="arrow-up" iconSize={14} isDisabled={disabled.push} onPress={() => op('push')} hint="Press to push the commits of this branch">
        {busy('push') ? 'Pushing…' : 'Push'}
        {ahead ? <span className="ge-graph-head__count">{ahead}</span> : null}
      </Button>
      <Button size={32} icon="git-branch" iconSize={14} onPress={() => openBranchDialog({ kind: 'new-branch' })} hint="Press to create a new branch">
        New branch
      </Button>
    </header>
  );
}

// ---------------------------------------------------------------------------------------------------- commit list

function CommitList({
  model,
  selectedSha,
  onSelect,
  footer,
}: {
  readonly model: GraphModel;
  readonly selectedSha: string | null;
  readonly onSelect: (sha: string) => void;
  readonly footer: ReactNode;
}) {
  const services = useServices();
  const now = services.app.info.now();
  const list = useRef<HTMLDivElement>(null);
  const graphWidth = graphColumnWidth(model.layout.width);
  const columns = `184px ${graphWidth}px minmax(0, 1fr) 124px 64px`;
  const rows = model.rows.length;

  // Keep the selected row in view (a branch picked in the side panel, ↑ / ↓).
  useEffect(() => {
    if (!selectedSha) return;
    const el = list.current?.querySelector<HTMLElement>(`[data-sha="${selectedSha}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedSha]);

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const i = model.rows.findIndex((r) => r.sha === selectedSha);
    const next = model.rows[Math.max(0, Math.min(rows - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (!next) return;
    e.preventDefault();
    onSelect(next.sha);
    list.current?.querySelector<HTMLElement>(`[data-sha="${next.sha}"]`)?.focus();
  };

  return (
    <>
      <div aria-hidden="true" className="ge-graph-cols" style={{ gridTemplateColumns: columns }}>
        <span>Branch / tag</span>
        <span>Graph</span>
        <span>Commit message</span>
        <span>Author</span>
        <span>Date</span>
      </div>
      <div className="ge-graph-scroll" data-testid="graph-list">
        <div ref={list} role="list" aria-label="Commits, newest first" className="ge-graph-list">
          {model.rows.map((r, i) => (
            <div role="listitem" key={r.sha}>
              <CommitRow
                row={r}
                lane={model.layout.lanes[i] ?? 0}
                pending={model.pending}
                selected={r.sha === selectedSha}
                columns={columns}
                now={now}
                onSelect={onSelect}
                onKeyDown={onKeyDown}
              />
            </div>
          ))}
          <GraphLines model={model} width={graphWidth} selectedSha={selectedSha} />
        </div>
        <div className="ge-graph-list__footer">{footer}</div>
      </div>
    </>
  );
}

function CommitRow({
  row,
  lane,
  pending,
  selected,
  columns,
  now,
  onSelect,
  onKeyDown,
}: {
  readonly row: GraphRow;
  readonly lane: number;
  readonly pending: number;
  readonly selected: boolean;
  readonly columns: string;
  readonly now: Date;
  readonly onSelect: (sha: string) => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const refs = row.kind === 'commit' ? row.refs : [];
  const merge = row.kind === 'commit' && row.parents.length > 1;
  return (
    <button
      type="button"
      data-sha={row.sha}
      aria-pressed={selected}
      tabIndex={selected ? 0 : -1}
      className={`ge-graph-row${selected ? ' is-selected' : ''}`}
      style={{ gridTemplateColumns: columns }}
      onClick={() => onSelect(row.sha)}
      onKeyDown={onKeyDown}
    >
      <span className="ge-graph-row__refs">
        {refs.map((r) => (
          <RefChip key={`${r.kind}:${r.name}`} ref_={r} lane={lane} />
        ))}
        {refs.length ? <span aria-hidden="true" className="ge-graph-row__connector" style={{ background: laneColor(lane) }} /> : null}
      </span>
      <span aria-hidden="true" />
      {row.kind === 'wip' ? (
        <span className="ge-graph-row__message">
          <span className="ge-graph-row__wip">{'// WIP'}</span>
          <span className="ge-graph-row__pending">
            <Icon name="pencil" size={11} strokeWidth={2.2} />
            {plural(pending, 'uncommitted change')}
          </span>
        </span>
      ) : (
        <span className="ge-graph-row__message">
          <span className={`ge-graph-row__subject${merge ? ' is-merge' : ''}`}>{row.subject}</span>
          <span className="ge-visually-hidden">, {row.shortSha}</span>
        </span>
      )}
      <span className="ge-graph-row__author">{row.kind === 'commit' ? row.authorName : ''}</span>
      <span className="ge-graph-row__date">{row.kind === 'commit' ? shortDate(row.date, now) : 'Now'}</span>
    </button>
  );
}

function RefChip({ ref_: r, lane }: { readonly ref_: GraphRefView; readonly lane: number }) {
  const style = r.current ? { background: laneColor(lane), borderColor: laneColor(lane) } : { background: laneColor(lane, true), borderColor: laneColor(lane) };
  return (
    <span title={refLabel(r)} className={`ge-graph-chip${r.current ? ' is-current' : ''}`} style={style}>
      {r.current ? <Icon name="check" size={11} strokeWidth={3} /> : null}
      {r.kind === 'tag' ? <Icon name="tag" size={11} strokeWidth={2.2} /> : null}
      <span className="ge-graph-chip__name">{r.name}</span>
      {r.local ? <Icon name="monitor" size={12} strokeWidth={2} /> : null}
      {r.remote ? <Icon name="cloud" size={12} strokeWidth={2} /> : null}
      <span className="ge-visually-hidden">({refLabel(r)})</span>
    </span>
  );
}

/** The lanes, branch starts, merges and commit dots, drawn over the Graph column (one SVG for all rows). */
function GraphLines({ model, width, selectedSha }: { readonly model: GraphModel; readonly width: number; readonly selectedSha: string | null }) {
  const rows = model.rows.length;
  const height = rows * GRAPH_GEOMETRY.row;
  return (
    <svg aria-hidden="true" className="ge-graph-lines" width={width} height={height} viewBox={`0 0 ${width} ${height}`} data-testid="graph-lines">
      {model.rows.map((r, i) =>
        r.kind === 'commit' && r.refs.length ? (
          <line
            key={`ref-${r.sha}`}
            x1={0}
            x2={laneX(model.layout.lanes[i] ?? 0) - 12}
            y1={rowY(i)}
            y2={rowY(i)}
            stroke={laneColor(model.layout.lanes[i] ?? 0)}
            strokeWidth={1}
          />
        ) : null,
      )}
      {model.layout.edges.map((e, k) => (
        <path
          key={k}
          d={edgePath(e, rows)}
          fill="none"
          stroke={laneColor(e.lane)}
          strokeWidth={2}
          strokeDasharray={model.rows[e.from]?.kind === 'wip' ? '4 3' : undefined}
        />
      ))}
      {model.rows.map((r, i) => {
        const lane = model.layout.lanes[i] ?? 0;
        const cx = laneX(lane);
        const cy = rowY(i);
        const ring = r.sha === selectedSha ? 'var(--ge-surface-selected)' : 'var(--ge-paper)';
        if (r.kind === 'wip')
          return <circle key={r.sha} cx={cx} cy={cy} r={9} fill="var(--ge-paper)" stroke={laneColor(lane)} strokeWidth={2} strokeDasharray="3 2.5" />;
        if (r.parents.length > 1) return <circle key={r.sha} cx={cx} cy={cy} r={6} fill={laneColor(lane)} stroke={ring} strokeWidth={2} />;
        return (
          <g key={r.sha}>
            <circle cx={cx} cy={cy} r={12} fill={laneColor(lane)} stroke={ring} strokeWidth={2} />
            <text x={cx} y={cy} dy="0.35em" textAnchor="middle" className="ge-graph-lines__initials">
              {initials(r.authorName)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------------- details

function CommitDetails({ commit, model }: { readonly commit: Extract<GraphRow, { kind: 'commit' }>; readonly model: GraphModel }) {
  const services = useServices();
  const changes = useCommitChanges(commit.sha);
  const [copied, setCopied] = useState(false);
  const lane = laneOfSha(model, commit.sha);
  const files = changes.status === 'ready' ? changes.value.files : [];
  const added = files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const removed = files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  const copy = () =>
    void services.system.copyText(commit.sha).then(
      () => setCopied(true),
      (err: unknown) => showError(err),
    );
  return (
    <>
      <div className="ge-graph-commit">
        <div className="ge-graph-commit__id">
          <span>Commit</span>
          <span className="ge-graph-commit__sha">{commit.shortSha}</span>
          <IconButton
            icon={copied ? 'check' : 'copy'}
            size={24}
            iconSize={14}
            label="Copy commit SHA"
            hint="Press to copy the full commit SHA"
            onPress={copy}
          />
        </div>
        <CommitMessage subject={commit.subject} body={commit.body} />
        <div className="ge-graph-commit__author">
          <span aria-hidden="true" className="ge-graph-avatar" style={{ background: laneColor(lane) }}>
            {initials(commit.authorName)}
          </span>
          <span className="ge-graph-commit__who">
            <span className="ge-graph-commit__name">{commit.authorName}</span>
            <span className="ge-graph-commit__time">{commitTime(commit.date)}</span>
          </span>
        </div>
        {commit.parents.length > 1 ? (
          <p className="ge-graph-commit__note">
            Merge commit. Changes are shown against its first parent, <span className="ge-mono">{shortOid(commit.parents[0]!)}</span>.
          </p>
        ) : null}
      </div>
      <div className="ge-graph-files">
        <div className="ge-graph-files__head">
          <h3>{changes.status === 'ready' ? (files.length === 1 ? '1 file changed' : `${files.length} files changed`) : 'Changed files'}</h3>
          {added || removed ? <DiffStat {...(added ? { added } : {})} {...(removed ? { removed } : {})} /> : null}
        </div>
        {changes.status === 'loading' ? (
          <div className="ge-graph-files__state">
            <Spinner size={14} label="Loading the changed files" />
          </div>
        ) : changes.status === 'error' ? (
          <div className="ge-graph-files__state" role="alert">
            {describeError(changes.error).message}
            <Button size={28} onPress={() => changes.refresh()}>
              Retry
            </Button>
          </div>
        ) : files.length === 0 ? (
          <p className="ge-graph-files__state">No pages or assets in the docs changed in this commit.</p>
        ) : (
          files.map((f) => (
            <FileRow
              key={f.path}
              title={f.title}
              path={f.displayPath}
              mark={{ kind: 'status', status: f.status }}
              href={formatLocation({ route: { screen: 'commit', sha: commit.sha, path: f.path } })}
              hint="Press to open the diff for this file"
              trailing={
                <>
                  {f.additions || f.deletions ? (
                    <DiffStat {...(f.additions ? { added: f.additions } : {})} {...(f.deletions ? { removed: f.deletions } : {})} />
                  ) : null}
                  <Icon name="chevron-right" size={14} strokeWidth={2} className="ge-graph-files__chevron" />
                </>
              }
            />
          ))
        )}
      </div>
    </>
  );
}

/**
 * The commit message, kept short so the changed files get the panel: the subject shows at most 2 lines and the body
 * 3. "Show more" appears only when something is cut off; expanded, the message scrolls inside a capped area.
 */
function CommitMessage({ subject, body }: { readonly subject: string; readonly body: string }) {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();

  // Is anything cut off by the line clamps? Measured again when the text, the panel or the fonts change.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || expanded) return;
    const measure = () => setClipped([...el.querySelectorAll<HTMLElement>('.is-clamped')].some((c) => c.scrollHeight > c.clientHeight + 1));
    measure();
    // Bundled fonts may finish loading after the first paint and change the wrapping, not the clamped box.
    let live = true;
    void document.fonts?.ready.then(() => live && measure());
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(el);
    return () => {
      live = false;
      ro?.disconnect();
    };
  }, [expanded, subject, body]);

  const clamp = expanded ? '' : ' is-clamped';
  return (
    <>
      <div ref={box} id={id} className={`ge-graph-commit__message${expanded ? ' is-expanded' : ''}`} data-testid="commit-message">
        <h2 className={`ge-graph-commit__subject${clamp}`}>{subject}</h2>
        {body ? <p className={`ge-graph-commit__body${clamp}`}>{body}</p> : null}
      </div>
      {clipped || expanded
        ? withHint(
            <AriaButton className="ge-graph-commit__more" aria-expanded={expanded} aria-controls={id} onPress={() => setExpanded(!expanded)}>
              {expanded ? 'Show less' : 'Show more'}
              <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} strokeWidth={2.2} />
            </AriaButton>,
            expanded ? 'Press to shorten the commit message' : 'Press to show the full commit message',
          )
        : null}
    </>
  );
}

const GROUP_LABEL: Readonly<Record<ChangeGroup, string>> = { unstaged: 'Unstaged', staged: 'Staged', conflicted: 'Conflicted' };

/** The pending row: what is not committed yet, grouped like the Changes page, and the way there. */
function PendingDetails({ count, branch }: { readonly count: number; readonly branch: string | null }) {
  const services = useServices();
  const changes = useObservable(services.git.changes);
  const groups = (['conflicted', 'unstaged', 'staged'] as const).map((g) => ({ g, items: changes?.groups[g] ?? [] })).filter((x) => x.items.length > 0);
  return (
    <>
      <div className="ge-graph-commit">
        <div className="ge-graph-commit__id">
          <span aria-hidden="true" className="ge-graph-pending-dot" />
          <span>Not committed yet</span>
        </div>
        <h2 className="ge-graph-commit__subject">Uncommitted changes</h2>
        <p className="ge-graph-commit__body">
          {plural(count, 'change')}
          {branch ? (
            <>
              {' '}
              on <span className="ge-mono">{branch}</span>
            </>
          ) : null}
          . Review them and write a commit message on the Changes page.
        </p>
        <Button size={36} variant="primary" trailingIcon="arrow-right" className="ge-graph-commit__review" onPress={() => navigate({ screen: 'changes' })}>
          Review and commit
        </Button>
      </div>
      <div className="ge-graph-files">
        {groups.map(({ g, items }) => (
          <section key={g} aria-label={GROUP_LABEL[g]}>
            <h3 className="ge-graph-files__group">{`${GROUP_LABEL[g]} · ${items.length}`}</h3>
            {items.map((e: ChangeEntry) => (
              <FileRow
                key={e.path}
                title={e.title}
                path={e.displayPath}
                mark={{ kind: 'status', status: e.status }}
                href={formatLocation({ route: { screen: 'changes', group: g, path: e.path } })}
                hint="Press to review this change"
                trailing={
                  e.added || e.removed ? (
                    <DiffStat {...(e.added ? { added: e.added } : {})} {...(e.removed ? { removed: e.removed } : {})} />
                  ) : e.sizeBytes !== undefined ? (
                    <DiffStat size={sizeLabel(e.sizeBytes)} />
                  ) : undefined
                }
              />
            ))}
          </section>
        ))}
      </div>
    </>
  );
}

function ScreenState({
  title,
  message,
  action,
  busy,
}: {
  readonly title: string;
  readonly message?: string;
  readonly action?: ReactNode;
  readonly busy?: boolean;
}) {
  return (
    <div className="ge-graph-state">
      <div className="ge-graph-state__box" role={busy ? 'status' : undefined}>
        {busy ? <Spinner size={18} label={title} /> : null}
        <h1>{title}</h1>
        {message ? <p>{message}</p> : null}
        {action}
      </div>
    </div>
  );
}

/** "Show older commits": further pages of the graph, appended to the first page; reset when the first page changes. */
function useOlderCommits(first: GitGraphView | null) {
  const [state, setState] = useState<{
    readonly first: GitGraphView | null;
    readonly commits: readonly GraphCommitView[];
    readonly cursor: string | null;
    readonly loaded: boolean;
    readonly loading: boolean;
  }>({ first, commits: [], cursor: null, loaded: false, loading: false });
  const current = state.first === first ? state : { first, commits: [], cursor: null, loaded: false, loading: false };
  const load = (services: AppServices, cursor: string) => {
    if (current.loading) return;
    setState({ ...current, loading: true });
    services.git.graph({ cursor }).then(
      (page) =>
        setState((s) => (s.first === first ? { first, commits: [...s.commits, ...page.commits], cursor: page.cursor, loaded: true, loading: false } : s)),
      (err: unknown) => {
        setState((s) => (s.first === first ? { ...s, loading: false } : s));
        showError(err);
      },
    );
  };
  return { ...current, load };
}
