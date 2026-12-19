import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { NOT_BUILT, built, eventually, go, launch, openFolder, pageRoute, unexpectedErrors, type Launched } from './support';

/**
 * Checks in the built desktop app (`--state clean`; FR-CHECK-01/03/08/09/10, D-33): the real ChecksService over the
 * checks worker (its own host port, the bundled English (US) dictionary), driven through `window.__gitedit.services`
 * like the UI drives it.
 * - "This page" on the fixture's `docs/style-guide/links.md` reports exactly the broken links its manifest lists, with
 *   ranges on their quotes; "All pages" reports no broken link anywhere else (FR-CHECK-10, FR-LINK-03).
 * - Autofix on a closed page is one workspace edit with Undo (the toast's Undo restores the file and the list is out
 *   of date); a fix on a page open in Edit mode is one change in the editor (one undo step), the file stays as it is.
 * - "Pages changed on this branch" asks real git (merge base with the default branch, the working tree).
 * - Grammar (FR-CHECK-22, D-56): with "Check grammar and style" on, the worker loads Harper's WebAssembly binary from
 *   the app's assets (CSP, `app://` MIME type) and reports a grammar mistake with its fix.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

interface EdgeLinks {
  readonly page: string;
  readonly broken: readonly { readonly href: string; readonly reason: string }[];
  readonly caseMismatch: readonly { readonly href: string; readonly target: string }[];
}

/** What the tests read of `ChecksState` (plain data; the problems come from the worker by structured clone). */
interface ProblemData {
  readonly id: string;
  readonly page: string;
  readonly rule: string;
  readonly from: number;
  readonly to: number;
  readonly status: 'open' | 'outdated';
  readonly pageTitle: string;
  readonly quote: { readonly exact: string };
  readonly data?: { readonly href?: string; readonly target?: string };
  readonly fixes: readonly { readonly label: string; readonly autofix: boolean }[];
}
interface StateData {
  readonly status: string;
  readonly stale: boolean;
  readonly progress: { readonly done: number; readonly total: number } | null;
  readonly lastRun: {
    readonly scope: { readonly kind: string; readonly path?: string };
    readonly pageCount: number;
    readonly finishedAt: string | null;
  } | null;
  readonly problems: readonly ProblemData[];
}
type Scope = { kind: 'page'; path: string } | { kind: 'all' } | { kind: 'branch' };

/** The services of the window (`window.__gitedit`, set by apps/desktop/src/renderer/main.tsx), as far as used here. */
interface Window {
  readonly services: {
    readonly checks: {
      run(scope: Scope): { readonly result: Promise<void> };
      readonly state: { get(): StateData };
      autofix(ids: string[]): Promise<{ fixed: number; skipped: number }>;
      applyFix(id: string, fixIndex: number): Promise<void>;
      clear(): void;
    };
    readonly pages: { markdown(path: string): Promise<string> };
    readonly settings: { update(patch: object): Promise<void> };
    readonly workspace: { readonly tree: { get(): { readonly nodes: Map<string, { readonly pagePath: string | null }> } } };
  };
}
type Globals = Record<string, Window | undefined>;

const LINK_RULES = ['link/broken-internal', 'link/broken-anchor', 'link/missing-image', 'link/case-mismatch'];
const REASONS: Readonly<Record<string, string>> = {
  'missing page': 'link/broken-internal',
  'missing heading': 'link/broken-anchor',
  'missing heading on this page': 'link/broken-anchor',
  'missing image': 'link/missing-image',
};

let l: Launched;
let edge: EdgeLinks;
/** Resources the window could not load (Read mode shows links.md's missing image on purpose). */
const notFound: string[] = [];
const fileOf = (path: string) => join(l.repo, path);
/** The page text as the checks see it (canonical: LF, no BOM). */
const canonical = (path: string) =>
  readFileSync(fileOf(path), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');

/** Runs checks for `scope` through the window's services and returns the state when the run is done. */
const runChecks = (win: Page, scope: Scope): Promise<StateData> =>
  win.evaluate(async (s) => {
    const c = (globalThis as unknown as Globals)['__gitedit']!.services.checks;
    await c.run(s).result;
    return c.state.get();
  }, scope);

const checksState = (win: Page): Promise<StateData> => win.evaluate(() => (globalThis as unknown as Globals)['__gitedit']!.services.checks.state.get());

const setPanel = (win: Page, open: boolean) =>
  win.evaluate((o) => (globalThis as unknown as Globals)['__gitedit']!.services.settings.update({ problemsPanel: { open: o, height: 280 } }), open);

/** `{ href, rule }` of the broken-link problems of `page`, sorted. */
const linkProblems = (s: StateData, page: string) =>
  s.problems
    .filter((p) => p.page === page && LINK_RULES.includes(p.rule))
    .map((p) => ({ href: p.data?.href ?? '', rule: p.rule }))
    .sort((a, b) => a.href.localeCompare(b.href));

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  const manifest = JSON.parse(readFileSync(join(l.repo, '..', 'manifest.json'), 'utf8')) as { edgeCases: { links: EdgeLinks } | null };
  if (!manifest.edgeCases) throw new Error('The fixture was created without its edge cases.');
  edge = manifest.edgeCases.links;
  const decoded = (url: string) => {
    try {
      return decodeURIComponent(url);
    } catch {
      return url;
    }
  };
  l.win.on('response', (r) => {
    if (r.status() >= 400) notFound.push(decoded(r.url()));
  });
  l.win.on('requestfailed', (r) => notFound.push(decoded(r.url())));
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('"This page" on links.md reports exactly the broken links of the fixture manifest', async () => {
  const { win } = l;
  await go(win, pageRoute(edge.page));
  await expect(win.locator('main h1').first()).toHaveText('Links', { timeout: 20_000 });
  const s = await runChecks(win, { kind: 'page', path: edge.page });
  expect(s).toMatchObject({ status: 'done', progress: null, stale: false, lastRun: { scope: { kind: 'page', path: edge.page }, pageCount: 1 } });
  const expected = [
    ...edge.broken.map((b) => ({ href: b.href, rule: REASONS[b.reason]! })),
    ...edge.caseMismatch.map((c) => ({ href: c.href, rule: 'link/case-mismatch' })),
  ].sort((a, b) => a.href.localeCompare(b.href));
  expect(linkProblems(s, edge.page)).toEqual(expected);
  // Every range covers its quote in the file; the group header is the page title.
  const text = canonical(edge.page);
  for (const p of s.problems) {
    expect(p.status).toBe('open');
    expect(p.pageTitle).toBe('Links');
    expect(text.slice(p.from, p.to), `${p.rule} ${p.data?.href ?? ''}`).toBe(p.quote.exact);
  }
  const caseMismatch = s.problems.find((p) => p.rule === 'link/case-mismatch')!;
  expect(caseMismatch.data?.target).toBe(edge.caseMismatch[0]!.target);
  expect(caseMismatch.fixes[0]).toMatchObject({ label: 'Change to ../glossary.md', autofix: true });
  await l.shot('checks-01-this-page');
});

test('"All pages" checks every page and reports no broken link outside links.md', async () => {
  const { win } = l;
  const s = await runChecks(win, { kind: 'all' });
  expect(s.status).toBe('done');
  expect(s.lastRun?.scope.kind).toBe('all');
  expect(s.lastRun!.pageCount).toBeGreaterThan(20);
  const elsewhere = s.problems.filter((p) => p.page !== edge.page && LINK_RULES.includes(p.rule)).map((p) => `${p.page} ${p.rule} ${p.data?.href ?? ''}`);
  expect(elsewhere).toEqual([]);
  expect(linkProblems(s, edge.page)).toHaveLength(edge.broken.length + edge.caseMismatch.length);
  // The bundled English dictionary accepts loanwords with their accents (diacritic folding in the worker's speller):
  // "Café" and "naïve café" of the edge-case pages are not reported; "Grüße" next to them is (ß never folds).
  const spelled = s.problems.filter((p) => p.rule === 'spelling/misspelled').map((p) => p.quote.exact);
  expect(spelled).toContain('Grüße');
  expect(spelled.filter((w) => ['Café', 'café', 'naïve'].includes(w))).toEqual([]);
  // The page tree and the status bar with the list (and the Problems panel, open).
  await setPanel(win, true);
  await win.waitForTimeout(500);
  await l.shot('checks-02-all-pages');
  await setPanel(win, false);
});

test('Autofix on a closed page: one workspace edit; the toast’s Undo restores the file and the list is out of date', async () => {
  const { win } = l;
  const before = readFileSync(fileOf(edge.page), 'utf8');
  const result = await win.evaluate(async (page) => {
    const c = (globalThis as unknown as Globals)['__gitedit']!.services.checks;
    const p = c.state.get().problems.find((x) => x.page === page && x.rule === 'link/case-mismatch')!;
    return c.autofix([p.id]);
  }, edge.page);
  expect(result).toEqual({ fixed: 1, skipped: 0 });
  const fixed = before.replace('](../Glossary.md)', '](../glossary.md)');
  expect(fixed).not.toBe(before);
  await eventually(() => expect(readFileSync(fileOf(edge.page), 'utf8')).toBe(fixed));
  await expect(win.getByText('Fixed 1 problem in Links').first()).toBeVisible({ timeout: 15_000 });
  let s = await checksState(win);
  expect(s.problems.filter((p) => p.rule === 'link/case-mismatch')).toEqual([]);
  expect(s.stale).toBe(false);
  // The other problems moved with the fix and still cover their quotes.
  const text = canonical(edge.page);
  for (const p of s.problems.filter((x) => x.page === edge.page)) expect(text.slice(p.from, p.to)).toBe(p.quote.exact);
  await l.shot('checks-03-fixed-closed-page');
  await win.getByRole('button', { name: 'Undo', exact: true }).first().click();
  await eventually(() => expect(readFileSync(fileOf(edge.page), 'utf8')).toBe(before));
  await eventually(async () => expect((await checksState(win)).stale).toBe(true));
  s = await checksState(win);
  expect(s.status).toBe('done');
});

test('a fix on a page open in Edit mode is one undoable change in the editor, written to the file like any edit', async () => {
  const { win } = l;
  const before = readFileSync(fileOf(edge.page), 'utf8');
  await runChecks(win, { kind: 'page', path: edge.page });
  await go(win, pageRoute(edge.page));
  await win.getByRole('button', { name: 'Edit', exact: true }).click();
  const pm = win.locator('.ProseMirror');
  await expect(pm).toBeVisible({ timeout: 20_000 });
  const markdown = () => win.evaluate((p) => (globalThis as unknown as Globals)['__gitedit']!.services.pages.markdown(p), edge.page);
  await eventually(async () => expect(await markdown()).toBe(canonical(edge.page)));
  await win.evaluate(async (page) => {
    const c = (globalThis as unknown as Globals)['__gitedit']!.services.checks;
    const p = c.state.get().problems.find((x) => x.page === page && x.rule === 'link/case-mismatch')!;
    await c.applyFix(p.id, 0);
  }, edge.page);
  await eventually(async () => expect(await markdown()).toBe(canonical(edge.page).replace('](../Glossary.md)', '](../glossary.md)')));
  // Written to the file shortly after, only in the fixed link (D-36); the list stays fresh.
  await eventually(() => expect(readFileSync(fileOf(edge.page), 'utf8')).toBe(before.replace('](../Glossary.md)', '](../glossary.md)')));
  expect((await checksState(win)).stale).toBe(false);
  await l.shot('checks-04-fixed-in-editor');
  // One undo step takes the fix back.
  await pm.locator('h1').click();
  await win.keyboard.press('Control+Z');
  await eventually(async () => expect(await markdown()).toBe(canonical(edge.page)));
  await eventually(() => expect(readFileSync(fileOf(edge.page), 'utf8')).toBe(before));
  await win.getByRole('button', { name: 'Read', exact: true }).click();
});

test('Check while typing (F31, D-57): the page open in Edit mode is checked by the worker after a pause in typing; links wait for a run', async () => {
  const { win } = l;
  const before = readFileSync(fileOf(edge.page), 'utf8');
  const original = canonical(edge.page);
  const setLive = (on: boolean) =>
    win.evaluate((checksWhileTyping) => (globalThis as unknown as Globals)['__gitedit']!.services.settings.update({ checksWhileTyping }), on);
  await win.evaluate(() => (globalThis as unknown as Globals)['__gitedit']!.services.checks.clear());
  await go(win, pageRoute(edge.page));
  await win.getByRole('button', { name: 'Edit', exact: true }).click();
  const pm = win.locator('.ProseMirror');
  await expect(pm).toBeVisible({ timeout: 20_000 });
  const markdown = () => win.evaluate((p) => (globalThis as unknown as Globals)['__gitedit']!.services.pages.markdown(p), edge.page);
  try {
    await setLive(true);
    await pm.locator('h1').click();
    await win.keyboard.press('End');
    await win.keyboard.type(' wrogn');
    await eventually(async () => expect(await markdown()).toContain(' wrogn'));
    await expect(pm.locator('[data-problem]', { hasText: 'wrogn' })).toHaveCount(1, { timeout: 15_000 });
    const s = await checksState(win);
    expect(s.problems.filter((p) => p.page === edge.page && p.rule === 'spelling/misspelled').map((p) => p.quote.exact)).toContain('wrogn');
    // The broken links of the page wait for a run; nothing is out of date and the status bar still says "Run checks".
    expect(s.problems.filter((p) => LINK_RULES.includes(p.rule))).toEqual([]);
    expect(s).toMatchObject({ status: 'cleared', stale: false });
    await expect(pm).toHaveAttribute('spellcheck', 'false');
    await l.shot('checks-05-while-typing');
  } finally {
    await setLive(false);
  }
  await eventually(async () => expect((await checksState(win)).problems.filter((p) => p.page === edge.page)).toEqual([]));
  // Typing undone (one step or a few, however the editor grouped it).
  await pm.locator('h1').click();
  for (let i = 0; i < 8 && (await markdown()) !== original; i++) await win.keyboard.press('Control+Z');
  expect(await markdown()).toBe(original);
  await win.getByRole('button', { name: 'Read', exact: true }).click();
  await eventually(() => expect(readFileSync(fileOf(edge.page), 'utf8')).toBe(before));
});

test('Grammar (FR-CHECK-22): with "Check grammar and style" on, the worker loads Harper and reports a grammar mistake with its fix', async () => {
  const { win } = l;
  const pages = await win.evaluate(() =>
    [...(globalThis as unknown as Globals)['__gitedit']!.services.workspace.tree.get().nodes.values()]
      .map((n) => n.pagePath)
      .filter((p): p is string => p !== null),
  );
  const page = pages.filter((p) => p !== edge.page && p.endsWith('.md')).sort()[0]!;
  const original = readFileSync(fileOf(page));
  const setGrammar = (on: boolean) =>
    win.evaluate((enabled) => (globalThis as unknown as Globals)['__gitedit']!.services.settings.update({ grammar: { enabled } }), on);
  try {
    writeFileSync(fileOf(page), `${original.toString('utf8').replace(/\s*$/, '')}\n\nThis is a example of a sentence.\n`);
    await eventually(async () =>
      expect(await win.evaluate((p) => (globalThis as unknown as Globals)['__gitedit']!.services.pages.markdown(p), page)).toContain('a example'),
    );
    // Off by default: no grammar problems.
    let s = await runChecks(win, { kind: 'page', path: page });
    expect(s.problems.filter((p) => p.rule.startsWith('grammar/'))).toEqual([]);
    await setGrammar(true);
    s = await runChecks(win, { kind: 'page', path: page });
    const grammar = s.problems.filter((p) => p.page === page && p.rule.startsWith('grammar/'));
    const text = canonical(page);
    expect(grammar.map((p) => [p.rule, text.slice(p.from, p.to)])).toContainEqual(['grammar/grammar', 'a']);
    const article = grammar.find((p) => text.slice(p.from, p.from + 9) === 'a example')!;
    expect(article.fixes.map((f) => f.label)).toEqual(['an']);
  } finally {
    await setGrammar(false);
    writeFileSync(fileOf(page), original);
  }
  await eventually(() => expect(l.git('status', '--porcelain', '--', page)).toBe(''));
});

test('"Pages changed on this branch" asks git: since the merge base with main, plus pages changed in the working tree', async () => {
  const { win } = l;
  const pages = await win.evaluate(() =>
    [...(globalThis as unknown as Globals)['__gitedit']!.services.workspace.tree.get().nodes.values()]
      .map((n) => n.pagePath)
      .filter((p): p is string => p !== null),
  );
  const base = l.git('merge-base', 'main', 'HEAD').trim();
  const changed = l.git('diff', '--name-only', '--diff-filter=d', '-z', base).split('\0');
  const untracked = l.git('ls-files', '--others', '--exclude-standard', '-z').split('\0');
  const expected = [...new Set([...changed, ...untracked])].filter((p) => pages.includes(p)).sort();
  expect(expected.length).toBeGreaterThan(0);
  expect(expected.length).toBeLessThan(pages.length);
  let s = await runChecks(win, { kind: 'branch' });
  expect(s.lastRun).toMatchObject({ scope: { kind: 'branch' }, pageCount: expected.length });

  // A page changed in the working tree only counts too.
  const other = pages.filter((p) => !expected.includes(p) && p !== edge.page && p.endsWith('.md')).sort()[0]!;
  const original = readFileSync(fileOf(other));
  try {
    writeFileSync(fileOf(other), `${original.toString('utf8').replace(/\s*$/, '')}\n\nAn added line with a mistaek.\n`);
    s = await runChecks(win, { kind: 'branch' });
    expect(s.lastRun).toMatchObject({ scope: { kind: 'branch' }, pageCount: expected.length + 1 });
    expect(s.problems.filter((p) => p.page === other && p.rule === 'spelling/misspelled').map((p) => p.quote.exact)).toContain('mistaek');
  } finally {
    writeFileSync(fileOf(other), original);
  }
  await eventually(() => expect(l.git('status', '--porcelain', '--', other)).toBe(''));
  // The only resource that failed is the image links.md lacks on purpose (Read mode shows it as broken).
  const missingImage = edge.broken
    .find((b) => b.reason === 'missing image')!
    .href.split('/')
    .pop()!;
  expect(notFound.filter((u) => !u.endsWith(`/${missingImage}`))).toEqual([]);
  expect(unexpectedErrors(l.errors).filter((e) => !(notFound.length > 0 && /^Failed to load resource: .* 404 \(Not Found\)/.test(e)))).toEqual([]);
});
