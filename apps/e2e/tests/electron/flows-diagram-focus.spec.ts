import { expect, test, type FrameLocator, type Locator } from '@playwright/test';
import { paste, withClipboard } from '../clipboard';
import { NOT_BUILT, built, clickCanvas, focusedFrame, go, launch, openFolder, pageRoute, unexpectedErrors, type Launched } from './support';

/**
 * Keyboard focus in the diagram editor while its changes are written (D-36), in the built app (`--state clean`). The
 * image of each write of a `.drawio.svg` is rendered by the hidden render instance (its own frame, site and process),
 * and draw.io focused that frame when it started and after every load: a label opened for typing lost the keyboard a
 * moment after a change before it was written, and copy and paste on the canvas went to the hidden frame.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let l: Launched;
const PAGE = 'docs/architecture/README.md';

const editor = () => l.win.getByTestId('diagram-editor');
const canvas = (): FrameLocator => editor().frameLocator('iframe');
const labels = (text: string) => canvas().locator('.geDiagramContainer svg').getByText(text, { exact: true });

/** The middle of `target`, for mouse clicks (labels of shapes drawn on top of each other are hit wherever they are). */
async function middle(target: Locator): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (!box) throw new Error('not on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function openEditor(label: string): Promise<void> {
  await go(l.win, pageRoute(PAGE, 'edit'));
  const img = l.win.locator('.ProseMirror .ge-ed-img--diagram img');
  await expect(img).toBeVisible({ timeout: 20_000 });
  await img.click();
  await expect(editor().locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 45_000 });
  await expect(labels(label)).toHaveCount(1, { timeout: 20_000 });
  // The hidden render instance starts once the editor has booted (an effect after it shows): there before any click, so
  // that clickCanvas waits for it (flows-diagram-disk.spec.ts does the same).
  await expect(l.win.locator('iframe[title="Diagram renderer"]')).toBeAttached({ timeout: 20_000 });
}

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('a label being typed keeps the keyboard while the change before it is written', async () => {
  await openEditor('Web client');
  const label = await middle(labels('Web client'));
  // A change with the mouse (the shape moves), written a second later; the label is opened for typing before that.
  await l.win.mouse.move(label.x, label.y);
  await l.win.mouse.down();
  await l.win.mouse.move(label.x + 40, label.y, { steps: 5 });
  await l.win.mouse.up();
  await l.win.mouse.dblclick(label.x + 40, label.y);
  const typing = canvas().locator('.mxCellEditor');
  await expect(typing).toHaveText('Web client');
  await expect(editor().getByTestId('diagram-written')).toBeVisible({ timeout: 20_000 });
  expect(await focusedFrame(l.win)).toBe('Diagram editor');
  await l.win.keyboard.type('Edge proxy');
  await expect(typing).toHaveText('Edge proxy');
  await l.win.keyboard.press('Escape');
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
});

test('copy and paste on the canvas still work after a change was written', async () => {
  await openEditor('worker');
  const label = await middle(labels('worker'));
  const clipboardText = () => l.app.evaluate(({ clipboard }) => clipboard.readText());
  // The system clipboard is shared with every other test running now (clipboard.ts).
  await withClipboard(async () => {
    await l.app.evaluate(({ clipboard }) => clipboard.clear());
    // Selects the shape once the hidden render instance runs and the editor has the keyboard (clickCanvas): run on its
    // own, this test opened the first editor of the app, and the render instance starting after a plain click moved
    // the keyboard to the app page, so the copy, the paste or the focus check after the write failed.
    await clickCanvas(l.win, canvas(), label);
    await l.win.keyboard.press('Control+C');
    // draw.io copies the selected shape as its XML: the paste below reads that, not whatever was there before.
    await expect.poll(clipboardText, { message: 'the copied shape is on the clipboard' }).toContain('mxGraphModel');
    await paste(l.win, labels('worker'), 2);
    await expect(editor().getByTestId('diagram-written')).toBeVisible({ timeout: 20_000 });
    expect(await focusedFrame(l.win)).toBe('Diagram editor');
    await paste(l.win, labels('worker'), 3);
  });
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
