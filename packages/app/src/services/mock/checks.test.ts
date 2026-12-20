import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeDictionary } from '@gitedit/spell';
import { ensureDictionaries, readDictionary } from '@gitedit/spell/dictionaries';
import type { AppNotification, ChecksState, ProblemView } from '../types';
import { createMockServices, MOCK_REPO, type MockAppServices } from './index';
import { DEPLOY_MD_WITH_PROBLEMS } from './data/problems';
import { checksTiming } from '../checksLive';

/**
 * The mock ChecksService (D-33; FR-CHECK-01..20) over the real `@gitedit/checks` rules and the real `@gitedit/spell`
 * engine with the built-in test dictionaries: the state machine, fixes, ignores, words, dictionaries, stale tracking
 * and re-anchoring, and the seeded Problems board.
 */

const DEPLOY = 'docs/guides/deploy.md';
const ROLLBACK = 'docs/guides/rollback.md';
const EINRICHTUNG = 'docs/guides/einrichtung.md';
const API_KEYS = 'docs/reference/api-keys.md';
const CLI = 'docs/reference/cli.md';
const GLOSSARY = 'docs/glossary.md';

const opened: MockAppServices[] = [];
function services(o: Parameters<typeof createMockServices>[0] = {}): MockAppServices {
  const s = createMockServices({ startWithRepository: true, ...o });
  opened.push(s);
  return s;
}
afterEach(() => {
  for (const s of opened.splice(0)) {
    s.checks.cancel();
    s.dispose();
  }
});

const problems = (s: MockAppServices) => s.checks.state.get().problems;
const of = (s: MockAppServices, page: string, rule?: string) => problems(s).filter((p) => p.page === page && (!rule || p.rule === rule));
const one = (s: MockAppServices, page: string, rule: string, word?: string): ProblemView => {
  const list = of(s, page, rule).filter((p) => !word || p.quote.exact === word || p.data?.word === word);
  expect(list, `${rule} on ${page}${word ? ` (${word})` : ''}`).toHaveLength(1);
  return list[0]!;
};
const summary = (list: readonly ProblemView[]) => list.map((p) => `${p.page.replace('docs/', '')}:${p.line} ${p.severity} ${p.rule}`);
const notificationsOf = (s: MockAppServices) => {
  const out: AppNotification[] = [];
  s.notifications.subscribe((n) => out.push(n));
  return out;
};
/** Every state snapshot published from now on. */
const statesOf = (s: MockAppServices) => {
  const out: ChecksState[] = [];
  s.checks.state.subscribe((st) => out.push(st));
  return out;
};

/** The problems of the Problems board (Problems.dc.html), in panel order. */
const BOARD = [
  'guides/deploy.md:18 error link/broken-internal',
  'guides/deploy.md:22 warning spelling/misspelled',
  'guides/deploy.md:25 warning terms/glossary',
  'guides/deploy.md:25 warning spelling/repeated-word',
  'guides/deploy.md:37 warning a11y/image-alt',
  'guides/deploy.md:60 warning terms/glossary',
  'guides/deploy.md:78 warning terms/glossary',
  'guides/einrichtung.md:1 info spelling/dictionary-missing',
  'guides/rollback.md:8 warning link/broken-anchor',
  'guides/rollback.md:18 error safety/conflict-marker',
  'reference/api-keys.md:44 error safety/secret',
  'reference/cli.md:5 warning structure/heading-skip',
];

describe('mock ChecksService: runs and the state machine (FR-CHECK-01, FR-CHECK-04)', () => {
  it('starts with no run, then runs every page with progress and finishes', async () => {
    const s = services();
    expect(s.checks.state.get()).toEqual({
      status: 'none',
      progress: null,
      lastRun: null,
      problems: [],
      stale: false,
      rerunScope: { kind: 'all' },
      languagesMissing: [],
    });
    const seen = statesOf(s);
    const task = s.checks.run({ kind: 'all' });
    // The status bar shows "Checking…" at once.
    const running = s.checks.state.get();
    expect(running.status).toBe('running');
    expect(running.progress).toEqual({ done: 0, total: 15 });
    expect(running.lastRun).toMatchObject({ scope: { kind: 'all' }, finishedAt: null, pageCount: 15 });
    await task.result;
    const done = s.checks.state.get();
    expect(done.status).toBe('done');
    expect(done.progress).toBeNull();
    expect(done.lastRun).toMatchObject({
      scope: { kind: 'all' },
      pageCount: 15,
      startedAt: '2026-09-28T10:00:00.000Z',
      finishedAt: '2026-09-28T10:00:00.000Z',
    });
    // Progress went up one page at a time.
    const dones = seen.flatMap((st) => (st.progress ? [st.progress.done] : []));
    expect(dones).toEqual(Array.from({ length: 16 }, (_, i) => i));
    expect(task.progress.get()).toMatchObject({ completed: 15, total: 15, fraction: 1 });
    // The default mock pages have no problems but pages nobody links to (the word list covers every page).
    expect(new Set(done.problems.map((p) => p.rule))).toEqual(new Set(['link/orphan-page']));
    expect(done.problems.map((p) => p.page)).toEqual([
      'docs/adr/0001-record-architecture-decisions.md',
      'docs/adr/0002-use-postgres-for-events.md',
      'docs/architecture/backend.md',
      'docs/architecture/data-model.md',
      'docs/architecture/web-client.md',
      'docs/glossary.md',
      'docs/guides/testing.md',
      'docs/runbooks/database-failover.md',
    ]);
    expect(done.stale).toBe(false);
  });

  it('seeds the Problems board: a finished all-pages run from two minutes ago (FR-CHECK-05)', () => {
    const s = services({ seedProblems: true });
    const st = s.checks.state.get();
    expect(st.status).toBe('done');
    expect(st.lastRun).toEqual({ scope: { kind: 'all' }, startedAt: '2026-09-28T09:57:59.000Z', finishedAt: '2026-09-28T09:58:00.000Z', pageCount: 20 });
    expect(summary(st.problems)).toEqual(BOARD);
    expect(st.languagesMissing).toEqual(['de-DE']);
    expect(st.stale).toBe(false);
    expect(one(s, DEPLOY, 'link/broken-internal').fixes.map((f) => f.label)).toEqual(['Change to docs/runbooks/hotfix.md', 'Remove link']);
    expect(one(s, DEPLOY, 'spelling/misspelled').fixes.map((f) => f.label)).toEqual(['pipeline', 'piping', 'pipelines']);
    expect(one(s, ROLLBACK, 'link/broken-anchor')).toMatchObject({
      message: 'Deploy to production has no heading “deploy-step”.',
      fixes: [{ label: 'Change to #deploy-steps' }],
    });
    for (const p of of(s, DEPLOY, 'terms/glossary'))
      expect(p).toMatchObject({ actions: ['apply-all-on-page', 'ignore-once', 'ignore-rule-page', 'disable-rule'], data: { count: 3 } });
    expect(one(s, API_KEYS, 'safety/secret').message).toBe('Looks like a GitHub token (ghp_…e2Ku). Once committed, it stays in git history.');
    expect(st.problems.every((p) => p.status === 'open')).toBe(true);
    expect(one(s, DEPLOY, 'a11y/image-alt').pageTitle).toBe('Deploy to production');
    expect(one(s, CLI, 'structure/heading-skip').pageTitle).toBe('CLI reference');
  });

  it('gives the same ids for the same text (FR-CHECK-02)', async () => {
    const s = services({ seedProblems: true });
    const before = problems(s).map((p) => p.id);
    await s.checks.run({ kind: 'all' }).result;
    expect(problems(s).map((p) => p.id)).toEqual(before);
    // Unchanged problems keep their objects (identity-stable snapshots).
    const views = problems(s);
    await s.checks.run({ kind: 'all' }).result;
    expect(problems(s).every((p, i) => p === views[i])).toBe(true);
  });

  it('seeds when the repository opens, and starts over when it closes', async () => {
    const s = createMockServices({ seedProblems: true });
    opened.push(s);
    expect(s.checks.state.get().status).toBe('none');
    await expect(s.checks.run({ kind: 'all' }).result).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await s.repositories.open(MOCK_REPO.absPath);
    expect(summary(problems(s))).toEqual(BOARD);
    await s.repositories.close();
    expect(s.checks.state.get()).toMatchObject({ status: 'none', problems: [], lastRun: null, stale: false });
    await s.repositories.open(MOCK_REPO.absPath);
    expect(s.checks.state.get().status).toBe('none');
  });

  it('checks one page: replaces only its problems; a missing page is NOT_FOUND', async () => {
    const s = services({ seedProblems: true });
    const others = problems(s).filter((p) => p.page !== DEPLOY);
    await s.checks.run({ kind: 'page', path: DEPLOY }).result;
    expect(s.checks.state.get().lastRun).toMatchObject({ scope: { kind: 'page', path: DEPLOY }, pageCount: 1 });
    expect(problems(s).filter((p) => p.page !== DEPLOY)).toEqual(others);
    expect(summary(of(s, DEPLOY))).toEqual(BOARD.filter((b) => b.startsWith('guides/deploy.md')));
    const failures = notificationsOf(s);
    await expect(s.checks.run({ kind: 'page', path: 'docs/nope.md' }).result).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(failures.map((n) => n.kind)).toEqual(['error']);
    expect(s.checks.state.get().status).toBe('done');
  });

  it('finds conflict markers in the length .gitattributes sets for a page (FR-CHECK-18, FR-GIT-07)', async () => {
    // Regression: the mock checked every page with git's default length, unlike the desktop app, which asks git.
    const s = services({ seedProblems: true });
    const leftover = `# Rollback\n\nFrom Priya.\n${'>'.repeat(32)} Stashed changes\n`;
    s.mock.simulateExternalChange(ROLLBACK, leftover);
    s.mock.simulateExternalChange(DEPLOY, leftover);
    s.mock.writeRepoFile('.gitattributes', '*.md text\n');
    s.mock.writeRepoFile('docs/guides/.gitattributes', 'roll*.md conflict-marker-size=32\n');
    await s.checks.run({ kind: 'all' }).result;
    expect(summary(problems(s).filter((p) => p.rule === 'safety/conflict-marker'))).toEqual(['guides/rollback.md:4 error safety/conflict-marker']);
  });

  it('checks the pages changed on this branch', async () => {
    const s = services({ seedProblems: true });
    s.checks.clear();
    await s.checks.run({ kind: 'branch' }).result;
    const checked = s.checks.state.get().lastRun!;
    expect(checked).toMatchObject({ scope: { kind: 'branch' } });
    // Compare main…docs/deploy-guide, plus uncommitted and unsaved pages.
    expect(checked.pageCount).toBeGreaterThanOrEqual(3);
    expect(new Set(problems(s).map((p) => p.page))).toEqual(new Set([DEPLOY]));
  });

  it('cancels: back to the status it started from, without an error toast', async () => {
    const s = services({ seedProblems: true });
    const before = s.checks.state.get();
    const toasts = notificationsOf(s);
    const task = s.checks.run({ kind: 'all' });
    expect(s.checks.state.get().status).toBe('running');
    s.checks.cancel();
    expect(s.checks.state.get()).toMatchObject({ status: 'done', progress: null, lastRun: before.lastRun, problems: before.problems });
    await expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(toasts).toEqual([]);
    s.checks.cancel(); // nothing runs: no-op
    expect(s.checks.state.get().status).toBe('done');
  });

  it('a run started while another runs replaces it', async () => {
    const s = services();
    const first = s.checks.run({ kind: 'all' });
    const second = s.checks.run({ kind: 'page', path: DEPLOY });
    await expect(first.result).rejects.toMatchObject({ code: 'CANCELLED' });
    await second.result;
    expect(s.checks.state.get()).toMatchObject({ status: 'done', lastRun: { scope: { kind: 'page', path: DEPLOY }, pageCount: 1 } });
    // The replaced run's problems never arrived.
    expect(problems(s)).toEqual([]);
  });

  it('a failed run (failNext) goes back and shows an error toast', async () => {
    const s = services({ seedProblems: true });
    const before = s.checks.state.get();
    const toasts = notificationsOf(s);
    s.mock.failNext('checks.run', 'INTERNAL', 'Boom.');
    await expect(s.checks.run({ kind: 'all' }).result).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(s.checks.state.get()).toEqual(before);
    expect(toasts.map((t) => t.message)).toEqual(['Checking all pages failed: Boom.']);
  });

  it('clears, keeps the last run, and runs it again', async () => {
    const s = services({ seedProblems: true });
    const lastRun = s.checks.state.get().lastRun;
    s.checks.clear();
    expect(s.checks.state.get()).toEqual({
      status: 'cleared',
      progress: null,
      lastRun,
      problems: [],
      stale: false,
      rerunScope: { kind: 'all' },
      languagesMissing: [],
    });
    expect(s.checks.forPage(DEPLOY).get()).toEqual([]);
    // Nothing was ignored: the next run finds them again.
    await s.checks.rerun().result;
    expect(summary(problems(s))).toEqual(BOARD);
  });

  it('clears while running', async () => {
    const s = services({ seedProblems: true });
    const lastRun = s.checks.state.get().lastRun;
    const task = s.checks.run({ kind: 'all' });
    s.checks.clear();
    expect(s.checks.state.get()).toMatchObject({ status: 'cleared', lastRun, progress: null, problems: [] });
    await expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(s.checks.state.get().status).toBe('cleared');
  });

  it('honours latency: progress shows while the run goes on', async () => {
    // Fake timers (#188): a real 5 ms wait could outlast the 15 ms page on a busy machine (Windows timers tick ~15 ms).
    vi.useFakeTimers();
    try {
      const s = services({ seedProblems: true, latencyMs: 15 });
      const task = s.checks.run({ kind: 'page', path: CLI });
      await vi.advanceTimersByTimeAsync(5);
      expect(s.checks.state.get()).toMatchObject({ status: 'running', progress: { done: 0, total: 1 } });
      // The rest of the service call's latency (15 ms), then one page (a third of it, at least 5 ms).
      await vi.advanceTimersByTimeAsync(15);
      await task.result;
      expect(s.checks.state.get().status).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('spelling off: no spelling problems, the other rules run', async () => {
    const s = services({ seedProblems: true });
    await s.settings.update({ spellcheck: { enabled: false, languages: ['en-US'] } });
    await s.checks.run({ kind: 'all' }).result;
    expect(problems(s).some((p) => p.rule === 'spelling/misspelled' || p.rule === 'spelling/dictionary-missing')).toBe(false);
    expect(of(s, DEPLOY, 'spelling/repeated-word')).toHaveLength(1);
    expect(s.checks.state.get().languagesMissing).toEqual([]);
  });
});

describe('mock ChecksService: grammar (FR-CHECK-22)', () => {
  const TEXT = '# CLI reference\n\nThis is a example. Their is a cat.\n';

  it('is off by default; on, English pages get grammar problems with fixes, and the summary before a commit leaves them out', async () => {
    const s = services({ seedProblems: true });
    s.mock.simulateExternalChange(CLI, TEXT);
    await s.checks.run({ kind: 'page', path: CLI }).result;
    expect(of(s, CLI).filter((p) => p.category === 'grammar')).toEqual([]);

    await s.settings.update({ grammar: { enabled: true } });
    await s.checks.run({ kind: 'page', path: CLI }).result;
    const grammar = of(s, CLI).filter((p) => p.category === 'grammar');
    expect(grammar.map((p) => [p.rule, p.severity, p.quote.exact, p.fixes.map((f) => f.label)])).toEqual([
      ['grammar/grammar', 'warning', 'a', ['an']],
      ['grammar/word-choice', 'warning', 'Their', ['There']],
    ]);
    await s.checks.applyFix(grammar[0]!.id, 0);
    expect(s.mock.pageText(CLI)).toContain('This is an example.');

    const commit = await s.checks.checkCommit({ paths: [CLI], staged: false });
    expect(commit.problems.filter((p) => p.category === 'grammar')).toEqual([]);
  });
});

describe('mock ChecksService: checks while typing (F31, FR-CHECK-23, D-57)', () => {
  // Fake timers (#188): the pause in typing is exactly `checksTiming.liveDelayMs`, without waiting for it in real time.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  /** Lets `ms` pass: due timers fire, and the promises they start settle. */
  const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const afterPause = () => sleep(checksTiming.liveDelayMs);
  const words = (s: MockAppServices, page: string) => of(s, page, 'spelling/misspelled').map((p) => p.quote.exact);

  it('is off by default; on, the open page is checked with the live rules when it opens and after each pause in typing', async () => {
    // The Problems board's pages, with the seeded run cleared: no run's problems listed.
    const s = services({ seedProblems: true });
    s.checks.clear();
    expect(s.settings.value.get().checksWhileTyping).toBe(false);
    await s.pages.openEditor(DEPLOY);
    await sleep(20);
    expect(problems(s)).toEqual([]);

    await s.settings.update({ checksWhileTyping: true });
    await sleep(20);
    expect(words(s, DEPLOY)).toEqual(['pipline']);
    // Only the live rules: links, structure and accessibility wait for a run.
    expect([...new Set(of(s, DEPLOY).map((p) => p.rule))].sort()).toEqual(['spelling/misspelled', 'spelling/repeated-word', 'terms/glossary']);
    expect(s.checks.state.get()).toMatchObject({ status: 'cleared', stale: false });
    expect(of(s, ROLLBACK)).toEqual([]);
  });

  it('a new misspelling shows after the pause, not before; the other problems keep their ids and follow the edit', async () => {
    const s = services({ seedProblems: true });
    s.checks.clear();
    await s.settings.update({ checksWhileTyping: true });
    const session = await s.pages.openEditor(DEPLOY);
    await sleep(20);
    const before = of(s, DEPLOY);
    const text = session.initial.text;
    const at = text.indexOf('pipline');
    const next = `${text.slice(0, at)}quikly ${text.slice(at)}`;
    session.update({ edits: [{ from: at, to: at, insert: 'quikly ' }], text: next });
    await sleep(checksTiming.liveDelayMs - 1);
    expect(words(s, DEPLOY)).toEqual(['pipline']);
    await sleep(1);
    expect(words(s, DEPLOY)).toEqual(['quikly', 'pipline']);
    for (const p of before) expect(of(s, DEPLOY).find((q) => q.id === p.id)).toMatchObject({ status: 'open', quote: { exact: p.quote.exact } });
    for (const p of of(s, DEPLOY)) expect(next.slice(p.from, p.to)).toBe(p.quote.exact);
    expect(s.checks.state.get().stale).toBe(false);
  });

  it('after a run only the live rules’ problems are replaced; turning it off drops the pages only checked while typing', async () => {
    const s = services({ seedProblems: true });
    await s.settings.update({ checksWhileTyping: true });
    const link = one(s, DEPLOY, 'link/broken-internal');
    const session = await s.pages.openEditor(DEPLOY);
    await s.pages.openEditor(ROLLBACK);
    await sleep(20);
    const text = session.initial.text;
    const at = text.indexOf('Every tag');
    session.update({ edits: [{ from: at, to: at, insert: 'The withh.\n\n' }], text: `${text.slice(0, at)}The withh.\n\n${text.slice(at)}` });
    await afterPause();
    expect(words(s, DEPLOY)).toEqual(['withh', 'pipline']);
    expect(one(s, DEPLOY, 'link/broken-internal')).toMatchObject({ id: link.id, status: 'open' });
    expect(s.checks.state.get()).toMatchObject({ status: 'done', stale: true });

    // The seeded run checked every page; a page only checked while typing goes when the setting is turned off.
    s.checks.clear();
    await s.settings.update({ checksWhileTyping: false });
    await s.settings.update({ checksWhileTyping: true });
    await sleep(20);
    expect(words(s, DEPLOY)).toEqual(['withh', 'pipline']);
    expect(s.checks.state.get()).toMatchObject({ status: 'cleared', stale: false });
    await s.settings.update({ checksWhileTyping: false });
    expect(of(s, DEPLOY)).toEqual([]);
  });

  it('a conflict marker or a possible secret typed into the page is found', async () => {
    const s = services({ seedProblems: true });
    s.checks.clear();
    await s.settings.update({ checksWhileTyping: true });
    const session = await s.pages.openEditor(CLI);
    await sleep(20);
    const text = session.initial.text;
    const key = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const added = `\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n\nToken ${key}\n`;
    session.update({ edits: [{ from: text.length, to: text.length, insert: added }], text: text + added });
    await afterPause();
    expect(of(s, CLI, 'safety/conflict-marker')).toHaveLength(1);
    expect(of(s, CLI, 'safety/secret')).toHaveLength(1);
  });
});

describe('mock ChecksService: fixes (FR-CHECK-08, FR-CHECK-09)', () => {
  it('applies a fix to a closed page as one undoable workspace edit', async () => {
    const s = services({ seedProblems: true });
    const toasts = notificationsOf(s);
    const pipline = one(s, DEPLOY, 'spelling/misspelled');
    const glossary = of(s, DEPLOY, 'terms/glossary');
    await s.checks.applyFix(pipline.id, 0);
    const text = s.mock.pageText(DEPLOY)!;
    expect(text).toBe(DEPLOY_MD_WITH_PROBLEMS.replace('same pipline.', 'same pipeline.'));
    expect(of(s, DEPLOY, 'spelling/misspelled')).toEqual([]);
    // The others moved with the text and still point at their words.
    const moved = of(s, DEPLOY, 'terms/glossary');
    expect(moved.map((p) => p.from)).toEqual(glossary.map((p) => p.from + 1));
    for (const p of moved) expect(text.slice(p.from, p.to)).toBe('Github');
    expect(s.checks.state.get().stale).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ kind: 'success', message: 'Fixed 1 problem in Deploy to production', action: { label: 'Undo', kind: 'undo-edit' } });
    const groups = s.git.changes.get()!.groups;
    expect([...groups.staged, ...groups.unstaged].some((e) => e.path === DEPLOY)).toBe(true);
    // Undo puts the text back: the list may be out of date now.
    await s.workspace.undo(toasts[0]!.action!.targetId);
    expect(s.mock.pageText(DEPLOY)).toBe(DEPLOY_MD_WITH_PROBLEMS);
    expect(s.checks.state.get().stale).toBe(true);
    for (const p of of(s, DEPLOY, 'terms/glossary')) expect(s.mock.pageText(DEPLOY)!.slice(p.from, p.to)).toBe('Github');
  });

  it('applies a fix to an open page as one undoable editor change', async () => {
    const s = services({ seedProblems: true });
    const session = await s.pages.openEditor(DEPLOY);
    const incoming: { reason: string; addToHistory: boolean; text: string }[] = [];
    session.incoming.subscribe((e) => incoming.push(e));
    const toasts = notificationsOf(s);
    const repeated = one(s, DEPLOY, 'spelling/repeated-word');
    await s.checks.applyFix(repeated.id, 0);
    const expected = DEPLOY_MD_WITH_PROBLEMS.replace('the the release', 'the release');
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ reason: 'fix', addToHistory: true, text: expected });
    // Written like any edit (D-36); no toast (the editor's undo takes it back).
    expect(session.state.get().writing).toBe(true);
    await session.flush();
    expect(s.mock.pageText(DEPLOY)).toBe(expected);
    expect(toasts).toEqual([]);
    expect(of(s, DEPLOY, 'spelling/repeated-word')).toEqual([]);
    expect(s.checks.state.get().stale).toBe(false);
    expect(
      s.checks
        .forPage(DEPLOY)
        .get()
        .every((p) => expected.slice(p.from, p.to) === p.quote.exact),
    ).toBe(true);
  });

  it('rejects unknown problems, missing fixes and outdated problems', async () => {
    const s = services({ seedProblems: true });
    await expect(s.checks.applyFix('nope', 0)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const pipline = one(s, DEPLOY, 'spelling/misspelled');
    await expect(s.checks.applyFix(pipline.id, 3)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(s.checks.applyFix(pipline.id, -1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const session = await s.pages.openEditor(DEPLOY);
    const text = session.initial.text;
    const at = text.indexOf('pipline');
    const next = `${text.slice(0, at)}pipe line${text.slice(at + 7)}`;
    session.update({ edits: [{ from: at, to: at + 7, insert: 'pipe line' }], text: next });
    expect(one(s, DEPLOY, 'spelling/misspelled').status).toBe('outdated');
    expect(s.checks.state.get().stale).toBe(true);
    await expect(s.checks.applyFix(pipline.id, 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    // Typing it back brings the problem back, and the page is as checked again.
    session.update({ edits: [{ from: at, to: at + 9, insert: 'pipline' }], text });
    expect(one(s, DEPLOY, 'spelling/misspelled')).toMatchObject({ status: 'open', from: pipline.from, to: pipline.to });
    expect(s.checks.state.get().stale).toBe(false);
  });

  it('Autofix applies every given safe fix as one change and counts them', async () => {
    const s = services({ seedProblems: true });
    const toasts = notificationsOf(s);
    const visible = problems(s).filter((p) => p.fixes.some((f) => f.autofix));
    expect(visible.map((p) => p.rule)).toEqual(['terms/glossary', 'spelling/repeated-word', 'terms/glossary', 'terms/glossary']);
    // Problems without a safe fix and ids no longer listed count as neither.
    const result = await s.checks.autofix([...visible.map((p) => p.id), one(s, CLI, 'structure/heading-skip').id, 'gone']);
    expect(result).toEqual({ fixed: 4, skipped: 0 });
    expect(s.mock.pageText(DEPLOY)).toBe(DEPLOY_MD_WITH_PROBLEMS.replaceAll('Github', 'GitHub').replace('the the release', 'the release'));
    expect(toasts.map((t) => t.message)).toEqual(['Fixed 4 problems in Deploy to production']);
    expect(summary(of(s, DEPLOY))).toEqual([
      'guides/deploy.md:18 error link/broken-internal',
      'guides/deploy.md:22 warning spelling/misspelled',
      'guides/deploy.md:37 warning a11y/image-alt',
    ]);
    expect(await s.checks.autofix([])).toEqual({ fixed: 0, skipped: 0 });
  });

  it('Autofix skips outdated problems and fixes the rest', async () => {
    const s = services({ seedProblems: true });
    const session = await s.pages.openEditor(DEPLOY);
    const glossary = of(s, DEPLOY, 'terms/glossary');
    const text = session.initial.text;
    const at = glossary[0]!.from;
    session.update({ edits: [{ from: at, to: at + 6, insert: 'Gitlab' }], text: `${text.slice(0, at)}Gitlab${text.slice(at + 6)}` });
    expect(of(s, DEPLOY, 'terms/glossary').map((p) => p.status)).toEqual(['outdated', 'open', 'open']);
    const incoming: string[] = [];
    session.incoming.subscribe((e) => incoming.push(e.text));
    expect(await s.checks.autofix(glossary.map((p) => p.id))).toEqual({ fixed: 2, skipped: 1 });
    // One undo step for the open page.
    expect(incoming).toHaveLength(1);
    expect(incoming[0]!.match(/GitHub/g)).toHaveLength(2);
    expect(incoming[0]).toContain('Gitlab Actions');
  });

  it('"Change all N on this page" fixes every problem of the same kind', async () => {
    const s = services({ seedProblems: true });
    const first = of(s, DEPLOY, 'terms/glossary')[0]!;
    expect(await s.checks.applyAllOnPage(first.id)).toEqual({ fixed: 3, skipped: 0 });
    expect(s.mock.pageText(DEPLOY)).not.toContain('Github');
    expect(of(s, DEPLOY, 'terms/glossary')).toEqual([]);
    expect(of(s, DEPLOY, 'spelling/repeated-word')).toHaveLength(1);
    await expect(s.checks.applyAllOnPage(first.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('fails with failNext and changes nothing', async () => {
    const s = services({ seedProblems: true });
    const before = s.checks.state.get();
    s.mock.failNext('checks.autofix', 'IO_ERROR');
    await expect(s.checks.autofix(problems(s).map((p) => p.id))).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(s.checks.state.get()).toBe(before);
    expect(s.mock.pageText(DEPLOY)).toBe(DEPLOY_MD_WITH_PROBLEMS);
  });
});

describe('mock ChecksService: ignore and words (FR-CHECK-08, FR-CHECK-15, FR-CHECK-19)', () => {
  it('ignores once, also in later runs; refuses it where the problem does not offer it (secrets)', async () => {
    const s = services({ seedProblems: true });
    const secret = one(s, API_KEYS, 'safety/secret');
    expect(secret.actions).not.toContain('ignore-once');
    await expect(s.checks.ignore(secret.id, 'once')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(of(s, API_KEYS)).toHaveLength(1);
    const glossary = of(s, DEPLOY, 'terms/glossary')[0]!;
    await s.checks.ignore(glossary.id, 'once');
    expect(of(s, DEPLOY).map((p) => p.id)).not.toContain(glossary.id);
    await s.checks.run({ kind: 'all' }).result;
    expect(of(s, DEPLOY).map((p) => p.id)).not.toContain(glossary.id);
    expect(s.mock.repoFile('.gitedit/checks.json')).not.toContain('terms/glossary');
  });

  it('"Ignore once" matches by the quote, not the id: the same word typed above the ignored one is reported (B1)', async () => {
    const s = services({ seedProblems: true });
    const pipline = () => of(s, DEPLOY, 'spelling/misspelled').filter((p) => p.quote.exact === 'pipline');
    await s.checks.ignore(one(s, DEPLOY, 'spelling/misspelled', 'pipline').id, 'once');
    expect(pipline()).toEqual([]);
    // The new word comes first, so it gets the id the ignored one had.
    const next = s.mock.pageText(DEPLOY)!.replace('Every tag', 'A pipline. Every tag');
    s.mock.simulateExternalChange(DEPLOY, next);
    await s.checks.run({ kind: 'page', path: DEPLOY }).result;
    expect(pipline().map((p) => p.from)).toEqual([next.indexOf('pipline')]);
  });

  it('an undo of a fix lists its problem again where it was, a redo takes it away again (B8)', async () => {
    const s = services({ seedProblems: true });
    const toasts = notificationsOf(s);
    const repeated = one(s, DEPLOY, 'spelling/repeated-word');
    await s.checks.applyFix(repeated.id, 0);
    const fixed = s.mock.pageText(DEPLOY)!;
    expect(of(s, DEPLOY, 'spelling/repeated-word')).toEqual([]);
    await s.workspace.undo(toasts[0]!.action!.targetId);
    expect(s.mock.pageText(DEPLOY)).toBe(DEPLOY_MD_WITH_PROBLEMS);
    expect(of(s, DEPLOY, 'spelling/repeated-word')).toMatchObject([{ id: repeated.id, from: repeated.from, to: repeated.to, status: 'open' }]);
    // A redo (the fixed text again): gone, not outdated.
    s.mock.simulateExternalChange(DEPLOY, fixed);
    expect(of(s, DEPLOY, 'spelling/repeated-word')).toEqual([]);
    expect(of(s, DEPLOY).every((p) => p.status === 'open')).toBe(true);
    s.mock.simulateExternalChange(DEPLOY, DEPLOY_MD_WITH_PROBLEMS);
    expect(one(s, DEPLOY, 'spelling/repeated-word')).toMatchObject({ id: repeated.id, status: 'open' });
    // Its fix applies again.
    await s.checks.applyFix(repeated.id, 0);
    expect(s.mock.pageText(DEPLOY)).toBe(fixed);
  });

  it('an undo of a fix does not bring back a problem whose rule was turned off meanwhile (B8)', async () => {
    const s = services({ seedProblems: true });
    const toasts = notificationsOf(s);
    const [first, second] = of(s, DEPLOY, 'terms/glossary');
    await s.checks.applyFix(first!.id, 0);
    await s.checks.ignore(second!.id, 'rule-repo');
    expect(of(s, DEPLOY, 'terms/glossary')).toEqual([]);
    await s.workspace.undo(toasts[0]!.action!.targetId);
    expect(s.mock.pageText(DEPLOY)).toContain('Github');
    expect(of(s, DEPLOY, 'terms/glossary')).toEqual([]);
  });

  it('ignores a rule on one page through .gitedit/checks.json and checks that page again', async () => {
    const s = services();
    await s.checks.run({ kind: 'all' }).result;
    const glossary = one(s, GLOSSARY, 'link/orphan-page');
    const total = problems(s).length;
    await s.checks.ignore(glossary.id, 'rule-page');
    const config = JSON.parse(s.mock.repoFile('.gitedit/checks.json')!) as { overrides: { files: string[]; rules: Record<string, string> }[] };
    expect(config.overrides).toHaveLength(1);
    expect(config.overrides[0]!.rules).toEqual({ 'link/orphan-page': 'off' });
    expect(config.overrides[0]!.files).toHaveLength(1);
    expect(of(s, GLOSSARY)).toEqual([]);
    expect(problems(s)).toHaveLength(total - 1);
    expect(s.git.changes.get()?.groups.unstaged.find((e) => e.path === '.gitedit/checks.json')).toMatchObject({ status: 'A', isAsset: true });
    await s.checks.run({ kind: 'all' }).result;
    expect(of(s, GLOSSARY)).toEqual([]);
    expect(problems(s)).toHaveLength(total - 1);
  });

  it('turns a rule off for the repository', async () => {
    const s = services({ seedProblems: true });
    await s.checks.ignore(one(s, DEPLOY, 'a11y/image-alt').id, 'rule-repo');
    const config = JSON.parse(s.mock.repoFile('.gitedit/checks.json')!) as { rules: Record<string, string>; terminology: unknown[] };
    expect(config.rules).toEqual({ 'link/orphan-page': 'off', 'a11y/image-alt': 'off' });
    expect(config.terminology).toHaveLength(1);
    expect(problems(s).some((p) => p.rule === 'a11y/image-alt')).toBe(false);
    expect(s.git.changes.get()?.groups.unstaged.find((e) => e.path === '.gitedit/checks.json')).toMatchObject({ status: 'M' });
    await s.checks.run({ kind: 'all' }).result;
    expect(problems(s).some((p) => p.rule === 'a11y/image-alt')).toBe(false);
  });

  it('does not edit a checks.json it cannot read safely (CONFIG_INVALID)', async () => {
    const s = services({ seedProblems: true });
    s.mock.writeRepoFile('.gitedit/checks.json', '{ "rules": [ }');
    await expect(s.checks.ignore(one(s, DEPLOY, 'a11y/image-alt').id, 'rule-repo')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(s.mock.repoFile('.gitedit/checks.json')).toBe('{ "rules": [ }');
    expect(of(s, DEPLOY, 'a11y/image-alt')).toHaveLength(1);
  });

  it('adds a word to the project dictionary', async () => {
    const s = services({ seedProblems: true });
    await s.checks.addWord(one(s, DEPLOY, 'spelling/misspelled').id, 'project');
    expect(s.mock.repoFile('.gitedit/dictionary.txt')).toBe('pipline\n');
    expect(of(s, DEPLOY, 'spelling/misspelled')).toEqual([]);
    expect(s.git.changes.get()?.groups.unstaged.find((e) => e.path === '.gitedit/dictionary.txt')).toMatchObject({ status: 'A' });
    // Writing a .gitedit file does not make the list stale.
    expect(s.checks.state.get().stale).toBe(false);
    await s.checks.run({ kind: 'all' }).result;
    expect(of(s, DEPLOY, 'spelling/misspelled')).toEqual([]);
    await expect(s.checks.addWord(one(s, DEPLOY, 'a11y/image-alt').id, 'project')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('adds a word to the personal dictionary, and edits the list', async () => {
    const s = services({ seedProblems: true });
    await s.checks.addWord(one(s, DEPLOY, 'spelling/misspelled').id, 'personal');
    expect(s.checks.personalWords.get()).toEqual(['pipline']);
    expect(of(s, DEPLOY, 'spelling/misspelled')).toEqual([]);
    expect(s.mock.repoFile('.gitedit/dictionary.txt')).toBeUndefined();
    await s.checks.run({ kind: 'all' }).result;
    expect(of(s, DEPLOY, 'spelling/misspelled')).toEqual([]);
    const words = s.checks.personalWords.get();
    await s.checks.setPersonalWords([' pipline ', 'Kubectl', 'pipline', '', 'two words', 'acme']);
    expect(s.checks.personalWords.get()).toEqual(['acme', 'Kubectl', 'pipline']);
    await s.checks.setPersonalWords(['acme', 'Kubectl', 'pipline']);
    expect(s.checks.personalWords.get()).not.toBe(words);
    const same = s.checks.personalWords.get();
    await s.checks.setPersonalWords(['pipline', 'acme', 'Kubectl']);
    expect(s.checks.personalWords.get()).toBe(same);
    await s.checks.setPersonalWords([]);
    await s.checks.run({ kind: 'all' }).result;
    expect(one(s, DEPLOY, 'spelling/misspelled').data).toEqual({ word: 'pipline', lang: 'en-US' });
  });

  it('setting personal words re-checks the pages with those words', async () => {
    const s = services({ seedProblems: true });
    await s.checks.setPersonalWords(['pipline']);
    expect(of(s, DEPLOY, 'spelling/misspelled')).toEqual([]);
  });

  it('offers more suggestions, which then apply by index', async () => {
    const s = services({ seedProblems: true });
    const pipline = one(s, DEPLOY, 'spelling/misspelled');
    const fixes = await s.checks.suggestions(pipline.id);
    expect(fixes.slice(0, 3)).toEqual(pipline.fixes);
    expect(fixes.length).toBeGreaterThanOrEqual(3);
    expect(fixes.every((f) => f.edits.length === 1 && f.edits[0]!.from === pipline.from && f.edits[0]!.to === pipline.to)).toBe(true);
    expect(one(s, DEPLOY, 'spelling/misspelled').fixes).toEqual(fixes);
    await s.checks.applyFix(pipline.id, 1);
    expect(s.mock.pageText(DEPLOY)).toContain('the same piping.');
    // Other problems: their own fixes.
    const anchor = one(s, ROLLBACK, 'link/broken-anchor');
    expect(await s.checks.suggestions(anchor.id)).toBe(anchor.fixes);
  });
});

describe('mock ChecksService: dictionaries (FR-CHECK-12..14)', () => {
  it('lists the catalogue with English (US) built in', () => {
    const s = services();
    const list = s.checks.dictionaries.get();
    expect(list).toHaveLength(30);
    expect(list.find((d) => d.lang === 'en-US')).toMatchObject({
      name: 'English (US)',
      installed: true,
      bundled: true,
      bytes: 3086 + 551762,
      license: '(MIT AND BSD)',
    });
    expect(list.find((d) => d.lang === 'de-DE')).toMatchObject({ installed: false, bundled: false });
    expect(s.checks.dictionaries.get()).toBe(list);
  });

  it('installs a dictionary with progress; pages missing it are checked again (German compounds)', async () => {
    const s = services({ seedProblems: true });
    const before = s.checks.dictionaries.get();
    const task = s.checks.installDictionary('de');
    const fractions: number[] = [];
    task.progress.subscribe((p) => fractions.push(p.fraction ?? -1));
    await task.result;
    expect(fractions).toEqual([0.2, 0.4, 0.6, 0.8, 1]);
    const after = s.checks.dictionaries.get();
    expect(after.find((d) => d.lang === 'de-DE')?.installed).toBe(true);
    // Only the changed entry is a new object.
    expect(after.filter((d, i) => d !== before[i]).map((d) => d.lang)).toEqual(['de-DE']);
    expect(s.checks.state.get().languagesMissing).toEqual([]);
    const german = of(s, EINRICHTUNG);
    expect(german.map((p) => `${p.rule} ${p.data?.word}`)).toEqual(['spelling/misspelled Projektverzeichniss']);
    expect(german[0]).toMatchObject({ message: 'Possible misspelling: “Projektverzeichniss” (German)', data: { lang: 'de-DE' } });
    expect(german[0]!.fixes.map((f) => f.label)).toEqual(['Projektverzeichnis']);
    // Installing again is a no-op.
    await s.checks.installDictionary('de-DE').result;
    expect(s.checks.dictionaries.get()).toBe(after);
  });

  it('a failed or cancelled download installs nothing', async () => {
    const s = services({ seedProblems: true });
    s.mock.failNext('checks.installDictionary', 'NETWORK', 'Offline.');
    await expect(s.checks.installDictionary('de-DE').result).rejects.toMatchObject({ code: 'NETWORK' });
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'de-DE')?.installed).toBe(false);
    const task = s.checks.installDictionary('de-AT');
    task.cancel();
    await expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'de-AT')?.installed).toBe(false);
    await expect(s.checks.installDictionary('xx').result).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(s.checks.state.get().languagesMissing).toEqual(['de-DE']);
  });

  it('removes downloaded dictionaries, never the built-in one', async () => {
    const s = services();
    await expect(s.checks.removeDictionary('en-US')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(s.checks.removeDictionary('xx')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await s.checks.removeDictionary('de-DE');
    await s.checks.installDictionary('de-CH').result;
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'de-CH')?.installed).toBe(true);
    await s.checks.removeDictionary('de_ch');
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'de-CH')?.installed).toBe(false);
  });

  it('a page in a removed language is reported missing again', async () => {
    const s = services({ seedProblems: true });
    await s.checks.installDictionary('de-DE').result;
    await s.checks.removeDictionary('de-DE');
    await s.checks.run({ kind: 'page', path: EINRICHTUNG }).result;
    expect(summary(of(s, EINRICHTUNG))).toEqual(['guides/einrichtung.md:1 info spelling/dictionary-missing']);
  });
});

describe('mock ChecksService: links to other websites (FR-CHECK-11)', () => {
  it('is off by default and per repository; when on, runs report broken links and permanent redirects', async () => {
    const s = services({ seedProblems: true });
    expect(s.checks.externalLinks.get()).toBe(false);
    await s.checks.setExternalLinks(true);
    expect(s.checks.externalLinks.get()).toBe(true);
    await s.checks.run({ kind: 'all' }).result;
    expect(one(s, CLI, 'link/external-redirect')).toMatchObject({
      severity: 'info',
      message: 'This link moved permanently to https://docs.acme.dev/cli/.',
      fixes: [{ label: 'Change to https://docs.acme.dev/cli/', autofix: true }],
    });
    expect(one(s, API_KEYS, 'link/external-broken').message).toBe('This link to status.acme.dev is broken: the website answered 404.');
    await s.repositories.close();
    expect(s.checks.externalLinks.get()).toBe(false);
    await expect(s.checks.setExternalLinks(true)).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await s.repositories.open(MOCK_REPO.absPath);
    expect(s.checks.externalLinks.get()).toBe(true);
  });
});

describe('mock ChecksService: the checks files (Settings → Checks; FR-CHECK-15, FR-CHECK-19)', () => {
  const unstaged = (s: MockAppServices, path: string) => s.git.changes.get()?.groups.unstaged.find((e) => e.path === path);

  it('has no files without a repository, and both missing in the plain mock repository', async () => {
    const none = services({ startWithRepository: false });
    expect(none.checks.files.get()).toBeNull();
    const s = services();
    expect(s.checks.files.get()).toEqual({
      config: { kind: 'config', path: '.gitedit/checks.json', exists: false, problems: [], commitBlock: [] },
      dictionary: { kind: 'dictionary', path: '.gitedit/dictionary.txt', exists: false, problems: [], words: 0 },
    });
    await s.repositories.close();
    expect(s.checks.files.get()).toBeNull();
    await s.repositories.open(MOCK_REPO.absPath);
    expect(s.checks.files.get()?.config.exists).toBe(false);
  });

  it('seedChecksFiles: the board’s files (21 words) or a checks.json with two problems', () => {
    const valid = services({ seedChecksFiles: 'valid' }).checks.files.get()!;
    expect(valid.config).toMatchObject({ exists: true, problems: [] });
    expect(valid.dictionary).toMatchObject({ exists: true, problems: [], words: 21 });
    const broken = services({ seedChecksFiles: 'broken' }).checks.files.get()!;
    expect(broken.config.problems.map((p) => p.line)).toEqual([3, 4]);
    expect(broken.dictionary.words).toBe(21);
  });

  it('follows changes by other programs and the service’s own writes, identity-stable otherwise', async () => {
    const s = services({ seedProblems: true });
    const seen: unknown[] = [];
    s.checks.files.subscribe((v) => seen.push(v));
    const first = s.checks.files.get();
    expect(first?.config.exists).toBe(true);
    s.mock.simulateExternalChange(DEPLOY, `${s.mock.pageText(DEPLOY)}\nMore.\n`);
    expect(s.checks.files.get()).toBe(first);
    expect(seen).toEqual([]);
    s.mock.writeRepoFile('.gitedit/dictionary.txt', 'Helm\nkubectl\n');
    expect(s.checks.files.get()?.dictionary).toMatchObject({ exists: true, words: 2 });
    // "Add to project dictionary" writes the file: one more word.
    await s.checks.addWord(one(s, DEPLOY, 'spelling/misspelled').id, 'project');
    expect(s.checks.files.get()?.dictionary.words).toBe(3);
    s.mock.writeRepoFile('.gitedit/checks.json', '{ "rules": [ }');
    expect(s.checks.files.get()?.config.problems).toHaveLength(1);
    s.mock.writeRepoFile('.gitedit/dictionary.txt', null);
    expect(s.checks.files.get()?.dictionary).toMatchObject({ exists: false, words: 0 });
    expect(seen).toHaveLength(4);
  });

  it('"Ignore rule on this page" creates checks.json, and files shows it', async () => {
    const s = services();
    await s.checks.run({ kind: 'all' }).result;
    await s.checks.ignore(one(s, GLOSSARY, 'link/orphan-page').id, 'rule-page');
    expect(s.checks.files.get()?.config).toMatchObject({ exists: true, problems: [] });
  });

  it('"Create file" writes the starter text (listed in Changes) and opens it; "Open file" opens it as it is', async () => {
    const s = services();
    expect(await s.checks.openFile!('config')).toEqual({ created: true });
    expect(s.mock.repoFile('.gitedit/checks.json')).toBe('{\n  "version": 1\n}\n');
    expect(unstaged(s, '.gitedit/checks.json')).toMatchObject({ status: 'A' });
    expect(s.checks.files.get()?.config).toMatchObject({ exists: true, problems: [] });
    expect(await s.checks.openFile!('dictionary')).toEqual({ created: true });
    expect(s.mock.repoFile('.gitedit/dictionary.txt')).toBe('# Project words for spelling checks, one per line\n');
    expect(s.checks.files.get()?.dictionary).toMatchObject({ exists: true, words: 0 });
    s.mock.writeRepoFile('.gitedit/checks.json', '{ "version": 1, "language": "de" }\n');
    expect(await s.checks.openFile!('config')).toEqual({ created: false });
    expect(s.mock.repoFile('.gitedit/checks.json')).toBe('{ "version": 1, "language": "de" }\n');
    expect(s.mock.openedFiles()).toEqual(['.gitedit/checks.json', '.gitedit/dictionary.txt', '.gitedit/checks.json']);
  });

  it('"Open file" needs a repository and one of the two files; failures change nothing', async () => {
    const s = services();
    await expect(s.checks.openFile!('nope' as 'config')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    s.mock.failNext('checks.openFile', 'UNSUPPORTED', 'No app opened .gitedit/checks.json.');
    await expect(s.checks.openFile!('config')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(s.mock.repoFile('.gitedit/checks.json')).toBeUndefined();
    await s.repositories.close();
    await expect(s.checks.openFile!('config')).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    expect(s.mock.openedFiles()).toEqual([]);
  });
});

describe('mock ChecksService: problems follow edits (FR-CHECK-03)', () => {
  it('re-anchors through typing, marks the list stale, and forPage stays identity-stable', async () => {
    const s = services({ seedProblems: true });
    const page$ = s.checks.forPage(DEPLOY);
    expect(s.checks.forPage(DEPLOY)).toBe(page$);
    const rollback = s.checks.forPage(ROLLBACK).get();
    const before = page$.get();
    expect(before.map((p) => p.rule)).toEqual(BOARD.filter((b) => b.startsWith('guides/deploy.md')).map((b) => b.split(' ').pop()));
    const session = await s.pages.openEditor(DEPLOY);
    const text = session.initial.text;
    const at = text.indexOf('# Deploy to production');
    const insert = 'Read this first.\n\n';
    session.update({ edits: [{ from: at, to: at, insert }], text: `${text.slice(0, at)}${insert}${text.slice(at)}` });
    const after = page$.get();
    expect(after).not.toBe(before);
    expect(after.map((p) => [p.from, p.line, p.status])).toEqual(before.map((p) => [p.from + insert.length, p.line + 2, 'open']));
    expect(s.checks.forPage(ROLLBACK).get()).toBe(rollback);
    expect(s.checks.state.get().stale).toBe(true);
    // The same text again: not stale any more.
    session.update({ edits: [{ from: at, to: at + insert.length, insert: '' }], text });
    expect(s.checks.state.get().stale).toBe(false);
    expect(page$.get().map((p) => p.from)).toEqual(before.map((p) => p.from));
  });

  it('a change on disk of a closed page makes the list stale', () => {
    const s = services({ seedProblems: true });
    s.mock.simulateExternalChange(CLI, '# CLI reference\n\n## Install\n');
    expect(s.checks.state.get().stale).toBe(true);
    expect(one(s, CLI, 'structure/heading-skip').status).toBe('outdated');
  });

  it('a changed file list makes the list stale; undo makes it fresh again', async () => {
    const s = services({ seedProblems: true });
    const plan = await s.workspace.plan({ kind: 'createPage', folder: 'docs/guides', title: 'Release checklist' });
    const applied = await s.workspace.apply(plan.id);
    expect(s.checks.state.get().stale).toBe(true);
    await s.workspace.undo(applied.id);
    expect(s.checks.state.get().stale).toBe(false);
  });

  it('problems of a deleted page are outdated until it comes back', async () => {
    const s = services({ seedProblems: true });
    const plan = await s.workspace.plan({ kind: 'delete', targets: [ROLLBACK] });
    const applied = await s.workspace.apply(plan.id);
    expect(of(s, ROLLBACK).map((p) => p.status)).toEqual(['outdated', 'outdated']);
    expect(s.checks.state.get().stale).toBe(true);
    await expect(s.checks.applyFix(one(s, ROLLBACK, 'link/broken-anchor').id, 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    await s.workspace.undo(applied.id);
    expect(of(s, ROLLBACK).map((p) => p.status)).toEqual(['open', 'open']);
    expect(s.checks.state.get().stale).toBe(false);
  });

  it('what the user does while a run goes on wins over its results (ignore once, a fix, a rule turned off)', async () => {
    const s = services({ seedProblems: true, latencyMs: 30 });
    const task = s.checks.run({ kind: 'all' });
    // While it runs, the previous results are listed: act on them.
    await new Promise((r) => setTimeout(r, 5));
    expect(s.checks.state.get().status).toBe('running');
    await s.checks.ignore(one(s, DEPLOY, 'spelling/misspelled').id, 'once');
    await s.checks.applyFix(one(s, DEPLOY, 'spelling/repeated-word').id, 0);
    await s.checks.ignore(one(s, CLI, 'structure/heading-skip').id, 'rule-repo');
    await task.result;
    // Regression: the run brought them back (the fixed one at its old place, outdated, and the list stale).
    expect(of(s, DEPLOY, 'spelling/misspelled')).toEqual([]);
    expect(of(s, DEPLOY, 'spelling/repeated-word')).toEqual([]);
    expect(of(s, CLI, 'structure/heading-skip')).toEqual([]);
    expect(s.checks.state.get()).toMatchObject({ status: 'done', stale: false });
    for (const p of of(s, DEPLOY)) expect(s.mock.pageText(DEPLOY)!.slice(p.from, p.to)).toBe(p.quote.exact);
  });

  it('"Run again" covers the pages that may be out of date, also pages an earlier run checked', async () => {
    const s = services({ seedProblems: true });
    // All pages (the seed), then one page.
    await s.checks.run({ kind: 'page', path: ROLLBACK }).result;
    expect(s.checks.state.get()).toMatchObject({ stale: false, rerunScope: { kind: 'page', path: ROLLBACK } });
    // Another page of the earlier run changes: "Run again" checks that page.
    s.mock.simulateExternalChange(CLI, '# CLI reference\n\n## Install\n');
    expect(s.checks.state.get()).toMatchObject({ stale: true, rerunScope: { kind: 'page', path: CLI } });
    await s.checks.rerun().result;
    // Regression: it checked the last run's page again and the list stayed "may be out of date".
    expect(s.checks.state.get()).toMatchObject({ status: 'done', stale: false, lastRun: { scope: { kind: 'page', path: CLI } } });
    expect(of(s, CLI).some((p) => p.status === 'outdated')).toBe(false);
    // Its own page changed: the same scope again.
    s.mock.simulateExternalChange(CLI, '# CLI reference\n\n#### Deep\n');
    expect(s.checks.state.get().rerunScope).toEqual({ kind: 'page', path: CLI });
    // Two pages outside it: all pages.
    s.mock.simulateExternalChange(ROLLBACK, '# Roll back a release\n\nNothing here.\n');
    s.mock.simulateExternalChange(API_KEYS, '# API keys\n\nNone.\n');
    expect(s.checks.state.get()).toMatchObject({ stale: true, rerunScope: { kind: 'all' } });
    await s.checks.rerun().result;
    expect(s.checks.state.get()).toMatchObject({ stale: false, lastRun: { scope: { kind: 'all' } } });
  });

  it('"Run again" after the page of a page run was deleted checks all pages (the page leaves the list)', async () => {
    const s = services({ seedProblems: true });
    await s.checks.run({ kind: 'page', path: ROLLBACK }).result;
    const plan = await s.workspace.plan({ kind: 'delete', targets: [ROLLBACK] });
    await s.workspace.apply(plan.id);
    expect(s.checks.state.get()).toMatchObject({ stale: true, rerunScope: { kind: 'all' } });
    await s.checks.rerun().result;
    expect(s.checks.state.get().stale).toBe(false);
    expect(of(s, ROLLBACK)).toEqual([]);
  });

  it('a page edited after the run checked it, while the run goes on: anchored to the new text, and stale', async () => {
    const s = services({ seedProblems: true });
    const session = await s.pages.openEditor(DEPLOY);
    const text = session.initial.text;
    const at = text.indexOf('# Deploy to production');
    const intro = 'Intro.\n\n';
    const next = `${text.slice(0, at)}${intro}${text.slice(at)}`;
    const order = [...s.mock.pages.keys()].filter((p) => p.endsWith('.md')).sort();
    const task = s.checks.run({ kind: 'all' });
    let edited = false;
    // Right after the run checked the deploy page (before the next page): the user types.
    s.checks.state.subscribe((st) => {
      if (!edited && st.progress?.done === order.indexOf(DEPLOY) + 1) {
        edited = true;
        queueMicrotask(() => session.update({ edits: [{ from: at, to: at, insert: intro }], text: next }));
      }
    });
    await task.result;
    expect(edited).toBe(true);
    expect(s.checks.state.get()).toMatchObject({ status: 'done', stale: true });
    const list = of(s, DEPLOY);
    expect(summary(list)).toEqual(
      BOARD.filter((b) => b.startsWith('guides/deploy.md')).map((b) => b.replace(/:(\d+)/, (_m, n: string) => `:${Number(n) + 2}`)),
    );
    for (const p of list) expect(next.slice(p.from, p.to)).toBe(p.quote.exact);
    // Pages the run checked before the edit stay fresh: checking the deploy page again makes the list fresh.
    await s.checks.run({ kind: 'page', path: DEPLOY }).result;
    expect(s.checks.state.get().stale).toBe(false);
  });
});

describe('mock ChecksService: real dictionaries (MockOptions.dictionaries)', () => {
  beforeAll(async () => {
    // The vendored test dictionaries (`pnpm --filter @gitedit/spell run fetch`); fetched once if missing.
    await ensureDictionaries({ langs: ['en-US'], log: () => {} });
  }, 120_000);

  it('checks with the real English (US) Hunspell dictionary when given', async () => {
    const { aff, dic } = await readDictionary('en-US');
    const s = services({ seedProblems: true, dictionaries: { 'en-US': decodeDictionary(aff, dic) } });
    const pipline = one(s, DEPLOY, 'spelling/misspelled', 'pipline');
    expect(pipline.fixes[0]?.label).toBe('pipeline');
    const words = new Set(of(s, DEPLOY, 'spelling/misspelled').map((p) => p.data?.word));
    for (const w of ['pipeline', 'production', 'release', 'staging']) expect(words.has(w)).toBe(false);
  });

  it('English accepts loanwords with their accents (diacritic folding); a misspelling with an accent is reported', async () => {
    const { aff, dic } = await readDictionary('en-US');
    for (const s of [services({ dictionaries: { 'en-US': decodeDictionary(aff, dic) } }), services()]) {
      s.mock.simulateExternalChange(DEPLOY, ['# Deploy to production', '', 'The café is naïve about my résumé, Zoë said. We recéve it.', ''].join('\n'));
      await s.checks.run({ kind: 'page', path: DEPLOY }).result;
      const misspelled = of(s, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact);
      expect(misspelled).toContain('recéve');
      expect(misspelled.filter((w) => ['café', 'naïve', 'résumé', 'Zoë'].includes(w))).toEqual([]);
    }
  });
});
