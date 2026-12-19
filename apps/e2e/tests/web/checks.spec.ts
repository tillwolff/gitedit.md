import { expect, test, type Page } from '@playwright/test';

/**
 * Checks in the status bar and the Problems panel, in dev:web (FR-CHECK-01, FR-CHECK-04, FR-CHECK-05, FR-CHECK-06,
 * FR-CHECK-09; ProblemsFooter and Problems boards, D-33). `?problems=1` starts with the Problems board seeded: a
 * finished run of every check over the board's pages (12 problems on 5 pages) and the panel open. Real pointer and
 * keyboard input in Chromium; page texts are read from the mock services.
 * Owner: app-shell (packages/app/src/checks, packages/app/src/shell/StatusBar.tsx).
 */

const DEPLOY = 'docs/guides/deploy.md';

test.use({ viewport: { width: 1440, height: 1024 } });

async function open(page: Page, o: { problems?: boolean; path?: string; mode?: 'read' | 'edit' } = {}): Promise<void> {
  const path = o.path ?? DEPLOY;
  await page.goto(`/?latency=0&repo=1${o.problems === false ? '' : '&problems=1'}#/page?path=${encodeURIComponent(path)}&mode=${o.mode ?? 'read'}`);
  await page.waitForFunction(() => !!window.__gitedit);
  await page.getByTestId('app-shell').waitFor();
  await page.evaluate(() => document.fonts.ready);
}

const checks = (page: Page) => page.evaluate(() => window.__gitedit.services.checks.state.get());
const panelSetting = (page: Page) => page.evaluate(() => window.__gitedit.services.settings.value.get().problemsPanel);
const markdown = (page: Page, path = DEPLOY) => page.evaluate((p) => window.__gitedit.services.pages.markdown(p), path);

const statusBar = (page: Page) => page.getByRole('contentinfo', { name: 'Status' });
const panel = (page: Page) => page.getByRole('region', { name: 'Problems' });
const list = (page: Page) => panel(page).getByRole('tree', { name: 'Problems by page' });
const problemRows = (page: Page) => list(page).locator('[role="treeitem"][aria-level="2"]');
const pageRows = (page: Page) => list(page).locator('[role="treeitem"][aria-level="1"]');
const severity = (page: Page, name: 'Errors' | 'Warnings' | 'Info') =>
  panel(page)
    .getByRole('group', { name: 'Filter by severity. None pressed shows all' })
    .getByRole('button', { name: new RegExp(`^${name}`) });
const autofix = (page: Page) => panel(page).getByTestId('problems-autofix');
const category = (page: Page) => panel(page).locator('.ge-problems__category .ge-select__button');

test.describe('Checks in the status bar (ProblemsFooter board)', () => {
  test('before a run: Run checks sits between the save state and LF and opens a menu upward', async ({ page }) => {
    await open(page, { problems: false });
    const bar = statusBar(page);
    await expect(bar).toContainText(/Saved to working tree\s*Run checks\s*LF\s*UTF-8\s*Markdown$/);
    const run = bar.getByRole('button', { name: 'Run checks' });
    await run.click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText([/^This page\s*Deploy to production$/, /^All pages\s*15$/]);
    // Upward: the menu ends above the trigger.
    const [menuBox, runBox] = [await menu.boundingBox(), await run.boundingBox()];
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(runBox!.y);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(run).toBeFocused();
  });

  test('"This page" checks the page on screen; the count then shows or hides the panel; All pages checks every page', async ({ page }) => {
    await open(page);
    const bar = statusBar(page);
    // Back to "before a run": Clear all, then close the panel.
    await panel(page).getByRole('button', { name: 'Clear all' }).click();
    await panel(page).getByRole('button', { name: 'Close problems panel' }).click();
    await expect(panel(page)).toHaveCount(0);
    await bar.getByRole('button', { name: 'Run checks' }).click();
    await page.getByRole('menuitem', { name: /^This page/ }).click();
    const count = bar.getByRole('button', { name: '7 problems. Show the problems panel' });
    await expect(count).toBeVisible();
    // The menu's trigger went away with the run: the focus moved on to the entry's new control, not to the page.
    await expect(count).toBeFocused();
    await expect(page.getByTestId('checks-announcement')).toHaveText('Checks finished: 7 problems in 1 page.');
    expect((await checks(page)).lastRun?.scope).toEqual({ kind: 'page', path: DEPLOY });
    // A finished run does not open the panel by itself.
    await expect(panel(page)).toHaveCount(0);
    await expect(count).toHaveAttribute('aria-expanded', 'false');
    await count.click();
    await expect(panel(page)).toBeVisible();
    await expect(count).toHaveAttribute('aria-expanded', 'true');
    await expect(problemRows(page)).toHaveCount(7);
    // Opened from the status bar: the focus is in the list.
    await expect(pageRows(page).first()).toBeFocused();
    await count.click();
    await expect(panel(page)).toHaveCount(0);
    expect((await panelSetting(page)).open).toBe(false);

    // All pages: Clear all brings "Run checks" back to the status bar.
    await count.click();
    await panel(page).getByRole('button', { name: 'Clear all' }).click();
    await expect(panel(page).getByTestId('problems-empty')).toHaveText(/No problems to show\. The list was cleared\./);
    await bar.getByRole('button', { name: 'Run checks' }).click();
    await page.getByRole('menuitem', { name: /^All pages/ }).click();
    await expect(bar.getByRole('button', { name: '12 problems. Show the problems panel' })).toBeVisible();
    await expect(page.getByTestId('checks-announcement')).toHaveText('Checks finished: 12 problems in 5 pages.');
    expect((await checks(page)).lastRun?.scope).toEqual({ kind: 'all' });
    await expect(panel(page).getByTestId('problems-summary')).toHaveText(/^Checked 20 pages · /);
  });

  test('after edits the count says "may be out of date"; Run again checks the same pages again', async ({ page }) => {
    await open(page);
    await page.evaluate((p) => {
      const { mock } = window.__gitedit.services;
      mock.simulateExternalChange(p, mock.pageText(p)!.replace('pipline', 'pipeline'));
    }, DEPLOY);
    const bar = statusBar(page);
    await expect(bar.getByRole('button', { name: '12 problems, results may be out of date. Show the problems panel' })).toBeVisible();
    await expect(bar).toContainText('· may be out of date');
    await expect(panel(page).getByTestId('problems-stale')).toHaveText('Results may be out of dateRun again');
    await expect(problemRows(page).filter({ hasText: '(outdated)' })).toHaveCount(1);
    await bar.getByRole('button', { name: 'Run again' }).click();
    await expect(bar.getByRole('button', { name: '11 problems. Show the problems panel' })).toBeVisible();
    expect((await checks(page)).stale).toBe(false);
    await expect(panel(page).getByTestId('problems-stale')).toHaveCount(0);
  });
});

test.describe('Problems panel (Problems board)', () => {
  test('header and list as on the board: severity counts, scope, category, Autofix, Run checks, grouped pages', async ({ page }) => {
    await open(page);
    await expect(panel(page)).toBeVisible();
    await expect(statusBar(page).getByRole('button', { name: '12 problems. Show the problems panel' })).toHaveAttribute('aria-expanded', 'true');
    await expect(severity(page, 'Errors')).toHaveText('3');
    await expect(severity(page, 'Warnings')).toHaveText('8');
    await expect(severity(page, 'Info')).toHaveText('1');
    await expect(panel(page).getByTestId('problems-summary')).toHaveText('Checked 20 pages · 2 min ago');
    await expect(autofix(page)).toHaveAccessibleName('Autofix 4 problems that have a safe fix');
    await expect(panel(page).getByRole('group', { name: 'Run checks' })).toHaveText(/Run checks\s*All pages/);
    await expect(pageRows(page)).toHaveText([
      /Deploy to production\s*guides\/deploy\.md\s*7/,
      /Einrichtung\s*guides\/einrichtung\.md\s*1/,
      /Roll back a release\s*guides\/rollback\.md\s*2/,
      /API keys\s*reference\/api-keys\.md\s*1/,
      /CLI reference\s*reference\/cli\.md\s*1/,
    ]);
    await expect(problemRows(page).first()).toHaveText(/This link points to docs\/guides\/hotfix\.md, which doesn’t exist\s*link\/broken-internal\s*Ln 18/);
    // The panel sits under the page, above the status bar, at its default height.
    const [panelBox, barBox] = [await panel(page).boundingBox(), await statusBar(page).boundingBox()];
    expect(Math.round(panelBox!.height)).toBe(280);
    expect(Math.round(panelBox!.y + panelBox!.height)).toBe(Math.round(barBox!.y));
  });

  test('filters: severity toggles (none pressed = all), This page, a category; Autofix counts only what is listed', async ({ page }) => {
    await open(page);
    await severity(page, 'Errors').click();
    await expect(severity(page, 'Errors')).toHaveAttribute('aria-pressed', 'true');
    await expect(problemRows(page)).toHaveCount(3);
    await expect(autofix(page)).toBeDisabled();
    await severity(page, 'Warnings').click();
    await expect(problemRows(page)).toHaveCount(11);
    await expect(autofix(page)).toHaveText(/Autofix\s*4/);
    await severity(page, 'Errors').click();
    await severity(page, 'Warnings').click();
    await expect(problemRows(page)).toHaveCount(12);

    await panel(page).getByRole('group', { name: 'Which pages' }).getByRole('button', { name: 'This page' }).click();
    await expect(pageRows(page)).toHaveCount(1);
    await expect(problemRows(page)).toHaveCount(7);
    await expect(severity(page, 'Errors')).toHaveText('1');

    await category(page).click();
    await page.getByRole('option', { name: 'Links' }).click();
    await expect(problemRows(page)).toHaveText([/This link points to docs\/guides\/hotfix\.md/]);
    await expect(autofix(page)).toBeDisabled();
    await category(page).click();
    await page.getByRole('option', { name: 'Accessibility' }).click();
    await severity(page, 'Errors').click();
    await expect(panel(page).getByTestId('problems-empty')).toHaveText(/No problems match the filters\./);
    await panel(page).getByRole('button', { name: 'Show all problems' }).click();
    await expect(problemRows(page)).toHaveCount(7);
  });

  test('Autofix fixes the listed problems that have a safe fix: counts drop, a toast offers Undo', async ({ page }) => {
    await open(page);
    const before = await markdown(page);
    expect(before).toContain('the the');
    // The first pointer move after the page loads does not count as hovering (react-aria): move once, then hover.
    await page.mouse.move(10, 10);
    await autofix(page).hover();
    await expect(page.getByRole('tooltip')).toHaveText('Press to fix the 4 problems in the list that have a safe fix');
    await autofix(page).click();
    await expect(panel(page).getByTestId('problems-announcement')).toHaveText('Fixed 4 problems.');
    await expect(problemRows(page)).toHaveCount(8);
    await expect(severity(page, 'Warnings')).toHaveText('4');
    await expect(autofix(page)).toBeDisabled();
    await expect(statusBar(page).getByTestId('checks-toggle')).toHaveText('8 problems');
    const after = await markdown(page);
    expect(after).not.toContain('the the');
    expect(after).not.toContain('Github');
    const toast = page.getByText('Fixed 4 problems in Deploy to production');
    await expect(toast).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(() => markdown(page)).toBe(before);
  });

  test('Clear all empties the list and the status bar offers Run checks again', async ({ page }) => {
    await open(page);
    await panel(page).getByRole('button', { name: 'Clear all' }).click();
    await expect(panel(page).getByTestId('problems-summary')).toHaveText('Cleared · run checks to find problems again');
    await expect(panel(page).getByRole('button', { name: 'Clear all' })).toBeDisabled();
    await expect(list(page)).toHaveCount(0);
    await expect(statusBar(page).getByRole('button', { name: 'Run checks' })).toBeVisible();
    // The focus does not fall to the page: it is on the empty state's Run checks.
    await expect(panel(page).getByTestId('problems-empty').getByRole('button', { name: 'Run checks' })).toBeFocused();
    await panel(page).getByTestId('problems-empty').getByRole('button', { name: 'Run checks' }).click();
    await expect(problemRows(page)).toHaveCount(12);
  });

  test('the Run checks split button: the main half checks all pages, its menu picks This page or the branch', async ({ page }) => {
    await open(page);
    await panel(page).getByTestId('problems-run-menu').click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem')).toHaveText([/^All pages\s*20$/, /^This page\s*Deploy to production$/, 'Pages changed on this branch']);
    await menu.getByRole('menuitem', { name: /^This page/ }).click();
    await expect(panel(page).getByTestId('problems-run-menu')).toHaveText('This page');
    await expect.poll(async () => (await checks(page)).lastRun?.scope).toEqual({ kind: 'page', path: DEPLOY });
    await expect.poll(async () => (await checks(page)).status).toBe('done');
    await expect(panel(page).getByTestId('problems-summary')).toHaveText(/^Checked 1 page · /);

    await panel(page).getByTestId('problems-run-menu').click();
    await page.getByRole('menuitem', { name: 'Pages changed on this branch' }).click();
    await expect(panel(page).getByTestId('problems-run-menu')).toHaveText('Changed pages');
    await expect.poll(async () => (await checks(page)).lastRun?.scope).toEqual({ kind: 'branch' });

    await panel(page).getByTestId('problems-run-menu').click();
    await page.getByRole('menuitem', { name: /^All pages/ }).click();
    await expect.poll(async () => (await checks(page)).lastRun?.scope).toEqual({ kind: 'all' });
    await panel(page).getByTestId('problems-run-main').click();
    await expect.poll(async () => (await checks(page)).status).toBe('done');
    await expect(panel(page).getByTestId('problems-summary')).toHaveText(/^Checked 20 pages · /);
  });

  test('a click on a problem opens its page; the keyboard walks the list and Enter opens a problem', async ({ page }) => {
    await open(page);
    await problemRows(page).filter({ hasText: 'Merge conflict markers' }).click();
    await expect(page).toHaveURL(/#\/page\?path=docs%2Fguides%2Frollback\.md/);
    await expect(page.getByRole('heading', { level: 1, name: 'Roll back a release' })).toBeVisible();
    await expect(problemRows(page).filter({ hasText: 'Merge conflict markers' })).toHaveAttribute('aria-selected', 'true');
    // The panel stayed open on the new page, with the clicked row focused.
    await expect(problemRows(page).filter({ hasText: 'Merge conflict markers' })).toBeFocused();

    await page.keyboard.press('Home');
    await expect(pageRows(page).first()).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(pageRows(page).first()).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(problemRows(page).nth(1)).toBeFocused();
    await expect(problemRows(page).nth(1)).toContainText('pipline');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/page\?path=docs%2Fguides%2Fdeploy\.md/);
    await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
    await page.keyboard.press('End');
    await expect(problemRows(page).last()).toBeFocused();
    await expect(problemRows(page).last()).toContainText('Heading level skipped');
  });

  test('Enter on a problem from another screen (Git graph) opens its page with the focus still on that problem, in Read and Edit', async ({ page }) => {
    for (const mode of ['read', 'edit'] as const) {
      await page.goto('/?latency=0&repo=1&problems=1#/graph');
      await page.waitForFunction(() => !!window.__gitedit);
      await page.evaluate((m) => window.__gitedit.services.settings.update({ pageMode: m }), mode);
      await page.getByTestId('app-shell').waitFor();
      await pageRows(page).first().focus();
      const pipline = problemRows(page).filter({ hasText: 'pipline' });
      for (let i = 0; i < 20 && !(await pipline.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown');
      await expect(pipline).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/#\/page\?path=docs%2Fguides%2Fdeploy\.md/);
      await expect(page.getByTestId(`screen-page-${mode}`)).toBeVisible();
      // The graph's panel went away with its screen: the page screen's panel takes the focus, on the same problem.
      await expect(pipline).toBeFocused();
      await expect(pipline).toHaveAttribute('tabindex', '0');
      // And keeps it once the page is on screen (Read's reveal, Edit's editor).
      await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
      await expect(pipline).toBeFocused();
    }
  });

  test('the divider resizes the panel (drag and ↑/↓); open state and height come back on another screen', async ({ page }) => {
    await open(page);
    const separator = page.getByRole('separator', { name: 'Problems panel height' });
    await separator.focus();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect(separator).toHaveAttribute('aria-valuenow', '312');
    const box = (await separator.boundingBox())!;
    await page.mouse.move(box.x + 300, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 300, box.y + box.height / 2 - 100, { steps: 6 });
    await page.mouse.up();
    await expect(separator).toHaveAttribute('aria-valuenow', '412');
    expect(await panelSetting(page)).toEqual({ open: true, height: 412 });
    // At most 70 % of the window.
    await separator.focus();
    await page.keyboard.press('End');
    await expect(separator).toHaveAttribute('aria-valuenow', String(Math.floor(1024 * 0.7)));
    await page.keyboard.press('Home');
    await expect(separator).toHaveAttribute('aria-valuenow', '160');
    await expect.poll(async () => Math.round((await panel(page).boundingBox())?.height ?? 0)).toBe(160);

    // Another repository screen renders its own shell: the panel comes back open at its height.
    await statusBar(page).getByTestId('open-git-graph').click();
    await expect(page).toHaveURL(/#\/graph/);
    await expect(panel(page)).toBeVisible();
    await expect.poll(async () => Math.round((await panel(page).boundingBox())?.height ?? 0)).toBe(160);
    await panel(page).getByRole('button', { name: 'Close problems panel' }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(statusBar(page).getByTestId('checks-toggle')).toBeFocused();
  });
});
