import { expect, test, type FrameLocator, type Locator, type Page } from '@playwright/test';

/**
 * Renaming the open diagram's file from the diagram editor's header, in real Chromium against dev:web (mock services,
 * the bundled draw.io on `/__drawio/<version>/`): the change not written yet goes into the renamed file, the page's
 * link follows, and the same editor goes on writing the file under its new name, without loading draw.io again.
 * Owner: app (overlays/DiagramEditor, DiagramRenameDialog).
 */

const PAGE = 'docs/architecture/README.md';
const DIAGRAM = 'docs/architecture/diagrams/overview.drawio.svg';
const RENAMED = 'docs/architecture/diagrams/system.drawio.svg';

test.use({ viewport: { width: 1400, height: 900 } });

const editor = (page: Page) => page.getByTestId('diagram-editor');
const canvas = (page: Page): FrameLocator => editor(page).frameLocator('iframe');
const labels = (page: Page, text: string) => canvas(page).locator('.geDiagramContainer svg').getByText(text, { exact: true });

async function middle(target: Locator): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (!box) throw new Error('not on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Moves the shape labelled `text` by `dx` (a change draw.io reports a moment later). */
async function drag(page: Page, text: string, dx: number): Promise<void> {
  const at = await middle(labels(page, text));
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + dx, at.y, { steps: 5 });
  await page.mouse.up();
}

test('renames the open diagram with its links, and the editor goes on with the renamed file', async ({ page }) => {
  await page.goto(`/?latency=0&repo=1#/page?path=${encodeURIComponent(PAGE)}&mode=read&overlay=diagram&o.path=${encodeURIComponent(DIAGRAM)}`);
  await expect(editor(page).locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 45_000 });
  await expect(labels(page, 'Web app')).toHaveCount(1, { timeout: 20_000 });
  // Marks the frame: a remounted editor would bring another one.
  await editor(page)
    .locator('iframe')
    .evaluate((f) => f.setAttribute('data-e2e-mark', 'before'));

  await drag(page, 'Web app', 40);
  await editor(page).getByRole('button', { name: 'Rename file' }).click();
  const dialog = page.getByTestId('diagram-rename-dialog');
  await expect(dialog.getByRole('textbox', { name: 'File name' })).toHaveValue('overview');
  await dialog.getByRole('textbox', { name: 'File name' }).fill('system');
  await expect(dialog.getByText('Becomes architecture/diagrams/system.drawio.svg.', { exact: false })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'File name' }).press('Enter');
  // The page links to the diagram: what changes is listed first.
  const preview = page.getByTestId('diagram-rename-preview');
  await expect(preview.getByText('architecture/README.md')).toBeVisible();
  await preview.getByRole('button', { name: 'Rename' }).click();

  await expect(editor(page).getByRole('heading', { name: 'system.drawio.svg' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`o\\.path=${encodeURIComponent(RENAMED)}`));
  await expect(editor(page).getByTestId('diagram-deleted')).toHaveCount(0);
  // The same editor and draw.io go on.
  await expect(editor(page).locator('iframe[data-e2e-mark="before"]')).toHaveCount(1);
  await expect(labels(page, 'Web app')).toHaveCount(1);

  await drag(page, 'Web app', 40);
  await expect(editor(page).getByTestId('diagram-written')).toBeVisible({ timeout: 20_000 });
  await expect(editor(page).getByTestId('diagram-write-error')).toHaveCount(0);

  await editor(page).getByRole('button', { name: 'Close' }).click();
  await expect(editor(page)).toHaveCount(0);
  // In the same run (the mock services keep their files only in memory): the page's link follows the file.
  await page.evaluate((path) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=source`), PAGE);
  await expect(page.getByText('![Overview](diagrams/system.drawio.svg)')).toBeVisible({ timeout: 20_000 });
});
