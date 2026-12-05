import { describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import type { AppServices, ChecksService, ChecksState, ProblemView } from '../../services/types';
import {
  MORE_SUGGESTIONS,
  anchoredTo,
  canSuggestMore,
  changeAllCount,
  checkedPages,
  isShownInEditor,
  runProblemAction,
  stepProblem,
  toEditorProblem,
  toEditorProblems,
} from './problems';

/**
 * The page's problems as the editor shows them (FR-CHECK-06..08, CONTRACTS 4.3): the card's buttons and labels, the
 * actions routed to the ChecksService, F8 in Read, and the pages whose spelling results exist (native spellcheck).
 */

const PAGE = 'docs/guides/deploy.md';

function view(o: Partial<ProblemView> & { readonly id: string }): ProblemView {
  return {
    rule: 'structure/heading-skip',
    category: 'structure',
    severity: 'warning',
    page: PAGE,
    from: 10,
    to: 14,
    line: 3,
    column: 1,
    quote: { prefix: '', exact: 'text', suffix: '' },
    message: 'A message.',
    fixes: [],
    actions: [],
    status: 'open',
    pageTitle: 'Deploy to production',
    ...o,
  } as ProblemView;
}

const fix = (label: string, autofix = false) => ({ label, edits: [{ from: 10, to: 17, insert: label }], autofix });

const misspelling = view({
  id: 'pipline',
  rule: 'spelling/misspelled',
  category: 'spelling',
  from: 10,
  to: 17,
  quote: { prefix: 'the same ', exact: 'pipline', suffix: '.' },
  message: 'Possible misspelling: “pipline” (English)',
  fixes: [fix('pipeline'), fix('piping'), fix('pipelines'), fix('pipe line')],
  actions: ['add-word-project', 'add-word-personal', 'ignore-once'],
  data: { word: 'pipline', lang: 'en-US' },
});

const github = (id: string, from: number) =>
  view({
    id,
    rule: 'terms/glossary',
    category: 'spelling',
    from,
    to: from + 6,
    quote: { prefix: '', exact: 'Github', suffix: '' },
    message: 'Write “GitHub”, not “Github”.',
    fixes: [{ label: 'Change to GitHub', edits: [{ from, to: from + 6, insert: 'GitHub' }], autofix: true }],
    actions: ['apply-all-on-page', 'ignore-once', 'ignore-rule-page', 'disable-rule'],
  });

describe('problems for the editor (FR-CHECK-06..08)', () => {
  it('shows open problems with a range only, in the list order', () => {
    const pageLevel = view({ id: 'lang', rule: 'spelling/dictionary-missing', from: 0, to: 0 });
    const outdated = view({ id: 'old', status: 'outdated' });
    const list = [pageLevel, misspelling, outdated, github('g1', 40)];
    expect(list.map(isShownInEditor)).toEqual([false, true, false, true]);
    expect(toEditorProblems(list, new Set()).map((p) => p.id)).toEqual(['pipline', 'g1']);
  });

  it('a misspelling shows three suggestions and "More suggestions…", then every suggestion once expanded', () => {
    const quick = toEditorProblem(misspelling, [misspelling], false);
    expect(quick).toMatchObject({ id: 'pipline', from: 10, to: 17, severity: 'warning', rule: 'spelling/misspelled', message: misspelling.message });
    expect(quick.fixes.map((f) => f.label)).toEqual(['pipeline', 'piping', 'pipelines']);
    expect(quick.fixes[0]!.edits).toEqual([{ from: 10, to: 17, insert: 'pipeline' }]);
    expect(quick.actions.map((a) => [a.id, a.label])).toEqual([
      [MORE_SUGGESTIONS, 'More suggestions…'],
      ['add-word-project', 'Add to project dictionary'],
      ['add-word-personal', 'Add to my dictionary'],
      ['ignore-once', 'Ignore once'],
    ]);
    expect(quick.actions.find((a) => a.id === 'add-word-project')!.hint).toBe('Press to add “pipline” to the project dictionary, shared in the repository');
    const full = toEditorProblem(misspelling, [misspelling], true);
    expect(full.fixes.map((f) => f.label)).toEqual(['pipeline', 'piping', 'pipelines', 'pipe line']);
    expect(full.actions.map((a) => a.id)).toEqual(['add-word-project', 'add-word-personal', 'ignore-once']);
    // A word written in pieces (`**Haus**tür`) cannot be looked up again as one word.
    const pieces = view({ ...misspelling, id: 'p2', quote: { prefix: '', exact: '**Haus**tür', suffix: '' }, data: { word: 'Haustür', lang: 'de-DE' } });
    expect(canSuggestMore(pieces)).toBe(false);
    expect(toEditorProblem(pieces, [pieces], false).actions.map((a) => a.id)).not.toContain(MORE_SUGGESTIONS);
  });

  it('labels every action; "Change all N" only with more than one, counting open ones with a safe fix', () => {
    const page = [github('g1', 40), github('g2', 80), github('g3', 120), view({ ...github('g4', 160), status: 'outdated' })];
    const one = toEditorProblem(page[0]!, page, false);
    expect(one.fixes.map((f) => f.label)).toEqual(['Change to GitHub']);
    expect(one.actions.map((a) => [a.id, a.label, a.hint])).toEqual([
      ['apply-all-on-page', 'Change all 3 on this page', 'Press to fix all 3 on this page at once'],
      ['ignore-once', 'Ignore once', 'Press to ignore this problem'],
      ['ignore-rule-page', 'Ignore rule on this page', 'Press to turn this rule off for this page'],
      ['disable-rule', 'Turn rule off for the repository', 'Press to turn this rule off for every page of the repository'],
    ]);
    expect(changeAllCount(page[0]!, page)).toBe(3);
    expect(toEditorProblem(page[0]!, [page[0]!], false).actions.map((a) => a.id)).not.toContain('apply-all-on-page');

    const missing = view({ id: 'de', rule: 'spelling/dictionary-missing', from: 0, to: 0, actions: ['install-dictionary'], data: { lang: 'de' } });
    expect(toEditorProblem(missing, [missing], false).actions).toEqual([
      { id: 'install-dictionary', label: 'Download the German (Germany) dictionary', hint: 'Press to download the German (Germany) dictionary once' },
    ]);
    // Dictionary actions need the word.
    const noWord = view({ id: 'x', actions: ['add-word-project', 'add-word-personal'] });
    expect(toEditorProblem(noWord, [noWord], false).actions).toEqual([]);
  });

  it('a list is given to the editor only while every shown problem quotes the text at its range', () => {
    const text = 'Some text the same pipline.';
    const at = text.indexOf('pipline');
    const p = view({ ...misspelling, from: at, to: at + 7 });
    expect(anchoredTo([p], text)).toBe(true);
    expect(anchoredTo([p], `X${text}`)).toBe(false);
    expect(anchoredTo([view({ ...p, to: 999 })], text)).toBe(false);
    // Outdated and page-level problems are not shown, so they do not count.
    expect(anchoredTo([view({ ...p, from: 0, to: 3, status: 'outdated' }), view({ id: 'pl', from: 0, to: 0 })], text)).toBe(true);
  });

  it('routes each card action to the Checks service', async () => {
    const result = Promise.resolve();
    const checks = {
      ignore: vi.fn(() => result),
      addWord: vi.fn(() => result),
      applyAllOnPage: vi.fn(() => Promise.resolve({ fixed: 3, skipped: 0 })),
      suggestions: vi.fn(() => Promise.resolve([])),
      installDictionary: vi.fn(() => ({ result })),
    };
    const services = { checks } as unknown as AppServices;
    const p = view({ id: 'p', data: { word: 'pipline', lang: 'de' } });
    for (const action of [
      'ignore-once',
      'ignore-rule-page',
      'disable-rule',
      'add-word-project',
      'add-word-personal',
      'apply-all-on-page',
      'install-dictionary',
      MORE_SUGGESTIONS,
      'unknown',
    ])
      await runProblemAction(services, p, action);
    expect(checks.ignore.mock.calls).toEqual([
      ['p', 'once'],
      ['p', 'rule-page'],
      ['p', 'rule-repo'],
    ]);
    expect(checks.addWord.mock.calls).toEqual([
      ['p', 'project'],
      ['p', 'personal'],
    ]);
    expect(checks.applyAllOnPage).toHaveBeenCalledWith('p');
    expect(checks.installDictionary).toHaveBeenCalledWith('de-DE');
    expect(checks.suggestions).toHaveBeenCalledWith('p');
    // Errors of the service reach the caller.
    checks.ignore.mockImplementationOnce(() => Promise.reject(new Error('nope')));
    await expect(runProblemAction(services, p, 'ignore-once')).rejects.toThrow('nope');
  });
});

describe('F8 in Read (stepProblem)', () => {
  const a = view({ id: 'a', from: 10, to: 12 });
  const b = view({ id: 'b', from: 30, to: 32 });
  const c = view({ id: 'c', from: 50, to: 52 });
  const list = [view({ id: 'lang', from: 0, to: 0 }), a, b, view({ id: 'gone', from: 40, to: 41, status: 'outdated' }), c];

  it('goes to the next or previous shown problem after the current one, wrapping', () => {
    expect(stepProblem(list, 'a', 0, 1)?.id).toBe('b');
    expect(stepProblem(list, 'b', 0, 1)?.id).toBe('c');
    expect(stepProblem(list, 'c', 0, 1)?.id).toBe('a');
    expect(stepProblem(list, 'a', 0, -1)?.id).toBe('c');
    expect(stepProblem(list, 'c', 0, -1)?.id).toBe('b');
  });

  it('without a current problem (or one no longer shown), starts from the offset', () => {
    expect(stepProblem(list, null, 0, 1)?.id).toBe('a');
    expect(stepProblem(list, null, 31, 1)?.id).toBe('c');
    expect(stepProblem(list, 'gone', 40, 1)?.id).toBe('c');
    expect(stepProblem(list, null, 60, 1)?.id).toBe('a');
    expect(stepProblem(list, null, 31, -1)?.id).toBe('b');
    expect(stepProblem(list, null, 5, -1)?.id).toBe('c');
    expect(stepProblem([view({ id: 'lang', from: 0, to: 0 })], null, 0, 1)).toBeNull();
  });
});

describe('pages with spelling results (checkedPages, CONTRACTS 4.3)', () => {
  const state = (o: Partial<ChecksState>): ChecksState => ({
    status: 'done',
    progress: null,
    lastRun: null,
    problems: [],
    stale: false,
    rerunScope: { kind: 'all' },
    languagesMissing: [],
    ...o,
  });
  const run = (scope: NonNullable<ChecksState['lastRun']>['scope'], finished = true) => ({
    scope,
    startedAt: '2026-10-12T08:00:00.000Z',
    finishedAt: finished ? '2026-10-12T08:00:01.000Z' : null,
    pageCount: 1,
  });

  it('a page is checked once a finished run covered it or it has a listed problem; "none" forgets', () => {
    const store = new ValueStore<ChecksState>(state({ status: 'none' }));
    const checks = { state: store } as unknown as ChecksService;
    const checked = checkedPages(checks);
    expect(checkedPages(checks)).toBe(checked);
    expect(checked.has(PAGE)).toBe(false);

    store.set(state({ status: 'running', lastRun: run({ kind: 'page', path: PAGE }, false) }));
    expect(checked.has(PAGE)).toBe(false);
    store.set(state({ lastRun: run({ kind: 'page', path: PAGE }) }));
    expect(checked.has(PAGE)).toBe(true);
    expect(checked.has('docs/other.md')).toBe(false);

    // A branch run: its pages are not in the state, the pages with problems are.
    store.set(state({ lastRun: run({ kind: 'branch' }), problems: [view({ id: 'x', page: 'docs/branch.md' })] }));
    expect(checked.has('docs/branch.md')).toBe(true);
    // Still checked after "Clear all".
    store.set(state({ status: 'cleared', lastRun: run({ kind: 'branch' }) }));
    expect(checked.has(PAGE)).toBe(true);
    expect(checked.has('docs/branch.md')).toBe(true);
    expect(checked.has('docs/other.md')).toBe(false);

    store.set(state({ lastRun: run({ kind: 'all' }) }));
    expect(checked.has('docs/other.md')).toBe(true);

    store.set(state({ status: 'none' }));
    expect(checked.has(PAGE)).toBe(false);
    expect(checked.has('docs/other.md')).toBe(false);
  });

  it('starts from the current state', () => {
    const store = new ValueStore<ChecksState>(state({ lastRun: run({ kind: 'all' }) }));
    expect(checkedPages({ state: store } as unknown as ChecksService).has(PAGE)).toBe(true);
  });
});
