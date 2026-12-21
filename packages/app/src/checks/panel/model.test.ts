import { describe, expect, it } from 'vitest';
import { createMockServices } from '../../services/mock/index';
import { stripDocsRoot } from '../../services/format';
import type { ChecksState, ProblemView } from '../../services/types';
import {
  NO_SEVERITY_FILTER,
  PANEL_DEFAULT_HEIGHT,
  PANEL_MIN_HEIGHT,
  autofixHint,
  autofixLabel,
  autofixResult,
  checkScopeOf,
  clampPanelHeight,
  hasSafeFix,
  highestSeverity,
  lineLabel,
  listMessage,
  maxPanelHeight,
  pageTitleOf,
  panelView,
  problemAriaLabel,
  rerunHint,
  rowsOf,
  runAnnouncement,
  runHint,
  severityHint,
  summaryText,
} from './model';

/** The Problems board data: the mock's seeded run (12 problems on 5 pages). */
function seeded() {
  const services = createMockServices({ startWithRepository: true, seedProblems: true });
  return { services, problems: services.checks.state.get().problems };
}

const all = { page: null, category: 'all', severities: NO_SEVERITY_FILTER } as const;

describe('Problems panel model (FR-CHECK-05, FR-CHECK-09)', () => {
  it('groups the seeded run by page in list order, with severity counts and the autofixable ids', () => {
    const { problems } = seeded();
    const v = panelView(problems, all);
    expect(v.inScope).toBe(12);
    expect(v.visible).toHaveLength(12);
    expect(v.counts).toEqual({ error: 3, warning: 8, info: 1 });
    expect(v.groups.map((g) => [g.title, g.problems.length])).toEqual([
      ['Deploy to production', 7],
      ['Einrichtung', 1],
      ['Roll back a release', 2],
      ['API keys', 1],
      ['CLI reference', 1],
    ]);
    // Three "Write GitHub" and the repeated "the the" have a safe fix.
    expect(v.autofixIds.map((id) => problems.find((p) => p.id === id)!.rule)).toEqual([
      'terms/glossary',
      'spelling/repeated-word',
      'terms/glossary',
      'terms/glossary',
    ]);
  });

  it('filters by scope and category first (the toggle counts), then by the pressed severities (none pressed = all)', () => {
    const { problems } = seeded();
    const page = panelView(problems, { ...all, page: 'docs/guides/deploy.md' });
    expect(page.inScope).toBe(7);
    expect(page.counts).toEqual({ error: 1, warning: 6, info: 0 });
    expect(page.groups.map((g) => g.page)).toEqual(['docs/guides/deploy.md']);

    const spelling = panelView(problems, { ...all, category: 'spelling' });
    expect(spelling.inScope).toBe(12);
    expect(spelling.counts).toEqual({ error: 0, warning: 5, info: 1 });
    expect(spelling.visible.every((p) => p.category === 'spelling')).toBe(true);

    const errors = panelView(problems, { ...all, severities: { error: true, warning: false, info: false } });
    // The counts do not depend on the severity toggles themselves.
    expect(errors.counts).toEqual({ error: 3, warning: 8, info: 1 });
    expect(errors.visible.map((p) => p.rule)).toEqual(['link/broken-internal', 'safety/conflict-marker', 'safety/secret']);
    expect(errors.autofixIds).toEqual([]);

    const errorsAndInfo = panelView(problems, { ...all, severities: { error: true, warning: false, info: true } });
    expect(errorsAndInfo.visible).toHaveLength(4);

    const nothing = panelView(problems, { page: 'docs/reference/cli.md', category: 'links', severities: NO_SEVERITY_FILTER });
    expect(nothing).toMatchObject({ inScope: 1, visible: [], groups: [], autofixIds: [] });
  });

  it('Autofix counts only open problems with a fix marked autofix', () => {
    const { problems } = seeded();
    const glossary = problems.find((p) => p.rule === 'terms/glossary')!;
    expect(hasSafeFix(glossary)).toBe(true);
    expect(hasSafeFix({ ...glossary, status: 'outdated' })).toBe(false);
    expect(hasSafeFix(problems.find((p) => p.rule === 'spelling/misspelled')!)).toBe(false);
    const outdated: ProblemView[] = problems.map((p) => (p.rule === 'terms/glossary' ? { ...p, status: 'outdated' } : p));
    expect(panelView(outdated, all).autofixIds).toHaveLength(1);
  });

  it('rows: pages followed by their problems unless collapsed, with tree positions', () => {
    const { problems } = seeded();
    const { groups } = panelView(problems, all);
    const rows = rowsOf(groups, new Set());
    expect(rows).toHaveLength(17);
    expect(rows[0]).toMatchObject({ kind: 'page', key: 'page:docs/guides/deploy.md', expanded: true, pos: 1, size: 5 });
    expect(rows[1]).toMatchObject({ kind: 'problem', pos: 1, size: 7 });
    expect(rows[7]).toMatchObject({ kind: 'problem', pos: 7, size: 7 });
    const collapsed = rowsOf(groups, new Set(['docs/guides/deploy.md', 'docs/guides/rollback.md']));
    expect(collapsed.map((r) => r.key.slice(0, 5))).toEqual(['page:', 'page:', 'probl', 'page:', 'page:', 'probl', 'page:', 'probl']);
    expect(collapsed[0]).toMatchObject({ expanded: false });
  });

  it('labels: list message without the full stop, Ln, page-level problems, display path, screen-reader text', () => {
    const { problems } = seeded();
    const broken = problems[0]!;
    expect(listMessage(broken.message)).toBe('This link points to docs/guides/hotfix.md, which doesn’t exist');
    expect(listMessage('Wait..')).toBe('Wait..');
    expect(listMessage('Repeated word: “the the”')).toBe('Repeated word: “the the”');
    expect(lineLabel(broken)).toBe('Ln 18');
    const dictionary = problems.find((p) => p.rule === 'spelling/dictionary-missing')!;
    expect(lineLabel(dictionary)).toBe('');
    expect(problemAriaLabel(broken)).toBe('Error: This link points to docs/guides/hotfix.md, which doesn’t exist. link/broken-internal, line 18');
    expect(problemAriaLabel({ ...dictionary, status: 'outdated' })).toBe(
      'Info: Spelling is not checked: the German dictionary (de) is not installed. spelling/dictionary-missing, whole page. Outdated: the text changed since the check',
    );
    expect(stripDocsRoot('docs/guides/deploy.md', 'docs')).toBe('guides/deploy.md');
    expect(stripDocsRoot('docs/guides/deploy.md', '')).toBe('docs/guides/deploy.md');
    expect(stripDocsRoot('other/x.md', 'docs')).toBe('other/x.md');
  });

  it('hints and names follow the board ("Press to …", Autofix N)', () => {
    expect(severityHint('error', NO_SEVERITY_FILTER)).toBe('Press to show only errors, or add errors to the shown severities');
    expect(severityHint('info', NO_SEVERITY_FILTER)).toBe('Press to show only info, or add info to the shown severities');
    expect(severityHint('warning', { error: false, warning: true, info: false })).toBe('Press to show every severity again');
    expect(severityHint('warning', { error: true, warning: true, info: false })).toBe('Press to hide warnings');
    expect(autofixLabel(4)).toBe('Autofix 4 problems that have a safe fix');
    expect(autofixLabel(1)).toBe('Autofix 1 problem that has a safe fix');
    expect(autofixHint(4)).toBe('Press to fix the 4 problems in the list that have a safe fix');
    expect(autofixHint(1)).toBe('Press to fix the 1 problem in the list that has a safe fix');
    expect(runHint('all', true)).toBe('Press to check all pages again');
    expect(runHint('page', false)).toBe('Press to check this page');
    expect(runHint('branch', true)).toBe('Press to check the pages changed on this branch again');
    expect(rerunHint(null)).toBe('Press to check all pages again');
    expect(rerunHint({ kind: 'page', path: 'docs/a.md' })).toBe('Press to check the page again');
    expect(rerunHint({ kind: 'branch' })).toBe('Press to check the pages changed on this branch again');
    expect(rerunHint({ kind: 'page', path: 'docs/a.md' }, 'Deploy to production')).toBe('Press to check “Deploy to production” again');
    expect(autofixResult({ fixed: 4, skipped: 0 })).toEqual({ message: 'Fixed 4 problems.', skippedNote: null });
    expect(autofixResult({ fixed: 1, skipped: 1 })).toEqual({
      message: 'Fixed 1 problem.',
      skippedNote: '1 problem was not fixed because the text changed since the check. Run checks again.',
    });
    expect(autofixResult({ fixed: 0, skipped: 2 }).message).toBe('No problem was fixed.');
  });

  it('scopes: This page needs a page on screen', () => {
    expect(checkScopeOf('all', null)).toEqual({ kind: 'all' });
    expect(checkScopeOf('branch', 'docs/a.md')).toEqual({ kind: 'branch' });
    expect(checkScopeOf('page', 'docs/a.md')).toEqual({ kind: 'page', path: 'docs/a.md' });
    expect(checkScopeOf('page', null)).toBeNull();
  });

  it('summary and announcements of runs', () => {
    const { services } = seeded();
    const state = services.checks.state.get();
    const now = services.app.info.now();
    expect(summaryText(state, now)).toBe('Checked 20 pages · 2 min ago');
    expect(summaryText({ ...state, status: 'cleared', problems: [] }, now)).toBe('Cleared · run checks to find problems again');
    expect(summaryText({ ...state, status: 'none', lastRun: null, problems: [] }, now)).toBe('Not checked yet · run checks to find problems');
    // `before`: the last run as it was when this one started; a finished run brings a new one.
    const before = state.lastRun;
    const running: ChecksState = { ...state, status: 'running', progress: { done: 0, total: 20 }, lastRun: { ...state.lastRun!, finishedAt: null } };
    const finished: ChecksState = { ...state, lastRun: { ...state.lastRun! } };
    expect(runAnnouncement(state, running, before)).toBe('Checking 20 pages…');
    expect(runAnnouncement(running, { ...running, progress: { done: 3, total: 20 } }, before)).toBeNull();
    expect(runAnnouncement(running, finished, before)).toBe('Checks finished: 12 problems in 5 pages.');
    expect(runAnnouncement(running, { ...state, problems: [], lastRun: { ...state.lastRun!, pageCount: 1 } }, before)).toBe(
      'Checks finished: no problems in 1 page.',
    );
    // Cancelled or failed: back where it started (no run yet, or the previous run with its problems).
    expect(runAnnouncement(running, { ...state, status: 'none', lastRun: null, problems: [] }, null)).toBe('Checks stopped.');
    expect(runAnnouncement(running, state, before)).toBe('Checks stopped.');
    // A first run that finished.
    expect(runAnnouncement(running, finished, null)).toBe('Checks finished: 12 problems in 5 pages.');
    // Cleared while running.
    expect(runAnnouncement(running, { ...state, status: 'cleared', problems: [] }, before)).toBe('Checks stopped.');
    expect(runAnnouncement(state, { ...state, status: 'cleared' }, before)).toBeNull();
  });

  it('page titles come from the tree, else the file name', () => {
    const { services } = seeded();
    const tree = services.workspace.tree.get();
    expect(pageTitleOf(tree, 'docs/guides/deploy.md')).toBe('Deploy to production');
    expect(pageTitleOf(tree, 'docs/guides/missing-page.md')).toBe('missing-page');
    expect(pageTitleOf(null, 'docs/x/Notes.markdown')).toBe('Notes');
  });

  it('panel height: at least 160, at most 70 % of the window, default for nonsense', () => {
    expect(maxPanelHeight(1024)).toBe(716);
    expect(maxPanelHeight(100)).toBe(PANEL_MIN_HEIGHT);
    expect(clampPanelHeight(280, 1024)).toBe(280);
    expect(clampPanelHeight(10, 1024)).toBe(PANEL_MIN_HEIGHT);
    expect(clampPanelHeight(900, 1024)).toBe(716);
    expect(clampPanelHeight(300.6, 1024)).toBe(301);
    expect(clampPanelHeight(Number.NaN, 1024)).toBe(PANEL_DEFAULT_HEIGHT);
    expect(clampPanelHeight(500, 200)).toBe(PANEL_MIN_HEIGHT);
  });
});

describe('highestSeverity (FR-CHECK-04: the icon and colour of the status-bar count)', () => {
  it('is error, else warning, else info, and null without problems', () => {
    expect(highestSeverity([])).toBeNull();
    expect(highestSeverity([{ severity: 'info' }])).toBe('info');
    expect(highestSeverity([{ severity: 'info' }, { severity: 'warning' }, { severity: 'info' }])).toBe('warning');
    expect(highestSeverity([{ severity: 'warning' }, { severity: 'error' }, { severity: 'info' }])).toBe('error');
  });
});
