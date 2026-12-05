import { GitEditError, throwIfAborted } from '@gitedit/platform';
import type { BranchInfo, CommitInfo, TagInfo } from '@gitedit/git';
import type { GitGraphView, GraphBranchView, GraphCommitView, GraphRefView } from '../types';
import type { GitCore } from './gitState';

/**
 * The git graph (FR-GIT-16; Git graph board): one page of `git log --date-order --branches --remotes --tags HEAD`
 * (children before parents, so the screen can lay out lanes in one pass) with each commit's branch and tag labels,
 * plus the branch list of the side panel. A local branch and its remote-tracking branch of the same name share one
 * label when they point at the same commit ("Local and origin/main"). The lanes are the screen's job
 * (`screens/graph/layout.ts`); a commit's changed files come from the compare service (parent against commit).
 */
export const GRAPH_PAGE = 300;

const isRemoteHead = (b: BranchInfo) => b.kind === 'remote' && b.name.endsWith('/HEAD');

export async function gitGraph(
  core: GitCore,
  o: { readonly cursor?: string | null; readonly limit?: number; readonly signal?: AbortSignal },
): Promise<GitGraphView> {
  const limit = Math.max(1, Math.min(o.limit ?? GRAPH_PAGE, 2000));
  const offset = o.cursor ? Number(o.cursor) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw new GitEditError('INVALID_ARGUMENT', 'Invalid history cursor.');
  const h = core.host();
  const id = core.repoId();
  const [log, branches, tags] = await Promise.all([
    h.gitLog(id, {
      allRefs: true,
      order: 'date',
      limit,
      ...(o.cursor ? { cursor: o.cursor } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    }),
    core.branches(),
    h.gitTags(id).catch((): TagInfo[] => []),
  ]);
  throwIfAborted(o.signal);
  const head = core.snapshot()?.head ?? null;
  const current = head?.branch ?? null;
  const headSha = head?.oid ?? null;
  const list = branches.filter((b) => !isRemoteHead(b));
  const remoteNames = new Set(list.flatMap((b) => (b.kind === 'remote' && b.remote ? [b.remote] : [])));
  const shortOf = (b: BranchInfo) => (b.kind === 'remote' && b.remote ? b.name.slice(b.remote.length + 1) : b.name);
  // With one remote its branches are shown without the remote's name, like the local ones.
  const remoteLabel = (b: BranchInfo) => (remoteNames.size > 1 ? b.name : shortOf(b));

  const refs = refsByCommit(list, tags, { current, headSha, remoteLabel, shortOf });
  const commits: GraphCommitView[] = log.items.map((c: CommitInfo) => ({
    sha: c.oid,
    shortSha: c.oid.slice(0, 7),
    parents: c.parents,
    subject: c.subject,
    body: c.body.trim(),
    authorName: c.author.name,
    date: c.author.date,
    refs: refs.get(c.oid) ?? [],
  }));

  const localNames = new Set(list.filter((b) => b.kind === 'local').map((b) => b.name));
  const byDate = (a: BranchInfo, b: BranchInfo) =>
    a.lastCommit.date < b.lastCommit.date ? 1 : a.lastCommit.date > b.lastCommit.date ? -1 : a.name.localeCompare(b.name);
  const locals = list
    .filter((b) => b.kind === 'local')
    .sort((a, b) =>
      a.name === current ? -1 : b.name === current ? 1 : a.name === core.defaultBranch() ? -1 : b.name === core.defaultBranch() ? 1 : byDate(a, b),
    );
  const remotes = list
    .filter((b) => b.kind === 'remote')
    .sort((a, b) => (a.remote !== b.remote ? (a.remote ?? '').localeCompare(b.remote ?? '') : byDate(a, b)));
  const branchViews: GraphBranchView[] = [
    ...locals.map((b): GraphBranchView => ({
      name: b.name,
      ref: b.name,
      kind: 'local',
      tipSha: b.oid,
      isCurrent: b.name === current,
      ...(b.upstream && !b.upstream.gone ? { ahead: b.upstream.ahead, behind: b.upstream.behind } : {}),
    })),
    ...remotes.map((b): GraphBranchView => ({
      name: shortOf(b),
      ref: b.name,
      kind: 'remote',
      ...(b.remote ? { remote: b.remote } : {}),
      tipSha: b.oid,
      isCurrent: false,
      ...(localNames.has(shortOf(b)) ? {} : { remoteOnly: true }),
    })),
    ...[...tags]
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name)))
      .map((t): GraphBranchView => ({ name: t.name, ref: t.name, kind: 'tag', tipSha: t.target, isCurrent: false })),
  ];

  return {
    commits,
    branches: branchViews,
    headSha,
    branch: current,
    defaultBranch: core.defaultBranch(),
    cursor: log.cursor,
  };
}

/**
 * Labels per commit: the checked-out branch first, then local branches (merged with a remote-tracking branch of the same
 * name at the same commit), remote-only labels, tags; a detached HEAD gets a label of its own.
 */
export function refsByCommit(
  branches: readonly BranchInfo[],
  tags: readonly TagInfo[],
  o: {
    readonly current: string | null;
    readonly headSha: string | null;
    readonly remoteLabel: (b: BranchInfo) => string;
    readonly shortOf: (b: BranchInfo) => string;
  },
): Map<string, GraphRefView[]> {
  const out = new Map<string, GraphRefView[]>();
  const add = (oid: string, r: GraphRefView) => {
    const l = out.get(oid);
    if (l) l.push(r);
    else out.set(oid, [r]);
  };
  const locals = branches.filter((b) => b.kind === 'local');
  const remotes = branches.filter((b) => b.kind === 'remote');
  const merged = new Set<BranchInfo>();
  for (const b of locals) {
    const twin = remotes.find((r) => !merged.has(r) && r.oid === b.oid && o.shortOf(r) === b.name && (!b.upstream || b.upstream.name === r.name));
    if (twin) merged.add(twin);
    add(b.oid, { name: b.name, kind: 'branch', local: true, remote: twin?.remote ?? null, current: b.name === o.current });
  }
  // A remote label of its own: "remote only" when no local branch has its name; else the local one is at this commit
  // too (another remote's branch of that name, or not its upstream) or at another commit.
  const localOid = new Map(locals.map((b) => [b.name, b.oid]));
  for (const r of remotes) {
    if (merged.has(r)) continue;
    const at = localOid.get(o.shortOf(r));
    const twin = at === undefined ? { remoteOnly: true } : at === r.oid ? { sameAsLocal: true } : {};
    add(r.oid, { name: o.remoteLabel(r), kind: 'branch', local: false, remote: r.remote ?? null, current: false, ...twin });
  }
  for (const t of tags) add(t.target, { name: t.name, kind: 'tag', local: false, remote: null, current: false });
  if (o.current === null && o.headSha) add(o.headSha, { name: o.headSha.slice(0, 7), kind: 'head', local: false, remote: null, current: true });
  const rank = (r: GraphRefView) => (r.current ? 0 : r.kind === 'head' ? 1 : r.kind === 'branch' && r.local ? 2 : r.kind === 'branch' ? 3 : 4);
  for (const l of out.values()) l.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return out;
}
