import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Checks in the page editor and the page tree, in dev:web with the Problems board seeded (`?problems=1`; FR-CHECK-06,
 * FR-CHECK-07, FR-CHECK-08, FR-CHECK-20, D-33): underlines, the hover card, a fix and its undo, F8 navigation, tree
 * badges, "go to problem" in Read, and "Check this page". Real pointer and keyboard input in Chromium; every text
 * check reads the page's current Markdown from the mock services.
 * Owner: editor team (packages/app/src/screens/page, packages/app/src/tree).
 */

const DEPLOY = 'docs/guides/deploy.md';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

test.use({ viewport: { width: 1440, height: 1024 } });

const markdown = (page: Page) => page.evaluate((p) => window.__gitedit.services.pages.markdown(p), DEPLOY);
/** The file in the mock's working tree: every edit is written to it shortly after it is made (D-36). */
const onDisk = (page: Page) => page.evaluate((p) => window.__gitedit.services.mock.pageText(p), DEPLOY);
const checks = (page: Page) => page.evaluate(() => window.__gitedit.services.checks.state.get());

async function open(page: Page, mode: 'read' | 'edit' | 'source', o: { problems?: boolean } = {}): Promise<void> {
  await page.goto(`/?latency=0&repo=1${o.problems === false ? '' : '&problems=1'}#/page?path=${encodeURIComponent(DEPLOY)}&mode=${mode}`);
  await page.waitForFunction(() => !!window.__gitedit);
  if (mode === 'edit') await page.locator('.ge-ed-prose').waitFor();
  if (mode === 'source') await page.getByRole('textbox', { name: 'Markdown source' }).waitFor();
  if (mode === 'read') await page.getByRole('heading', { level: 1, name: 'Deploy to production' }).waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

/**
 * Clicks into `block` (a single-line block: End goes to the end of the visual line) and puts the caret at the end of
 * its text, then waits until it is there. A view update that lands between End and its selectionchange (after the
 * click, or a checks decoration) writes ProseMirror's older click selection back to the DOM, and text typed next lands
 * where the click was (seen under the full `pnpm test:all` load). So End is pressed again until the caret stays at the
 * end, read from the page's own selection.
 */
async function caretAtEndOf(page: Page, block: Locator): Promise<void> {
  await block.click();
  await expect
    .poll(
      async () => {
        await page.keyboard.press('End');
        // Let a late selection from the click land before reading where the caret is.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
        return block.evaluate((el) => {
          const s = document.getSelection();
          if (!s?.isCollapsed || !s.focusNode || !el.contains(s.focusNode) || !el.closest('.ge-ed-prose')?.contains(document.activeElement)) return false;
          const after = document.createRange();
          after.selectNodeContents(el);
          after.setStart(s.focusNode, s.focusOffset);
          return after.toString() === '';
        });
      },
      { message: 'the caret is at the end of the line' },
    )
    .toBe(true);
}

const card = (page: Page) => page.getByRole('dialog', { name: 'Problem' });
const underline = (page: Page, word: string) => page.locator('.ge-ed-prose [data-problem]', { hasText: word }).first();

test.describe('Checks in the editor', () => {
  test('underlines by severity; hovering opens the card; a fix applies once and Ctrl Z undoes it in one step', async ({ page }) => {
    await open(page, 'edit');
    const original = await markdown(page);
    await expect(page.locator('.ge-ed-prose [data-problem]')).toHaveCount(7);
    await expect(underline(page, 'hotfix process')).toHaveClass(/ge-ed-problem--error/);
    await expect(underline(page, 'pipline')).toHaveClass(/ge-ed-problem--warning/);
    // Our checks ran: the browser's own spellchecker is off (no double underlines).
    await expect(page.locator('.ge-ed-prose')).toHaveAttribute('spellcheck', 'false');

    await underline(page, 'pipline').hover();
    await expect(card(page)).toBeVisible();
    await expect(card(page)).toContainText('Possible misspelling: “pipline” (English)');
    await expect(card(page)).toContainText('spelling/misspelled');
    await expect(card(page).getByRole('group', { name: 'Fixes' }).getByRole('button')).toHaveText(['pipeline', 'piping', 'pipelines']);
    await expect(card(page).getByRole('group', { name: 'More actions' }).getByRole('button')).toHaveText([
      'More suggestions…',
      'Add to project dictionary',
      'Add to my dictionary',
      'Ignore once',
    ]);
    await card(page).getByRole('button', { name: 'pipeline', exact: true }).click();

    await expect.poll(() => markdown(page)).toBe(original.replace('the same pipline.', 'the same pipeline.'));
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator('.ge-ed-prose [data-problem]')).toHaveCount(6);
    // The list knows the problem was fixed (not "out of date").
    const after = await checks(page);
    expect(after.problems.some((p) => p.quote.exact === 'pipline')).toBe(false);
    expect(after.stale).toBe(false);
    // The fix is written to the file like any edit.
    await expect.poll(() => onDisk(page)).toBe(original.replace('the same pipline.', 'the same pipeline.'));

    await page.keyboard.press(`${mod}+z`);
    await expect.poll(() => markdown(page)).toBe(original);
    await expect.poll(() => onDisk(page)).toBe(original);
  });

  test('F8 and Shift F8 walk the problems and open their cards; Escape closes the card', async ({ page }) => {
    await open(page, 'edit');
    await page.locator('.ge-ed-prose h1').click();
    await page.keyboard.press('F8');
    await expect(card(page)).toBeVisible();
    await expect(card(page)).toContainText('1 of 7');
    await expect(card(page)).toContainText('This link points to docs/guides/hotfix.md');
    await page.keyboard.press('F8');
    await expect(card(page)).toContainText('2 of 7');
    await expect(card(page)).toContainText('pipline');
    await page.keyboard.press('Shift+F8');
    await expect(card(page)).toContainText('1 of 7');
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
  });

  test('"Change all 3 on this page" fixes every “Github” as one undo step', async ({ page }) => {
    await open(page, 'edit');
    const original = await markdown(page);
    await underline(page, 'Github').hover();
    await card(page).getByRole('button', { name: 'Change all 3 on this page' }).click();
    await expect.poll(() => markdown(page)).toBe(original.replaceAll('Github', 'GitHub'));
    await page.locator('.ge-ed-prose h1').click();
    await page.keyboard.press(`${mod}+z`);
    await expect.poll(() => markdown(page)).toBe(original);
  });

  test('in Source too: underlines, the card and a fix', async ({ page }) => {
    await open(page, 'source');
    const original = await markdown(page);
    const source = page.getByRole('textbox', { name: 'Markdown source' });
    const twice = source.locator('[data-problem]', { hasText: 'the the' });
    await expect(twice).toHaveClass(/ge-ed-problem--warning/);
    await twice.hover();
    await card(page).getByRole('button', { name: 'Remove the second “the”' }).click();
    await expect.poll(() => markdown(page)).toBe(original.replace('and the the release', 'and the release'));
  });
});

test.describe('Going to problems', () => {
  test('Edit: a problem chosen in the Problems panel opens its card; F8 from the panel goes on in the editor', async ({ page }) => {
    await open(page, 'edit');
    await page.getByText('Possible misspelling: “pipline” (English)').click();
    await expect(card(page)).toContainText('2 of 7');
    await expect(card(page)).toContainText('spelling/misspelled');
    await expect(underline(page, 'pipline')).toHaveClass(/ge-ed-problem-active/);
    // The focus is still in the panel: F8 there goes to the next problem, in the editor.
    await expect(page.locator('.ge-ed-prose')).not.toBeFocused();
    const selected = () => page.evaluate(() => window.getSelection()?.toString() ?? '');
    await page.keyboard.press('F8');
    await expect(card(page)).toContainText('3 of 7');
    await expect(card(page)).toContainText('terms/glossary');
    await expect.poll(selected).toBe('Github');
    await expect(page.locator('.ge-ed-prose')).toBeFocused();
    await page.keyboard.press('Shift+F8');
    await expect(card(page)).toContainText('2 of 7');
  });

  for (const mode of ['edit', 'read'] as const) {
    test(`${mode === 'edit' ? 'Edit' : 'Read'}: the Problems panel selects the problem F8 goes to and scrolls its row into view`, async ({ page }) => {
      await open(page, mode);
      // A low panel: four rows show, the deploy page's seven problems do not fit.
      await page.evaluate(() => window.__gitedit.services.settings.update({ problemsPanel: { open: true, height: 160 } }));
      const list = page.getByTestId('problems-list');
      const selected = list.getByRole('treeitem', { selected: true });
      await expect(list.getByRole('treeitem').first()).toBeVisible();
      await expect(selected).toHaveCount(0);
      if (mode === 'edit') await page.locator('.ge-ed-prose h1').click();
      else await page.getByTestId('read-scroller').click({ position: { x: 4, y: 4 } });
      await page.keyboard.press('F8');
      await expect(selected).toHaveCount(1);
      await expect(selected).toContainText('This link points to docs/guides/hotfix.md');
      await expect(selected).toBeInViewport();
      expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
      // Back from the first problem wraps to the last one: far down the list.
      await page.keyboard.press('Shift+F8');
      if (mode === 'edit') await expect(card(page)).toContainText('7 of 7');
      await expect(selected).toContainText('terms/glossary');
      await expect(selected).toBeInViewport();
      expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await expect(selected).toHaveAttribute('tabindex', '0');
    });
  }

  test('Read: F8 and Shift F8 highlight the next and previous problem of the page', async ({ page }) => {
    await open(page, 'read');
    const highlights = () =>
      page.evaluate(() =>
        [...(CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights].map(([name, h]) => [name, [...h].map((r) => r.toString())]),
      );
    await page.getByTestId('read-scroller').click({ position: { x: 4, y: 4 } });
    await page.keyboard.press('F8');
    await expect.poll(highlights).toEqual([['ge-problem-error', ['hotfix process']]]);
    await page.keyboard.press('F8');
    await expect.poll(highlights).toEqual([['ge-problem-warning', ['pipline']]]);
    await page.keyboard.press('Shift+F8');
    await expect.poll(highlights).toEqual([['ge-problem-error', ['hotfix process']]]);
  });
});

test.describe('Checks around the page', () => {
  test('the page tree shows problem badges; a collapsed folder adds them up', async ({ page }) => {
    await open(page, 'read');
    const tree = page.getByRole('tree', { name: 'Pages' });
    const row = (name: string) => tree.getByRole('treeitem', { name, exact: true });
    await expect(row('Deploy to production').locator('.ge-tree-row__problems')).toHaveText('7');
    await expect(row('Deploy to production')).toHaveAttribute('aria-description', /7 problems/);
    await expect(row('Roll back a release').locator('.ge-tree-row__problems')).toHaveText('2');
    await expect(row('CLI reference').locator('.ge-tree-row__problem-dot.is-warning')).toBeVisible();
    await expect(row('Einrichtung').locator('.ge-tree-row__problem-dot.is-info')).toBeVisible();
    await row('reference').locator('.ge-tree-row__chevron').click();
    await expect(row('API keys')).toHaveCount(0);
    await expect(row('reference').locator('.ge-tree-row__problems')).toHaveText('2');
    await expect(row('reference').locator('.ge-tree-row__problems')).toHaveAttribute('title', 'In this folder: 2 problems, 1 error');
  });

  test('Read: going to a problem scrolls to its words and highlights them', async ({ page }) => {
    await open(page, 'read');
    const highlights = () =>
      page.evaluate(() =>
        [...(CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights].map(([name, h]) => [name, [...h].map((r) => r.toString())]),
      );
    await page.getByText('Possible misspelling: “pipline” (English)').click();
    await expect.poll(highlights).toEqual([['ge-problem-warning', ['pipline']]]);
    await page.getByText('This link points to docs/guides/hotfix.md').click();
    await expect.poll(highlights).toEqual([['ge-problem-error', ['hotfix process']]]);
    const box = await page.getByTestId('read-scroller').getByRole('link', { name: 'hotfix process' }).boundingBox();
    const scroller = await page.getByTestId('read-scroller').boundingBox();
    expect(box && scroller && box.y >= scroller.y && box.y + box.height <= scroller.y + scroller.height).toBe(true);
  });

  test('"Check this page" in the page menu checks the page; its problems show in the editor', async ({ page }) => {
    await open(page, 'edit', { problems: false });
    await expect(page.locator('.ge-ed-prose [data-problem]')).toHaveCount(0);
    // Before any run the browser's own spellchecker works.
    await expect(page.locator('.ge-ed-prose')).toHaveAttribute('spellcheck', 'true');
    // A typo typed just now: the check reads the open editor, not the file (which is written a moment later).
    await caretAtEndOf(page, page.locator('.ge-ed-prose p', { hasText: 'Run the smoke tests against staging.' }));
    await page.keyboard.type(' Then recieve the report.');
    await page.getByRole('button', { name: 'More page actions' }).click();
    await page.getByRole('menuitem', { name: 'Check this page' }).click();
    await expect(page.getByRole('menu', { name: 'Page actions' })).toHaveCount(0);
    await expect.poll(async () => (await checks(page)).status).toBe('done');
    await expect(page.locator('.ge-ed-prose')).toHaveAttribute('spellcheck', 'false');
    await expect(underline(page, 'recieve')).toHaveClass(/ge-ed-problem--warning/);
    const listed = (await checks(page)).problems.filter((p) => p.page === DEPLOY && p.status === 'open' && p.quote.exact !== '');
    await expect(page.locator('.ge-ed-prose [data-problem]')).toHaveCount(listed.length);
  });
});

test.describe('Checks while typing (F31, D-57)', () => {
  test('with the setting on, the open page gets its spelling underlines at once and a new misspelling after a pause; links wait for a run', async ({
    page,
  }) => {
    await open(page, 'edit');
    await page.evaluate(async () => {
      const s = window.__gitedit.services;
      s.checks.clear();
      await s.settings.update({ checksWhileTyping: true });
    });
    await expect(underline(page, 'pipline')).toHaveClass(/ge-ed-problem--warning/);
    // Only the live rules: the broken link waits for a run, and the status bar still offers to run the checks.
    await expect(page.locator('.ge-ed-prose [data-problem]', { hasText: 'hotfix process' })).toHaveCount(0);
    await expect(page.getByTestId('checks-entry')).toHaveAttribute('data-mode', 'none');
    await expect(page.locator('.ge-ed-prose')).toHaveAttribute('spellcheck', 'false');

    await caretAtEndOf(page, page.locator('.ge-ed-prose h1'));
    await page.keyboard.type(' wrogn');
    await expect(underline(page, 'wrogn')).toHaveClass(/ge-ed-problem--warning/);
    await expect.poll(() => markdown(page)).toContain('# Deploy to production wrogn');
    expect((await checks(page)).stale).toBe(false);

    // Turned off: the underlines found while typing go.
    await page.evaluate(() => window.__gitedit.services.settings.update({ checksWhileTyping: false }));
    await expect(page.locator('.ge-ed-prose [data-problem]')).toHaveCount(0);
  });
});
