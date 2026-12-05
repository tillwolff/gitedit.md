import type { ChangesView, GitGraphView, GraphBranchView, GraphCommitView } from '../../services/types';
import { firstParentChain, layoutGraph, type GraphLayout } from './layout';

/**
 * View model of the Git graph screen (FR-GIT-16): rows (the pending "uncommitted changes" row on top of HEAD, then the
 * commits), their lanes, the side panel's branch groups and the lane colours.
 */

/** The id of the pending row (`#/graph?sha=wip`). */
export const WIP = 'wip';

export type GraphRow = { readonly kind: 'wip'; readonly sha: string; readonly parents: readonly string[] } | ({ readonly kind: 'commit' } & GraphCommitView);

export interface GraphModel {
  readonly rows: readonly GraphRow[];
  readonly layout: GraphLayout;
  /** Uncommitted changes: the pending row's count (0 = no pending row). */
  readonly pending: number;
}

/** Number of the pending row's changes (the Changes summary; edits are on disk as they are made, D-36). */
export function pendingCount(changes: ChangesView | null): number {
  return changes ? changes.summary.changeCount : 0;
}

export function graphModel(view: GitGraphView, commits: readonly GraphCommitView[], changes: ChangesView | null): GraphModel {
  const pending = pendingCount(changes);
  const head = view.headSha;
  const showPending = pending > 0 && head !== null && commits.some((c) => c.sha === head);
  const rows: GraphRow[] = [
    ...(showPending ? [{ kind: 'wip' as const, sha: WIP, parents: [head] as const }] : []),
    ...commits.map((c) => ({ kind: 'commit' as const, ...c })),
  ];
  const tip = mainlineTip(view);
  const layout = layoutGraph(rows, { mainline: firstParentChain(commits, tip) });
  return { rows, layout, pending: showPending ? pending : 0 };
}

/** Tip of the default branch: the local branch, else a remote-tracking one of that name. */
export function mainlineTip(view: Pick<GitGraphView, 'branches' | 'defaultBranch'>): string | null {
  const local = view.branches.find((b) => b.kind === 'local' && b.name === view.defaultBranch);
  const remote = view.branches.find((b) => b.kind === 'remote' && b.name === view.defaultBranch);
  return (local ?? remote)?.tipSha ?? null;
}

/** `var(--ge-graph-1)` … `var(--ge-graph-5)`, cycling (lane 0 is the default branch, ink). */
export function laneColor(lane: number, tint = false): string {
  return `var(--ge-graph-${(lane % 5) + 1}${tint ? '-tint' : ''})`;
}

/** Up to two initials ("Jonas Brandt" → "JB"). */
export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase())
    .join('')
    .slice(0, 2);
}

export interface BranchGroup {
  readonly id: string;
  readonly title: string;
  readonly kind: GraphBranchView['kind'];
  readonly items: readonly GraphBranchView[];
}

/** Local, then one group per remote ("Remote · origin"), then tags; filtered by name (case-insensitive). */
export function branchGroups(branches: readonly GraphBranchView[], filter: string): BranchGroup[] {
  const q = filter.trim().toLowerCase();
  const match = (b: GraphBranchView) => !q || b.name.toLowerCase().includes(q) || b.ref.toLowerCase().includes(q);
  const groups: BranchGroup[] = [];
  const local = branches.filter((b) => b.kind === 'local' && match(b));
  if (local.length) groups.push({ id: 'local', title: 'Local', kind: 'local', items: local });
  const remotes = [...new Set(branches.filter((b) => b.kind === 'remote').map((b) => b.remote ?? ''))];
  for (const r of remotes) {
    const items = branches.filter((b) => b.kind === 'remote' && (b.remote ?? '') === r && match(b));
    if (items.length) groups.push({ id: `remote:${r}`, title: r ? `Remote · ${r}` : 'Remote', kind: 'remote', items });
  }
  const tags = branches.filter((b) => b.kind === 'tag' && match(b));
  if (tags.length) groups.push({ id: 'tags', title: 'Tags', kind: 'tag', items: tags });
  return groups;
}

/** Side panel meta: `↑2`, `↑1 ↓3`, `remote only`. */
export function branchMeta(b: GraphBranchView): string {
  if (b.kind === 'remote') return b.remoteOnly ? 'remote only' : '';
  const parts = [b.ahead ? `↑${b.ahead}` : '', b.behind ? `↓${b.behind}` : ''].filter(Boolean);
  return parts.join(' ');
}

/** Lane of the row a branch points at, for its dot colour (lane 0 when the tip is not loaded). */
export function laneOfSha(model: GraphModel, sha: string): number {
  const i = model.rows.findIndex((r) => r.sha === sha);
  return i >= 0 ? (model.layout.lanes[i] ?? 0) : 0;
}

/** "11 commits · 3 local · 4 remote" (`300+ commits` while older ones are not loaded). */
export function graphSummary(view: GitGraphView, loaded: number, more: boolean): string {
  const local = view.branches.filter((b) => b.kind === 'local').length;
  const remote = view.branches.filter((b) => b.kind === 'remote').length;
  const commits = `${loaded}${more ? '+' : ''} ${loaded === 1 && !more ? 'commit' : 'commits'}`;
  return [commits, `${local} local`, `${remote} remote`].join(' · ');
}

/**
 * Tooltip of a branch label (FR-GIT-16): `Local and origin/main`, `Remote only: origin/docs/x`, `Remote
 * upstream/main, same commit as local main` (another remote's branch of that name), `Remote origin/main; local main is
 * at another commit` (a local branch of that name behind or diverged), `Tag v2.13.0`.
 */
export function refLabel(r: GraphCommitView['refs'][number]): string {
  if (r.kind === 'tag') return `Tag ${r.name}`;
  if (r.kind === 'head') return `Detached HEAD at ${r.name}`;
  const prefixed = r.remote !== null && r.name.startsWith(`${r.remote}/`);
  const remoteName = r.remote ? (prefixed ? r.name : `${r.remote}/${r.name}`) : '';
  if (r.local && r.remote) return `Local and ${remoteName}${r.current ? ', checked out' : ''}`;
  if (r.remote && r.remoteOnly) return `Remote only: ${remoteName}`;
  const localName = r.remote && prefixed ? r.name.slice(r.remote.length + 1) : r.name;
  if (r.remote && r.sameAsLocal) return `Remote ${remoteName}, same commit as local ${localName}`;
  if (r.remote) return `Remote ${remoteName}; local ${localName} is at another commit`;
  return `Local branch ${r.name}${r.current ? ', checked out' : ''}`;
}
