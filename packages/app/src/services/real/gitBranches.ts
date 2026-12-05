import { isGitEditError, throwIfAborted } from '@gitedit/platform';
import type { BranchInfo, CommitInfo } from '@gitedit/git';
import type { BranchListItem, BranchListView, CommitSummary, PickerBranch } from '../types';
import { firstName } from './gitHost';
import type { GitCore } from './gitState';

/**
 * Branch data (FR-GIT-04, FR-DIFF-01): the branch picker's Recent / Local / Remote sections and the commit picker's
 * branches, tags and commit pages, with history search (`git log --grep`, sha prefixes) that is not limited to the
 * rows already loaded (CommitPicker.md §5).
 *
 * "Recent" is the most-recently-used list of branches switched to in GitEdit (app data, per repository), filled up
 * with the most recently committed local branches; the host API has no reflog reader.
 */
const MRU_LIMIT = 10;
const PICKER_PAGE = 20;
const mruKey = (repoId: string) => `repo/${repoId}/recent-branches`;

export async function recordCheckout(core: GitCore, branch: string): Promise<void> {
  const r = core.ctx.repo.get();
  if (!r) return;
  try {
    const prev = ((await core.ctx.appData.get<string[]>(mruKey(r.repoId))) ?? []).filter((n) => typeof n === 'string' && n !== branch);
    await core.ctx.appData.set(mruKey(r.repoId), [branch, ...prev].slice(0, MRU_LIMIT));
  } catch (err) {
    core.ctx.onError(err);
  }
}

const isRemoteHead = (b: BranchInfo) => b.kind === 'remote' && b.name.endsWith('/HEAD');
const shortOf = (b: BranchInfo) => (b.kind === 'remote' && b.remote ? b.name.slice(b.remote.length + 1) : b.name);
const byActivity = (a: BranchListItem, b: BranchListItem) =>
  a.lastActivity < b.lastActivity ? 1 : a.lastActivity > b.lastActivity ? -1 : a.name.localeCompare(b.name);

export async function branchList(core: GitCore): Promise<BranchListView> {
  const list = await core.branches();
  const current = core.snapshot()?.head.branch ?? null;
  // The same-named upstream a local branch can take along when it is deleted: not a local upstream (`remote = .`), one
  // deleted on the remote, the default branch or a protected one.
  const remoteCopyOf = (b: BranchInfo): Pick<BranchListItem, 'remoteCopy'> => {
    const u = b.kind === 'local' ? b.upstream : undefined;
    if (!u || u.gone || !u.remote || u.remote === '.' || !u.name.startsWith(`${u.remote}/`)) return {};
    const short = u.name.slice(u.remote.length + 1);
    if (short !== b.name || short === core.defaultBranch() || core.isProtected(u.name)) return {};
    return { remoteCopy: { name: u.name, remote: u.remote } };
  };
  const item = (b: BranchInfo): BranchListItem => ({
    name: b.name,
    kind: b.kind,
    isCurrent: b.kind === 'local' && b.name === current,
    isProtected: core.isProtected(b.name),
    ...(b.kind === 'local' && b.upstream ? { ahead: b.upstream.ahead, behind: b.upstream.behind } : {}),
    ...(b.kind === 'remote' && b.remote ? { remote: b.remote } : {}),
    ...remoteCopyOf(b),
    lastActivity: b.lastCommit.date,
    ...(b.kind === 'remote' ? { lastAuthorShortName: firstName(b.lastCommit.authorName) } : {}),
    ...(b.worktreePath
      ? {
          worktree: {
            absPath: b.worktreePath,
            displayPath: core.ctx.displayPath(b.worktreePath),
            ...(b.worktreeMissing ? { missing: true } : {}),
            ...(b.worktreeMain ? { main: true } : {}),
          },
        }
      : {}),
  });
  const locals = list.filter((b) => b.kind === 'local');
  const localNames = new Set(locals.map((b) => b.name));
  const local = locals.map(item).sort((a, b) => (a.isCurrent !== b.isCurrent ? (a.isCurrent ? -1 : 1) : byActivity(a, b)));
  const remote = list
    .filter((b) => b.kind === 'remote' && !isRemoteHead(b) && !localNames.has(shortOf(b)))
    .map(item)
    .sort(byActivity);
  const r = core.ctx.repo.get();
  const mru = r ? ((await core.ctx.appData.get<string[]>(mruKey(r.repoId)).catch(() => undefined)) ?? []) : [];
  const recent: BranchListItem[] = [];
  for (const n of mru) {
    const it = local.find((l) => l.name === n && !l.isCurrent);
    if (it && !recent.includes(it)) recent.push(it);
    if (recent.length >= 3) break;
  }
  // Without a GitEdit history yet: the two most recently committed other branches.
  for (const it of local.filter((l) => !l.isCurrent).sort(byActivity)) {
    if (recent.length >= (mru.length ? 3 : 2)) break;
    if (!recent.includes(it)) recent.push(it);
  }
  return { current, defaultBranch: core.defaultBranch(), recent, local, remote };
}

const summary = (c: CommitInfo): CommitSummary => ({
  sha: c.oid,
  shortSha: c.oid.slice(0, 7),
  subject: c.subject,
  authorName: c.author.name,
  date: c.author.date,
});

interface PickerRef {
  readonly name: string;
  readonly ref: string;
  readonly group: PickerBranch['group'];
  readonly isCurrent: boolean;
  readonly tip: string;
}

async function pickerRefs(core: GitCore): Promise<PickerRef[]> {
  const [list, tags] = await Promise.all([
    core.branches(),
    core
      .host()
      .gitTags(core.repoId())
      .catch(() => []),
  ]);
  const current = core.snapshot()?.head.branch ?? null;
  const locals = list
    .filter((b) => b.kind === 'local')
    .sort((a, b) => (a.name === current ? -1 : b.name === current ? 1 : a.lastCommit.date < b.lastCommit.date ? 1 : -1));
  const remotes = list.filter((b) => b.kind === 'remote' && !isRemoteHead(b)).sort((a, b) => (a.lastCommit.date < b.lastCommit.date ? 1 : -1));
  return [
    ...locals.map((b) => ({ name: b.name, ref: `refs/heads/${b.name}`, group: 'Local' as const, isCurrent: b.name === current, tip: b.oid })),
    ...remotes.map((b) => ({ name: b.name, ref: `refs/remotes/${b.name}`, group: 'Remote' as const, isCurrent: false, tip: b.oid })),
    ...[...tags]
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .map((t) => ({ name: t.name, ref: `refs/tags/${t.name}`, group: 'Tags' as const, isCurrent: false, tip: t.target })),
  ];
}

async function page(core: GitCore, ref: string, o: { cursor?: string | null; limit?: number; grep?: string; signal?: AbortSignal }) {
  const p = await core.host().gitLog(core.repoId(), {
    rev: ref,
    limit: o.limit ?? PICKER_PAGE,
    ...(o.cursor ? { cursor: o.cursor } : {}),
    ...(o.grep ? { grep: o.grep } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
  });
  return { commits: p.items.map(summary), cursor: p.cursor };
}

export async function revisionBranches(core: GitCore): Promise<readonly PickerBranch[]> {
  const refs = await pickerRefs(core);
  return Promise.all(
    refs.map(async (r) => {
      const p = await page(core, r.ref, {}).catch(() => ({ commits: [] as CommitSummary[], cursor: null }));
      return { name: r.name, group: r.group, isCurrent: r.isCurrent, commits: p.commits, tipSha: r.tip, cursor: p.cursor };
    }),
  );
}

export async function listCommits(
  core: GitCore,
  branch: string,
  o: { readonly cursor?: string | null; readonly limit?: number },
): Promise<{ readonly commits: readonly CommitSummary[]; readonly cursor: string | null }> {
  const refs = await pickerRefs(core);
  const ref = refs.find((r) => r.name === branch)?.ref ?? branch;
  return page(core, ref, { ...(o.cursor !== undefined ? { cursor: o.cursor } : {}), ...(o.limit !== undefined ? { limit: o.limit } : {}) });
}

/**
 * CommitPicker search: a branch whose name matches keeps all its commits; otherwise it is listed with the commits whose
 * message matches (`log --grep`) or whose sha starts with the query (resolved once, then checked for reachability).
 */
export async function searchRevisions(core: GitCore, query: string, signal?: AbortSignal): Promise<readonly PickerBranch[]> {
  const q = query.trim();
  if (!q) return revisionBranches(core);
  const lower = q.toLowerCase();
  const h = core.host();
  const id = core.repoId();
  const refs = await pickerRefs(core);
  throwIfAborted(signal);
  let shaHit: CommitSummary | null = null;
  if (/^[0-9a-f]{4,64}$/i.test(q)) {
    try {
      const oid = await h.gitResolve(id, q);
      if (oid.toLowerCase().startsWith(lower)) {
        const c = (await h.gitLog(id, { rev: oid, limit: 1 })).items[0];
        if (c) shaHit = summary(c);
      }
    } catch (err) {
      if (!isGitEditError(err, 'INVALID_REF', 'NOT_FOUND', 'GIT_FAILED', 'INVALID_ARGUMENT')) throw err;
    }
  }
  const out = await Promise.all(
    refs.map(async (r): Promise<PickerBranch | null> => {
      if (r.name.toLowerCase().includes(lower)) {
        const p = await page(core, r.ref, signal ? { signal } : {});
        return { name: r.name, group: r.group, isCurrent: r.isCurrent, commits: p.commits, tipSha: r.tip, cursor: p.cursor };
      }
      const byMessage = (await page(core, r.ref, { grep: q, limit: 50, ...(signal ? { signal } : {}) }).catch(() => ({ commits: [] as CommitSummary[] })))
        .commits;
      const commits = [...byMessage];
      if (shaHit && !commits.some((c) => c.sha === shaHit!.sha)) {
        // Reachable from this ref: `rev-list --count ref..sha` is 0.
        const n = await h.gitCountCommits(id, r.ref, shaHit.sha).catch(() => -1);
        if (n === 0) commits.unshift(shaHit);
      }
      return commits.length ? { name: r.name, group: r.group, isCurrent: r.isCurrent, commits, tipSha: r.tip, cursor: null } : null;
    }),
  );
  throwIfAborted(signal);
  return out.filter((b): b is PickerBranch => b !== null);
}
