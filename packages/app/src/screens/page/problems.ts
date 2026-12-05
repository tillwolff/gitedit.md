import type { EditorProblem, EditorProblemAction, EditorProblemFix } from '@gitedit/editor';
import { dictionaryFor } from '@gitedit/spell/catalogue';
import type { AppServices, ChecksService, ChecksState, ProblemAction, ProblemView, RepoPath } from '../../services/types';

/**
 * The page's checks problems as the editor shows them (FR-CHECK-06..08, D-33): {@link ProblemView}s of
 * `checks.forPage(path)` mapped to the editor's own {@link EditorProblem} (the editor does not depend on
 * `@gitedit/checks`), with the card's button labels, and the card's secondary actions routed to the
 * {@link ChecksService}. DOM-free.
 */

/** Spelling suggestions shown on the card before "More suggestions…" (CONTRACTS 5.2: up to 3). */
export const QUICK_SUGGESTIONS = 3;

/** The card action that asks for the full (n-gram) spelling suggestions; not a {@link ProblemAction} of the model. */
export const MORE_SUGGESTIONS = 'more-suggestions';

/** An action id of the card: a {@link ProblemAction} of the problem model, or {@link MORE_SUGGESTIONS}. */
export type CardAction = ProblemAction | typeof MORE_SUGGESTIONS;

const SPELLING = 'spelling/misspelled';

/** Problems that can be underlined: open (not edited away) and with a range (page-level problems stay in the panel). */
export function isShownInEditor(p: ProblemView): boolean {
  return p.status === 'open' && p.to > p.from;
}

/** Whether the card offers "More suggestions…": a misspelled word written as one piece of text, not expanded yet. */
export function canSuggestMore(p: ProblemView): boolean {
  const word = p.data?.word;
  return p.rule === SPELLING && word !== undefined && word !== '' && p.quote.exact === word;
}

/**
 * Open problems on the page that "Change all N on this page" fixes together with `p` (ChecksService
 * `applyAllOnPage`: same rule and message, with a safe fix), `p` included.
 */
export function changeAllCount(p: ProblemView, page: readonly ProblemView[]): number {
  let n = 0;
  for (const q of page) if (q.status === 'open' && q.rule === p.rule && q.message === p.message && q.fixes.some((f) => f.autofix)) n++;
  return n;
}

/** The language name of a `spelling/dictionary-missing` or misspelling problem ("German (Germany)"), else the tag. */
function languageName(p: ProblemView): string {
  const tag = p.data?.lang ?? '';
  return dictionaryFor(tag)?.name ?? tag;
}

function actionButton(p: ProblemView, action: CardAction, page: readonly ProblemView[]): EditorProblemAction | null {
  const word = p.data?.word ?? '';
  switch (action) {
    case 'ignore-once':
      return { id: action, label: 'Ignore once', hint: 'Press to ignore this problem' };
    case 'ignore-rule-page':
      return { id: action, label: 'Ignore rule on this page', hint: 'Press to turn this rule off for this page' };
    case 'disable-rule':
      return { id: action, label: 'Turn rule off for the repository', hint: 'Press to turn this rule off for every page of the repository' };
    case 'add-word-project':
      return word
        ? { id: action, label: 'Add to project dictionary', hint: `Press to add “${word}” to the project dictionary, shared in the repository` }
        : null;
    case 'add-word-personal':
      return word ? { id: action, label: 'Add to my dictionary', hint: `Press to add “${word}” to your dictionary on this computer` } : null;
    case 'apply-all-on-page': {
      const n = changeAllCount(p, page);
      return n > 1 ? { id: action, label: `Change all ${n} on this page`, hint: `Press to fix all ${n} on this page at once` } : null;
    }
    case 'install-dictionary': {
      const name = languageName(p);
      return name ? { id: action, label: `Download the ${name} dictionary`, hint: `Press to download the ${name} dictionary once` } : null;
    }
    case MORE_SUGGESTIONS:
      return { id: action, label: 'More suggestions…', hint: 'Press to show more spelling suggestions' };
  }
}

/**
 * One problem for the editor. Spelling problems show {@link QUICK_SUGGESTIONS} suggestions and "More suggestions…"
 * until `expanded` (then every fix the service returned); `page` is the page's whole list (for "Change all N").
 */
export function toEditorProblem(p: ProblemView, page: readonly ProblemView[], expanded: boolean): EditorProblem {
  const spelling = p.rule === SPELLING;
  const shownFixes = spelling && !expanded ? p.fixes.slice(0, QUICK_SUGGESTIONS) : p.fixes;
  const fixes: EditorProblemFix[] = shownFixes.map((f) => ({ label: f.label, edits: f.edits }));
  const ids: CardAction[] = spelling && !expanded && canSuggestMore(p) ? [MORE_SUGGESTIONS, ...p.actions] : [...p.actions];
  const actions: EditorProblemAction[] = [];
  for (const id of ids) {
    const a = actionButton(p, id, page);
    if (a) actions.push(a);
  }
  return { id: p.id, from: p.from, to: p.to, severity: p.severity, rule: p.rule, message: p.message, fixes, actions };
}

/** The page's problems for the editor, in the list's order; `expanded`: ids whose full suggestions were asked for. */
export function toEditorProblems(page: readonly ProblemView[], expanded: ReadonlySet<string>): EditorProblem[] {
  const out: EditorProblem[] = [];
  for (const p of page) if (isShownInEditor(p)) out.push(toEditorProblem(p, page, expanded.has(p.id)));
  return out;
}

/**
 * Whether `page` is anchored to `text`: every problem the editor would show quotes exactly the text at its range.
 * Problems re-anchored to another version of the text (a change the service has not seen yet, or one the editor has
 * not received yet) must not be given to the editor: their offsets would land on the wrong characters.
 */
export function anchoredTo(page: readonly ProblemView[], text: string): boolean {
  for (const p of page) if (isShownInEditor(p) && (p.to > text.length || text.slice(p.from, p.to) !== p.quote.exact)) return false;
  return true;
}

/**
 * Runs a card action through the ChecksService (FR-CHECK-08, FR-CHECK-13, FR-CHECK-15). Resolves when the service
 * is done (`more-suggestions`: with the problem's fixes, which then include the full suggestions); rejects with the
 * service's error. Unknown actions are ignored.
 */
export async function runProblemAction(services: AppServices, p: ProblemView, action: string): Promise<void> {
  const checks = services.checks;
  switch (action as CardAction) {
    case 'ignore-once':
      return checks.ignore(p.id, 'once');
    case 'ignore-rule-page':
      return checks.ignore(p.id, 'rule-page');
    case 'disable-rule':
      return checks.ignore(p.id, 'rule-repo');
    case 'add-word-project':
      return checks.addWord(p.id, 'project');
    case 'add-word-personal':
      return checks.addWord(p.id, 'personal');
    case 'apply-all-on-page':
      await checks.applyAllOnPage(p.id);
      return;
    case 'install-dictionary': {
      const tag = p.data?.lang;
      if (tag) await checks.installDictionary(dictionaryFor(tag)?.lang ?? tag).result;
      return;
    }
    case MORE_SUGGESTIONS:
      await checks.suggestions(p.id);
      return;
  }
}

/**
 * The problem F8 (`dir` 1) or Shift+F8 (`dir` -1) goes to in Read mode, where there is no editor (FR-CHECK-06): the
 * next or previous problem with a range after `current` (wrapping), or, without a current one, the first one at or
 * after offset `at` (the last one before it going back). `null` when the page has none.
 */
export function stepProblem(page: readonly ProblemView[], current: string | null, at: number, dir: 1 | -1): ProblemView | null {
  const list = page.filter(isShownInEditor);
  const n = list.length;
  if (n === 0) return null;
  const cur = current === null ? -1 : list.findIndex((p) => p.id === current);
  if (cur >= 0) return list[(cur + dir + n) % n]!;
  if (dir > 0) return list.find((p) => p.from >= at) ?? list[0]!;
  for (let i = n - 1; i >= 0; i--) if (list[i]!.from < at) return list[i]!;
  return list[n - 1]!;
}

/** Whether the Checks service has checked a page in this repository session (see {@link checkedPages}). */
export interface CheckedPages {
  has(path: RepoPath): boolean;
}

const checkedTrackers = new WeakMap<ChecksService, CheckedPages>();

/**
 * The pages whose spelling results exist (CONTRACTS 4.3: the browser's own spellchecker goes off for a page once our
 * results exist, so words are never underlined twice): a finished run of every page covers all of them, "This page"
 * its page, and every page with a listed problem counts (a branch run's page list is not part of the state). Checked
 * pages stay checked after "Clear all" (no flicker); the state going back to `none` (another repository) forgets them.
 * Tracked from the first call for the service's whole life; the first call reads the current state.
 */
export function checkedPages(checks: ChecksService): CheckedPages {
  const known = checkedTrackers.get(checks);
  if (known) return known;
  let all = false;
  const pages = new Set<RepoPath>();
  let seen: ChecksState | null = null;
  let seenProblems: ChecksState['problems'] | null = null;
  const sync = () => {
    const s = checks.state.get();
    if (s === seen) return;
    seen = s;
    if (s.status === 'none') {
      all = false;
      pages.clear();
      seenProblems = null;
      return;
    }
    const run = s.lastRun;
    if (run && run.finishedAt !== null) {
      if (run.scope.kind === 'all') all = true;
      else if (run.scope.kind === 'page') pages.add(run.scope.path);
    }
    if (s.problems !== seenProblems) {
      seenProblems = s.problems;
      for (const p of s.problems) pages.add(p.page);
    }
  };
  sync();
  checks.state.subscribe(sync);
  const tracker: CheckedPages = {
    has(path) {
      sync();
      return all || pages.has(path);
    },
  };
  checkedTrackers.set(checks, tracker);
  return tracker;
}
