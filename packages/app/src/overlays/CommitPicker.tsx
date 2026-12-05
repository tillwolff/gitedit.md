import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { Badge, Button, Chip, DialogBody, DialogFooter, DialogHeader, Icon, KeyHint, Modal, RadioDot, cx } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../services/context';
import { describeError } from '../services/errors';
import { shortDate } from '../services/format';
import type { CommitSummary, PickerBranch, RevisionSpec } from '../services/types';
import { navigate, useLocation } from '../router';
import { STAGED, WORKING_TREE, formatRevisionParam, resolveSides } from '../screens/compare/revisions';
import './CommitPicker.css';

/**
 * Choose branch and commit (design-specs/CommitPicker.md; FR-DIFF-01 "compare any two revisions via a picker with
 * search", NFR-04). A modal two-pane picker over Compare: branches left (Local / Remote / Tags, plus the working
 * copy pseudo revisions FR-DIFF-01 asks for), the selected branch's commits right (newest first, `HEAD` on the tip),
 * one search box for branch names, commit messages and sha prefixes. History is searched through
 * `git.searchRevisions` (not only the loaded rows); long branches load more with "Show older commits".
 *
 * Keyboard: typing goes to the search; ↑/↓ move in the active pane (a focused option takes the focus along);
 * ←/→ (outside the search field) or Tab switch panes; ↵ uses the picked commit; Esc cancels. "Use this commit" sets the side in the Compare route and the screen
 * re-diffs. The board only designs the base side (`Choose base commit`, footer `Base`); the compare side reads
 * `Choose commit to compare` / `Compare` (proposal, not designed).
 */
export function CommitPicker({ side, onClose }: { readonly side: 'base' | 'compare'; readonly onClose: () => void }) {
  const services = useServices();
  const git = useObservable(services.git.state);
  const { route } = useLocation();
  const compareRoute = route.screen === 'compare' ? route : null;
  const sides = resolveSides(compareRoute ?? {}, git);
  const initial = initialPick(side === 'base' ? sides.base : sides.compare);

  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), query.trim() ? 120 : 0);
    return () => clearTimeout(t);
  }, [query]);
  const data = useQuery(
    (signal) => (debounced.trim() ? services.git.searchRevisions(debounced, { signal }) : services.git.revisionBranches()),
    [debounced],
    (i) => i.scope === 'branches',
  );
  const [more, setMore] = useState<Readonly<Record<string, { readonly commits: readonly CommitSummary[]; readonly cursor: string | null }>>>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const [pick, setPick] = useState<{ readonly branch: string | null; readonly commit: string | null }>(initial);
  const [pane, setPane] = useState<'branches' | 'commits'>('commits');
  const listRef = useRef<HTMLDivElement>(null);

  const loaded: readonly PickerBranch[] = data.status === 'ready' ? data.value : [];
  const merged = loaded.map((b) =>
    more[b.name] && !debounced.trim() ? { ...b, commits: [...b.commits, ...more[b.name]!.commits], cursor: more[b.name]!.cursor } : b,
  );
  const branches = data.status === 'ready' ? withPseudo(merged) : merged;
  const v = pickerView(branches, pick, query);
  const isPseudo = v.current !== null && (v.current.name === WORKING_TREE || v.current.name === STAGED);
  const canUse = v.current !== null && (isPseudo || v.pickedSha !== '');

  const use = () => {
    if (!canUse || !v.current) return;
    const param = isPseudo
      ? formatRevisionParam(v.current.name === WORKING_TREE ? { kind: 'workingTree' } : { kind: 'staged' })
      : paramFor(v.current, v.pickedSha);
    const other = formatRevisionParam(side === 'base' ? sides.compare : sides.base);
    const scope = compareRoute?.scope;
    navigate({
      screen: 'compare',
      base: side === 'base' ? param : other,
      compare: side === 'base' ? other : param,
      ...(scope ? { scope } : {}),
      ...(compareRoute?.path ? { path: compareRoute.path } : {}),
    });
  };

  const loadMore = () => {
    const b = v.current;
    if (!b || !b.cursor || loadingMore) return;
    setLoadingMore(true);
    services.git
      .listCommits(b.name, { cursor: b.cursor, limit: 50 })
      .then((page) => setMore((m) => ({ ...m, [b.name]: { commits: [...(m[b.name]?.commits ?? []), ...page.commits], cursor: page.cursor } })))
      .catch(() => {})
      .finally(() => setLoadingMore(false));
  };

  // Keep the active options visible (cheap: `nearest` only scrolls when needed).
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-pane="${pane}"] [aria-selected="true"]`)?.scrollIntoView?.({ block: 'nearest' });
  });
  const focusPick = (p: 'branches' | 'commits') => listRef.current?.querySelector<HTMLElement>(`[data-pane="${p}"] [aria-selected="true"]`)?.focus();

  const move = (delta: 1 | -1) => {
    if (pane === 'branches') {
      const names = v.groups.flatMap((g) => g.branches.map((b) => b.name));
      const k = v.current ? names.indexOf(v.current.name) : -1;
      const next = names[Math.max(0, Math.min(names.length - 1, k + delta))];
      if (next) setPick({ branch: next, commit: branches.find((b) => b.name === next)?.commits[0]?.sha ?? null });
    } else {
      const k = v.commits.findIndex((c) => c.sha === v.pickedSha);
      const next = v.commits[Math.max(0, Math.min(v.commits.length - 1, k + delta))];
      if (next) setPick({ branch: v.current?.name ?? null, commit: next.sha });
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const inField = (e.target as HTMLElement).tagName === 'INPUT';
    // While the focus is on an option, it follows the pick (↑/↓) and the pane (←/→), so a screen reader reads the
    // picked option and ↵ uses it (NFR-11). The search field keeps its focus: its arrows move the pick only.
    const onOption = (e.target as HTMLElement).getAttribute('role') === 'option';
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      if (!onOption) move(delta);
      else {
        flushSync(() => move(delta));
        focusPick(pane);
      }
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !inField) {
      e.preventDefault();
      const next = e.key === 'ArrowLeft' ? 'branches' : 'commits';
      setPane(next);
      if (onOption) focusPick(next);
    } else if (e.key === 'Enter' && (!(e.target as HTMLElement).closest('button') || (e.target as HTMLElement).closest('[role="option"]'))) {
      // An option's own click would re-pick it; ↵ on the (focused, picked) option uses it instead.
      e.preventDefault();
      use();
    }
  };

  const title = side === 'base' ? 'Choose base commit' : 'Choose commit to compare';
  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : onClose())} width={820} top={104}>
      <div className="ge-cp" role="presentation" onKeyDown={onKeyDown} data-testid="overlay-commit-picker">
        <DialogHeader title={title} onClose={onClose} />
        <div className="ge-cp__search">
          <label className="ge-cp__field">
            <Icon name="search" size={16} strokeWidth={1.9} />
            <span className="ge-visually-hidden">Search branches, commit messages or hashes</span>
            <input
              autoFocus
              type="search"
              placeholder="Search branches, commit messages or hashes"
              value={query}
              onFocus={() => setPane('commits')}
              onChange={(e) => {
                setQuery(e.target.value);
                setPick((p) => ({ branch: p.branch, commit: null }));
              }}
            />
          </label>
        </div>
        <DialogBody variant="flush">
          <div className="ge-cp__body" ref={listRef}>
            <div
              role="listbox"
              aria-label="Branches"
              className={cx('ge-cp__branches', pane === 'branches' && 'is-active-pane')}
              data-pane="branches"
              onFocus={() => setPane('branches')}
            >
              {data.status === 'error' ? (
                <p className="ge-cp__empty" role="alert">
                  {describeError(data.error).title}.
                </p>
              ) : null}
              {v.groups.map((g) => (
                <div key={g.title} role="group" aria-label={g.title}>
                  <div className="ge-cp__group" aria-hidden="true">
                    {g.title}
                  </div>
                  {g.branches.map((b) => {
                    const sel = v.current?.name === b.name;
                    return (
                      <button
                        key={b.name}
                        type="button"
                        role="option"
                        aria-selected={sel}
                        tabIndex={sel ? 0 : -1}
                        className={cx('ge-cp__branch', sel && 'is-selected')}
                        onClick={() => {
                          setPane('branches');
                          setPick({ branch: b.name, commit: b.commits[0]?.sha ?? null });
                        }}
                        onDoubleClick={use}
                      >
                        <Icon
                          name={b.group === 'Tags' ? 'hash' : b.name === WORKING_TREE || b.name === STAGED ? 'file' : 'git-branch'}
                          size={14}
                          strokeWidth={2}
                        />
                        <span className="ge-cp__branch-name">{pseudoLabel(b.name) ?? b.name}</span>
                        {b.isCurrent ? <Chip variant="small">Current</Chip> : null}
                      </button>
                    );
                  })}
                </div>
              ))}
              {v.noBranches && data.status !== 'loading' ? <p className="ge-cp__empty">No branch matches.</p> : null}
            </div>
            <div
              role="listbox"
              aria-label={v.commitsLabel}
              className={cx('ge-cp__commits', pane === 'commits' && 'is-active-pane')}
              data-pane="commits"
              onFocus={() => setPane('commits')}
            >
              <div className="ge-cp__commits-head" aria-hidden="true">
                <span>
                  {isPseudo ? (
                    'Uncommitted'
                  ) : (
                    <>
                      Commits on <span className="ge-cp__mono-ink">{v.branchName}</span>
                    </>
                  )}
                </span>
                {isPseudo ? null : <span className="ge-cp__newest">Newest first</span>}
              </div>
              {isPseudo ? (
                <button type="button" role="option" aria-selected className="ge-cp__commit is-selected" onDoubleClick={use}>
                  <RadioDot selected />
                  <span className="ge-cp__commit-text">
                    <span className="ge-cp__commit-line">
                      <span className="ge-cp__subject">{v.current?.name === WORKING_TREE ? 'Working tree' : 'Staged changes'}</span>
                    </span>
                    <span className="ge-cp__meta">
                      {v.current?.name === WORKING_TREE ? 'Your files as they are now, including uncommitted changes' : 'What the next commit would contain'}
                    </span>
                  </span>
                </button>
              ) : (
                v.commits.map((c, i) => {
                  const sel = c.sha === v.pickedSha;
                  return (
                    <button
                      key={c.sha}
                      type="button"
                      role="option"
                      aria-selected={sel}
                      tabIndex={sel ? 0 : -1}
                      className={cx('ge-cp__commit', sel && 'is-selected')}
                      onClick={() => {
                        setPane('commits');
                        setPick({ branch: v.current?.name ?? null, commit: c.sha });
                      }}
                      onDoubleClick={use}
                    >
                      <RadioDot selected={sel} />
                      <span className="ge-cp__commit-text">
                        <span className="ge-cp__commit-line">
                          <span className="ge-cp__subject">{c.subject}</span>
                          {i === 0 && v.current && c.sha === v.current.tipSha ? <Badge variant="head">HEAD</Badge> : null}
                        </span>
                        <span className="ge-cp__meta">
                          {c.authorName} · {shortDate(c.date, services.app.info.now())}
                        </span>
                      </span>
                      <span className="ge-cp__sha">{c.shortSha || c.sha.slice(0, 7)}</span>
                    </button>
                  );
                })
              )}
              {v.noCommits && !isPseudo ? <p className="ge-cp__empty">No commit on this branch matches.</p> : null}
              {!isPseudo && v.current?.cursor && !query.trim() ? (
                <div className="ge-cp__more">
                  <Button variant="ghost" size={28} hint="Press to load older commits" onPress={loadMore} isDisabled={loadingMore}>
                    {loadingMore ? 'Loading…' : 'Show older commits'}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        </DialogBody>
        <DialogFooter
          start={
            <span className="ge-cp__summary" data-testid="commit-picker-summary">
              <span>{side === 'base' ? 'Base' : 'Compare'}</span>
              <span className="ge-cp__summary-branch">{isPseudo ? pseudoLabel(v.current!.name) : v.branchName}</span>
              {!isPseudo && v.pickedSha ? <span className="ge-cp__summary-sha">{v.pickedSha.slice(0, 7)}</span> : null}
            </span>
          }
        >
          <KeyHint keys="↵">Use</KeyHint>
          <Button size={36} onPress={onClose}>
            Cancel
          </Button>
          <Button size={36} variant="primary" isDisabled={!canUse} onPress={use}>
            Use this commit
          </Button>
        </DialogFooter>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------------- model (pure)

export interface PickerGroupView {
  readonly title: string;
  readonly branches: readonly PickerBranch[];
}

export interface PickerView {
  readonly groups: readonly PickerGroupView[];
  readonly noBranches: boolean;
  readonly current: PickerBranch | null;
  readonly commits: readonly CommitSummary[];
  /** `''` when there is nothing to pick. */
  readonly pickedSha: string;
  readonly noCommits: boolean;
  /** `—` without a branch. */
  readonly branchName: string;
  /** `Commits on main` / `Commits`. */
  readonly commitsLabel: string;
}

const GROUP_TITLE: Readonly<Record<PickerBranch['group'] | 'Working copy', string>> = {
  'Working copy': 'Working copy',
  Local: 'Local branches',
  Remote: 'Remote branches',
  Tags: 'Tags',
};

/**
 * The board's filtering logic (CommitPicker.md §4, "implement exactly"): commits match by sha prefix or message;
 * branches by name or by any matching commit; the current branch is the picked one if visible, else the first; a
 * branch whose name matches shows all its commits, otherwise only matching ones; the picked commit is kept if listed,
 * else the first.
 */
export function pickerView(
  branches: readonly PickerBranch[],
  state: { readonly branch: string | null; readonly commit: string | null },
  query: string,
): PickerView {
  const q = query.trim().toLowerCase();
  const commitHit = (c: CommitSummary) =>
    !q || c.sha.toLowerCase().startsWith(q) || c.shortSha.toLowerCase().startsWith(q) || c.subject.toLowerCase().includes(q);
  const nameHit = (b: PickerBranch) => (pseudoLabel(b.name) ?? b.name).toLowerCase().includes(q);
  const branchHit = (b: PickerBranch) => !q || nameHit(b) || b.commits.some(commitHit);
  const visible = branches.filter(branchHit);
  const current = visible.find((b) => b.name === state.branch) ?? visible[0] ?? null;
  const order: readonly (PickerBranch['group'] | 'Working copy')[] = ['Local', 'Remote', 'Tags', 'Working copy'];
  const groups = order.map((g) => ({ title: GROUP_TITLE[g], branches: visible.filter((b) => groupOf(b) === g) })).filter((g) => g.branches.length > 0);
  const commits = !current ? [] : !q || nameHit(current) ? current.commits : current.commits.filter(commitHit);
  const pickedSha = state.commit && commits.some((c) => c.sha === state.commit) ? state.commit : (commits[0]?.sha ?? '');
  return {
    groups,
    noBranches: groups.length === 0,
    current,
    commits,
    pickedSha,
    noCommits: current !== null && commits.length === 0,
    branchName: current ? (pseudoLabel(current.name) ?? current.name) : '—',
    commitsLabel: current ? `Commits on ${pseudoLabel(current.name) ?? current.name}` : 'Commits',
  };
}

function groupOf(b: PickerBranch): PickerBranch['group'] | 'Working copy' {
  return b.name === WORKING_TREE || b.name === STAGED ? 'Working copy' : b.group;
}

function pseudoLabel(name: string): string | null {
  return name === WORKING_TREE ? 'Working tree' : name === STAGED ? 'Staged changes' : null;
}

/** Adds the working-copy pseudo revisions (FR-DIFF-01: working tree, staged) as picker rows. */
function withPseudo(branches: readonly PickerBranch[]): readonly PickerBranch[] {
  const pseudo = (name: string): PickerBranch => ({ name, group: 'Local', isCurrent: false, commits: [], tipSha: '', cursor: null });
  return [...branches, pseudo(WORKING_TREE), pseudo(STAGED)];
}

/** The route parameter for a picked commit: the branch name when it is the tip, else `commit:<sha>:<branch>`. */
export function paramFor(branch: PickerBranch, sha: string): string {
  if (sha === branch.tipSha)
    return branch.group === 'Tags' ? formatRevisionParam({ kind: 'tag', name: branch.name }) : formatRevisionParam({ kind: 'branch', name: branch.name });
  return formatRevisionParam({ kind: 'commit', sha, branch: branch.name });
}

/** Picker preselection from a Compare side (CommitPicker.md §1 "opens preselected to the side's current value"). */
export function initialPick(spec: RevisionSpec): {
  readonly branch: string | null;
  readonly commit: string | null;
} {
  switch (spec.kind) {
    case 'branch':
      return { branch: spec.name, commit: null };
    case 'tag':
      return { branch: spec.name, commit: null };
    case 'commit':
      return { branch: spec.branch ?? null, commit: spec.sha };
    case 'workingTree':
      return { branch: WORKING_TREE, commit: null };
    case 'staged':
      return { branch: STAGED, commit: null };
    case 'parentOf':
      return { branch: null, commit: null };
    default:
      return { branch: null, commit: null };
  }
}
