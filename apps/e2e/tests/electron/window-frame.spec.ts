import { expect, test, type Page } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, pageRoute, unexpectedErrors, type Launched } from './support';

/**
 * Window frame (Window frame board, built app): on Windows and Linux the window has no menu bar and no OS title bar.
 * The page header is the top edge of the window: its empty parts move the window, and Minimize, Maximize / Restore
 * down and Close sit at its right end. macOS keeps its own frame (the suite only checks that no buttons are drawn).
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

const mac = process.platform === 'darwin';
let l: Launched;

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
});

test.afterAll(async () => {
  await l?.close();
});

const appRegion = (win: Page, selector: string) =>
  win
    .locator(selector)
    .first()
    .evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region'));
const windowState = () =>
  l.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]!;
    return { maximized: w.isMaximized(), minimized: w.isMinimized() };
  });

test('no menu bar, and the window buttons only where the OS draws no frame', async () => {
  const { win, app } = l;
  await expect(win.getByTestId('screen-welcome')).toBeVisible({ timeout: 30_000 });
  const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map((i) => i.role ?? i.label) ?? null);
  if (mac) {
    expect(menu).toEqual(['appmenu', 'editmenu', 'windowmenu']);
    await expect(win.getByRole('group', { name: 'Window' })).toHaveCount(0);
    return;
  }
  expect(menu).toBeNull();
  const buttons = win.getByRole('group', { name: 'Window' }).getByRole('button');
  expect(await buttons.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))).toEqual(['Minimize', 'Maximize', 'Close']);
  const box = await win.getByRole('group', { name: 'Window' }).boundingBox();
  expect(box).toEqual({ x: 1440 - 153, y: 0, width: 153, height: 51 });
});

test('the header moves the window; what can be pressed in it does not', async () => {
  test.skip(mac, 'macOS keeps its own title bar');
  const { win } = l;
  expect(await appRegion(win, '.ge-start__header')).toBe('drag');
  expect(await appRegion(win, '.ge-start__header button')).toBe('no-drag');
  expect(await appRegion(win, '.ge-window-controls')).toBe('no-drag');

  await openFolder(l);
  await go(win, pageRoute('docs/guides/deploy.md'));
  await expect(win.getByTestId('screen-page-read')).toBeVisible({ timeout: 30_000 });
  expect(await appRegion(win, '.ge-pagehead')).toBe('drag');
  expect(await appRegion(win, '.ge-pagehead .ge-crumbs ol')).toBe('no-drag');
  expect(await appRegion(win, '.ge-pagehead [role=radiogroup], .ge-pagehead [role=group]')).toBe('no-drag');
  // The page tree's top row (repository switcher, search) does not drag.
  expect(await appRegion(win, '.ge-frame__side')).not.toBe('drag');
  await l.shot('window-frame-page');

  // A modal hides the window behind it: nothing drags, so clicks reach the dialog.
  await win.keyboard.press('Control+P');
  await expect(win.getByRole('dialog')).toBeVisible();
  expect(await appRegion(win, '.ge-pagehead')).not.toBe('drag');
  await win.keyboard.press('Escape');
  await expect(win.getByRole('dialog')).toHaveCount(0);
  expect(await appRegion(win, '.ge-pagehead')).toBe('drag');
});

test('Maximize, Restore down and Minimize act on the window', async () => {
  test.skip(mac, 'macOS keeps its own title bar');
  const { win, app } = l;
  await win.getByRole('button', { name: 'Maximize' }).click();
  await expect.poll(windowState).toMatchObject({ maximized: true });
  await win.getByRole('button', { name: 'Restore down' }).click();
  await expect.poll(windowState).toMatchObject({ maximized: false });
  await expect(win.getByRole('button', { name: 'Maximize' })).toBeVisible();

  await win.getByRole('button', { name: 'Minimize' }).click();
  await expect.poll(windowState).toMatchObject({ minimized: true });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.restore());
  await expect.poll(windowState).toMatchObject({ minimized: false });
});

test('Close closes the window', async () => {
  test.skip(mac, 'macOS keeps its own title bar');
  const { win, app } = l;
  expect(unexpectedErrors(l.errors)).toEqual([]);
  const closed = app.waitForEvent('close');
  await win.getByRole('button', { name: 'Close' }).click();
  await closed;
});
