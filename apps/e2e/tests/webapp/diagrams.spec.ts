import type { FrameLocator, Page } from '@playwright/test';
import { browserKeepsFiles, expect, expectKeepsNoFilesHere, test } from './fixtures';
import { watchProblems } from './problems';

/**
 * Diagrams on the web (the web plan's phase 4, F57; T26): draw.io runs on the sandbox origin (`sandbox.spec.ts`), and a
 * diagram is edited there and written into the repository in the browser as in the desktop app (D-36: every change is
 * written). The web app never boots the editor on idle (F58: draw.io loads on first use); the pointer on a diagram in a
 * page starts it (T26), so the click that follows finds it booting or ready, where the browser can keep a frame alive
 * while moving it (`Element.moveBefore`: Chromium and Firefox, not WebKit, where the click boots the editor). Under the
 * enforced CSP; fails on a violation or an uncaught error.
 */

const REPO_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/acme/platform.git`;

/**
 * The editor has the keyboard once a click on the canvas reached it (the frame is on another site). Where the click
 * did not hand it over (a renderer process that started after it takes page focus back, see the desktop's
 * `clickCanvas` in `tests/electron/support.ts`), a focus change on the frame does.
 */
async function clickCanvas(page: Page, canvas: FrameLocator): Promise<void> {
  const hasKeyboard = () => canvas.locator('body').evaluate(() => document.hasFocus());
  await canvas.locator('.geDiagramContainer').click({ position: { x: 20, y: 20 } });
  const clicked = await expect
    .poll(hasKeyboard, { timeout: 500 })
    .toBe(true)
    .then(
      () => true,
      () => false,
    );
  if (!clicked)
    await page.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>('iframe[title="Diagram editor"]');
      // A focus change even when the page still names the frame (`focus()` on the focused element does nothing).
      if (frame && document.activeElement === frame) frame.blur();
      frame?.focus();
      frame?.contentWindow?.focus();
    });
  await expect.poll(hasKeyboard, { message: 'the diagram editor has the keyboard' }).toBe(true);
}

test('a diagram is edited in draw.io on the sandbox origin and written into the repository in the browser (F57, T26)', async ({ page, browserName }) => {
  test.setTimeout(150_000);
  const problems = watchProblems(page);
  await page.goto('/');
  if (!(await browserKeepsFiles(page))) {
    // Only Playwright's WebKit on Windows (fixtures.ts): no repository can be downloaded to edit a diagram in.
    expectKeepsNoFilesHere(browserName);
    return;
  }
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await dialog.getByRole('textbox', { name: 'Repository address' }).fill(REPO_URL);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });

  // No editor before the pointer reaches the diagram (never on idle on the web), one parked off screen after it (T26)
  // where frames can be kept; where they cannot (WebKit) none, and the click boots the editor.
  const parked = page.locator('.ge-drawio-parking > iframe');
  const keepsWarm = await page.evaluate(() => typeof (Element.prototype as { moveBefore?: unknown }).moveBefore === 'function');
  await page.goto(`/#/page?path=${encodeURIComponent('docs/guides/architecture.md')}&mode=edit`);
  // main is protected: this test keeps its change in the browser, on main.
  await page.getByRole('dialog', { name: 'Start a change' }).getByRole('button', { name: 'Keep editing on main' }).click();
  // The pointer leaves the page's content, so that no layout change puts the diagram under it before the hover.
  await page.mouse.move(5, 5);
  const img = page.locator('.ProseMirror .ge-ed-img--diagram img');
  await expect(img).toBeVisible({ timeout: 30_000 });
  // Longer than the desktop's idle preload waits (1.5 s, then up to 5 s for an idle moment).
  await page.waitForTimeout(7000);
  await expect(parked).toHaveCount(0);
  await img.hover();
  if (keepsWarm) await expect(parked).toHaveCount(1, { timeout: 15_000 });
  else {
    await page.waitForTimeout(500);
    await expect(parked).toHaveCount(0);
  }

  // The click opens that editor; a change is written to the diagram file (D-36).
  await img.click();
  const editor = page.getByTestId('diagram-editor');
  await expect(editor).toBeVisible({ timeout: 20_000 });
  await expect(editor.locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 60_000 });
  const canvas = editor.frameLocator('iframe');
  await expect(canvas.locator('.geDiagramContainer')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.ge-diagram-scrim[data-entering]')).toHaveCount(0, { timeout: 10_000 });
  await clickCanvas(page, canvas);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Control+D');
  await expect(editor.getByTestId('diagram-written')).toHaveText('Saved to working tree', { timeout: 20_000 });
  await editor.getByRole('button', { name: 'Close' }).click();
  await expect(editor).toBeHidden();

  // Changes lists the diagram, the only file changed in the browser's copy of the repository.
  await page.goto('/#/changes');
  const changes = page.getByRole('region', { name: 'Changes' });
  await expect(changes.getByText('Unstaged · 1')).toBeVisible({ timeout: 20_000 });
  await expect(changes.getByText('flow.drawio').first()).toBeVisible();
  problems.check();
});
