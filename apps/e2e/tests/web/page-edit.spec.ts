import { expect, test, type Page } from '@playwright/test';

/**
 * Page Edit and Source modes in dev:web (Edit and Source boards; FR-EDIT-01, FR-EDIT-02, FR-EDIT-05, FR-EDIT-14,
 * FR-EDIT-15, FR-REPO-09, NFR-05, D-36). Real typing in Chromium; every test checks the bytes the mock services wrote:
 * every edit is written to the (mock) working tree shortly after it is made, there is no Save.
 * Owner: editor team (packages/app/src/screens/page/edit, source).
 */

const DEPLOY = 'docs/guides/deploy.md';
const TESTING = 'docs/guides/testing.md';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

// The boards' frame: 1440 x 1024 (280 tree + 1160 main).
test.use({ viewport: { width: 1440, height: 1024 } });

const saved = (page: Page, path = DEPLOY) => page.evaluate((p) => window.__gitedit.services.mock.pageText(p)!, path);

async function open(page: Page, mode: 'read' | 'edit' | 'source', extra = '', query = ''): Promise<string> {
  await page.goto(`/?latency=0&repo=1${query}#/page?path=${encodeURIComponent(DEPLOY)}&mode=${mode}${extra}`);
  await page.waitForFunction(() => !!window.__gitedit);
  if (mode === 'edit') await page.locator('.ge-ed-prose').waitFor();
  if (mode === 'source') await page.locator('.cm-content').first().waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  return saved(page);
}

/** Click into the WYSIWYG line containing `snippet` and put the caret at its end. */
async function caretAtEndOf(page: Page, snippet: string): Promise<void> {
  await page.locator('.ge-ed-prose').getByText(snippet, { exact: false }).first().click();
  // ProseMirror applies the click's selection a moment after mouseup; an End pressed before that is undone by it
  // (seen when two workers share the CPU). Let the click settle first.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
  await page.keyboard.press('End');
}

test.describe('Edit (WYSIWYG)', () => {
  test('typing writes exactly the typed change to the working tree; there is no Save (D-36)', async ({ page }) => {
    const original = await open(page, 'edit');
    await expect(page.getByRole('button', { name: /^Save/ })).toHaveCount(0);
    // The Edit board's header: Page history.
    await expect(page.getByRole('button', { name: 'Page history' })).toBeVisible();

    await caretAtEndOf(page, 'Run the smoke tests against staging.');
    await page.keyboard.type(' Twice.');
    await expect(page.getByText(/^Ln \d+, Col \d+$/)).toBeVisible();
    await expect.poll(() => saved(page)).toBe(original.replace('3. Run the smoke tests against staging.', '3. Run the smoke tests against staging. Twice.'));
    await expect(page.getByText('Saved to working tree')).toBeVisible();
    await expect(page.getByText(/unsaved/i)).toHaveCount(0);
  });

  test('Ctrl S writes at once (an edit not written yet is written now)', async ({ page }) => {
    const original = await open(page, 'edit', '', '&write-delay=60000');
    await caretAtEndOf(page, 'Run the smoke tests against staging.');
    await page.keyboard.type(' Now.');
    expect(await saved(page)).toBe(original);
    await page.keyboard.press(`${mod}+s`);
    await expect.poll(() => saved(page)).toBe(original.replace('3. Run the smoke tests against staging.', '3. Run the smoke tests against staging. Now.'));
  });

  test('the web app asks before a tab closes with an edit not written yet, and not after it is written', async ({ page }) => {
    const original = await open(page, 'edit', '', '&web=1&write-delay=60000');
    await caretAtEndOf(page, 'Run the smoke tests against staging.');
    await page.keyboard.type(' Later.');
    expect(await saved(page)).toBe(original);
    const asked: string[] = [];
    page.on('dialog', (d) => {
      asked.push(d.type());
      void d.dismiss();
    });
    // The close is cancelled (dismissed), and asking wrote the edit.
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => asked).toEqual(['beforeunload']);
    expect(page.isClosed()).toBe(false);
    await expect.poll(() => saved(page)).toBe(original.replace('3. Run the smoke tests against staging.', '3. Run the smoke tests against staging. Later.'));
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => page.isClosed()).toBe(true);
    expect(asked).toEqual(['beforeunload']);
  });

  test('the slash menu filters and inserts a heading in the repo style (ATX)', async ({ page }) => {
    const original = await open(page, 'edit');
    await caretAtEndOf(page, 'Production runs in two regions.');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');
    const menu = page.getByRole('listbox', { name: 'Insert block' });
    await expect(menu).toBeVisible();
    await page.keyboard.type('head');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(menu).toHaveCount(0);
    await page.keyboard.type('Regions');
    await expect
      .poll(() => saved(page))
      .toBe(original.replace('Deploys roll out one region at a time.\n', 'Deploys roll out one region at a time.\n\n## Regions\n'));
  });

  test('the raw Markdown block keeps its bytes and opens its source with "Edit source"', async ({ page }) => {
    const original = await open(page, 'edit', '&anchor=deploy-steps');
    const raw = page.locator('.ge-ed-prose').getByText('Raw Markdown').first();
    await expect(raw).toBeVisible();
    await page.getByRole('button', { name: 'Edit source' }).first().click();
    await expect(page.locator('.ge-ed-prose .cm-editor').filter({ hasText: 'Faster rollbacks' }).first()).toBeVisible();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    expect(await saved(page)).toBe(original);
  });
});

test.describe('Source and mode switches', () => {
  test('one undo history across Edit and Source: undo after switching writes the original bytes back', async ({ page }) => {
    const original = await open(page, 'edit');
    await caretAtEndOf(page, 'Run the smoke tests against staging.');
    await page.keyboard.type(' Visual.');
    await page.keyboard.press(`${mod}+/`);
    await expect(page.getByRole('region', { name: 'Preview' })).toBeVisible();
    const source = page.getByRole('textbox', { name: 'Markdown source' });
    await expect(source).toContainText('staging. Visual.');

    // Type in Source at the end of the H1 line.
    await page.locator('.cm-line', { hasText: /^# Deploy to production$/ }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' now');
    await expect(page.getByRole('region', { name: 'Preview' }).getByRole('heading', { level: 1 })).toHaveText('Deploy to production now');

    // Back to the visual editor; both edits are one history.
    await page.getByRole('button', { name: 'Close source, back to the visual editor' }).click();
    await page.locator('.ge-ed-prose').waitFor();
    await expect(page.locator('.ge-ed-prose h1')).toHaveText('Deploy to production now');
    await page.locator('.ge-ed-prose').click({ position: { x: 5, y: 5 } });
    const prose = page.locator('.ge-ed-prose');
    for (let i = 0; i < 8 && ((await prose.locator('h1').textContent()) !== 'Deploy to production' || (await prose.textContent())?.includes('Visual.')); i++)
      await page.keyboard.press(`${mod}+z`);
    await expect(page.locator('.ge-ed-prose h1')).toHaveText('Deploy to production');
    await expect(prose).not.toContainText('Visual.');
    await expect.poll(() => saved(page)).toBe(original);
  });

  test('Split shows the 600px source next to the synced preview, and off gives the source the full width', async ({ page }) => {
    await open(page, 'source');
    const src = page.locator('section.ge-pagesource__src');
    const preview = page.getByRole('region', { name: 'Preview' });
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('Scroll synced');
    await expect(src).toContainText('guides/deploy.md');
    await expect(src).toContainText('Line wrap: preserve');
    expect((await src.boundingBox())?.width).toBe(600);

    // Scroll sync: scrolling the source to "## Roll back" brings the preview's "Roll back" heading to the top.
    await page
      .locator('.cm-scroller')
      .first()
      .evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect
      .poll(async () => {
        const top = await page.getByTestId('source-preview-scroller').evaluate((el) => el.scrollTop);
        return top;
      })
      .toBeGreaterThan(300);

    await page.getByRole('button', { name: /Split/ }).click();
    await expect(preview).toHaveCount(0);
    expect((await src.boundingBox())?.width).toBe(1160);
  });
});

test.describe('Drafts of earlier versions and changes on disk (NFR-05, FR-REPO-09, D-28, D-36)', () => {
  test('drafts an earlier version kept are compared with the disk first; Restore writes the draft into the file', async ({ page }) => {
    const original = await open(page, 'read', '', '&drafts=1');
    const dialog = page.getByTestId('recovery-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Recover unsaved changes' })).toBeVisible();
    // Two page drafts and one diagram draft (`?drafts=1`), newest first.
    await expect(dialog.getByRole('option')).toHaveCount(3);
    await expect(dialog.getByRole('option').first()).toContainText('Testing');
    await expect(dialog.getByTestId('recovery-notice')).toContainText('The file has not changed since.');
    // Side by side: the file on disk (left) and the draft (right), rendered and as source.
    await expect(dialog.getByTestId('diff-columns')).toContainText('On disk');
    await expect(dialog.getByTestId('diff-columns')).toContainText('Your draft');
    await dialog.getByRole('group', { name: 'Diff view' }).getByRole('button', { name: 'Source' }).click();
    await expect(dialog.getByTestId('diff-panel')).toContainText('Run the contract tests before every release.');
    expect(await saved(page)).toBe(original);

    await dialog.getByRole('button', { name: 'Restore' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'View mode' }).getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.ge-ed-prose')).toContainText('Run the contract tests before every release.');
    await expect.poll(() => saved(page, TESTING)).toContain('Run the contract tests before every release.');
    await expect(page.getByText(/unsaved/i)).toHaveCount(0);
    await expect(page.getByTestId('kept-drafts')).toHaveText('2 kept drafts');
  });

  test('Decide later keeps the drafts (status bar); Discard asks and drops one', async ({ page }) => {
    await open(page, 'read', '', '&drafts=1');
    const original = await saved(page, TESTING);
    const dialog = page.getByTestId('recovery-dialog');
    await dialog.getByRole('button', { name: 'Decide later' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('kept-drafts')).toHaveText('3 kept drafts');

    await page.getByTestId('kept-drafts').click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Discard', exact: true }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText('Discard the unsaved changes to “Testing”?');
    await confirm.getByRole('button', { name: 'Discard' }).click();
    await expect(dialog.getByRole('option')).toHaveCount(2);
    expect(await page.evaluate((p) => window.__gitedit.services.mock.draftOf(p), TESTING)).toBeUndefined();
    expect(await saved(page, TESTING)).toBe(original);
  });

  test('a change on disk while editing is taken at once and marked; edits not written yet at the same words wait in the Two versions window', async ({
    page,
  }) => {
    await open(page, 'source', '', '&write-delay=60000');
    await page.locator('.cm-line', { hasText: /^# Deploy to production$/ }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' (mine)');

    // Not overlapping: both stay, the other app's lines are marked "Changed outside GitEdit.md", nothing asks.
    const disk = await saved(page);
    await page.evaluate(([p, t]) => window.__gitedit.services.mock.simulateExternalChange(p!, t), [DEPLOY, `${disk}\nAdded by another app.\n`]);
    const source = page.getByRole('textbox', { name: 'Markdown source' });
    // The editor's text (CodeMirror draws only the lines on screen, so read the document, not the DOM).
    const text = () => page.evaluate((p) => window.__gitedit.services.pages.markdown(p), DEPLOY);
    await expect.poll(text).toContain('\nAdded by another app.\n');
    expect(await text()).toContain('# Deploy to production (mine)\n');
    await page.keyboard.press(`${mod}+End`);
    await expect(page.locator('.ge-ed-change-bar.is-external[aria-label^="Changed outside GitEdit.md"]').first()).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.keyboard.press(`${mod}+Home`);
    await page.keyboard.press(`${mod}+s`);
    await expect.poll(() => saved(page)).toContain('# Deploy to production (mine)\n');

    // At the same words (D-37): the editor keeps the user's text and the Two versions window asks; the version on disk
    // is taken only when chosen, as one undoable change.
    await page.locator('.cm-line', { hasText: /^# Deploy to production \(mine\)$/ }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.evaluate((p) => window.__gitedit.services.mock.simulateExternalChange(p, '# Theirs\n'), DEPLOY);
    const dialog = page.getByRole('dialog', { name: 'This page changed on disk while you were typing' });
    await expect(dialog).toBeVisible();
    expect(await text()).toContain('# Deploy to production (mine)!\n');
    for (const label of await dialog.locator('label', { hasText: 'Use disk version' }).all()) await label.click();
    await dialog.getByRole('button', { name: 'Save result' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(source).toHaveText('# Theirs');
    await source.click();
    await page.keyboard.press(`${mod}+z`);
    await expect.poll(text).toContain('# Deploy to production (mine)!\n');
  });
});
