import type { RevisionSpec, RevisionSummary } from '../../services/types';

/**
 * Revision parameters of the Compare route (`#/compare?base=…&compare=…&scope=…`, FR-DIFF-01/02/13). One string per
 * side, readable in the URL:
 *
 * | Param                     | RevisionSpec                                   | Used by                               |
 * | ---                       | ---                                            | ---                                   |
 * | `main`                    | branch `main` (its tip)                        | Branch menu "Compare with main"       |
 * | `branch:<name>`           | branch (when the name collides with a keyword) |                                       |
 * | `commit:<sha>`            | commit                                         | CommitPicker on a detached commit     |
 * | `commit:<sha>:<branch>`   | commit on a branch (card shows the branch)     | CommitPicker "Use this commit"        |
 * | `tag:<name>`              | tag                                            | CommitPicker tags                     |
 * | `working-tree` / `disk`   | working tree (what the editor shows, D-36)     | page menu, History                    |
 * | `staged` / `index`        | index                                          |                                       |
 * | `previous`                | previous commit touching `scope`               | page menu "Compare with previous version" |
 * | `parent:<sha>`            | parent of a commit                             | History "Compare with previous"       |
 *
 * Git refnames cannot contain `:` (git check-ref-format), so the prefixes never collide with branch names.
 */
export function parseRevisionParam(param: string): RevisionSpec {
  const p = param.trim();
  const colon = p.indexOf(':');
  if (colon > 0) {
    const kind = p.slice(0, colon);
    const rest = p.slice(colon + 1);
    switch (kind) {
      case 'branch':
        return { kind: 'branch', name: rest };
      case 'commit': {
        const k = rest.indexOf(':');
        return k < 0 ? { kind: 'commit', sha: rest } : { kind: 'commit', sha: rest.slice(0, k), branch: rest.slice(k + 1) };
      }
      case 'tag':
        return { kind: 'tag', name: rest };
      case 'parent':
        return { kind: 'parentOf', sha: rest };
    }
  }
  switch (p) {
    case 'working-tree':
    case 'worktree':
    case 'disk':
      return { kind: 'workingTree' };
    case 'staged':
    case 'index':
      return { kind: 'staged' };
  }
  return { kind: 'branch', name: p };
}

/** Inverse of {@link parseRevisionParam}. `previous` needs the route's `scope` (the page). */
export function formatRevisionParam(spec: RevisionSpec): string {
  switch (spec.kind) {
    case 'branch':
      return KEYWORDS.has(spec.name) || spec.name.includes(':') ? `branch:${spec.name}` : spec.name;
    case 'commit':
      return spec.branch ? `commit:${spec.sha}:${spec.branch}` : `commit:${spec.sha}`;
    case 'tag':
      return `tag:${spec.name}`;
    case 'workingTree':
      return 'working-tree';
    case 'staged':
      return 'staged';
    case 'previous':
      return 'previous';
    case 'parentOf':
      return `parent:${spec.sha}`;
  }
}

const KEYWORDS = new Set(['working-tree', 'worktree', 'disk', 'staged', 'index', 'previous']);

/**
 * The two sides of a Compare route. Defaults (FR-DIFF-02): without a scope, base = the default branch and compare =
 * the current branch ("Compare with main"); with a page scope, base = the previous version of the page and compare =
 * the working tree ("Compare with previous version").
 */
export function resolveSides(
  route: { readonly base?: string; readonly compare?: string; readonly scope?: string },
  git: { readonly defaultBranch: string; readonly branch: string | null; readonly headSha: string | null } | null,
): { readonly base: RevisionSpec; readonly compare: RevisionSpec } {
  const scope = route.scope;
  const base: RevisionSpec =
    route.base !== undefined && route.base !== 'previous'
      ? parseRevisionParam(route.base)
      : scope
        ? { kind: 'previous', path: scope }
        : { kind: 'branch', name: git?.defaultBranch ?? 'main' };
  const compare: RevisionSpec =
    route.compare !== undefined && route.compare !== 'previous'
      ? parseRevisionParam(route.compare)
      : scope
        ? { kind: 'workingTree' }
        : git?.branch
          ? { kind: 'branch', name: git.branch }
          : git?.headSha
            ? { kind: 'commit', sha: git.headSha }
            : { kind: 'branch', name: 'HEAD' };
  return { base, compare };
}

/** Stable key of a side (refetch when it changes). */
export function specKey(spec: RevisionSpec): string {
  return spec.kind === 'previous' ? `previous:${spec.path}` : formatRevisionParam(spec);
}

/** Swaps the sides (Swap button). A `previous` side is pinned to the commit it resolved to, so the swap is exact. */
export function swappedParams(base: RevisionSummary, compare: RevisionSummary): { readonly base: string; readonly compare: string } {
  const pin = (r: RevisionSummary): string =>
    r.spec.kind === 'previous' || r.spec.kind === 'parentOf'
      ? r.sha
        ? formatRevisionParam({ kind: 'commit', sha: r.sha })
        : 'previous'
      : formatRevisionParam(r.spec);
  return { base: pin(compare), compare: pin(base) };
}

/** The picker preselection of a side: branch name + commit sha (CommitPicker "opens preselected"). */
export function pickerSelection(summary: RevisionSummary | null): { readonly branch: string | null; readonly sha: string | null } {
  if (!summary) return { branch: null, sha: null };
  const spec = summary.spec;
  if (spec.kind === 'branch') return { branch: spec.name, sha: summary.sha };
  if (spec.kind === 'commit') return { branch: spec.branch ?? summary.branch, sha: spec.sha };
  if (spec.kind === 'tag') return { branch: spec.name, sha: summary.sha };
  if (spec.kind === 'workingTree') return { branch: WORKING_TREE, sha: null };
  if (spec.kind === 'staged') return { branch: STAGED, sha: null };
  return { branch: summary.branch, sha: summary.sha };
}

/** Pseudo branches the picker lists for FR-DIFF-01 (working tree, staged). */
export const WORKING_TREE = ':working-tree';
export const STAGED = ':staged';

/** `Base commit: main, commit 2e9c0aa, docs: move deploy guide into guides/. Press to choose another branch and commit` */
export function revisionCardLabel(side: 'base' | 'compare', r: RevisionSummary): string {
  const lead = side === 'base' ? 'Base commit' : 'Compare with';
  const parts = [r.branch ?? r.label];
  if (r.shortSha) parts.push(`commit ${r.shortSha}`);
  if (r.subject) parts.push(r.subject);
  return `${lead}: ${parts.join(', ')}. Press to choose another branch and commit`;
}
