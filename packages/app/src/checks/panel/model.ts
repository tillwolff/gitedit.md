import type { PressHint } from '@gitedit/ui';
import type { TreeSnapshot } from '@gitedit/workspace';
import { agoLabel } from '../../services/format';
import type { CheckScope, ChecksState, ProblemCategory, ProblemSeverity, ProblemView } from '../../services/types';
import { nodeIdForPath } from '../../tree/model';

/**
 * The Problems panel's and the status-bar entry's view model (FR-CHECK-04, FR-CHECK-05, FR-CHECK-09; Problems and
 * ProblemsFooter boards): pure functions from the service's state and the panel's filters to what is shown. The order
 * of the filters is the board's: scope (All pages | This page) and category first, which gives the counts on the
 * severity toggles; then the severity toggles (none pressed = all). What is left is the list, and "Autofix {count}"
 * works on exactly that list.
 */

export const SEVERITIES = ['error', 'warning', 'info'] as const satisfies readonly ProblemSeverity[];

/** Pressed severity toggles; none pressed shows every severity. */
export type SeverityFilter = { readonly [S in ProblemSeverity]: boolean };
export const NO_SEVERITY_FILTER: SeverityFilter = Object.freeze({ error: false, warning: false, info: false });

export type CategoryFilter = ProblemCategory | 'all';

/** The category select, in the order of the rule catalogue. */
export const CATEGORY_OPTIONS: readonly { readonly id: CategoryFilter; readonly label: string }[] = [
  { id: 'all', label: 'All categories' },
  { id: 'links', label: 'Links' },
  { id: 'spelling', label: 'Spelling' },
  { id: 'grammar', label: 'Grammar' },
  { id: 'structure', label: 'Structure' },
  { id: 'accessibility', label: 'Accessibility' },
  { id: 'leftovers', label: 'Leftovers' },
  { id: 'safety', label: 'Safety' },
];

export interface PanelFilters {
  /** `This page`: the page on screen; `null` = all pages. */
  readonly page: string | null;
  readonly category: CategoryFilter;
  readonly severities: SeverityFilter;
}

/** The problems of one page, in document order (the list's group). */
export interface ProblemGroup {
  readonly page: string;
  readonly title: string;
  readonly problems: readonly ProblemView[];
}

export interface PanelView {
  /** Problems in scope and category, per severity: the counts on the severity toggles. */
  readonly counts: { readonly [S in ProblemSeverity]: number };
  /** Problems in scope (any category, any severity): tells "nothing on this page" from "filtered to nothing". */
  readonly inScope: number;
  /** The list after every filter, in the service's order (page, then position). */
  readonly visible: readonly ProblemView[];
  readonly groups: readonly ProblemGroup[];
  /** Ids of the visible problems that "Autofix" applies (see {@link hasSafeFix}), in list order. */
  readonly autofixIds: readonly string[];
}

/** True when no severity toggle is pressed (every severity shows). */
export function showsAllSeverities(f: SeverityFilter): boolean {
  return !f.error && !f.warning && !f.info;
}

/**
 * A problem "Autofix" can fix: it is not outdated and has a fix marked `autofix` (the checks mark at most one per
 * problem as safe: terminology, repeated words, trailing spaces, …; FR-CHECK-09).
 */
export function hasSafeFix(p: ProblemView): boolean {
  return p.status === 'open' && p.fixes.some((f) => f.autofix);
}

export function panelView(problems: readonly ProblemView[], filters: PanelFilters): PanelView {
  const counts = { error: 0, warning: 0, info: 0 };
  const allSeverities = showsAllSeverities(filters.severities);
  const visible: ProblemView[] = [];
  const groups: ProblemGroup[] = [];
  const autofixIds: string[] = [];
  let inScope = 0;
  let group = null as { page: string; title: string; problems: ProblemView[] } | null;
  for (const p of problems) {
    if (filters.page !== null && p.page !== filters.page) continue;
    inScope++;
    if (filters.category !== 'all' && p.category !== filters.category) continue;
    counts[p.severity]++;
    if (!allSeverities && !filters.severities[p.severity]) continue;
    visible.push(p);
    if (hasSafeFix(p)) autofixIds.push(p.id);
    if (group?.page !== p.page) {
      group = { page: p.page, title: p.pageTitle, problems: [] };
      groups.push(group);
    }
    group.problems.push(p);
  }
  return { counts, inScope, visible, groups, autofixIds };
}

/** One row of the list: a page (group header) or a problem. `key` is stable across updates. */
export type ProblemRow =
  | {
      readonly kind: 'page';
      readonly key: string;
      readonly group: ProblemGroup;
      readonly expanded: boolean;
      /** 1-based position among the page rows, and their number (`aria-posinset` / `aria-setsize`). */
      readonly pos: number;
      readonly size: number;
    }
  | {
      readonly kind: 'problem';
      readonly key: string;
      readonly problem: ProblemView;
      readonly group: ProblemGroup;
      readonly pos: number;
      readonly size: number;
    };

export const pageRowKey = (page: string) => `page:${page}`;
export const problemRowKey = (id: string) => `problem:${id}`;

/** The rows of the list: every page, followed by its problems unless the page is collapsed. */
export function rowsOf(groups: readonly ProblemGroup[], collapsed: ReadonlySet<string>): ProblemRow[] {
  const rows: ProblemRow[] = [];
  groups.forEach((group, i) => {
    const expanded = !collapsed.has(group.page);
    rows.push({ kind: 'page', key: pageRowKey(group.page), group, expanded, pos: i + 1, size: groups.length });
    if (!expanded) return;
    group.problems.forEach((problem, j) =>
      rows.push({ kind: 'problem', key: problemRowKey(problem.id), problem, group, pos: j + 1, size: group.problems.length }),
    );
  });
  return rows;
}

/** Page-level problems (a missing dictionary) have no position in the text. */
export function isPageLevel(p: Pick<ProblemView, 'from' | 'to' | 'quote'>): boolean {
  return p.from === 0 && p.to === 0 && p.quote.exact === '';
}

/** `Ln 18`; empty for page-level problems. */
export function lineLabel(p: ProblemView): string {
  return isPageLevel(p) ? '' : `Ln ${p.line}`;
}

/** The list shows messages without their closing full stop, as on the board (the card keeps it). */
export function listMessage(message: string): string {
  return message.endsWith('.') && !message.endsWith('..') ? message.slice(0, -1) : message;
}

/** A page path as the panel shows it: relative to the docs root (`guides/deploy.md`). */
export function displayPath(page: string, docsRoot: string): string {
  return docsRoot && page.startsWith(`${docsRoot}/`) ? page.slice(docsRoot.length + 1) : page;
}

export const SEVERITY_NAME: { readonly [S in ProblemSeverity]: string } = { error: 'Error', warning: 'Warning', info: 'Info' };
/** Accessible names of the severity toggles' icons ("Errors 2"). */
export const SEVERITY_PLURAL: { readonly [S in ProblemSeverity]: string } = { error: 'Errors', warning: 'Warnings', info: 'Info' };

/**
 * Hints of the severity toggles. Not pressed: the board's "Press to show only errors, or add errors to the shown
 * severities"; pressed: what releasing it does (hide that severity, or show every severity when it is the only one).
 */
export function severityHint(s: ProblemSeverity, filter: SeverityFilter): PressHint {
  const name = s === 'info' ? 'info' : `${s}s`;
  if (!filter[s]) return `Press to show only ${name}, or add ${name} to the shown severities`;
  return SEVERITIES.some((o) => o !== s && filter[o]) ? `Press to hide ${name}` : 'Press to show every severity again';
}

/** What a screen reader says for a problem row: severity, message, rule, line, and "outdated". */
export function problemAriaLabel(p: ProblemView): string {
  const line = isPageLevel(p) ? 'whole page' : `line ${p.line}`;
  return `${SEVERITY_NAME[p.severity]}: ${listMessage(p.message)}. ${p.rule}, ${line}${p.status === 'outdated' ? '. Outdated: the text changed since the check' : ''}`;
}

/** `5 problems` / `1 problem`. */
export function problemCount(n: number): string {
  return `${n} problem${n === 1 ? '' : 's'}`;
}

/**
 * The highest severity among the problems (error > warning > info), or `null` when there are none: the status-bar
 * count takes its icon and colour (FR-CHECK-04).
 */
export function highestSeverity(problems: readonly { readonly severity: ProblemSeverity }[]): ProblemSeverity | null {
  return SEVERITIES.find((s) => problems.some((p) => p.severity === s)) ?? null;
}

/** `20 pages` / `1 page`. */
export function pageCount(n: number): string {
  return `${n} page${n === 1 ? '' : 's'}`;
}

/** A page's title from the tree (front matter, H1, file name), else its file name ("This page" hint text). */
export function pageTitleOf(tree: TreeSnapshot | null, path: string): string {
  const id = tree ? nodeIdForPath(tree, path) : null;
  const title = id ? tree?.nodes.get(id)?.title : undefined;
  return title || (path.split('/').pop() ?? path).replace(/\.(md|markdown)$/i, '');
}

/** Number of pages with listed problems. */
export function pagesWithProblems(problems: readonly ProblemView[]): number {
  return new Set(problems.map((p) => p.page)).size;
}

// ----------------------------------------------------------------------------------------------- runs and scopes

/** What "Run checks" checks (the panel's split button; the footer menu offers `page` and `all`). */
export type RunScope = 'all' | 'page' | 'branch';

export const RUN_SCOPE_LABEL: { readonly [S in RunScope]: string } = { all: 'All pages', page: 'This page', branch: 'Pages changed on this branch' };
/** The split button's menu half shows the choice in short. */
export const RUN_SCOPE_SHORT: { readonly [S in RunScope]: string } = { all: 'All pages', page: 'This page', branch: 'Changed pages' };

/** The service scope of a run; `null` for "This page" when no page is on screen. */
export function checkScopeOf(scope: RunScope, page: string | null): CheckScope | null {
  if (scope === 'page') return page === null ? null : { kind: 'page', path: page };
  return { kind: scope };
}

/** The panel's main "Run checks" hint (board: "Press to check all pages again"). */
export function runHint(scope: RunScope, again: boolean): PressHint {
  const what = scope === 'all' ? 'all pages' : scope === 'page' ? 'this page' : 'the pages changed on this branch';
  return `Press to check ${what}${again ? ' again' : ''}`;
}

/**
 * "Run again" (stale list) checks `ChecksState.rerunScope` (footer board: "Press to check all pages again"): the last
 * run's scope, or the one other page that may be out of date (`pageTitle`, when known), or all pages.
 */
export function rerunHint(scope: CheckScope | null | undefined, pageTitle?: string | null): PressHint {
  if (!scope || scope.kind === 'all') return 'Press to check all pages again';
  if (scope.kind === 'branch') return 'Press to check the pages changed on this branch again';
  return pageTitle ? `Press to check “${pageTitle}” again` : 'Press to check the page again';
}

/** `Checking 120 / 486 pages…` (footer and panel while a run goes on). */
export function progressText(progress: ChecksState['progress']): { readonly count: string; readonly noun: string } {
  const done = progress?.done ?? 0;
  const total = progress?.total ?? 0;
  return { count: `${done} / ${total}`, noun: total === 1 ? 'page' : 'pages' };
}

/** The panel header's summary: "Checked 486 pages · 2 min ago", "Cleared · run checks to find problems again", … */
export function summaryText(state: ChecksState, now: Date): string {
  if (state.status === 'cleared') return 'Cleared · run checks to find problems again';
  const run = state.lastRun;
  if (run && run.finishedAt) return `Checked ${pageCount(run.pageCount)} · ${agoLabel(run.finishedAt, now)}`;
  if (state.status === 'none') return 'Not checked yet · run checks to find problems';
  return '';
}

/**
 * What the live region says when a run starts and ends (FR-CHECK-04): "Checking 20 pages…", then "Checks finished: 9
 * problems in 4 pages" or "Checks finished: no problems in 20 pages"; a run that stops without finishing says so.
 *
 * `lastRunBefore` is `lastRun` as it was when the run started. A cancelled or failed run puts the service back where
 * it started, `done` with that same `lastRun` included, so only a `lastRun` other than that one means the run
 * finished (the finish time alone cannot tell: the mock's clock stands still).
 */
export function runAnnouncement(prev: ChecksState, next: ChecksState, lastRunBefore: ChecksState['lastRun']): string | null {
  if (prev.status !== 'running' && next.status === 'running') return `Checking ${pageCount(next.progress?.total ?? next.lastRun?.pageCount ?? 0)}…`;
  if (prev.status !== 'running' || next.status === 'running') return null;
  const run = next.lastRun;
  const finished = next.status === 'done' && run !== null && run !== lastRunBefore && run.finishedAt !== null;
  if (!finished) return 'Checks stopped.';
  const n = next.problems.length;
  if (n === 0) return `Checks finished: no problems in ${pageCount(run.pageCount)}.`;
  return `Checks finished: ${problemCount(n)} in ${pageCount(pagesWithProblems(next.problems))}.`;
}

// ----------------------------------------------------------------------------------------------- Autofix

/** `Autofix 4 problems that have a safe fix` (the button's accessible name; board). */
export function autofixLabel(n: number): string {
  return `Autofix ${n} ${n === 1 ? 'problem that has' : 'problems that have'} a safe fix`;
}

export function autofixHint(n: number): PressHint {
  return n === 1 ? 'Press to fix the 1 problem in the list that has a safe fix' : `Press to fix the ${n} problems in the list that have a safe fix`;
}

/**
 * The result of "Autofix": `message` for the panel's live region, `skippedNote` for a toast (an alert, so it is not
 * repeated in the live region) when some fixes could not be applied.
 */
export function autofixResult(r: { readonly fixed: number; readonly skipped: number }): { readonly message: string; readonly skippedNote: string | null } {
  const message = r.fixed === 0 ? 'No problem was fixed.' : `Fixed ${problemCount(r.fixed)}.`;
  const skippedNote =
    r.skipped === 0
      ? null
      : `${r.skipped === 1 ? '1 problem was' : `${r.skipped} problems were`} not fixed because the text changed since the check. Run checks again.`;
  return { message, skippedNote };
}

// ----------------------------------------------------------------------------------------------- panel height

/** The panel's height limits (FR-CHECK-05): at least 160 px, at most 70 % of the window; 280 by default. */
export const PANEL_MIN_HEIGHT = 160;
export const PANEL_MAX_FRACTION = 0.7;
export const PANEL_DEFAULT_HEIGHT = 280;

/** The largest panel height for a window this tall (never below the minimum). */
export function maxPanelHeight(windowHeight: number): number {
  return Math.max(PANEL_MIN_HEIGHT, Math.floor(windowHeight * PANEL_MAX_FRACTION));
}

/** `px` within the limits (a stored height from a taller window shrinks with it); NaN gives the default. */
export function clampPanelHeight(px: number, windowHeight: number): number {
  const h = Number.isFinite(px) ? Math.round(px) : PANEL_DEFAULT_HEIGHT;
  return Math.min(maxPanelHeight(windowHeight), Math.max(PANEL_MIN_HEIGHT, h));
}
