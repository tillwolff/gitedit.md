import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, pageRoute, statusBar, unexpectedErrors, type Launched } from './support';

/**
 * Open a repository and read (built app, real services, `tools/fixture-repo --state clean` without its
 * `.gitedit/config.yml`): Welcome → Open folder → Setup (docs root, kept locally) → page tree (titles and file
 * names, filter, badges, warnings) → Read (Mermaid in the sandbox, KaTeX, code copy, internal links, outline,
 * properties, last change) → quick open. Screenshots at 1440 × 1024 go to `out/screens/`.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean', { removeConfig: true });
});

test.afterAll(async () => {
  await l?.close();
});

test('Welcome → Open folder → Setup keeps the docs root local and opens the tree', async () => {
  const { win } = l;
  await expect(win.getByTestId('screen-welcome')).toBeVisible({ timeout: 30_000 });
  await expect(win.getByRole('heading', { name: 'Docs that live in git.' })).toBeVisible();
  await l.shot('01-welcome');

  await openFolder(l, { expectSetup: true });
  const setup = win.getByTestId('screen-setup');
  await expect(setup.getByText('acme/platform', { exact: true })).toBeVisible();
  await expect(setup.getByRole('heading', { name: 'Where do your docs live?' })).toBeVisible();
  // Candidates with counts; docs/ is suggested and picked.
  await expect(setup.getByRole('radio', { name: /docs\// })).toBeChecked();
  await expect(setup.getByText('Suggested')).toBeVisible();
  // The preview lists the docs root's top level (titles from front matter, folder pages with their file).
  await expect(setup.getByText('Platform docs')).toBeVisible({ timeout: 20_000 });
  await expect(setup.getByText('README.md + 2').first()).toBeVisible();
  await l.shot('02-setup');

  await setup.getByRole('button', { name: 'Open docs/' }).click();
  await expect(win.getByRole('tree')).toBeVisible({ timeout: 30_000 });
  await expect(win.getByRole('treeitem', { name: 'Platform docs' })).toBeVisible();
  // "Only for me" is the default: the docs root is a local setting and nothing is written into the repository.
  expect(existsSync(join(l.repo, '.gitedit'))).toBe(false);
  expect(l.git('status', '--porcelain')).toBe('');
  await expect(win).toHaveURL(/docs%2FREADME\.md/);
  await expect(statusBar(win)).toContainText('docs/deploy-guide');
  // The fixture's 2 unpushed commits plus the one that removed the config.
  await expect(statusBar(win)).toContainText('↑3 ↓0');
  await l.shot('03-main-home');
});

test('page tree: titles and file names, filter, draft badges, warnings', async () => {
  const { win } = l;
  const rows = () => win.getByRole('treeitem').allInnerTexts();
  const tree = await rows();
  expect(tree.slice(0, 4).map((t) => t.replace(/\s+/g, ' ').trim())).toEqual(['Platform docs', '_drafts', 'Release checklist Draft', 'adr']);
  await expect(win.getByRole('treeitem', { name: 'Deploy to production' })).toBeVisible();
  // Draft badge from front matter, warnings for the folder-page edge cases.
  await expect(win.getByRole('treeitem', { name: 'Style guide' })).toHaveAttribute('aria-description', 'Draft');
  await expect(win.getByRole('treeitem', { name: 'Examples', exact: true })).toHaveAttribute(
    'aria-description',
    /examples\.md is next to the folder page examples\//,
  );
  await expect(win.getByRole('treeitem', { name: 'Templates' })).toHaveAttribute('aria-description', /README\.md and index\.md are both in this folder/);

  await win.getByRole('button', { name: 'Show page file names' }).click();
  await expect(win.getByRole('treeitem', { name: 'deploy.md' })).toBeVisible();
  expect((await rows()).slice(0, 2).map((t) => t.trim())).toEqual(['README.md', '_drafts']);
  await l.shot('04-tree-file-names');
  await win.getByRole('button', { name: 'Show page titles' }).click();
  await expect(win.getByRole('treeitem', { name: 'Deploy to production' })).toBeVisible();

  await win.getByPlaceholder('Filter pages').fill('deploy');
  await expect.poll(async () => (await rows()).map((t) => t.trim())).toEqual(['guides', 'Deploy to production']);
  await l.shot('05-tree-filter');
  await win.getByPlaceholder('Filter pages').fill('');
  await expect(win.getByRole('treeitem', { name: 'Glossary' })).toBeVisible();
});

test('Read: properties, alert, code copy, internal links, outline and last change', async () => {
  const { win } = l;
  await win.getByRole('treeitem', { name: 'Deploy to production' }).click();
  await expect(win).toHaveURL(/deploy\.md$/);
  const article = win.locator('.ge-markdown').first();
  await expect(article.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  await expect(win.getByText('owner', { exact: true }).first()).toBeVisible();
  await expect(article.getByText('Warning', { exact: true })).toBeVisible();
  // Outline and "Last change" from git.
  const aside = win.getByRole('complementary', { name: 'On this page' });
  await expect(aside.getByText('Deploy steps')).toBeVisible();
  await expect(aside.getByText('Roll back')).toBeVisible();
  await expect(aside.getByText('docs: link hotfix process from deploy guide')).toBeVisible();
  await expect(aside.getByText(/Jonas Brandt · Sep 24/)).toBeVisible();
  // Links are classified against the repository: internal pages and anchors.
  const hotfix = article.getByRole('link', { name: 'hotfix process' });
  await expect(hotfix).toHaveAttribute('data-link-kind', 'internal-page');
  await expect(hotfix).toHaveAttribute('data-link-target', 'docs/runbooks/incident-response.md');
  // Code block: language label and Copy.
  await expect(article.getByRole('button', { name: 'Copy code' })).toBeVisible();
  // The renderer's clipboard writer is replaced, so the test never touches the system clipboard.
  await win.evaluate(() => {
    const w = window as unknown as { e2eCopied?: string };
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (t: string) => void (w.e2eCopied = t) });
  });
  await article.getByRole('button', { name: 'Copy code' }).click();
  await expect.poll(() => win.evaluate(() => (window as unknown as { e2eCopied?: string }).e2eCopied ?? '')).toContain('git tag -a v2.14.0');
  await l.shot('06-read-deploy');

  // Outline entry scrolls to the heading; an internal link opens the page.
  await aside.getByText('Roll back').click();
  await expect(article.getByRole('heading', { name: 'Roll back' })).toBeInViewport();
  await article.getByRole('link', { name: 'Database failover' }).click();
  await expect(win).toHaveURL(/database-failover\.md/);
  await expect(win.locator('.ge-markdown h1').first()).toHaveText('Database failover');
});

test('Read: Mermaid renders in the gitedit-render:// sandbox, math with KaTeX (MathJax where KaTeX fails), broken diagram shows its error', async () => {
  const { win } = l;
  await go(win, pageRoute('docs/style-guide/examples/diagrams-and-math.md'));
  const ready = win.locator('figure.ge-mermaid--ready');
  await expect(ready.first()).toBeVisible({ timeout: 30_000 });
  await expect(ready.first().locator('svg').first()).toBeVisible();
  await expect(win.locator('figure.ge-mermaid--error .ge-mermaid__error')).toHaveText(/Line \d+: Unexpected end of diagram\./);
  expect(await win.locator('.ge-markdown .katex').count()).toBeGreaterThanOrEqual(3);
  // A formula KaTeX rejects renders with MathJax (F26) under the production CSP: an SVG, no error.
  const mathjax = win.locator('.ge-markdown .ge-math--inline .ge-mathjax svg');
  await expect(mathjax).toBeVisible();
  expect(await mathjax.evaluate((svg) => svg.querySelectorAll('path').length)).toBeGreaterThan(0);
  await expect(win.locator('.ge-markdown .ge-math-error')).toHaveCount(0);
  const frames = await win.locator('iframe').evaluateAll((els) => els.map((e) => (e as HTMLIFrameElement).src));
  expect(frames).toContain('gitedit-render://mermaid/index.html');
  // Zoom toolbar works on the real figure.
  await ready.first().getByRole('button', { name: 'Zoom in' }).click();
  await expect(ready.first().locator('.ge-mermaid__readout')).not.toHaveText('100%');
  await l.shot('07-read-diagrams-math');
});

test('quick open: pages and headings, Enter opens the page', async () => {
  const { win } = l;
  await go(win, pageRoute('docs/README.md'));
  await expect(win.locator('.ge-markdown h1').first()).toHaveText('Platform docs');
  await win.keyboard.press('Control+P');
  const qo = win.getByTestId('overlay-quick-open');
  await expect(qo).toBeVisible();
  await win.keyboard.type('deploy');
  await expect(qo.getByRole('option', { name: /Deploy to production/ }).first()).toBeVisible();
  await l.shot('08-quick-open');
  await win.keyboard.press('Enter');
  await expect(win).toHaveURL(/guides%2Fdeploy\.md/);
  await expect(qo).toBeHidden();
  // Headings only (#).
  await win.keyboard.press('Control+P');
  await expect(qo).toBeVisible();
  await expect(qo.getByRole('combobox')).toBeFocused();
  await win.keyboard.type('#roll back');
  await expect(qo.getByRole('option', { name: /Roll back/ }).first()).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(qo).toBeHidden();
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('search page text: snippet under its section, Enter opens the page there (FR-SRCH-01)', async () => {
  const { win } = l;
  await go(win, pageRoute('docs/README.md'));
  await expect(win.locator('.ge-markdown h1').first()).toHaveText('Platform docs');
  await win.keyboard.press('Control+Shift+F');
  const search = win.getByTestId('overlay-search');
  await expect(search).toBeVisible();
  await win.keyboard.type('"roll back to the previous"');
  const hit = search.getByRole('option', { name: /Deploy to production/ });
  await expect(hit).toBeVisible({ timeout: 30_000 });
  await expect(hit).toContainText('Roll back · If the smoke tests fail or an alert fires, roll back to the previous tag.');
  await expect(hit.locator('mark')).toHaveText(['roll', 'back', 'to', 'the', 'previous']);
  await l.shot('08b-search');
  await win.keyboard.press('Enter');
  await expect(win).toHaveURL(/guides%2Fdeploy\.md.*anchor=roll-back/);
  await expect(search).toBeHidden();
  // Ctrl Shift F in quick open hands its words over.
  await win.keyboard.press('Control+P');
  await expect(win.getByTestId('overlay-quick-open')).toBeVisible();
  await win.keyboard.type('bake time');
  await win.keyboard.press('Control+Shift+F');
  await expect(search.getByRole('combobox')).toHaveValue('bake time');
  await expect(search.getByRole('option', { name: /Deploy to production/ })).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(search).toBeHidden();
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
