import type { BranchListItem, GitStateView, WorkInProgressView } from '../../services/types';
import { plural, shortDate } from '../../services/format';

/**
 * Pure helpers of the branch flows (FR-GIT-04, FR-GIT-05): display names, the configured prefix, name suggestions,
 * quick local name checks (the authoritative check is `git.branchNameProblem`), relative "when" labels and the
 * local-changes legend of BranchPicker.md §6.
 */

/** `origin/feature/search-v2` → `feature/search-v2` (opening a remote branch makes a local copy with this name). */
export function localNameOf(item: Pick<BranchListItem, 'name' | 'kind'>): string {
  return item.kind === 'remote' ? item.name.replace(/^[^/]+\//, '') : item.name;
}

/**
 * The branch the user is on, as every view names it (status bar, Branch menu, Changes, Merge branches): the current
 * one; while a pull or rebase is stopped (HEAD is detached until it ends) the branch being rebased, which the user is
 * still on; else the short sha (`detached`).
 */
export function shownBranch(git: Pick<GitStateView, 'branch' | 'headShortSha' | 'operation'>): { readonly name: string; readonly detached: boolean } {
  const branch = git.branch ?? git.operation?.branch ?? null;
  return branch ? { name: branch, detached: false } : { name: git.headShortSha ?? 'HEAD', detached: true };
}

/**
 * Whether Push and Pull cannot run, wherever they are offered (Branch menu, Git graph header; FR-GIT-03, FR-GIT-14):
 * neither while one of them runs (`busy`), HEAD is detached, or a merge, rebase or other operation is in progress, as
 * the status bar's Sync waits for it. A pull stopped at conflicts is one: as a rebase it detaches HEAD, as a merge
 * (`pull.rebase=false`, the `merge` pull strategy) it stays on the branch, and either way the branch has commits the
 * remote does not and lacks the remote's, so a push is rejected until the pull is finished. Pull neither without an
 * upstream; Push neither when the upstream has every commit.
 */
export function pushPullDisabled(
  git: Pick<GitStateView, 'branch' | 'upstream' | 'operation'>,
  busy: boolean,
): { readonly push: boolean; readonly pull: boolean } {
  const upstream = git.upstream && !git.upstream.gone ? git.upstream : null;
  const waits = git.branch === null || git.operation !== null || busy;
  return { push: waits || (!!upstream && upstream.ahead === 0), pull: waits || !upstream };
}

/** Display name of a branch name that may be remote-qualified (`origin/x` → `x`), used for button labels. */
export function withoutRemote(name: string): string {
  return name.replace(/^origin\//, '');
}

/** Lower-case, ASCII, dash-separated slug of a page title (`Deploy to production` → `deploy-to-production`). */
export function slugify(text: string, maxLength = 48): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, maxLength).replace(/-+$/, '');
}

/** Normalizes the configured prefix (`docs` → `docs/`; empty stays empty). */
export function normalizePrefix(prefix: string | null | undefined): string {
  const p = (prefix ?? '').trim();
  if (!p) return '';
  return p.endsWith('/') ? p : `${p}/`;
}

/**
 * Name suggestion for "Start a change" (FR-GIT-05): the configured prefix plus the page slug, or plus `my-change`
 * without a page. Avoids names in `taken` by appending `-2`, `-3`, ….
 */
export function suggestBranchName(prefix: string, title: string | null | undefined, taken: Iterable<string> = []): string {
  const p = normalizePrefix(prefix);
  const base = `${p}${slugify(title ?? '') || 'my-change'}`;
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; i < 100; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * Quick checks before asking git (instant feedback while typing): empty, prefix only, already exists locally.
 * Returns a sentence for the field error or `null`.
 */
export function localNameProblem(name: string, o: { readonly prefix?: string; readonly existing?: Iterable<string> } = {}): string | null {
  const n = name.trim();
  if (!n) return 'Enter a name for the branch.';
  const p = normalizePrefix(o.prefix);
  if (p && n === p) return `Add a name after ${p}`;
  for (const e of o.existing ?? []) if (e === n) return `A branch named ${n} already exists.`;
  return null;
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * BranchPicker "when" column (BranchPicker.md §5): local `now` / `{n} hours ago` / `{n} days ago` / `Sep 18`;
 * remote `{first name} · Sep 26`.
 */
export function whenLabel(item: Pick<BranchListItem, 'kind' | 'lastActivity' | 'lastAuthorShortName'>, now: Date): string {
  if (item.kind === 'remote') {
    const date = shortDate(item.lastActivity, now);
    return item.lastAuthorShortName ? `${item.lastAuthorShortName} · ${date}` : date;
  }
  const ms = now.getTime() - new Date(item.lastActivity).getTime();
  if (ms < 60 * 60 * 1000) return 'now';
  if (ms < DAY) {
    const h = Math.round(ms / (60 * 60 * 1000));
    return `${h} hour${h === 1 ? '' : 's'} ago`;
  }
  const days = Math.round(ms / DAY);
  if (days < 7) return days === 1 ? 'yesterday' : `${days} days ago`;
  return shortDate(item.lastActivity, now);
}

/** `↑2 ↓0`; empty without an upstream (remote rows). */
export function branchSyncLabel(item: Pick<BranchListItem, 'ahead' | 'behind'>): string {
  return item.ahead === undefined ? '' : `↑${item.ahead} ↓${item.behind ?? 0}`;
}

/**
 * `You have 4 uncommitted changes`; `null` when there are none. Edits are on disk as they are made (D-36), so the
 * uncommitted changes are all the work there is to carry or stash.
 */
export function wipLegend(wip: WorkInProgressView | null | undefined): string | null {
  return wip && wip.uncommittedChanges > 0 ? `You have ${plural(wip.uncommittedChanges, 'uncommitted change')}` : null;
}

/** There are uncommitted changes to carry to the other branch or stash (FR-GIT-04). */
export function hasWork(wip: WorkInProgressView | null | undefined): boolean {
  return !!wip && wip.uncommittedChanges > 0;
}
