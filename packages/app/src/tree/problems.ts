import type { Observable } from '@gitedit/platform';
import type { TreeNodeId } from '@gitedit/workspace';
import type { ChecksState, RepoPath } from '../services/types';
import type { TreeModel } from './model';

/**
 * Page-tree problem badges (FR-CHECK-20; PageTree board, `problems` prop): an overlay over the tree from the checks
 * state, like the AI-changes dots (FR-AI-27), never part of the `TreeSnapshot`.
 *
 * - A page with errors gets a red pill with the number of all its problems; warnings only, an amber dot; info only, a
 *   grey dot. Every open problem of the last run counts, whatever the Problems panel's filters show; outdated problems
 *   (their text was edited away) do not.
 * - A collapsed folder adds up everything inside it (its own page included); an expanded one shows only its own page.
 * - The badge is decorative: the row's `aria-description` says "3 problems", the badge's tooltip "3 problems, 1 error"
 *   ("In this folder: …" on a collapsed folder).
 */

export interface ProblemCounts {
  readonly count: number;
  readonly errors: number;
  readonly warnings: number;
}

const NONE: ReadonlyMap<RepoPath, ProblemCounts> = new Map();

/** Open problems per page. */
export function countProblems(problems: ChecksState['problems']): ReadonlyMap<RepoPath, ProblemCounts> {
  const out = new Map<RepoPath, { count: number; errors: number; warnings: number }>();
  for (const p of problems) {
    if (p.status !== 'open') continue;
    let c = out.get(p.page);
    if (!c) out.set(p.page, (c = { count: 0, errors: 0, warnings: 0 }));
    c.count++;
    if (p.severity === 'error') c.errors++;
    else if (p.severity === 'warning') c.warnings++;
  }
  return out.size ? out : NONE;
}

function sameCounts(a: ReadonlyMap<RepoPath, ProblemCounts>, b: ReadonlyMap<RepoPath, ProblemCounts>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, x] of a) {
    const y = b.get(k);
    if (!y || x.count !== y.count || x.errors !== y.errors || x.warnings !== y.warnings) return false;
  }
  return true;
}

/**
 * The counts per page as an observable that changes only when a count does: typing in a checked page re-anchors its
 * problems on every keystroke, which must not re-render the tree (NFR-03).
 */
export function problemCountsOf(state: Observable<ChecksState>): Observable<ReadonlyMap<RepoPath, ProblemCounts>> {
  let source: ChecksState['problems'] | null = null;
  let value: ReadonlyMap<RepoPath, ProblemCounts> = NONE;
  const get = () => {
    const problems = state.get().problems;
    if (problems !== source) {
      source = problems;
      const next = countProblems(problems);
      if (!sameCounts(next, value)) value = next;
    }
    return value;
  };
  return {
    get,
    subscribe(listener) {
      let last = get();
      return state.subscribe(() => {
        const next = get();
        if (next !== last) {
          last = next;
          listener(next);
        }
      });
    },
  };
}

const aggregates = new WeakMap<TreeModel, { readonly counts: ReadonlyMap<RepoPath, ProblemCounts>; readonly sums: Map<TreeNodeId, ProblemCounts> }>();

function add(a: ProblemCounts, b: ProblemCounts | undefined): ProblemCounts {
  return b ? { count: a.count + b.count, errors: a.errors + b.errors, warnings: a.warnings + b.warnings } : a;
}

/** A node's own problems plus everything below it in the tree (shown children only). */
function deep(model: TreeModel, id: TreeNodeId, counts: ReadonlyMap<RepoPath, ProblemCounts>, sums: Map<TreeNodeId, ProblemCounts>): ProblemCounts {
  const cached = sums.get(id);
  if (cached) return cached;
  const n = model.node(id);
  let sum: ProblemCounts = { count: 0, errors: 0, warnings: 0 };
  sums.set(id, sum); // cycle guard
  if (n?.pagePath) sum = add(sum, counts.get(n.pagePath));
  if (n && !model.isHome(id)) for (const c of model.visibleChildren(n)) sum = add(sum, deep(model, c, counts, sums));
  sums.set(id, sum);
  return sum;
}

/**
 * What a row shows: its page's problems, and on a collapsed folder everything inside it. `null` when there are none.
 */
export function rowProblems(model: TreeModel, id: TreeNodeId, counts: ReadonlyMap<RepoPath, ProblemCounts>, collapsedFolder: boolean): ProblemCounts | null {
  if (counts.size === 0) return null;
  let c: ProblemCounts | undefined;
  if (collapsedFolder) {
    let entry = aggregates.get(model);
    if (!entry || entry.counts !== counts) aggregates.set(model, (entry = { counts, sums: new Map() }));
    c = deep(model, id, counts, entry.sums);
  } else {
    const path = model.node(id)?.pagePath;
    c = path ? counts.get(path) : undefined;
  }
  return c && c.count > 0 ? c : null;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The row's `aria-description` part: "3 problems". */
export function problemsDescription(c: ProblemCounts): string {
  return plural(c.count, 'problem', 'problems');
}

/** The badge's tooltip: "3 problems, 1 error", "2 problems, 2 warnings", "In this folder: 5 problems, 2 errors". */
export function problemsLabel(c: ProblemCounts, folder: boolean): string {
  const detail = c.errors ? `, ${plural(c.errors, 'error', 'errors')}` : c.warnings ? `, ${plural(c.warnings, 'warning', 'warnings')}` : '';
  return `${folder ? 'In this folder: ' : ''}${problemsDescription(c)}${detail}`;
}
