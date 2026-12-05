import { expect, test, type FrameLocator, type Locator, type Page } from '@playwright/test';
import { paste, withClipboard } from '../clipboard';

/**
 * Keyboard focus in the diagram editor while its changes are written (D-36), in real Chromium against dev:web (mock
 * services, the bundled draw.io on `/__drawio/<version>/`). A write of a `.drawio.svg` renders its image in the hidden
 * render instance, and draw.io focused that frame after every load: a label being typed lost the keyboard, and the
 * canvas's copy and paste went to the hidden frame, until the user clicked the canvas again.
 * Owner: @gitedit/drawio (`DrawioRenderer`) and app (overlays/DiagramEditor).
 */

const PAGE = 'docs/architecture/README.md';
const DIAGRAM = 'docs/architecture/diagrams/overview.drawio.svg';

// Reading the clipboard checks that a copy arrived (copy and paste below).
test.use({ viewport: { width: 1400, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });

const editor = (page: Page) => page.getByTestId('diagram-editor');
const canvas = (page: Page): FrameLocator => editor(page).frameLocator('iframe');
const labels = (page: Page, text: string) => canvas(page).locator('.geDiagramContainer svg').getByText(text, { exact: true });
/** The title of the frame with the keyboard (`Diagram editor`, or `Diagram renderer` for the hidden render instance). */
const focusedFrame = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('title') ?? null);

async function openEditor(page: Page): Promise<void> {
  await page.goto(`/?latency=0&repo=1#/page?path=${encodeURIComponent(PAGE)}&mode=edit&overlay=diagram&o.path=${encodeURIComponent(DIAGRAM)}`);
  await expect(editor(page).locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 45_000 });
  await expect(labels(page, 'Web app')).toHaveCount(1, { timeout: 20_000 });
}

/** Mouse clicks at the middle of `target` (labels of shapes drawn on top of each other are hit wherever they are). */
async function middle(target: Locator): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (!box) throw new Error('not on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('a label being typed keeps the keyboard while the change before it is written', async ({ page }) => {
  await openEditor(page);
  const label = await middle(labels(page, 'Web app'));
  // A change with the mouse (the shape moves), written a second later; the label is opened for typing before that.
  await page.mouse.move(label.x, label.y);
  await page.mouse.down();
  await page.mouse.move(label.x + 40, label.y, { steps: 5 });
  await page.mouse.up();
  await page.mouse.dblclick(label.x + 40, label.y);
  const typing = canvas(page).locator('.mxCellEditor');
  await expect(typing).toHaveText('Web app');
  await expect(editor(page).getByTestId('diagram-written')).toBeVisible({ timeout: 20_000 });
  expect(await focusedFrame(page)).toBe('Diagram editor');
  await page.keyboard.type('Gateway');
  await expect(typing).toHaveText('Gateway');
});

test('copy and paste on the canvas still work after a change was written', async ({ page }) => {
  await openEditor(page);
  const label = await middle(labels(page, 'Web app'));
  const clipboardText = () => page.evaluate(() => navigator.clipboard.readText());
  // The system clipboard is shared with every other test running now (clipboard.ts).
  await withClipboard(async () => {
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await page.mouse.click(label.x, label.y);
    await page.keyboard.press('Control+C');
    // draw.io copies the selected shape as its XML: the paste below reads that, not whatever was there before.
    await expect.poll(clipboardText, { message: 'the copied shape is on the clipboard' }).toContain('mxGraphModel');
    await paste(page, labels(page, 'Web app'), 2);
    await expect(editor(page).getByTestId('diagram-written')).toBeVisible({ timeout: 20_000 });
    expect(await focusedFrame(page)).toBe('Diagram editor');
    await paste(page, labels(page, 'Web app'), 3);
  });
});
