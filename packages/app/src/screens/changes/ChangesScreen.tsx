import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, ConfirmDialog, DiffStat, FileRow, Icon, IconButton, Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger, TreeRow } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { sizeLabel } from '../../services/format';
import type { ChangeEntry, ChangeGroup, TreeLabelMode, UserSettings } from '../../services/types';
import { formatLocation, navigate, useLocation } from '../../router';
import { AppShell } from '../../shell/AppShell';
import { PageDiffPanel } from '../../diff-views/PageDiffPanel';
import { DiffSidePanel } from '../../diff-views/SidePanel';
import { shownBranch } from '../../dialogs/branch/names';
import { treeRowKeyDown } from '../../components/treeKeys';
import { CommitForm } from './CommitForm';
import {
  GROUP_ORDER,
  GROUP_TITLES,
  changesTree,
  changesTreeRows,
  discardCopy,
  linkedRepositoryNote,
  listLabel,
  orderByPage,
  resolveSelection,
  rowAction,
  totalChanges,
  type ChangesTreeNode,
  type Selection,
} from './model';
import { sameAssetPath } from '../../services/assetVersions';
import { commitsSomething } from '../../services/changes';
import './changes.css';

/**
 * Changes · review and commit (FR-GIT-01, FR-GIT-02, FR-DIFF-02..05, FR-DIFF-11).
 *
 * Left: Unstaged (working tree incl. untracked files as `A`, "Stage all"), Staged (index, "Unstage all") — rows
 * grouped by page (assets follow their page), status letters, counts, a row action on the selected/hovered row (Revert
 * with confirmation, then Stage / Unstage), "More change actions", "Compare commits", and the commit form. Pages are
 * written as they are edited (D-36), so every edit is already an Unstaged change; files an AI changed that are not
 * committed yet carry the purple AI dot (`pages.changeMarks`, FR-AI-27). Main: the selected file's diff
 * (`git.fileDiff`) in the shared {@link PageDiffPanel}. The selection lives in the route
 * (`#/changes?group=staged&path=…`).
 *
 * View options in the ⋯ menu (Changes board, kept in `settings.diff`): "Show as" a flat list or a tree of the changed
 * files in their folders (folder pages and titles as in the page tree), and "Names" by page title or by file name.
 */
export function ChangesScreen() {
  const services = useServices();
  const changes = useObservable(services.git.changes);
  const git = useObservable(services.git.state);
  const settings = useObservable(services.settings.value);
  const marks = useObservable(services.pages.changeMarks);
  const tree = useObservable(services.workspace.tree);
  const fileView = settings.diff.changesFileView;
  const labels = settings.diff.changesLabels;
  const setView = (patch: Partial<UserSettings['diff']>) => void services.settings.update({ diff: { ...settings.diff, ...patch } });
  /** Collapsed folders of the tree view, by `group:key`; folders start open. */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const toggleFolder = (id: string) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const { route } = useLocation();
  const requested: Selection | null = route.screen === 'changes' && route.path && isGroup(route.group) ? { group: route.group, path: route.path } : null;
  const selected = resolveSelection(changes, requested);
  const select = (s: Selection) => navigate({ screen: 'changes', group: s.group, path: s.path }, { replace: true });
  const entryOf = (s: Selection | null) => (s && changes ? (changes.groups[s.group].find((e) => e.path === s.path) ?? null) : null);
  const selectedEntry = entryOf(selected);

  const ws = settings.diff.ignoreWhitespace;
  const diff = useQuery(
    () => (selected ? services.git.fileDiff({ group: selected.group, path: selected.path, ignoreWhitespace: ws }) : Promise.resolve(null)),
    [selected?.group, selected?.path, ws, changes],
    // The file changed again (on disk, or written by its editor): the Changes list stays as it is when its line counts
    // and size do (a word replaced by another, an image of the same size), so the diff is read again here (FR-REPO-09).
    (i) => i.scope === 'page' && selected !== null && sameAssetPath(i.path, selected.path),
  );
  const diffValue = diff.status === 'ready' && diff.value && selected && diff.value.path === selected.path ? diff.value : null;

  /** The last stage / unstage / revert / refresh that failed, with the guided Retry when the error has one (FR-GIT-12). */
  const [failure, setFailure] = useState<{ readonly text: string; readonly retry: (() => void) | null } | null>(null);
  const [discard, setDiscard] = useState<{
    readonly entries: readonly ChangeEntry[];
    readonly includeStaged: boolean;
    /** The row whose Revert opened the dialog, when the focus was in it. */
    readonly from: RowPlace | null;
  } | null>(null);
  const isStaged = (path: string) => (changes?.groups.staged ?? []).some((e) => e.path === path);

  // A row's Stage, Unstage or Revert pressed with the focus in the row takes the focused button along when the file
  // leaves its group: the focus goes on to the row that followed it and is still there (in the tree, folders that held
  // only that file go with it), else the nearest one before it, else the Changes heading (the group is gone), instead
  // of falling back to the page (NFR-11). A group's head button (Stage all, Unstage all, Mark resolved) leaves with its
  // group: the focus goes to the Changes heading.
  const groupsRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const refocus = useRef<RowPlace | null>(null);
  /** The focused row of `e` in group `g`, or with `e === null` the group's focused head button; `null` elsewhere. */
  const placeOf = (g: ChangeGroup, e: ChangeEntry | null): RowPlace | null => {
    const active = document.activeElement;
    const section = active?.closest(`[data-group="${g}"]`);
    if (!active || !section || !groupsRef.current?.contains(section)) return null;
    if (e === null) return active.closest('.ge-chg-group__head') ? { group: g, path: null, rows: [] } : null;
    const row = active.closest<HTMLElement>(ROW);
    if (!row || !section.contains(row)) return null;
    const rows = [...section.querySelectorAll<HTMLElement>(ROW)];
    const i = rows.indexOf(row);
    return { group: g, path: e.path, rows: [row, ...rows.slice(i + 1), ...rows.slice(0, i).toReversed()] };
  };
  useEffect(() => {
    const r = refocus.current;
    // Until the file (or the whole group) has left its group (its result is not in yet), the focus is still there.
    if (r === null || changes === null) return;
    if (r.path === null ? changes.groups[r.group].length > 0 : changes.groups[r.group].some((x) => x.path === r.path)) return;
    refocus.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    // Rows keep their elements (keyed by file or folder): the first of the remembered rows still in the group.
    const section = groupsRef.current?.querySelector(`[data-group="${r.group}"]`);
    const row = section ? r.rows.find((el) => section.contains(el)) : undefined;
    (row?.matches('[role="treeitem"]') ? row : (row?.querySelector<HTMLElement>('.ge-file-row__link') ?? headingRef.current))?.focus();
  }, [changes, groupsRef, headingRef, refocus]);

  const revert = (g: ChangeGroup, e: ChangeEntry) => setDiscard({ entries: [e], includeStaged: g === 'staged', from: placeOf(g, e) });
  const act = (run: () => Promise<unknown>): void =>
    void run().then(
      () => setFailure(null),
      (e: unknown) => {
        // The file is still in its group, and the focus on its button.
        refocus.current = null;
        const g = describeError(e);
        setFailure({ text: `${g.title}. ${g.message}`, retry: g.actions.some((a) => a.id === 'retry') ? () => act(run) : null });
        // Another tool's lock: the status bar and the commit form say so too (the lock file itself is no change to watch).
        if (g.code === 'LOCKED') void services.git.refresh().catch(() => {});
      },
    );

  /**
   * Conflicted files with no operation in progress: the user's edits that a pull or a stash could not put back cleanly.
   * They are sorted out in the page and marked resolved here (staged); the merge screen has no merge to show.
   */
  const overlap = git !== null && !git.operation;
  const conflicted = changes?.groups.conflicted ?? [];
  const groupAction = (g: ChangeGroup) => {
    if (g === 'conflicted' && !overlap) {
      navigate({ screen: 'merge' });
      return;
    }
    refocus.current = placeOf(g, null);
    act(
      g === 'unstaged'
        ? () => services.git.stageAll()
        : g === 'staged'
          ? () => services.git.unstageAll()
          : () => services.git.stage(conflicted.map((e) => e.path)),
    );
  };
  const doRowAction = (g: ChangeGroup, e: ChangeEntry) => {
    const run = g === 'staged' ? () => services.git.unstage([e.path]) : g === 'unstaged' || overlap ? () => services.git.stage([e.path]) : null;
    if (!run) return;
    refocus.current = placeOf(g, e);
    act(run);
  };

  const unstaged = changes?.groups.unstaged ?? [];
  const canDiscardSelected = (selected?.group === 'unstaged' || selected?.group === 'staged') && selectedEntry !== null;
  const total = totalChanges(changes);
  const copy = discard
    ? discardCopy(discard.entries, {
        includeStaged: discard.includeStaged,
        alsoStaged: discard.entries.length === 1 && !discard.includeStaged && isStaged(discard.entries[0]!.path),
      })
    : null;

  const stats = (e: ChangeEntry): ReactNode =>
    e.linkedRepository ? (
      <DiffStat size={linkedRepositoryNote(e.linkedRepository)} />
    ) : e.sizeBytes !== undefined && !e.added && !e.removed ? (
      <DiffStat size={sizeLabel(e.sizeBytes)} />
    ) : e.added || e.removed ? (
      <DiffStat {...(e.added ? { added: e.added } : {})} {...(e.removed ? { removed: e.removed } : {})} />
    ) : undefined;
  /** Revert and Stage / Unstage of a row: 24px in the list, 20px in the tree (Changes board). */
  const actions = (g: ChangeGroup, e: ChangeEntry, where: 'list' | 'tree'): ReactNode => {
    const a = rowAction(g, e, { overlap });
    if (!a) return undefined;
    const size = where === 'list' ? 24 : 20;
    const iconSize = where === 'list' ? 13 : 12;
    return (
      <>
        {g === 'unstaged' || g === 'staged' ? (
          <IconButton
            icon="undo"
            size={size}
            iconSize={iconSize}
            strokeWidth={2.2}
            label={`Revert ${e.displayPath}`}
            hint={g === 'staged' ? `Press to revert ${e.displayPath} to its last commit` : `Press to revert the changes to ${e.displayPath}`}
            onPress={() => revert(g, e)}
          />
        ) : null}
        <IconButton
          icon={a.icon}
          size={size}
          iconSize={iconSize}
          strokeWidth={2.2}
          appearance="outlined"
          label={a.label}
          hint={`Press to ${a.label.charAt(0).toLowerCase()}${a.label.slice(1)}`}
          onPress={() => doRowAction(g, e)}
        />
      </>
    );
  };

  const side = (
    <DiffSidePanel label="Changes" backTo={selectedEntry?.pagePath ?? selectedEntry?.path ?? null}>
      <div className="ge-chg-title">
        <div className="ge-chg-title__text">
          <h2 ref={headingRef} tabIndex={-1} className="ge-dsp__h2">
            Changes
          </h2>
          <div className="ge-chg-title__branch">
            <Icon name="git-branch" size={12} strokeWidth={2} />
            <span>{git ? shownBranch(git).name : ''}</span>
          </div>
        </div>
        <IconButton
          icon="refresh-cw"
          size={28}
          iconSize={15}
          label="Refresh status"
          hint="Press to refresh status"
          onPress={() => act(() => services.git.refresh())}
        />
        <MenuTrigger>
          <IconButton icon="more-horizontal" size={28} iconSize={15} label="More change actions" hint="Press to see more change actions and view options" />
          <Menu
            aria-label="More change actions"
            placement="bottom end"
            onAction={(key) => {
              if (key === 'discard-selected' && selectedEntry && selected) revert(selected.group, selectedEntry);
              else if (key === 'discard-all') setDiscard({ entries: unstaged, includeStaged: false, from: null });
              else if (key === 'stage-all') act(() => services.git.stageAll());
              else if (key === 'unstage-all') act(() => services.git.unstageAll());
              else if (key === 'compare') navigate({ screen: 'compare' });
              else if (key === 'view-list' || key === 'view-tree') setView({ changesFileView: key === 'view-tree' ? 'tree' : 'list' });
              else if (key === 'labels-title' || key === 'labels-filename') setView({ changesLabels: key === 'labels-filename' ? 'filename' : 'title' });
            }}
          >
            <MenuItem id="stage-all" icon="plus" isDisabled={!unstaged.some(commitsSomething) && !(overlap && conflicted.length > 0)}>
              Stage all
            </MenuItem>
            <MenuItem id="unstage-all" icon="minus" isDisabled={(changes?.groups.staged.length ?? 0) === 0}>
              Unstage all
            </MenuItem>
            <MenuSeparator />
            <MenuItem id="discard-selected" icon="undo" destructive isDisabled={!canDiscardSelected}>
              {canDiscardSelected ? `Revert ${selectedEntry.displayPath}…` : 'Revert this file…'}
            </MenuItem>
            <MenuItem id="discard-all" icon="trash" destructive isDisabled={unstaged.length === 0}>
              Discard all unstaged changes…
            </MenuItem>
            <MenuSeparator />
            <MenuItem id="compare" icon="git-compare">
              Compare commits
            </MenuItem>
            <MenuSeparator />
            <MenuSection title="Show as" aria-label="Show as" selectionMode="single" selectedKeys={[`view-${fileView}`]} disallowEmptySelection>
              <MenuItem id="view-list" icon="list">
                List
              </MenuItem>
              <MenuItem id="view-tree" icon="list-tree">
                Tree
              </MenuItem>
            </MenuSection>
            <MenuSeparator />
            <MenuSection title="Names" aria-label="Names" selectionMode="single" selectedKeys={[`labels-${labels}`]} disallowEmptySelection>
              <MenuItem id="labels-title" leading={<LabelGlyph>Aa</LabelGlyph>}>
                Page titles
              </MenuItem>
              <MenuItem id="labels-filename" leading={<LabelGlyph>.md</LabelGlyph>}>
                File names
              </MenuItem>
            </MenuSection>
          </Menu>
        </MenuTrigger>
      </div>
      <div ref={groupsRef} className="ge-dsp__scroll ge-chg-groups">
        {failure ? (
          <div className="ge-chg-failure" role="alert">
            <span>{failure.text}</span>
            {failure.retry ? (
              <Button variant="link" size={24} hint="Press to try again" onPress={failure.retry}>
                Retry
              </Button>
            ) : null}
            <Button variant="link" size={24} hint="Press to dismiss this message" onPress={() => setFailure(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}
        {changes && total === 0 ? (
          <p className="ge-dsp__empty" data-testid="changes-empty">
            No changes. Everything on {git?.branch ?? git?.operation?.branch ?? 'this branch'} is committed.
          </p>
        ) : null}
        {GROUP_ORDER.map((g) => {
          const list = orderByPage(changes?.groups[g] ?? []);
          if (list.length === 0) return null;
          const head = g === 'conflicted' && overlap ? OVERLAP_HEAD : GROUP_HEAD[g];
          return (
            <section key={g} aria-label={GROUP_TITLES[g]} data-group={g} className="ge-chg-group">
              <div className="ge-chg-group__head">
                <h3>
                  {GROUP_TITLES[g]} · {list.length}
                </h3>
                <Button variant="ghost" size={24} hint={head.hint} onPress={() => groupAction(g)}>
                  {head.action}
                </Button>
              </div>
              {fileView === 'tree' ? (
                <ChangesTree
                  group={g}
                  nodes={changesTree(list, tree, labels)}
                  labels={labels}
                  collapsed={collapsed}
                  onToggle={(key) => toggleFolder(`${g}:${key}`)}
                  selectedPath={selected?.group === g ? selected.path : null}
                  onSelect={(path) => select({ group: g, path })}
                  stats={stats}
                  aiChanged={(e) => marks.get(e.path)?.ai ?? null}
                  actions={(e) => actions(g, e, 'tree')}
                />
              ) : (
                list.map((e) => {
                  const isSel = selected?.group === g && selected.path === e.path;
                  const ai = marks.get(e.path)?.ai ?? null;
                  const name = listLabel(e, labels);
                  return (
                    <FileRow
                      key={e.path}
                      title={name.label}
                      labelMode={labels}
                      tooltip={name.tooltip}
                      path={name.path}
                      mark={{ kind: 'status', status: e.status }}
                      {...(ai !== null ? { aiChanged: ai } : {})}
                      selected={isSel}
                      trailing={stats(e)}
                      action={actions(g, e, 'list')}
                      onPress={() => select({ group: g, path: e.path })}
                    />
                  );
                })
              )}
              {g === 'conflicted' ? (
                <p className="ge-chg-group__note">
                  {overlap
                    ? 'These files have both versions in them. Keep what you want and delete the rest, then commit or mark them resolved.'
                    : 'Resolve these conflicts before you commit.'}
                </p>
              ) : null}
            </section>
          );
        })}
        <a href={formatLocation({ route: { screen: 'compare' } })} className="ge-chg-compare">
          <Icon name="git-compare" size={14} strokeWidth={1.9} />
          Compare commits
        </a>
      </div>
      <CommitForm changes={changes} />
      {discard ? (
        <ConfirmDialog
          isOpen
          onOpenChange={(open) => (open ? undefined : setDiscard(null))}
          destructive
          title={copy!.title}
          confirmLabel={copy!.confirm}
          onConfirm={() => {
            const paths = discard.entries.map((e) => e.path);
            const opts = discard.includeStaged ? { includeStaged: true } : undefined;
            refocus.current = discard.from;
            act(() => services.git.discard(paths, opts));
          }}
        >
          {copy!.body}
        </ConfirmDialog>
      ) : null}
    </DiffSidePanel>
  );

  return (
    <AppShell side={side}>
      <div data-testid="screen-changes" className="ge-chg-main">
        <PageDiffPanel
          key={selected ? `${selected.group}:${selected.path}` : ''}
          variant="changes"
          titlebar
          diff={diffValue}
          status={diff.status === 'error' ? 'error' : diffValue || !selected ? 'ready' : 'loading'}
          error={diff.status === 'error' ? diff.error : undefined}
          onRetry={() => diff.refresh()}
          placeholder={
            <p className="ge-dv-message">
              <strong>Nothing to review</strong>
              {changes && total === 0 ? 'There are no uncommitted changes.' : 'Select a file to see its changes.'}
            </p>
          }
        />
      </div>
    </AppShell>
  );
}

const GROUP_HEAD: Readonly<Record<ChangeGroup, { readonly action: string; readonly hint: `Press to ${string}` }>> = {
  unstaged: { action: 'Stage all', hint: 'Press to stage all files' },
  staged: { action: 'Unstage all', hint: 'Press to unstage all files' },
  conflicted: { action: 'Resolve', hint: 'Press to resolve the conflicts' },
};
/** The Conflicted group's action with no operation in progress (edits that overlapped a pull, sorted out in the page). */
const OVERLAP_HEAD = { action: 'Mark resolved', hint: 'Press to mark the files you sorted out as resolved' } as const;

/** A row of a group: a file row (list view) or a tree row (tree view). */
const ROW = '.ge-file-row, [role="treeitem"]';

/** Where the focus was in a group when a row's or the group head's button ran. */
interface RowPlace {
  readonly group: ChangeGroup;
  /** The row's file; `null` for the group's head button (the whole group leaves). */
  readonly path: string | null;
  /**
   * The rows to go on to, by identity (their elements), in order: the row itself (a folder page's row stays when only
   * its README leaves), the rows after it, then the rows before it, nearest first.
   */
  readonly rows: readonly HTMLElement[];
}

function isGroup(g: string | undefined): g is ChangeGroup {
  return g === 'unstaged' || g === 'staged' || g === 'conflicted';
}

/** `Aa` / `.md` before "Page titles" / "File names" (like the page tree's label toggle). */
function LabelGlyph({ children }: { readonly children: string }) {
  return (
    <span aria-hidden="true" className="ge-chg-glyph">
      {children}
    </span>
  );
}

/**
 * A group's changed files in their folders (Changes board "Show as: Tree"): page-tree rows (30 h, 4 + depth·16), the
 * folders open until their chevron closes them. A row with a change selects it; a plain folder toggles. Keys: the
 * WAI-ARIA tree's ({@link treeRowKeyDown}: arrows, Home/End, ArrowRight/Left open, close, child and parent), Enter/Space
 * select.
 */
function ChangesTree({
  group,
  nodes,
  labels,
  collapsed,
  onToggle,
  selectedPath,
  onSelect,
  stats,
  aiChanged,
  actions,
}: {
  readonly group: ChangeGroup;
  readonly nodes: readonly ChangesTreeNode[];
  readonly labels: TreeLabelMode;
  readonly collapsed: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string) => void;
  readonly stats: (e: ChangeEntry) => ReactNode;
  readonly aiChanged: (e: ChangeEntry) => string | null;
  readonly actions: (e: ChangeEntry) => ReactNode;
}) {
  const shut = new Set([...collapsed].filter((k) => k.startsWith(`${group}:`)).map((k) => k.slice(group.length + 1)));
  const rows = changesTreeRows(nodes, shut);
  const hasSelected = rows.some((r) => r.node.entry?.path === selectedPath);
  return (
    <div role="tree" aria-label={`${GROUP_TITLES[group]} files`} className="ge-chg-tree">
      {rows.map(({ node, depth, hasChildren, open }, i) => {
        const e = node.entry;
        const isSel = e !== null && e.path === selectedPath;
        const ai = e ? aiChanged(e) : null;
        const activate = () => (e ? onSelect(e.path) : hasChildren ? onToggle(node.key) : undefined);
        return (
          <TreeRow
            key={node.key}
            role="treeitem"
            aria-level={depth + 1}
            aria-selected={isSel}
            aria-current={isSel ? 'true' : undefined}
            {...(hasChildren ? { 'aria-expanded': open } : {})}
            tabIndex={isSel || (!hasSelected && i === 0) ? 0 : -1}
            depth={depth}
            kind={node.kind}
            label={node.label}
            labelMode={labels}
            tooltip={node.tooltip}
            hasChildren={hasChildren}
            expanded={open}
            onToggle={() => onToggle(node.key)}
            selected={isSel}
            {...(e ? { status: e.status } : {})}
            {...(ai !== null ? { aiChanged: ai } : {})}
            stats={e ? stats(e) : undefined}
            {...(e ? { action: actions(e) } : {})}
            className={e ? 'ge-chg-tree__row is-selectable' : 'ge-chg-tree__row'}
            onClick={activate}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                activate();
              } else treeRowKeyDown(ev, { hasChildren, open, toggle: () => onToggle(node.key) });
            }}
          />
        );
      })}
    </div>
  );
}
