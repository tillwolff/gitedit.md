// @vitest-environment node
/// <reference types="node" />
/**
 * The real ChecksService (FR-CHECK-01..20, D-33) over the real harness: the in-memory host, the three worker cores
 * in-process (the checks worker with the real English (US) dictionary, German from packages/spell/vendor through the
 * memory host's "downloads"), every connection over a structured-cloning loopback RPC. "Pages changed on this branch"
 * runs against the design fixture repository with real git (`tools/fixture-repo`, desktop host core).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { WORKTREE_REV } from '@gitedit/git';
import { applyEdits, type TextEdit } from '@gitedit/text';
import { MAX_CHECKS_FILE_BYTES, parseWordList } from '@gitedit/checks';
import type { AppNotification, ChecksState, PageEditSession, ProblemView } from '../../src/services/types';
import { runProblemAction } from '../../src/screens/page/problems';
import { checksTiming } from '../../src/services/checksLive';
import { describeError } from '../../src/services/errors';
import { quoteHash } from '../../src/workers/checksIgnore';
import { REPO_ID, ROOT, createHarness, eventually, type Harness } from './harness';
import { bundledEnglish, vendorDictionary } from './dictionaries';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

// The service's waits are shorter here than in the app (#188): these tests are about what the checks find after a pause
// in typing and after a batch of editor changes, not how long those take. The pause (600 ms in the app) stays longer
// than the batching (120 ms in the app), so the two still happen in the app's order.
const APP_TIMING = { ...checksTiming };
const LIVE_DELAY_MS = 150;
beforeAll(() => Object.assign(checksTiming, { liveDelayMs: LIVE_DELAY_MS, flushMs: 40 }));
afterAll(() => Object.assign(checksTiming, APP_TIMING));

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const DEPLOY = 'docs/guides/deploy.md';
const SETUP = 'docs/guides/setup.md';
const HOSTING = 'docs/guides/hosting.md';
const STRICT = 'docs/guides/strict.md';
const GERMAN = 'docs/de/einleitung.md';
const DEPLOY_MD = '# Deploy\n\nWe recieve the the requests on Github.\n\nSee [missing](missing.md) and teh [setup](setup.md).\n';
const SETUP_MD = '# Setup\n\nRun the the installer from github.\n';
const FILES: Readonly<Record<RelPath, string>> = {
  '.gitedit/config.yml': CONFIG,
  'docs/README.md':
    '# Acme docs\n\n- [Deploy](guides/deploy.md)\n- [Setup](guides/setup.md)\n- [Hosting](guides/hosting.md)\n- [Strict](guides/strict.md)\n- [German intro](de/einleitung.md)\n',
  [DEPLOY]: DEPLOY_MD,
  [SETUP]: SETUP_MD,
  [HOSTING]: '# Hosting\n\nGithub, Github and Github host it.\n',
  // The page turns the repeated-word rule on for itself (front matter wins over the repository's settings).
  [STRICT]: '---\nchecks:\n  rules:\n    spelling/repeated-word: warning\n---\n# Strict\n\nA a page with with words.\n',
  [GERMAN]: '---\nlang: de\n---\n# Einleitung\n\nDer Rythmus der Stadt.\n',
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

beforeAll(async () => {
  // Load (and, when missing, fetch) the real dictionaries once, outside the per-test timeouts.
  await Promise.all(['en-US', 'de-DE'].map(vendorDictionary));
}, 120_000);

async function open(files: Readonly<Record<RelPath, string>> = FILES): Promise<Harness> {
  current = await createHarness(files);
  const r = await current.services.repositories.open(ROOT);
  expect(r.kind).toBe('opened');
  return current;
}

const svc = (h: Harness) => h.services.checks;
const listed = (h: Harness, page?: RelPath, rule?: string): readonly ProblemView[] =>
  svc(h)
    .state.get()
    .problems.filter((p) => (page === undefined || p.page === page) && (rule === undefined || p.rule === rule));
const one = (h: Harness, page: RelPath, rule: string, exact?: string): ProblemView => {
  const found = listed(h, page, rule).filter((p) => exact === undefined || p.quote.exact === exact);
  if (found.length !== 1) throw new Error(`Expected one ${rule} on ${page}${exact ? ` (“${exact}”)` : ''}, got ${found.length}`);
  return found[0]!;
};
const runAll = (h: Harness) => svc(h).run({ kind: 'all' }).result;
const notes = (h: Harness) => {
  const out: AppNotification[] = [];
  h.services.notifications.subscribe((n) => out.push(n));
  return out;
};
const at = (text: string, needle: string, insert: string): TextEdit => {
  const from = text.indexOf(needle);
  if (from < 0) throw new Error(`"${needle}" not found`);
  return { from, to: from + needle.length, insert };
};
/** Types into a session like the editor does (`update` with edits relative to the session's text). */
const type = (s: PageEditSession, before: string, edit: TextEdit): string => {
  const text = applyEdits(before, [edit]);
  s.update({ edits: [edit], text });
  return text;
};
/** Every open problem's range covers its quote in `text` (the page's current text). */
const anchoredIn = (problems: readonly ProblemView[], text: string) => {
  for (const p of problems) if (p.status === 'open') expect(text.slice(p.from, p.to), `${p.rule} ${p.id}`).toBe(p.quote.exact);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Longer than the service's batching of editor changes (`checksTiming.flushMs`) and the harness watcher's longest wait
 * (40 ms), with room for the re-anchoring that follows; for checks that nothing changes after those.
 */
const FLUSH_WAIT = 150;
/** The text of the open edit session of `path` (what the editor shows). */
const bufferOf = (h: Harness, path: RelPath) => h.pages.sessions.get(path)!.text;

describe('runs (FR-CHECK-01, FR-CHECK-04)', () => {
  it('starts with no run; "All pages" lists every page’s problems with titles, positions and the missing languages', async () => {
    const h = await open();
    expect(svc(h).state.get()).toMatchObject({ status: 'none', progress: null, lastRun: null, problems: [], stale: false, languagesMissing: [] });
    const seen: ChecksState[] = [];
    svc(h).state.subscribe((s) => seen.push(s));
    const task = svc(h).run({ kind: 'all' });
    expect(task.title).toBe('Checking all pages');
    expect(svc(h).state.get()).toMatchObject({
      status: 'running',
      progress: { done: 0, total: 6 },
      lastRun: { scope: { kind: 'all' }, finishedAt: null, pageCount: 6 },
    });
    await task.result;
    const s = svc(h).state.get();
    expect(s.status).toBe('done');
    expect(s.progress).toBeNull();
    expect(s.lastRun).toMatchObject({ scope: { kind: 'all' }, pageCount: 6 });
    expect(Date.parse(s.lastRun!.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(s.lastRun!.startedAt));
    expect(s.stale).toBe(false);
    expect(s.languagesMissing).toEqual(['de-DE']);
    // Sorted by page, then offset; every range covers its quote on disk; titles come from the tree.
    expect(s.problems.map((p) => p.page)).toEqual(s.problems.map((p) => p.page).sort());
    for (const page of [DEPLOY, SETUP, HOSTING]) anchoredIn(listed(h, page), FILES[page]!);
    expect(listed(h, DEPLOY).map((p) => [p.rule, p.quote.exact, p.line, p.column, p.status, p.pageTitle])).toEqual([
      ['spelling/misspelled', 'recieve', 3, 4, 'open', 'Deploy'],
      ['spelling/repeated-word', 'the the', 3, 12, 'open', 'Deploy'],
      ['spelling/misspelled', 'Github', 3, 32, 'open', 'Deploy'],
      ['link/broken-internal', '[missing](missing.md)', 5, 5, 'open', 'Deploy'],
      ['spelling/misspelled', 'teh', 5, 31, 'open', 'Deploy'],
    ]);
    expect(listed(h, GERMAN).map((p) => [p.rule, p.data?.lang])).toEqual([['spelling/dictionary-missing', 'de']]);
    // Progress went 0 → total; the state was "running" until the end.
    const progress = seen.filter((x) => x.progress).map((x) => x.progress!);
    expect(progress[0]).toEqual({ done: 0, total: 6 });
    expect(progress.every((p) => p.total === 6)).toBe(true);
    expect(progress.map((p) => p.done)).toEqual(progress.map((p) => p.done).sort((a, b) => a - b));
    expect(h.errors).toEqual([]);
  });

  it('"This page" checks one page and keeps the others; ids are stable across runs; a missing page is NOT_FOUND', async () => {
    const h = await open();
    await runAll(h);
    const before = svc(h).state.get().problems;
    const setupBefore = listed(h, SETUP);
    const task = svc(h).run({ kind: 'page', path: DEPLOY });
    expect(task.title).toBe('Checking Deploy');
    expect(svc(h).state.get()).toMatchObject({ status: 'running', lastRun: { scope: { kind: 'page', path: DEPLOY }, pageCount: 1 } });
    await task.result;
    expect(svc(h).state.get().lastRun).toMatchObject({ scope: { kind: 'page', path: DEPLOY }, pageCount: 1 });
    // Same text, same problems: the views of the other pages keep their identity, the page's ids are stable.
    expect(listed(h, SETUP)).toEqual(setupBefore);
    expect(listed(h, SETUP)[0]).toBe(setupBefore[0]);
    expect(
      svc(h)
        .state.get()
        .problems.map((p) => p.id),
    ).toEqual(before.map((p) => p.id));

    const missing = svc(h).run({ kind: 'page', path: 'docs/nope.md' });
    await expect(missing.result).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(svc(h).state.get().status).toBe('done');
    expect(svc(h).state.get().lastRun?.scope).toEqual({ kind: 'page', path: DEPLOY });
  });

  it('checks the open editor’s text instead of the file', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(SETUP);
    type(s, SETUP_MD, at(SETUP_MD, 'installer', 'instaler'));
    await svc(h).run({ kind: 'page', path: SETUP }).result;
    expect(listed(h, SETUP, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['instaler', 'github']);
    expect(h.host.fs.readText(SETUP)).toBe(SETUP_MD);
    expect(svc(h).state.get().stale).toBe(false);
  });

  it('cancel goes back to the state before; a new run cancels the one going on; the worker stays usable', async () => {
    const files: Record<RelPath, string> = { '.gitedit/config.yml': CONFIG };
    for (let i = 0; i < 150; i++)
      files[`docs/p${String(i).padStart(3, '0')}.md`] = `# Page ${i}\n\nSome text with a mistaek and [next](p${String(i + 1).padStart(3, '0')}.md).\n`;
    const h = await open(files);
    svc(h).cancel(); // nothing to cancel
    const first = svc(h).run({ kind: 'all' });
    expect(svc(h).state.get().status).toBe('running');
    svc(h).cancel();
    expect(svc(h).state.get()).toMatchObject({ status: 'none', progress: null, lastRun: null });
    await expect(first.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(first.state.get()).toBe('cancelled');

    await svc(h).run({ kind: 'page', path: 'docs/p000.md' }).result;
    const done = svc(h).state.get();
    expect(done.status).toBe('done');
    const a = svc(h).run({ kind: 'all' });
    const b = svc(h).run({ kind: 'page', path: 'docs/p001.md' });
    await expect(a.result).rejects.toMatchObject({ code: 'CANCELLED' });
    await b.result;
    expect(svc(h).state.get().lastRun?.scope).toEqual({ kind: 'page', path: 'docs/p001.md' });
    expect(listed(h, 'docs/p001.md', 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['mistaek']);
    // A cancelled run leaves no error toast.
    expect(h.services.tasks.list.get().filter((t) => t.error && t.error.code !== 'CANCELLED')).toEqual([]);

    // Cancelling a run started after a finished one goes back to "done" with the finished run.
    const c = svc(h).run({ kind: 'all' });
    svc(h).cancel();
    await expect(c.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(svc(h).state.get()).toMatchObject({ status: 'done', lastRun: { scope: { kind: 'page', path: 'docs/p001.md' } } });
    await runAll(h);
    expect(svc(h).state.get().lastRun?.pageCount).toBe(150);
  });

  it('reports progress on the task and in the state while a long run goes on', async () => {
    const files: Record<RelPath, string> = { '.gitedit/config.yml': CONFIG };
    for (let i = 0; i < 300; i++) files[`docs/p${String(i).padStart(3, '0')}.md`] = `# Page ${i}\n\n${'Some text with a mistaek. '.repeat(40)}\n`;
    const h = await open(files);
    const states: { done: number; total: number }[] = [];
    svc(h).state.subscribe((s) => s.progress && states.push(s.progress));
    const task = svc(h).run({ kind: 'all' });
    const reports: { completed?: number; total?: number; message?: string }[] = [];
    task.progress.subscribe((p) => reports.push(p));
    await task.result;
    expect(states.length).toBeGreaterThan(1);
    expect(states.every((p) => p.total === 300)).toBe(true);
    expect(Math.max(...states.map((p) => p.done))).toBeGreaterThan(0);
    expect(reports.some((r) => r.total === 300 && /^Checked \d+ of 300 pages$/.test(r.message ?? ''))).toBe(true);
    // 300 pages with the real dictionaries: beside the other suites of test:all this took longer than the default 5 s.
  }, 30_000);

  it('rejects with NO_REPOSITORY without a repository and resets when the repository closes', async () => {
    current = await createHarness(FILES);
    const h = current;
    await expect(svc(h).run({ kind: 'all' }).result).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    expect(svc(h).state.get().status).toBe('none');
    await expect(svc(h).applyFix('x', 0)).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await expect(svc(h).autofix(['x'])).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await expect(svc(h).ignore('x', 'once')).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await expect(svc(h).addWord('x', 'project')).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await expect(svc(h).suggestions('x')).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await expect(svc(h).setExternalLinks(true)).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    // The personal dictionary works without a repository.
    await svc(h).setPersonalWords(['Zorblax']);
    expect(svc(h).personalWords.get()).toEqual(['Zorblax']);

    await h.services.repositories.open(ROOT);
    await runAll(h);
    expect(listed(h).length).toBeGreaterThan(0);
    await h.services.repositories.close();
    expect(svc(h).state.get()).toMatchObject({ status: 'none', problems: [], lastRun: null, stale: false });
  });

  it('"Clear all" empties the list without ignoring anything; the next run finds the problems again', async () => {
    const h = await open();
    await runAll(h);
    const count = listed(h).length;
    const finished = svc(h).state.get().lastRun;
    const page = svc(h).forPage(DEPLOY);
    svc(h).clear();
    expect(svc(h).state.get()).toMatchObject({ status: 'cleared', problems: [], stale: false, languagesMissing: [] });
    expect(svc(h).state.get().lastRun).toBe(finished);
    expect(page.get()).toEqual([]);
    await svc(h).rerun().result;
    expect(listed(h)).toHaveLength(count);
  });
});

describe('problems follow edits (FR-CHECK-03)', () => {
  it('re-anchors through an open editor’s edits; the list is stale until the text is back', async () => {
    const h = await open();
    await runAll(h);
    const page = svc(h).forPage(DEPLOY);
    expect(svc(h).forPage(DEPLOY)).toBe(page);
    expect(page.get()).toEqual(listed(h, DEPLOY));
    const s = await h.services.pages.openEditor(DEPLOY);
    expect(svc(h).state.get().stale).toBe(false);
    const recieve = one(h, DEPLOY, 'spelling/misspelled', 'recieve');

    const text1 = type(s, DEPLOY_MD, at(DEPLOY_MD, 'We ', 'Today we '));
    // Batched: nothing moves on the typing path.
    expect(one(h, DEPLOY, 'spelling/misspelled', 'recieve')).toBe(recieve);
    await eventually(() => expect(one(h, DEPLOY, 'spelling/misspelled', 'recieve').from).toBe(text1.indexOf('recieve')));
    const moved = one(h, DEPLOY, 'spelling/misspelled', 'recieve');
    expect(moved).toMatchObject({ id: recieve.id, line: 3, column: recieve.column + 'Today we '.length - 'We '.length, status: 'open' });
    // The fixes moved along with the problem.
    expect(moved.fixes[0]!.edits).toEqual([{ from: moved.from, to: moved.to, insert: 'receive' }]);
    anchoredIn(listed(h, DEPLOY), text1);
    expect(svc(h).state.get().stale).toBe(true);
    expect(page.get()).toEqual(listed(h, DEPLOY));
    // Pages that did not change keep their arrays.
    const setup = svc(h).forPage(SETUP).get();

    // Typed back: the page is as it was checked.
    type(s, text1, at(text1, 'Today we ', 'We '));
    await eventually(() => expect(svc(h).state.get().stale).toBe(false));
    expect(one(h, DEPLOY, 'spelling/misspelled', 'recieve')).toMatchObject({ from: recieve.from, column: recieve.column, status: 'open' });
    expect(svc(h).forPage(SETUP).get()).toBe(setup);
  });

  it('a problem whose text was edited away is outdated, and opens again when the text is back', async () => {
    const h = await open();
    await runAll(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    const text1 = type(s, DEPLOY_MD, at(DEPLOY_MD, 'teh ', ''));
    await eventually(() => expect(listed(h, DEPLOY).find((p) => p.id === teh.id)?.status).toBe('outdated'));
    expect(
      listed(h, DEPLOY)
        .filter((p) => p.status === 'open')
        .map((p) => p.quote.exact),
    ).toEqual(['recieve', 'the the', 'Github', '[missing](missing.md)']);
    anchoredIn(listed(h, DEPLOY), text1);
    await expect(svc(h).applyFix(teh.id, 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    // Text added above while it is outdated, then the word typed back: it opens again where it is now, and its fix fits.
    const text2 = type(s, text1, { from: 0, to: 0, insert: 'Intro.\n' });
    const back = teh.from + 'Intro.\n'.length;
    const text3 = type(s, text2, { from: back, to: back, insert: 'teh ' });
    await eventually(() => expect(listed(h, DEPLOY).find((p) => p.id === teh.id)).toMatchObject({ status: 'open', from: back, line: teh.line + 1 }));
    anchoredIn(listed(h, DEPLOY), text3);
    await svc(h).applyFix(teh.id, 0);
    expect(bufferOf(h, DEPLOY)).toBe(text3.replace('teh', 'the'));
  });

  it('a file changed on disk is re-read: its problems move, the list is stale', async () => {
    const h = await open();
    await runAll(h);
    const github = one(h, SETUP, 'spelling/misspelled', 'github');
    const next = '# Setup\n\nFirst read this.\n\nRun the the installer from github.\n';
    await h.host.writeExternal(SETUP, next);
    await eventually(() => expect(one(h, SETUP, 'spelling/misspelled', 'github')).toMatchObject({ id: github.id, from: next.indexOf('github'), line: 5 }));
    expect(svc(h).state.get().stale).toBe(true);
    anchoredIn(listed(h, SETUP), next);
  });

  it('a new file makes the list stale; a deleted page’s problems are outdated', async () => {
    const h = await open();
    await runAll(h);
    await h.host.writeExternal('docs/guides/new.md', '# New\n');
    await eventually(() => expect(svc(h).state.get().stale).toBe(true));
    await runAll(h);
    expect(svc(h).state.get().stale).toBe(false);
    await h.host.fs.remove(SETUP);
    await eventually(() => expect(listed(h, SETUP).map((p) => p.status)).toEqual(['outdated', 'outdated']));
    expect(svc(h).state.get().stale).toBe(true);
    // The next "All pages" run drops the page.
    await runAll(h);
    expect(listed(h, SETUP)).toEqual([]);
  });

  it('checking one page after the file list changed leaves the other pages out of date', async () => {
    const h = await open();
    await runAll(h);
    await h.host.writeExternal('docs/guides/new.md', '# New\n');
    await eventually(() => expect(svc(h).state.get().stale).toBe(true));
    // Deploy is checked against the new list; the other pages were checked against the old one (their links).
    await svc(h).run({ kind: 'page', path: DEPLOY }).result;
    expect(svc(h).state.get().stale).toBe(true);
    await runAll(h);
    expect(svc(h).state.get().stale).toBe(false);
  });

  describe('changes in two distant places, known only as texts', () => {
    const LONG = 'docs/guides/long.md';
    const filler = (n: number) => 'The quick brown fox jumps over the lazy dog.\n'.repeat(Math.ceil(n / 45));
    const LONG_MD = `# Long\n\nWe recieve mail.\n\n${filler(2800)}\nKeep seperate notes.\n\n${filler(2800)}\nRead teh end.\n`;
    const LONG_FILES = { ...FILES, [LONG]: LONG_MD };
    /** The title and the last line change: more than 2,000 characters apart. */
    const twoPlaces = (t: string) => t.replace('# Long', '# Long page').replace('Read teh end.', 'Read teh end all.');
    const misspelledIn = (h: Harness, text: string) => {
      const list = listed(h, LONG, 'spelling/misspelled');
      expect(list.map((p) => `${p.quote.exact} ${p.status}`)).toEqual(['recieve open', 'seperate open', 'teh open']);
      anchoredIn(list, text);
    };

    it('an open page reloaded from disk', async () => {
      const h = await open(LONG_FILES);
      await runAll(h);
      await h.services.pages.openEditor(LONG);
      const next = twoPlaces(LONG_MD);
      await h.host.writeExternal(LONG, next);
      await eventually(() => expect(bufferOf(h, LONG)).toBe(next));
      await sleep(FLUSH_WAIT);
      // Regression: "recieve" and "seperate" became outdated (one hunk from the title to the last line).
      misspelledIn(h, next);
    });

    it('a closed page changed outside twice', async () => {
      const h = await open(LONG_FILES);
      await runAll(h);
      const t1 = LONG_MD.replace('We recieve', 'We do recieve');
      await h.host.writeExternal(LONG, t1);
      await eventually(() => expect(one(h, LONG, 'spelling/misspelled', 'recieve').from).toBe(t1.indexOf('recieve')));
      const t2 = twoPlaces(t1);
      await h.host.writeExternal(LONG, t2);
      await eventually(() => expect(one(h, LONG, 'spelling/misspelled', 'teh').from).toBe(t2.indexOf('teh')));
      await sleep(FLUSH_WAIT);
      misspelledIn(h, t2);
    });

    it('typing in two places while a run goes on (the run’s results are moved to the text now)', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reached = false;
      current = await createHarness(LONG_FILES, {
        checks: {
          loadBundledDictionary: async (lang: string) => {
            reached = true;
            await gate;
            return bundledEnglish(lang);
          },
        },
      });
      const h = current;
      expect((await h.services.repositories.open(ROOT)).kind).toBe('opened');
      const s = await h.services.pages.openEditor(LONG);
      const task = svc(h).run({ kind: 'all' });
      await eventually(() => expect(reached).toBe(true));
      const t1 = type(s, LONG_MD, { from: '# Long'.length, to: '# Long'.length, insert: ' page' });
      const end = t1.indexOf('Read teh end') + 'Read teh end'.length;
      const t2 = type(s, t1, { from: end, to: end, insert: ' all' });
      await sleep(FLUSH_WAIT);
      release();
      await task.result;
      misspelledIn(h, t2);
    });
  });

  it('"Run again" covers the pages that may be out of date, also pages an earlier run checked', async () => {
    const h = await open();
    await runAll(h);
    await svc(h).run({ kind: 'page', path: SETUP }).result;
    expect(svc(h).state.get()).toMatchObject({ stale: false, rerunScope: { kind: 'page', path: SETUP } });
    // A page of the earlier "All pages" run changes on disk.
    await h.host.writeExternal(DEPLOY, `Intro.\n\n${DEPLOY_MD}`);
    await eventually(() => expect(svc(h).state.get()).toMatchObject({ stale: true, rerunScope: { kind: 'page', path: DEPLOY } }));
    await svc(h).rerun().result;
    // Regression: "Run again" checked the setup page again and the list stayed "may be out of date".
    expect(svc(h).state.get()).toMatchObject({ status: 'done', stale: false, lastRun: { scope: { kind: 'page', path: DEPLOY } } });
    // A page that is gone: only "All pages" drops it.
    await h.host.fs.remove(SETUP);
    await eventually(() => expect(svc(h).state.get()).toMatchObject({ stale: true, rerunScope: { kind: 'all' } }));
    await svc(h).rerun().result;
    expect(svc(h).state.get()).toMatchObject({ stale: false, lastRun: { scope: { kind: 'all' } } });
    expect(listed(h, SETUP)).toEqual([]);
  });

  it('an open page whose file is deleted keeps its problems (the editor has the text); closing the editor makes them outdated', async () => {
    const h = await open();
    await runAll(h);
    const s = await h.services.pages.openEditor(SETUP);
    const text1 = type(s, SETUP_MD, at(SETUP_MD, 'Run', 'Now run'));
    await h.host.fs.remove(SETUP);
    await eventually(() => expect(s.state.get().deleted).toBe(true));
    await eventually(() => expect(svc(h).state.get().stale).toBe(true));
    await sleep(FLUSH_WAIT);
    expect(listed(h, SETUP).map((p) => [p.quote.exact, p.status])).toEqual([
      ['the the', 'open'],
      ['github', 'open'],
    ]);
    anchoredIn(listed(h, SETUP), text1);
    await s.close();
    await eventually(() => expect(listed(h, SETUP).map((p) => p.status)).toEqual(['outdated', 'outdated']));
    expect(h.errors).toEqual([]);
  });

  it('the editor writes what is typed (D-36): after closing, the problems stay on the written text, and reopening reads it', async () => {
    const h = await open();
    await runAll(h);
    const s = await h.services.pages.openEditor(SETUP);
    const text1 = type(s, SETUP_MD, at(SETUP_MD, 'Run', 'First, run'));
    await eventually(() => expect(one(h, SETUP, 'spelling/misspelled', 'github').from).toBe(text1.indexOf('github')));
    await s.close();
    expect(h.host.fs.readText(SETUP)).toBe(text1);
    await sleep(FLUSH_WAIT);
    expect(one(h, SETUP, 'spelling/misspelled', 'github').from).toBe(text1.indexOf('github'));
    const again = await h.services.pages.openEditor(SETUP);
    expect(again.initial.text).toBe(text1);
    expect(one(h, SETUP, 'spelling/misspelled', 'github').from).toBe(text1.indexOf('github'));
    expect(svc(h).state.get().stale).toBe(true);
  });
});

describe('checks while typing (F31, FR-CHECK-23, D-57)', () => {
  const liveOn = (h: Harness, on = true) => h.services.settings.update({ checksWhileTyping: on });
  const words = (h: Harness, page: RelPath) => listed(h, page, 'spelling/misspelled').map((p) => p.quote.exact);

  it('is off by default: an open page is not checked', async () => {
    const h = await open();
    expect(h.services.settings.value.get().checksWhileTyping).toBe(false);
    const s = await h.services.pages.openEditor(DEPLOY);
    type(s, DEPLOY_MD, at(DEPLOY_MD, 'We ', 'Wee '));
    await sleep(LIVE_DELAY_MS + 300);
    expect(svc(h).state.get().problems).toEqual([]);
  });

  it('checks the open page with the live rules when it opens and after each pause in typing; no run, nothing stale', async () => {
    const h = await open();
    await liveOn(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['recieve', 'Github', 'teh']));
    // Only the live rules: the broken link waits for a run.
    expect(listed(h, DEPLOY).map((p) => p.rule)).toEqual(['spelling/misspelled', 'spelling/repeated-word', 'spelling/misspelled', 'spelling/misspelled']);
    expect(svc(h).state.get()).toMatchObject({ status: 'none', lastRun: null, stale: false });
    const ids = listed(h, DEPLOY).map((p) => p.id);
    // A new misspelling shows after the pause; fixing one by typing takes it away; ids of the others stay.
    const text1 = type(s, DEPLOY_MD, at(DEPLOY_MD, 'requests', 'requests quikly'));
    const text2 = type(s, text1, at(text1, 'recieve', 'receive'));
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['quikly', 'Github', 'teh']));
    anchoredIn(listed(h, DEPLOY), text2);
    expect(
      listed(h, DEPLOY)
        .filter((p) => ids.includes(p.id))
        .map((p) => p.quote.exact),
    ).toEqual(['the the', 'Github', 'teh']);
    expect(svc(h).state.get()).toMatchObject({ status: 'none', stale: false });
    // Pages without an editor are not checked.
    expect(listed(h, SETUP)).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('a conflict marker typed into the page is found; possible secrets too', async () => {
    const h = await open();
    await liveOn(h);
    const s = await h.services.pages.openEditor(SETUP);
    await eventually(() => expect(words(h, SETUP)).toEqual(['github']));
    const key = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const end = SETUP_MD.length;
    type(s, SETUP_MD, { from: end, to: end, insert: `\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n\nToken ${key}\n` });
    await eventually(() => expect(listed(h, SETUP, 'safety/conflict-marker')).toHaveLength(1));
    expect(listed(h, SETUP, 'safety/secret')).toHaveLength(1);
  });

  it('after a run, only the live rules’ problems are replaced: the others stay and follow the edits', async () => {
    const h = await open();
    await runAll(h);
    await liveOn(h);
    const link = one(h, DEPLOY, 'link/broken-internal');
    const s = await h.services.pages.openEditor(DEPLOY);
    const text1 = type(s, DEPLOY_MD, { from: 0, to: 0, insert: 'Intro withh typo.\n\n' });
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['withh', 'recieve', 'Github', 'teh']));
    const moved = one(h, DEPLOY, 'link/broken-internal');
    expect(moved.id).toBe(link.id);
    expect(moved.status).toBe('open');
    anchoredIn(listed(h, DEPLOY), text1);
    // The page was changed after its run: the other rules may be out of date.
    expect(svc(h).state.get()).toMatchObject({ status: 'done', stale: true });
  });

  it('turning it off drops the pages only checked while typing; a run’s pages keep their problems', async () => {
    const h = await open();
    await svc(h).run({ kind: 'page', path: SETUP }).result;
    await liveOn(h);
    await h.services.pages.openEditor(SETUP);
    await h.services.pages.openEditor(DEPLOY);
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['recieve', 'Github', 'teh']));
    expect(svc(h).state.get().rerunScope).toEqual({ kind: 'page', path: SETUP });
    await liveOn(h, false);
    await eventually(() => expect(listed(h, DEPLOY)).toEqual([]));
    expect(words(h, SETUP)).toEqual(['github']);
    // Turned on again: the open pages are checked at once.
    await liveOn(h);
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['recieve', 'Github', 'teh']));
  });

  it('"Clear all" empties the list; the next pause in typing checks the page again', async () => {
    const h = await open();
    await liveOn(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    await eventually(() => expect(words(h, DEPLOY)).toHaveLength(3));
    svc(h).clear();
    expect(svc(h).state.get()).toMatchObject({ status: 'cleared', problems: [] });
    await sleep(LIVE_DELAY_MS + 300);
    expect(listed(h, DEPLOY)).toEqual([]);
    type(s, DEPLOY_MD, at(DEPLOY_MD, 'We ', 'Wwe '));
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['Wwe', 'recieve', 'Github', 'teh']));
    expect(svc(h).state.get().status).toBe('cleared');
  });

  it('a fix from the card applies to a problem found while typing', async () => {
    const h = await open();
    await liveOn(h);
    await h.services.pages.openEditor(DEPLOY);
    await eventually(() => expect(words(h, DEPLOY)).toHaveLength(3));
    const twice = one(h, DEPLOY, 'spelling/repeated-word');
    await svc(h).applyFix(twice.id, 0);
    expect(bufferOf(h, DEPLOY)).toBe(DEPLOY_MD.replace('the the', 'the'));
    expect(listed(h, DEPLOY, 'spelling/repeated-word')).toEqual([]);
    await sleep(LIVE_DELAY_MS + 300);
    expect(listed(h, DEPLOY, 'spelling/repeated-word')).toEqual([]);
    expect(svc(h).state.get().stale).toBe(false);
  });

  it('closing the editor drops a page only checked while typing; a run’s page keeps its problems', async () => {
    const h = await open();
    await svc(h).run({ kind: 'page', path: SETUP }).result;
    await liveOn(h);
    const setup = await h.services.pages.openEditor(SETUP);
    const deploy = await h.services.pages.openEditor(DEPLOY);
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['recieve', 'Github', 'teh']));
    await deploy.close();
    await eventually(() => expect(listed(h, DEPLOY)).toEqual([]));
    await setup.close();
    await sleep(FLUSH_WAIT);
    expect(words(h, SETUP)).toEqual(['github']);
    expect(h.errors).toEqual([]);
  });

  it('a problem dismissed with "Ignore once" stays away after the next pause in typing', async () => {
    const h = await open();
    await liveOn(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['recieve', 'Github', 'teh']));
    await svc(h).ignore(one(h, DEPLOY, 'spelling/misspelled', 'teh').id, 'once');
    type(s, DEPLOY_MD, at(DEPLOY_MD, 'We ', 'Wwe '));
    await eventually(() => expect(words(h, DEPLOY)).toEqual(['Wwe', 'recieve', 'Github']));
    await sleep(LIVE_DELAY_MS + 300);
    expect(words(h, DEPLOY)).toEqual(['Wwe', 'recieve', 'Github']);
  });
});

describe('fixes (FR-CHECK-08, FR-CHECK-09)', () => {
  it('open page: one undoable editor change (incoming "fix"), written like any edit (D-36); the page stays fresh', async () => {
    const h = await open();
    await runAll(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    const incoming: { edits: readonly TextEdit[]; text: string; reason: string; addToHistory: boolean }[] = [];
    s.incoming.subscribe((e) => incoming.push(e));
    const toasts = notes(h);
    const p = one(h, DEPLOY, 'spelling/repeated-word');
    await svc(h).applyFix(p.id, 0);
    const fixed = DEPLOY_MD.replace('the the', 'the');
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ text: fixed, reason: 'fix', addToHistory: true });
    expect(applyEdits(DEPLOY_MD, incoming[0]!.edits)).toBe(fixed);
    await eventually(() => expect(h.host.fs.readText(DEPLOY)).toBe(fixed));
    expect(listed(h, DEPLOY).some((v) => v.id === p.id)).toBe(false);
    anchoredIn(listed(h, DEPLOY), fixed);
    expect(svc(h).state.get().stale).toBe(false);
    expect(toasts).toEqual([]);
    // A spelling suggestion, then an index that does not exist.
    const recieve = one(h, DEPLOY, 'spelling/misspelled', 'recieve');
    await svc(h).applyFix(recieve.id, 0);
    expect(incoming[1]!.text).toBe(fixed.replace('recieve', 'receive'));
    await expect(svc(h).applyFix(one(h, DEPLOY, 'spelling/misspelled', 'teh').id, 7)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(svc(h).applyFix('no-such-problem', 0)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(svc(h).state.get().stale).toBe(false);
  });

  it('closed page: one workspace edit with Undo; undo brings the text back and the list is out of date', async () => {
    const h = await open();
    await runAll(h);
    const toasts = notes(h);
    const p = one(h, SETUP, 'spelling/repeated-word');
    const github = one(h, SETUP, 'spelling/misspelled', 'github');
    await svc(h).applyFix(p.id, 0);
    expect(h.host.fs.readText(SETUP)).toBe('# Setup\n\nRun the installer from github.\n');
    const toast = toasts.find((n) => n.action?.kind === 'undo-edit');
    expect(toast).toMatchObject({ kind: 'success', message: 'Fixed 1 problem in Setup', action: { label: 'Undo' } });
    // The other problem moved with the fix; nothing is stale.
    expect(one(h, SETUP, 'spelling/misspelled', 'github')).toMatchObject({ id: github.id, from: github.from - 4, column: github.column - 4 });
    expect(svc(h).state.get().stale).toBe(false);
    // Its fix still applies (verified against the file).
    await svc(h).applyFix(github.id, 0);
    expect(h.host.fs.readText(SETUP)).toBe('# Setup\n\nRun the installer from GitHub.\n');
    expect(listed(h, SETUP)).toEqual([]);
    await h.services.workspace.undo(toasts.filter((n) => n.action?.kind === 'undo-edit').at(-1)!.action!.targetId);
    expect(h.host.fs.readText(SETUP)).toBe('# Setup\n\nRun the installer from github.\n');
    await eventually(() => expect(svc(h).state.get().stale).toBe(true));
    // The undone fix's problem is listed again (B8).
    await eventually(() => expect(listed(h, SETUP).map((v) => `${v.id} ${v.status} ${v.from}`)).toEqual([`${github.id} open ${github.from - 4}`]));
    expect(h.errors).toEqual([]);
  });

  it('open page: an undo of a fix lists the problem again where it was, a redo removes it again (B8)', async () => {
    const h = await open();
    await runAll(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    await svc(h).applyFix(teh.id, 0);
    const fixed = bufferOf(h, DEPLOY);
    const word = fixed.slice(teh.from, teh.to + fixed.length - DEPLOY_MD.length);
    expect(fixed).toBe(DEPLOY_MD.replace(' teh ', ` ${word} `));
    expect(listed(h, DEPLOY).some((v) => v.id === teh.id)).toBe(false);
    // What the editor's undo and redo send.
    const undo = () => type(s, fixed, { from: teh.from, to: teh.from + word.length, insert: 'teh' });
    const redo = () => type(s, DEPLOY_MD, { from: teh.from, to: teh.to, insert: word });
    undo();
    await eventually(() =>
      expect(listed(h, DEPLOY).find((v) => v.id === teh.id)).toMatchObject({ status: 'open', from: teh.from, to: teh.to, line: teh.line }),
    );
    anchoredIn(listed(h, DEPLOY), DEPLOY_MD);
    redo();
    await eventually(() => expect(listed(h, DEPLOY).some((v) => v.id === teh.id)).toBe(false));
    // Gone, not outdated: the other problems are all open.
    expect(listed(h, DEPLOY).every((v) => v.status === 'open')).toBe(true);
    anchoredIn(listed(h, DEPLOY), fixed);
    undo();
    await eventually(() => expect(listed(h, DEPLOY).find((v) => v.id === teh.id)?.status).toBe('open'));
    // Its fix applies again.
    await svc(h).applyFix(teh.id, 0);
    expect(bufferOf(h, DEPLOY)).toBe(fixed);
    expect(listed(h, DEPLOY).some((v) => v.id === teh.id)).toBe(false);
    expect(h.errors).toEqual([]);
  });

  it('closed page: a fix whose text changed on disk is refused (CONFLICT) and nothing is written', async () => {
    const h = await open();
    await runAll(h);
    const p = one(h, SETUP, 'spelling/repeated-word');
    // Written behind the app's back, before the watcher reports it.
    h.host.fs.writeText(SETUP, '# Setup\n\nRun the installer.\n');
    await expect(svc(h).applyFix(p.id, 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.host.fs.readText(SETUP)).toBe('# Setup\n\nRun the installer.\n');
    expect(listed(h, SETUP).find((v) => v.id === p.id)?.status).toBe('outdated');
    await eventually(() => expect(svc(h).state.get().stale).toBe(true));
  });

  it('closed page: a fix still applies where its text moved; a change the fix read first still makes the list out of date', async () => {
    const h = await open();
    await runAll(h);
    const p = one(h, SETUP, 'spelling/repeated-word');
    const github = one(h, SETUP, 'spelling/misspelled', 'github');
    const next = '# Setup\n\nFirst read this.\n\nRun the the installer from github.\n';
    // Written behind the app's back: the fix reads the new file before the watcher reports the change.
    h.host.fs.writeText(SETUP, next);
    await svc(h).applyFix(p.id, 0);
    const fixed = next.replace('the the', 'the');
    expect(h.host.fs.readText(SETUP)).toBe(fixed);
    expect(one(h, SETUP, 'spelling/misspelled', 'github')).toMatchObject({ id: github.id, from: fixed.indexOf('github'), line: 5, status: 'open' });
    // The page changed after the check (before the fix read it): the list may be out of date.
    await eventually(() => expect(svc(h).state.get().stale).toBe(true));
    await sleep(FLUSH_WAIT);
    expect(svc(h).state.get().stale).toBe(true);
    expect(h.errors).toEqual([]);
  });

  it('Autofix: open pages one editor change each, closed pages one workspace edit; counts fixed and skipped', async () => {
    const h = await open();
    await runAll(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    const incoming: string[] = [];
    s.incoming.subscribe((e) => incoming.push(e.reason));
    const toasts = notes(h);
    const auto = listed(h).filter((p) => p.fixes.some((f) => f.autofix));
    expect(auto.map((p) => [p.page, p.quote.exact])).toEqual([
      [DEPLOY, 'the the'],
      [DEPLOY, 'Github'],
      [HOSTING, 'Github'],
      [HOSTING, 'Github'],
      [HOSTING, 'Github'],
      [SETUP, 'the the'],
      [SETUP, 'github'],
      [STRICT, 'A a'],
      [STRICT, 'with with'],
    ]);
    const noAutofix = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    const r = await svc(h).autofix([...auto.map((p) => p.id), noAutofix.id, 'gone']);
    expect(r).toEqual({ fixed: 9, skipped: 0 });
    expect(incoming).toEqual(['fix']);
    expect(bufferOf(h, DEPLOY)).toBe('# Deploy\n\nWe recieve the requests on GitHub.\n\nSee [missing](missing.md) and teh [setup](setup.md).\n');
    // The open page writes its fixes like any edit (D-36).
    await eventually(() => expect(h.host.fs.readText(DEPLOY)).toBe(bufferOf(h, DEPLOY)));
    expect(h.host.fs.readText(SETUP)).toBe('# Setup\n\nRun the installer from GitHub.\n');
    expect(h.host.fs.readText(HOSTING)).toBe('# Hosting\n\nGitHub, GitHub and GitHub host it.\n');
    expect(h.host.fs.readText(STRICT)).toContain('A page with words.');
    expect(toasts.filter((n) => n.action?.kind === 'undo-edit').map((n) => n.message)).toEqual(['Fixed 7 problems in 3 pages']);
    expect(listed(h).filter((p) => p.fixes.some((f) => f.autofix))).toEqual([]);
    expect(svc(h).state.get().stale).toBe(false);
    anchoredIn(listed(h, DEPLOY), bufferOf(h, DEPLOY));
  });

  it('Autofix skips the fixes of a closed page that changed while they were prepared and fixes the other pages', async () => {
    const h = await open();
    await runAll(h);
    const ids = [...listed(h, SETUP), ...listed(h, HOSTING)].filter((p) => p.fixes.some((f) => f.autofix)).map((p) => p.id);
    expect(ids).toHaveLength(5);
    const toasts = notes(h);
    const ws = h.services.workspace as { plan: typeof h.services.workspace.plan };
    const plan = ws.plan.bind(h.services.workspace);
    let calls = 0;
    const theirs = '# Setup\n\nRun the the installer from github today.\n';
    ws.plan = async (request) => {
      // Someone saves Setup between reading it and planning the fixes.
      if (calls++ === 0) h.host.fs.writeText(SETUP, theirs);
      return plan(request);
    };
    expect(await svc(h).autofix(ids)).toEqual({ fixed: 3, skipped: 2 });
    expect(calls).toBe(2);
    expect(h.host.fs.readText(SETUP)).toBe(theirs);
    expect(h.host.fs.readText(HOSTING)).toBe('# Hosting\n\nGitHub, GitHub and GitHub host it.\n');
    expect(toasts.filter((n) => n.action?.kind === 'undo-edit').map((n) => n.message)).toEqual(['Fixed 3 problems in Hosting']);
    expect(listed(h, HOSTING)).toEqual([]);
    expect(listed(h, SETUP).map((p) => p.quote.exact)).toEqual(['the the', 'github']);
  });

  it('Autofix skips outdated problems; "Change all on this page" fixes every problem with the same message', async () => {
    const h = await open();
    await runAll(h);
    const s = await h.services.pages.openEditor(DEPLOY);
    const repeated = one(h, DEPLOY, 'spelling/repeated-word');
    type(s, DEPLOY_MD, at(DEPLOY_MD, 'the the', 'these'));
    const github = one(h, DEPLOY, 'spelling/misspelled', 'Github');
    expect(await svc(h).autofix([repeated.id, github.id])).toEqual({ fixed: 1, skipped: 1 });
    expect(bufferOf(h, DEPLOY)).toContain('requests on GitHub.');

    const hosting = listed(h, HOSTING, 'spelling/misspelled');
    expect(hosting).toHaveLength(3);
    expect(await svc(h).applyAllOnPage(hosting[1]!.id)).toEqual({ fixed: 3, skipped: 0 });
    expect(h.host.fs.readText(HOSTING)).toBe('# Hosting\n\nGitHub, GitHub and GitHub host it.\n');
  });

  it('"More suggestions…" adds full suggestions to the problem’s fixes; applyFix applies any of them', async () => {
    const h = await open();
    await runAll(h);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    expect(teh.fixes.map((f) => f.label)).toEqual(['the', 'Te', 'ten']);
    const fixes = await svc(h).suggestions(teh.id);
    expect(fixes.slice(0, 3)).toEqual(teh.fixes);
    expect(fixes.length).toBeGreaterThan(3);
    expect(fixes.length).toBeLessThanOrEqual(10);
    expect(new Set(fixes.map((f) => f.label)).size).toBe(fixes.length);
    for (const f of fixes.slice(3)) expect(f).toEqual({ label: f.label, edits: [{ from: teh.from, to: teh.to, insert: f.label }], autofix: false });
    expect(one(h, DEPLOY, 'spelling/misspelled', 'teh').fixes).toEqual(fixes);
    const last = fixes.length - 1;
    await svc(h).applyFix(teh.id, last);
    expect(h.host.fs.readText(DEPLOY)).toBe(DEPLOY_MD.replace('teh', fixes[last]!.label));
    // Other problems: their fixes as they are.
    const link = one(h, DEPLOY, 'link/broken-internal');
    expect(await svc(h).suggestions(link.id)).toBe(link.fixes);
  });
});

describe('actions taken while a run goes on (they win over its results)', () => {
  /** A root README: "All pages" reads it late (link counts), after the pages were checked. */
  const RUN_FILES = { ...FILES, 'README.md': '# Root\n\nSee [docs](docs/README.md).\n' };

  /**
   * Holds the checks worker's read of the pages (`'pages'`: after it got their bytes) or its late read of the root
   * README (`'late'`: the pages are checked by then), so an action happens while the run goes on.
   */
  function hold(h: Harness, when: 'pages' | 'late') {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const api = h.host.api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const read = api['fsReadMany']!;
    let armed = true;
    api['fsReadMany'] = async (...args: unknown[]) => {
      const paths = args[1] as readonly string[];
      const hit = paths.includes(when === 'pages' ? DEPLOY : 'README.md');
      if (!armed || !hit) return read(...args);
      armed = false;
      const result = await read(...args);
      entered();
      await released;
      return result;
    };
    return { inside, release };
  }

  /** Runs "All pages" with `action` taken while the run is held; returns once the run (and what follows it) is done. */
  async function during(h: Harness, when: 'pages' | 'late', action: () => Promise<unknown>) {
    const gate = hold(h, when);
    const task = runAll(h);
    await gate.inside;
    await action();
    gate.release();
    await task;
    await sleep(FLUSH_WAIT);
  }

  it('"Ignore once"', async () => {
    const h = await open(RUN_FILES);
    await runAll(h);
    await during(h, 'pages', () => svc(h).ignore(one(h, DEPLOY, 'spelling/misspelled', 'teh').id, 'once'));
    // Regression: the run brought "teh" back as an open problem.
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github']);
    expect(svc(h).state.get()).toMatchObject({ status: 'done', stale: false });
  });

  it('a fix of a page without an editor', async () => {
    const h = await open(RUN_FILES);
    await runAll(h);
    await during(h, 'pages', () => svc(h).applyFix(one(h, SETUP, 'spelling/repeated-word').id, 0));
    const text = h.host.fs.readText(SETUP);
    expect(text).toBe('# Setup\n\nRun the installer from github.\n');
    // Regression: "the the" was listed again, open, at its old place (its fix then failed with CONFLICT).
    await eventually(() => expect(listed(h, SETUP).map((p) => p.rule)).toEqual(['spelling/misspelled']));
    anchoredIn(listed(h, SETUP), text);
    expect(svc(h).state.get().stale).toBe(false);
  });

  it('a fix of a page open in an editor', async () => {
    const h = await open(RUN_FILES);
    await runAll(h);
    await h.services.pages.openEditor(SETUP);
    await during(h, 'pages', () => svc(h).applyFix(one(h, SETUP, 'spelling/repeated-word').id, 0));
    const text = bufferOf(h, SETUP);
    expect(text).toBe('# Setup\n\nRun the installer from github.\n');
    await eventually(() => expect(listed(h, SETUP).map((p) => `${p.rule} ${p.status}`)).toEqual(['spelling/misspelled open']));
    anchoredIn(listed(h, SETUP), text);
    expect(svc(h).state.get().stale).toBe(false);
  });

  it('"Add to project dictionary" and "Add to my dictionary"', async () => {
    const h = await open(RUN_FILES);
    await runAll(h);
    await during(h, 'late', () => svc(h).addWord(one(h, DEPLOY, 'spelling/misspelled', 'teh').id, 'project'));
    expect(parseWordList(h.host.fs.readText('.gitedit/dictionary.txt')).get('*')).toEqual(['teh']);
    // Regression: the run (which read the words before) listed "teh" again.
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github']);
    await during(h, 'late', () => svc(h).addWord(one(h, DEPLOY, 'spelling/misspelled', 'recieve').id, 'personal'));
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['Github']);
    expect(svc(h).state.get().stale).toBe(false);
  });

  it('"Turn rule off for the repository": also left out of the run, except where a page turns it on', async () => {
    const h = await open(RUN_FILES);
    await runAll(h);
    await during(h, 'pages', () => svc(h).ignore(one(h, SETUP, 'spelling/repeated-word').id, 'rule-repo'));
    // Regression: both repeated words of deploy and setup were back.
    await eventually(() => expect(listed(h, undefined, 'spelling/repeated-word').map((p) => p.page)).toEqual([STRICT, STRICT]));
    expect(svc(h).state.get().stale).toBe(false);
  });

  it('"Ignore rule on this page"', async () => {
    const h = await open(RUN_FILES);
    await runAll(h);
    await during(h, 'late', () => svc(h).ignore(one(h, DEPLOY, 'link/broken-internal').id, 'rule-page'));
    await eventually(() => expect(listed(h, DEPLOY, 'link/broken-internal')).toEqual([]));
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github', 'teh']);
    expect(svc(h).state.get().stale).toBe(false);
  });
});

describe('ignore, rules and words (FR-CHECK-08, FR-CHECK-15, FR-CHECK-19)', () => {
  it('"Ignore once" is kept in app data and hides the problem in later runs, also after reopening', async () => {
    const h = await open();
    await runAll(h);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    await svc(h).ignore(teh.id, 'once');
    expect(listed(h, DEPLOY).some((p) => p.id === teh.id)).toBe(false);
    // The quote is kept as hashes only (a quote may be a secret).
    expect(await h.host.appData.get(`repo/${REPO_ID}/checks-ignored`)).toEqual([
      {
        id: teh.id,
        rule: 'spelling/misspelled',
        page: DEPLOY,
        exactHash: quoteHash('exact', 'teh'),
        prefixHash: quoteHash('prefix', teh.quote.prefix),
        suffixHash: quoteHash('suffix', teh.quote.suffix),
      },
    ]);
    await runAll(h);
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github']);
    await h.services.repositories.close();
    await h.services.repositories.open(ROOT);
    await runAll(h);
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github']);
    // Nothing else is ignored.
    expect(listed(h, SETUP)).toHaveLength(2);
  });

  it('"Ignore once" keys of an earlier version (the quote as text) still apply and are saved again as hashes', async () => {
    const h = await open();
    await runAll(h);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    await h.services.repositories.close();
    const legacy = { id: 'pold', rule: teh.rule, page: DEPLOY, exact: 'teh', prefix: teh.quote.prefix, suffix: teh.quote.suffix };
    await h.host.appData.set(`repo/${REPO_ID}/checks-ignored`, [legacy, { broken: true }]);
    await h.services.repositories.open(ROOT);
    await runAll(h);
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github']);
    const saved = await h.host.appData.get(`repo/${REPO_ID}/checks-ignored`);
    expect(saved).toEqual([
      {
        id: 'pold',
        rule: teh.rule,
        page: DEPLOY,
        exactHash: quoteHash('exact', 'teh'),
        prefixHash: quoteHash('prefix', teh.quote.prefix),
        suffixHash: quoteHash('suffix', teh.quote.suffix),
      },
    ]);
    expect(JSON.stringify(saved)).not.toContain(teh.quote.prefix);
  });

  it('"Ignore rule on this page" writes an override into .gitedit/checks.json (created) and checks the page again', async () => {
    const h = await open();
    await runAll(h);
    const link = one(h, DEPLOY, 'link/broken-internal');
    await svc(h).ignore(link.id, 'rule-page');
    expect(JSON.parse(h.host.fs.readText('.gitedit/checks.json'))).toEqual({
      version: 1,
      overrides: [{ files: [DEPLOY], rules: { 'link/broken-internal': 'off' } }],
    });
    expect(listed(h, DEPLOY, 'link/broken-internal')).toEqual([]);
    expect(listed(h, DEPLOY)).toHaveLength(4);
    // Writing the repository's settings is not a change of the checked pages.
    await sleep(150);
    expect(svc(h).state.get().stale).toBe(false);
    // A second override on the same page extends the entry.
    await svc(h).ignore(one(h, DEPLOY, 'spelling/repeated-word').id, 'rule-page');
    expect(JSON.parse(h.host.fs.readText('.gitedit/checks.json')).overrides).toEqual([
      { files: [DEPLOY], rules: { 'link/broken-internal': 'off', 'spelling/repeated-word': 'off' } },
    ]);
  });

  it('"Turn rule off for the repository" disables it in checks.json and drops its problems except where a page turns it on', async () => {
    const h = await open({ ...FILES, '.gitedit/checks.json': '{\n  // our settings\n  "version": 1\n}\n' });
    await runAll(h);
    expect(listed(h, undefined, 'spelling/repeated-word').map((p) => p.page)).toEqual([DEPLOY, SETUP, STRICT, STRICT]);
    await svc(h).ignore(one(h, SETUP, 'spelling/repeated-word').id, 'rule-repo');
    const written = h.host.fs.readText('.gitedit/checks.json');
    expect(written).toContain('// our settings');
    expect(written).toMatch(/"rules": \{\s*"spelling\/repeated-word": "off"\s*\}/);
    expect(listed(h, undefined, 'spelling/repeated-word').map((p) => p.page)).toEqual([STRICT, STRICT]);
    // A later run agrees.
    await runAll(h);
    expect(listed(h, undefined, 'spelling/repeated-word').map((p) => p.page)).toEqual([STRICT, STRICT]);
  });

  it('a checks.json that cannot be edited safely is reported (CONFIG_INVALID) and left alone', async () => {
    const bad = '{ "overrides": 5 }\n';
    const h = await open({ ...FILES, '.gitedit/checks.json': bad });
    await runAll(h);
    await expect(svc(h).ignore(one(h, DEPLOY, 'link/broken-internal').id, 'rule-page')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(h.host.fs.readText('.gitedit/checks.json')).toBe(bad);
    expect(listed(h, DEPLOY, 'link/broken-internal')).toHaveLength(1);
  });

  it('"Add to project dictionary" writes .gitedit/dictionary.txt and re-checks spelling on every page with the word', async () => {
    const files = {
      ...FILES,
      [SETUP]: '# Setup\n\nRun Zorblax and the the installer from github.\n',
      [DEPLOY]: DEPLOY_MD.replace('We recieve', 'Zorblax and zorblax recieve'),
    };
    const h = await open(files);
    await runAll(h);
    const z = listed(h, undefined, 'spelling/misspelled').filter((p) => p.data?.word?.toLowerCase() === 'zorblax');
    expect(z.map((p) => [p.page, p.quote.exact])).toEqual([
      [DEPLOY, 'Zorblax'],
      [DEPLOY, 'zorblax'],
      [SETUP, 'Zorblax'],
    ]);
    const others = listed(h, SETUP).filter((p) => p.data?.word?.toLowerCase() !== 'zorblax');
    await svc(h).addWord(z[0]!.id, 'project');
    expect(parseWordList(h.host.fs.readText('.gitedit/dictionary.txt')).get('*')).toEqual(['Zorblax']);
    // "Zorblax" accepts the capitalised forms only (Hunspell casing): the lower-case one stays.
    expect(
      listed(h, undefined, 'spelling/misspelled')
        .filter((p) => p.data?.word?.toLowerCase() === 'zorblax')
        .map((p) => p.quote.exact),
    ).toEqual(['zorblax']);
    // The other problems of the page are the same objects.
    expect(listed(h, SETUP).filter((p) => p.rule !== 'spelling/misspelled' || p.data?.word !== 'Zorblax')).toEqual(others);
    expect(listed(h, SETUP).find((p) => p.rule === 'spelling/repeated-word')).toBe(others.find((p) => p.rule === 'spelling/repeated-word'));
    await expect(svc(h).addWord(one(h, DEPLOY, 'link/broken-internal').id, 'project')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('"Add to my dictionary" keeps the word in app data (sorted, unique) for every repository', async () => {
    const h = await open();
    await runAll(h);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    await svc(h).addWord(teh.id, 'personal');
    expect(svc(h).personalWords.get()).toEqual(['teh']);
    expect(await h.host.appData.get('spelling/user-words')).toEqual(['teh']);
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github']);
    await svc(h).setPersonalWords([' recieve ', 'two words', '', 'teh', 'Apple', 'teh']);
    expect(svc(h).personalWords.get()).toEqual(['Apple', 'recieve', 'teh']);
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['Github']);
    // Removing a word: the next run reports it again.
    await svc(h).setPersonalWords(['Apple']);
    await runAll(h);
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github', 'teh']);
  });

  it('a project dictionary that is not UTF-8 text is reported as that file (its words are not used), not as a checks.json error', async () => {
    // Saved in Windows-1252 by another editor: "Straße" with a lone 0xDF byte; there is no checks.json.
    const h = await open({ ...FILES, '.gitedit/dictionary.txt': new Uint8Array([0x53, 0x74, 0x72, 0x61, 0xdf, 0x65, 0x0a, 0x74, 0x65, 0x68, 0x0a]) } as never);
    const toasts = notes(h);
    await runAll(h);
    // Regression: ".gitedit/checks.json has 1 error; those settings were not used. .gitedit/dictionary.txt is not valid text…"
    expect(toasts.map((t) => t.message)).toEqual(['.gitedit/dictionary.txt is not UTF-8 text, so its words were not used.']);
    expect(toasts[0]!.kind).toBe('warning');
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toContain('teh');
  });

  it('a checks.json that is not text is reported once, as that file', async () => {
    const h = await open({ ...FILES, '.gitedit/checks.json': new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) } as never);
    const toasts = notes(h);
    await runAll(h);
    expect(toasts.map((t) => t.message)).toEqual(['.gitedit/checks.json is not UTF-8 text, so its settings were not used.']);
  });

  it('a project dictionary of more than a megabyte is reported as that file, and its words are not used (R3-9)', async () => {
    const h = await open({ ...FILES, '.gitedit/dictionary.txt': `teh\n# ${'x'.repeat(MAX_CHECKS_FILE_BYTES)}\n` });
    const toasts = notes(h);
    await runAll(h);
    expect(toasts.map((t) => t.message)).toEqual(['.gitedit/dictionary.txt is larger than 1 MB, so its words were not used.']);
    expect(toasts[0]!.kind).toBe('warning');
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toContain('teh');
  });

  it('two quick "Add to my dictionary" both stay, also while the first one is still being saved', async () => {
    const h = await open();
    await runAll(h);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    const recieve = one(h, DEPLOY, 'spelling/misspelled', 'recieve');
    await Promise.all([svc(h).addWord(teh.id, 'personal'), svc(h).addWord(recieve.id, 'personal')]);
    // Regression: the second add started from the list without the first word and wrote it back without it.
    expect(svc(h).personalWords.get()).toEqual(['recieve', 'teh']);
    expect(await h.host.appData.get('spelling/user-words')).toEqual(['recieve', 'teh']);
    // A slow save (the host's disk): the next add starts while it is going on.
    const appData = h.host.appData as { set(key: string, value: unknown): Promise<void> };
    const set = appData.set.bind(appData);
    let saving = 0;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    appData.set = async (key, value) => {
      saving++;
      await slow;
      await set(key, value);
    };
    const github = one(h, DEPLOY, 'spelling/misspelled', 'Github');
    const first = svc(h).setPersonalWords(['recieve', 'teh', 'Acme']);
    await eventually(() => expect(saving).toBe(1));
    const second = svc(h).addWord(github.id, 'personal');
    release();
    await Promise.all([first, second]);
    appData.set = set;
    expect(svc(h).personalWords.get()).toEqual(['Acme', 'Github', 'recieve', 'teh']);
    expect(await h.host.appData.get('spelling/user-words')).toEqual(['Acme', 'Github', 'recieve', 'teh']);
    expect(listed(h, DEPLOY, 'spelling/misspelled')).toEqual([]);
  });
});

describe('the checks files (Settings → Checks; FR-CHECK-15, FR-CHECK-19)', () => {
  const CONFIG_PATH = '.gitedit/checks.json';
  const DICT_PATH = '.gitedit/dictionary.txt';
  /** Watches `files` like Settings does (reading happens only while someone watches). */
  const watch = (h: Harness) => {
    const seen: unknown[] = [];
    const off = svc(h).files.subscribe((v) => seen.push(v));
    return { seen, off };
  };
  const files = (h: Harness) => svc(h).files.get();
  const inChanges = (h: Harness, path: RelPath) => {
    const c = h.services.git.changes.get();
    return !!c && [...c.groups.staged, ...c.groups.unstaged].some((e) => e.path === path);
  };

  it('reads nothing until watched; then both files: missing ones, the word count, and checks.json problems with lines', async () => {
    const h = await open({
      ...FILES,
      [DICT_PATH]: '# words\nAcmeflow\nkubectl\n\n[de-DE]\nHaustür\n',
      [CONFIG_PATH]: '{\n  "version": 1,\n  "language": "english"\n}\n',
    });
    expect(files(h)).toBeNull();
    await sleep(FLUSH_WAIT);
    expect(files(h)).toBeNull();
    const w = watch(h);
    await eventually(() => expect(files(h)).not.toBeNull());
    expect(files(h)).toEqual({
      config: {
        kind: 'config',
        path: CONFIG_PATH,
        exists: true,
        problems: [{ message: 'Expected a language tag such as "en-US" or "de-DE"; using the default.', line: 3 }],
        commitBlock: [],
      },
      dictionary: { kind: 'dictionary', path: DICT_PATH, exists: true, problems: [], words: 3 },
    });
    expect(w.seen).toHaveLength(1);
    w.off();
    expect(h.errors).toEqual([]);
  });

  it('follows changes on disk (written, deleted, not text) while watched, and catches up when watched again', async () => {
    const h = await open();
    const w = watch(h);
    await eventually(() => expect(files(h)?.dictionary.exists).toBe(false));
    expect(files(h)?.config.exists).toBe(false);
    await h.host.writeExternal(DICT_PATH, 'Helm\nkubectl\n');
    await eventually(() => expect(files(h)?.dictionary).toMatchObject({ exists: true, words: 2 }));
    await h.host.writeExternal(DICT_PATH, 'Helm\nkubectl\nTerraform\n');
    await eventually(() => expect(files(h)?.dictionary.words).toBe(3));
    await h.host.writeExternal(CONFIG_PATH, '{ "rules": [ }');
    await eventually(() => expect(files(h)?.config.problems).toHaveLength(1));
    expect(files(h)?.config.problems[0]!.message).toMatch(/^The file is not valid JSON/);
    await h.host.writeExternal(DICT_PATH, new Uint8Array([0xc3, 0x28, 0xa0, 0xa1]));
    await eventually(() =>
      expect(files(h)?.dictionary).toMatchObject({
        exists: true,
        words: 0,
        problems: [{ message: 'The file is not readable text, so the checks do not use its words.', line: null }],
      }),
    );
    await h.host.fs.remove(DICT_PATH);
    await eventually(() => expect(files(h)?.dictionary).toMatchObject({ exists: false, problems: [] }));
    // Not watched: no reads, the last view stays; watched again: read at once.
    w.off();
    const before = files(h);
    await h.host.writeExternal(DICT_PATH, 'a\nb\nc\nd\n');
    await sleep(FLUSH_WAIT);
    expect(files(h)).toBe(before);
    const again = watch(h);
    await eventually(() => expect(files(h)?.dictionary.words).toBe(4));
    again.off();
    expect(h.errors).toEqual([]);
  });

  it('own writes ("Add to project dictionary", "Ignore rule on this page") update the view and Changes without a watcher event', async () => {
    const h = await open();
    const w = watch(h);
    await eventually(() => expect(files(h)).not.toBeNull());
    await runAll(h);
    await svc(h).addWord(one(h, DEPLOY, 'spelling/misspelled', 'teh').id, 'project');
    await eventually(() => expect(files(h)?.dictionary).toMatchObject({ exists: true, words: 1 }));
    await svc(h).ignore(one(h, DEPLOY, 'link/broken-internal').id, 'rule-page');
    await eventually(() => expect(files(h)?.config).toMatchObject({ exists: true, problems: [] }));
    await eventually(() => expect(inChanges(h, DICT_PATH) && inChanges(h, CONFIG_PATH)).toBe(true));
    w.off();
    expect(h.errors).toEqual([]);
  });

  // P11 of the review of the round 3 fixes. The app's own writers did not know the megabyte: "Add to project
  // dictionary" on a list just under it saved a file the checks then left out, so the word stayed marked and every
  // other project word was marked too, without a message until the next full run.
  it('refuses a change that would take a checks file over a megabyte, and a change to one that is over it', async () => {
    // Comment lines of 16 bytes, two bytes short of the megabyte: one more word takes the file over it.
    const under = `${`# ${'x'.repeat(13)}\n`.repeat(MAX_CHECKS_FILE_BYTES / 16 - 1)}# ${'x'.repeat(11)}\n`;
    expect(under).toHaveLength(MAX_CHECKS_FILE_BYTES - 2);
    const h = await open({ ...FILES, [DICT_PATH]: under });
    const w = watch(h);
    await runAll(h);
    const teh = one(h, DEPLOY, 'spelling/misspelled', 'teh');
    await expect(svc(h).addWord(teh.id, 'project')).rejects.toMatchObject({
      code: 'TOO_LARGE',
      message:
        'This would make .gitedit/dictionary.txt larger than 1 MB, and the checks do not use a file of that size. Take out entries that are no longer needed first.',
      details: { path: DICT_PATH, reason: 'checks-file-too-large' },
    });
    expect(h.host.fs.readText(DICT_PATH)).toBe(under);
    expect(inChanges(h, DICT_PATH)).toBe(false);
    expect(describeError(new GitEditError('TOO_LARGE', 'The sentence.', { details: { reason: 'checks-file-too-large' } }))).toMatchObject({
      title: 'Too large for the checks',
      message: 'The sentence.',
    });

    // Over the limit already: nothing is worked out (the change would parse the file) and nothing is saved.
    const over = `{ "version": 1 }\n// ${'x'.repeat(MAX_CHECKS_FILE_BYTES)}\n`;
    h.host.fs.writeText(CONFIG_PATH, over);
    const link = one(h, DEPLOY, 'link/broken-internal');
    for (const how of ['rule-page', 'rule-repo'] as const)
      await expect(svc(h).ignore(link.id, how)).rejects.toMatchObject({
        code: 'TOO_LARGE',
        message: '.gitedit/checks.json is larger than 1 MB, so the checks do not use it and it is not changed here. Make the file smaller first.',
        details: { path: CONFIG_PATH, reason: 'checks-file-too-large' },
      });
    await expect(svc(h).setCommitBlock(true)).rejects.toMatchObject({ code: 'TOO_LARGE', details: { path: CONFIG_PATH } });
    expect(h.host.fs.readText(CONFIG_PATH)).toBe(over);
    w.off();
  });

  // The same measure in Settings as in the checks: a word list saved with CRLF is over a megabyte as it is stored and
  // under it as text.
  it('says in Settings that a word list is not used which is over a megabyte only as it is stored (CRLF)', async () => {
    const line = `${'w'.repeat(14)}\r\n`;
    const stored = line.repeat(MAX_CHECKS_FILE_BYTES / line.length + 1);
    expect(stored.length).toBeGreaterThan(MAX_CHECKS_FILE_BYTES);
    expect(stored.replaceAll('\r\n', '\n').length).toBeLessThan(MAX_CHECKS_FILE_BYTES);
    const h = await open({ ...FILES, [DICT_PATH]: stored });
    const w = watch(h);
    await eventually(() =>
      expect(files(h)?.dictionary).toMatchObject({
        problems: [{ message: 'The file is larger than 1 MB, so the checks do not use its words.', line: null }],
        words: 0,
      }),
    );
    const toasts = notes(h);
    await runAll(h);
    expect(toasts.map((t) => t.message)).toEqual(['.gitedit/dictionary.txt is larger than 1 MB, so its words were not used.']);
    w.off();
  });

  it('"Create file" saves the starter text (listed in Changes), then the shell opens it; "Open file" leaves the file alone', async () => {
    const h = await open();
    const w = watch(h);
    await eventually(() => expect(files(h)?.config.exists).toBe(false));
    expect(await svc(h).openFile!('config')).toEqual({ created: true });
    expect(h.host.fs.readText(CONFIG_PATH)).toBe('{\n  "version": 1\n}\n');
    expect(h.opened).toEqual([`open-file:${CONFIG_PATH}`]);
    await eventually(() => expect(files(h)?.config).toMatchObject({ exists: true, problems: [] }));
    await eventually(() => expect(inChanges(h, CONFIG_PATH)).toBe(true));
    expect(await svc(h).openFile!('dictionary')).toEqual({ created: true });
    expect(h.host.fs.readText(DICT_PATH)).toBe('# Project words for spelling checks, one per line\n');
    await eventually(() => expect(files(h)?.dictionary).toMatchObject({ exists: true, words: 0 }));
    await h.host.writeExternal(CONFIG_PATH, '{ "rules": { "a11y/link-text": "off" } }\n');
    expect(await svc(h).openFile!('config')).toEqual({ created: false });
    expect(h.host.fs.readText(CONFIG_PATH)).toBe('{ "rules": { "a11y/link-text": "off" } }\n');
    // A file that is not text is opened as it is, never replaced.
    await h.host.writeExternal(DICT_PATH, new Uint8Array([0xc3, 0x28, 0xa0, 0xa1]));
    expect(await svc(h).openFile!('dictionary')).toEqual({ created: false });
    expect([...h.host.fs.list()].includes(DICT_PATH)).toBe(true);
    expect(h.opened).toEqual([`open-file:${CONFIG_PATH}`, `open-file:${DICT_PATH}`, `open-file:${CONFIG_PATH}`, `open-file:${DICT_PATH}`]);
    // The words the checks use come from the created dictionary (a word added later lands under the comment).
    await runAll(h);
    await h.host.writeExternal(DICT_PATH, '# Project words for spelling checks, one per line\n');
    await svc(h).addWord(one(h, DEPLOY, 'spelling/misspelled', 'teh').id, 'project');
    expect(h.host.fs.readText(DICT_PATH)).toBe('# Project words for spelling checks, one per line\nteh\n');
    w.off();
    expect(h.errors).toEqual([]);
  });

  it('"Open file" failures: no app (the created file stays), no repository, an unknown file; without the shell call it is absent', async () => {
    const failing = await createHarness(FILES, {
      deps: {
        openRepositoryFile: async () => {
          throw new GitEditError('UNSUPPORTED', 'No app opened .gitedit/checks.json: no association.');
        },
      },
    });
    current = failing;
    await failing.services.repositories.open(ROOT);
    await expect(failing.services.checks.openFile!('config')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(failing.host.fs.readText(CONFIG_PATH)).toBe('{\n  "version": 1\n}\n');
    await expect(failing.services.checks.openFile!('other' as 'config')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await failing.services.repositories.close();
    await expect(failing.services.checks.openFile!('dictionary')).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    expect(failing.services.checks.files.get()).toBeNull();
    await failing.dispose();

    current = await createHarness(FILES, { deps: { openRepositoryFile: undefined } });
    expect(current.services.checks.openFile).toBeUndefined();
  });

  it('another repository starts empty and is read for itself; closing clears the view', async () => {
    const h = await open({ ...FILES, [DICT_PATH]: 'Acmeflow\n' });
    const w = watch(h);
    await eventually(() => expect(files(h)?.dictionary.words).toBe(1));
    await h.services.repositories.close();
    expect(files(h)).toBeNull();
    await h.services.repositories.open(ROOT);
    await eventually(() => expect(files(h)?.dictionary.words).toBe(1));
    w.off();
    expect(h.errors).toEqual([]);
  });
});

describe('dictionaries and links to other websites (FR-CHECK-11, FR-CHECK-13)', () => {
  it('"Check spelling" off in Settings: the next run reports no spelling problems; on again: they are back', async () => {
    const h = await open();
    await runAll(h);
    expect(listed(h, undefined, 'spelling/misspelled').length).toBeGreaterThan(0);
    await h.services.settings.update({ spellcheck: { enabled: false, languages: ['en-US'] } });
    await runAll(h);
    expect(listed(h, undefined, 'spelling/misspelled')).toEqual([]);
    expect(listed(h, undefined, 'spelling/dictionary-missing')).toEqual([]);
    // Repeated words are not a dictionary matter: they stay.
    expect(listed(h, DEPLOY, 'spelling/repeated-word')).toHaveLength(1);
    await h.services.settings.update({ spellcheck: { enabled: true, languages: ['en-US'] } });
    await runAll(h);
    expect(listed(h, DEPLOY, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['recieve', 'Github', 'teh']);
  });

  it('credits the built-in English (US) dictionary in the attributions', async () => {
    const h = await open();
    const a = (await h.services.app.attributions()).find((x) => x.subject === 'Spelling dictionary');
    expect(a).toMatchObject({ license: 'MIT AND BSD' });
    expect(a!.text).toContain('English (US)');
    expect(a!.text).toContain('carry their own licences');
  });

  it('lists the catalogue, installs a dictionary with progress and checks the pages that missed it; removes it again', async () => {
    const h = await open();
    await eventually(() =>
      expect(
        svc(h)
          .dictionaries.get()
          .find((d) => d.lang === 'en-US'),
      ).toMatchObject({ installed: true, bundled: true }),
    );
    const de = svc(h)
      .dictionaries.get()
      .find((d) => d.lang === 'de-DE')!;
    expect(de).toMatchObject({ name: 'German (Germany)', installed: false, bundled: false });
    expect(de.bytes).toBeGreaterThan(0);
    expect(de.license).not.toBe('');
    await runAll(h);
    expect(svc(h).state.get().languagesMissing).toEqual(['de-DE']);

    const bytes = await vendorDictionary('de-DE');
    h.host.downloadable.set('de-DE', bytes);
    const task = svc(h).installDictionary('de');
    expect(task.title).toBe('Downloading the German (Germany) dictionary');
    const progress: { completed?: number; total?: number; phase?: string }[] = [];
    task.progress.subscribe((p) => progress.push(p));
    await task.result;
    expect(h.host.calls).toContain('dictionary-install de-DE');
    const total = bytes.aff.length + bytes.dic.length;
    expect(progress).toContainEqual(expect.objectContaining({ phase: 'download', completed: total, total }));
    expect(
      svc(h)
        .dictionaries.get()
        .find((d) => d.lang === 'de-DE')?.installed,
    ).toBe(true);
    expect(listed(h, GERMAN).map((p) => [p.rule, p.quote.exact])).toEqual([['spelling/misspelled', 'Rythmus']]);
    expect(svc(h).state.get().languagesMissing).toEqual([]);
    // Installed: resolves at once.
    const calls = h.host.calls.length;
    await svc(h).installDictionary('de-DE').result;
    expect(h.host.calls.slice(calls).filter((c) => c.startsWith('dictionary-install'))).toEqual([]);

    await svc(h).removeDictionary('de-DE');
    expect(h.host.calls).toContain('dictionary-remove de-DE');
    expect(
      svc(h)
        .dictionaries.get()
        .find((d) => d.lang === 'de-DE')?.installed,
    ).toBe(false);
    await runAll(h);
    expect(svc(h).state.get().languagesMissing).toEqual(['de-DE']);
    await svc(h).removeDictionary('de-DE'); // not installed: nothing to do

    await expect(svc(h).removeDictionary('en-US')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(svc(h).removeDictionary('xx')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(svc(h).installDictionary('xx').result).rejects.toMatchObject({ code: 'NOT_FOUND' });
    h.host.downloadable.delete('de-DE');
    await expect(svc(h).installDictionary('de-DE').result).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('a lang: de-LI page asks for the Swiss German dictionary, and installing it from the problem fixes the page (B2)', async () => {
    const LIECHTENSTEIN = 'docs/de/vaduz.md';
    const h = await open({ ...FILES, [LIECHTENSTEIN]: '---\nlang: de-LI\n---\n# Einleitung\n\nDie Strasse ist gross. Der Rythmus der Stadt.\n' });
    await runAll(h);
    // The engine checks de-LI with de-CH (Liechtenstein writes Swiss German): the missing language is de-CH, never de-DE
    // for this page.
    expect(svc(h).state.get().languagesMissing).toEqual(['de-CH', 'de-DE']);
    const missing = one(h, LIECHTENSTEIN, 'spelling/dictionary-missing');
    expect(missing.data?.lang).toBe('de-LI');

    h.host.downloadable.set('de-CH', await vendorDictionary('de-CH'));
    await runProblemAction(h.services, missing, 'install-dictionary');
    expect(h.host.calls.filter((c) => c.startsWith('dictionary-install'))).toEqual(['dictionary-install de-CH']);
    await eventually(() => expect(listed(h, LIECHTENSTEIN, 'spelling/dictionary-missing')).toEqual([]));
    // Swiss spelling: ss for ß is correct; real misspellings are found.
    expect(listed(h, LIECHTENSTEIN, 'spelling/misspelled').map((p) => p.quote.exact)).toEqual(['Rythmus']);
    expect(svc(h).state.get().languagesMissing).toEqual(['de-DE']);
  });

  it('checks an English paragraph on a German page with English too, the user’s language (F33)', async () => {
    const MIXED = 'docs/de/gemischt.md';
    const h = await open({
      ...FILES,
      [MIXED]: '---\nlang: de\n---\n# Gemischt\n\nDer Rythmus der Stadt.\n\nThis paragraph was written in English and has one tpyo.\n',
    });
    h.host.downloadable.set('de-DE', await vendorDictionary('de-DE'));
    await svc(h).installDictionary('de-DE').result;
    await runAll(h);
    expect(listed(h, MIXED, 'spelling/misspelled').map((p) => [p.quote.exact, p.data?.lang])).toEqual([
      ['Rythmus', 'de-DE'],
      ['tpyo', 'de-DE,en-US'],
    ]);
    expect(svc(h).state.get().languagesMissing).toEqual([]);
  });

  it('checks links to other websites only when the repository opted in (kept in app data)', async () => {
    const files = {
      ...FILES,
      'docs/README.md': `${FILES['docs/README.md']}- [Links](links.md)\n`,
      'docs/links.md': '# Links\n\nSee [moved](https://acme.test/old#install).\n',
    };
    const h = await open(files);
    h.host.externalLinks.set('https://acme.test/old', { url: 'https://acme.test/old', status: 'redirect', code: 301, location: 'https://acme.test/new' });
    const external = () => h.host.calls.filter((c) => c.startsWith('external-links'));
    await runAll(h);
    expect(svc(h).externalLinks.get()).toBe(false);
    expect(external()).toEqual([]);
    expect(listed(h, 'docs/links.md')).toEqual([]);

    await svc(h).setExternalLinks(true);
    expect(await h.host.appData.get(`repo/${REPO_ID}/checks-network`)).toBe(true);
    await runAll(h);
    expect(external()).toEqual(['external-links https://acme.test/old']);
    const moved = one(h, 'docs/links.md', 'link/external-redirect');
    expect(moved.fixes).toEqual([
      {
        label: 'Change to https://acme.test/new#install',
        edits: [{ from: moved.from + '[moved]('.length, to: moved.to - 1, insert: 'https://acme.test/new#install' }],
        autofix: true,
      },
    ]);
    expect(await svc(h).autofix([moved.id])).toEqual({ fixed: 1, skipped: 0 });
    expect(h.host.fs.readText('docs/links.md')).toBe('# Links\n\nSee [moved](https://acme.test/new#install).\n');

    await h.services.repositories.close();
    expect(svc(h).externalLinks.get()).toBe(false);
    await h.services.repositories.open(ROOT);
    await eventually(() => expect(svc(h).externalLinks.get()).toBe(true));
    await svc(h).setExternalLinks(false);
    await runAll(h);
    expect(external()).toHaveLength(1);
  });
});

describe('pages changed on this branch (real git, design fixture)', () => {
  let g: GitHarness;
  /** While set, runs after the window's diff against the working tree has its answer, before the service gets it. */
  let afterWorktreeDiff: (() => Promise<void>) | null = null;
  beforeAll(async () => {
    g = await createGitHarness('changes', {
      hostCalls: (real) => ({
        gitDiffTrees: async (repoId, a, b, o) => {
          const changes = await real.gitDiffTrees(repoId, a, b, o);
          if (b === WORKTREE_REV && afterWorktreeDiff) await afterWorktreeDiff();
          return changes;
        },
      }),
    });
  }, 120_000);
  afterAll(async () => {
    await g?.dispose();
  }, 60_000);

  it('checks the pages changed against the merge base with the default branch, untracked ones and open pages’ edits included', async () => {
    const tree = await until(() => {
      const t = g.services.workspace.tree.get();
      if (!t) throw new Error('no tree yet');
      return t;
    });
    const pages = new Set([...tree.nodes.values()].map((n) => n.pagePath).filter((p): p is string => p !== null));
    const base = git(g.repo, ['merge-base', 'main', 'HEAD']).trim();
    const changed = git(g.repo, ['diff', '--name-only', '--diff-filter=d', '-z', base]).split('\0');
    const untracked = git(g.repo, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
    const expected = [...new Set([...changed, ...untracked])].filter((p) => pages.has(p)).sort();
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(pages.size);

    const task = g.services.checks.run({ kind: 'branch' });
    expect(task.title).toBe('Checking pages changed on this branch');
    await task.result;
    expect(g.services.checks.state.get().lastRun).toMatchObject({ scope: { kind: 'branch' }, pageCount: expected.length });
    for (const p of g.services.checks.state.get().problems) expect(expected).toContain(p.page);

    // A page edited in the editor counts as changed, too (written or about to be, D-36).
    const unchanged = [...pages].filter((p) => !expected.includes(p) && p.endsWith('.md')).sort()[0]!;
    const s = await g.services.pages.openEditor(unchanged);
    s.update({ edits: [{ from: 0, to: 0, insert: 'Draft. ' }], text: `Draft. ${s.initial.text}` });
    await g.services.checks.run({ kind: 'branch' }).result;
    expect(g.services.checks.state.get().lastRun?.pageCount).toBe(expected.length + 1);
    await s.close();
  }, 60_000);

  it('counts an open page whose edits are written while git compares the branch (regression: Windows release checks)', async () => {
    const tree = await until(() => {
      const t = g.services.workspace.tree.get();
      if (!t) throw new Error('no tree yet');
      return t;
    });
    const pages = new Set([...tree.nodes.values()].map((n) => n.pagePath).filter((p): p is string => p !== null));
    const base = git(g.repo, ['merge-base', 'main', 'HEAD']).trim();
    const changed = new Set(git(g.repo, ['diff', '--name-only', '-z', base]).split('\0'));
    const untracked = new Set(git(g.repo, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0'));
    const unchanged = [...pages].filter((p) => !changed.has(p) && !untracked.has(p) && p.endsWith('.md')).sort()[0]!;
    await g.services.checks.run({ kind: 'branch' }).result;
    const before = g.services.checks.state.get().lastRun?.pageCount ?? 0;

    const s = await g.services.pages.openEditor(unchanged);
    s.update({ edits: [{ from: 0, to: 0, insert: 'Late. ' }], text: `Late. ${s.initial.text}` });
    // The write lands after git looked at the file and before the run asks which open pages have unwritten edits.
    afterWorktreeDiff = () => s.flush();
    try {
      await g.services.checks.run({ kind: 'branch' }).result;
    } finally {
      afterWorktreeDiff = null;
    }
    expect(g.services.checks.state.get().lastRun?.pageCount).toBe(before + 1);
    await s.close();
  }, 60_000);
});

describe('the summary before a commit (F32, D-55; real git)', () => {
  let g: GitHarness;
  beforeAll(async () => {
    g = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await g?.dispose();
  }, 60_000);

  it('checks the staged version or the page as it is, offline and outside the list; commit.block names what stops the commit', async () => {
    const tree = await until(() => {
      const t = g.services.workspace.tree.get();
      if (!t) throw new Error('no tree yet');
      return t;
    });
    const page = [...tree.nodes.values()]
      .map((n) => n.pagePath)
      .filter((p): p is string => p !== null && p.endsWith('.md'))
      .sort()[0]!;
    const { readFile, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const file = join(g.repo, ...page.split('/'));
    const original = await readFile(file, 'utf8');
    // Built from parts so the test never holds a token-shaped literal.
    const token = ['ghp', 'R8mQ2xT7vLk4Np9sWc3Yb6Hd1Fj5Gz0Ae2Ku'].join('_');
    // Staged with a secret, then the secret removed in the working tree only: the commit would still take it.
    await writeFile(file, `${original}\nToken: ${token}\n`);
    git(g.repo, ['add', '--', page]);
    await writeFile(file, `${original}\nNo token here.\n`);
    const before = g.services.checks.state.get();

    const staged = await g.services.checks.checkCommit({ paths: [page, 'not/a/page.txt'], staged: true });
    expect(staged.pages).toBe(1);
    expect(staged.problems.filter((p) => p.rule === 'safety/secret').map((p) => p.page)).toEqual([page]);
    expect(staged.problems.every((p) => p.severity === 'error' || p.severity === 'warning')).toBe(true);
    expect(staged.blocking).toEqual([]);
    const now = await g.services.checks.checkCommit({ paths: [page], staged: false });
    expect(now.problems.some((p) => p.rule === 'safety/secret')).toBe(false);
    // The Problems panel's list is left alone.
    expect(g.services.checks.state.get()).toBe(before);

    // "Stop commits with a possible secret": commit.block in checks.json, a working-tree change like the others.
    await g.services.checks.setCommitBlock(true);
    expect(JSON.parse(await readFile(join(g.repo, '.gitedit', 'checks.json'), 'utf8')).commit).toEqual({ block: ['safety'] });
    const blocked = await g.services.checks.checkCommit({ paths: [page], staged: true });
    expect(blocked.blocking.map((p) => p.rule)).toEqual(['safety/secret']);
    await g.services.checks.setCommitBlock(false);
    expect((await g.services.checks.checkCommit({ paths: [page], staged: true })).blocking).toEqual([]);

    // A new page staged with a secret and deleted on disk since: the commit takes the staged version, so it is checked.
    const root = page.slice(0, page.indexOf('/'));
    const gone = `${root}/staged-then-deleted.md`;
    const goneFile = join(g.repo, ...gone.split('/'));
    await writeFile(goneFile, `# Gone\n\nToken: ${token}\n`);
    git(g.repo, ['add', '--', gone]);
    const { rm } = await import('node:fs/promises');
    await rm(goneFile);
    const deleted = await g.services.checks.checkCommit({ paths: [gone], staged: true });
    expect(deleted.pages).toBe(1);
    expect(deleted.problems.map((p) => [p.page, p.rule])).toContainEqual([gone, 'safety/secret']);
    // As it is now (Commit all), the file is gone: nothing to check. A file that is no page: nothing either.
    expect(await g.services.checks.checkCommit({ paths: [gone], staged: false })).toEqual({ pages: 0, problems: [], blocking: [] });
    expect(await g.services.checks.checkCommit({ paths: ['notes.txt'], staged: true })).toEqual({ pages: 0, problems: [], blocking: [] });
    const controller = new AbortController();
    controller.abort();
    await expect(g.services.checks.checkCommit({ paths: [page], staged: false }, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  }, 60_000);
});

describe('the worker before a repository opens (F58: the web app starts its workers with the first repository)', () => {
  it('tells the checks worker the languages only once a repository is open, also after a settings change', async () => {
    const calls: string[] = [];
    current = await createHarness(FILES, {
      checksClient: (rpc) => ({
        ...rpc,
        remote: new Proxy(rpc.remote, {
          get(target, method) {
            const fn = Reflect.get(target, method) as unknown;
            if (typeof method !== 'string' || typeof fn !== 'function') return fn;
            return (...args: unknown[]) => {
              calls.push(method);
              return (fn as (...a: unknown[]) => unknown)(...args);
            };
          },
        }),
      }),
    });
    const h = current;
    // A saved setting that differs from the defaults (it loads after start-up), and one changed on the start page.
    await h.services.settings.update({ spellcheck: { enabled: true, languages: ['en-US', 'de-DE'] } });
    await sleep(FLUSH_WAIT);
    expect(calls).toEqual([]);
    expect((await h.services.repositories.open(ROOT)).kind).toBe('opened');
    await eventually(() => expect(calls).toContain('setLanguages'));
  });
});
