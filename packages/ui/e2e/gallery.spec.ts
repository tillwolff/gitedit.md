import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ICON_NAMES } from '../src/icons';
import { expect, test, type Page } from './playwright';

/** Visual smoke test of `#/gallery` (dev:web): renders, matches board values, keyboard/pointer flows, screenshots. */

const SHOTS = join(dirname(fileURLToPath(import.meta.url)), 'screenshots');
const SECTIONS = [
  'tokens',
  'type',
  'icons',
  'buttons',
  'icon-buttons',
  'segmented',
  'tooltips',
  'badges',
  'keys',
  'menus',
  'dialogs',
  'fields',
  'lists',
  'feedback',
  'navigation',
  'tree',
  'brand',
];

async function openGallery(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || (m.type() === 'warning' && !m.text().includes('[vite]'))) problems.push(`${m.type()}: ${m.text()}`);
  });
  await page.goto('/?latency=0#/gallery');
  await expect(page.getByTestId('screen-gallery')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return problems;
}

const css = (page: Page, selector: string, prop: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

test('the gallery renders every section in light and dark without console errors', async ({ page }) => {
  const problems = await openGallery(page);
  for (const theme of ['light', 'dark']) for (const id of SECTIONS) await expect(page.locator(`#gallery-${theme}-${id}`)).toBeVisible();
  expect(await page.locator('#gallery-screens a').count()).toBeGreaterThanOrEqual(16);
  // Every glyph is drawn in the Icons section, the Checks and Settings ones included (the set's size is pinned in
  // test/ui.test.tsx; a fixed count here went stale when the AI icons came).
  const icons = page.locator('#gallery-light-icons .gx-icon');
  expect(await icons.count()).toBe(ICON_NAMES.length);
  for (const name of ['x-circle', 'check-circle', 'list-checks', 'wand', 'files', 'settings', 'log-out'])
    await expect(icons.filter({ has: page.locator('code', { hasText: new RegExp(`^${name}$`) }) }).locator('svg')).toBeVisible();
  expect(await page.evaluate(() => document.fonts.check('13px "Geist Variable"'))).toBe(true);
  expect(problems).toEqual([]);
});

test('components match the board values in both themes', async ({ page }) => {
  await openGallery(page);
  const light = '[data-testid="gallery-light"]';
  const dark = '[data-testid="gallery-dark"]';
  expect(await css(page, light, 'background-color')).toBe('rgb(255, 255, 255)');
  expect(await css(page, dark, 'background-color')).toBe('rgb(10, 10, 10)');
  // Primary button: #0A0A0A / white 600 at the 36 px dialog height; inverted in dark.
  const primary = `#gallery-light-buttons .ge-button--primary.ge-button--h36`;
  expect(await css(page, primary, 'background-color')).toBe('rgb(10, 10, 10)');
  expect(await css(page, primary, 'color')).toBe('rgb(255, 255, 255)');
  expect(await css(page, primary, 'height')).toBe('36px');
  expect(await css(page, primary, 'font-weight')).toBe('600');
  expect(await css(page, `#gallery-dark-buttons .ge-button--primary.ge-button--h36`, 'background-color')).toBe('rgb(250, 250, 250)');
  // Menu surface (280 wide, radius 12, #D6D6D6) and items (34 header, 32 context).
  expect(await css(page, `#gallery-light-menus .ge-popover`, 'width')).toBe('280px');
  expect(await css(page, `#gallery-light-menus .ge-popover`, 'border-top-left-radius')).toBe('12px');
  expect(await css(page, `#gallery-light-menus .ge-popover`, 'border-top-color')).toBe('rgb(214, 214, 214)');
  expect(await css(page, `#gallery-light-menus .ge-menu-list--header .ge-menu-item`, 'height')).toBe('34px');
  expect(await css(page, `#gallery-light-menus .ge-menu-list--context .ge-menu-item:not(.ge-menu-item--two-line)`, 'height')).toBe('32px');
  expect(await css(page, `#gallery-light-menus .ge-menu-item--destructive`, 'color')).toBe('rgb(207, 34, 46)');
  // Dialog panel: radius 14, border #D6D6D6; header 56, footer 64.
  expect(await css(page, `#gallery-light-dialogs .ge-dialog-panel`, 'border-top-left-radius')).toBe('14px');
  expect(await css(page, `#gallery-light-dialogs .ge-dialog-panel`, 'border-top-color')).toBe('rgb(214, 214, 214)');
  expect(await css(page, `#gallery-light-dialogs .ge-dialog-panel__header`, 'height')).toBe('56px');
  expect(await css(page, `#gallery-light-dialogs .ge-dialog-panel__footer`, 'height')).toBe('64px');
  // Git status colours (FR-TREE-10), tree row 30 px, selected #EBEBEB.
  expect(await css(page, `#gallery-light-badges .ge-status--M`, 'color')).toBe('rgb(154, 103, 0)');
  expect(await css(page, `#gallery-light-badges .ge-status--A`, 'color')).toBe('rgb(26, 127, 55)');
  expect(await css(page, `#gallery-dark-badges .ge-status--M`, 'color')).toBe('rgb(210, 153, 34)');
  expect(await css(page, `#gallery-light-tree .ge-tree-row--tree`, 'height')).toBe('30px');
  expect(await css(page, `#gallery-light-tree .ge-tree-row.is-selected`, 'background-color')).toBe('rgb(235, 235, 235)');
  // Segmented control: track #F0F0F0, active white.
  expect(await css(page, `#gallery-light-segmented .ge-segmented--md`, 'background-color')).toBe('rgb(240, 240, 240)');
  expect(await css(page, `#gallery-light-segmented .ge-segmented--md .is-active`, 'background-color')).toBe('rgb(255, 255, 255)');
  // Switch (Settings board): track 40 × 24 r12, off grey / on ink, 18 px knob in the inverse colour; dark off track
  // one step lighter (3.7:1 against the page).
  const switches = (theme: string, n: number) => `#gallery-${theme}-fields .ge-switch >> nth=${n}`;
  expect(await css(page, `${switches('light', 0)} >> .ge-switch__track`, 'width')).toBe('40px');
  expect(await css(page, `${switches('light', 0)} >> .ge-switch__track`, 'height')).toBe('24px');
  expect(await css(page, `${switches('light', 0)} >> .ge-switch__track`, 'border-top-left-radius')).toBe('12px');
  expect(await css(page, `${switches('light', 0)} >> .ge-switch__track`, 'background-color')).toBe('rgb(189, 189, 189)');
  expect(await css(page, `${switches('light', 1)} >> .ge-switch__track`, 'background-color')).toBe('rgb(10, 10, 10)');
  expect(await css(page, `${switches('light', 1)} >> .ge-switch__knob`, 'background-color')).toBe('rgb(255, 255, 255)');
  expect(await css(page, `${switches('light', 1)} >> .ge-switch__knob`, 'width')).toBe('18px');
  expect(await css(page, `${switches('dark', 0)} >> .ge-switch__track`, 'background-color')).toBe('rgb(107, 107, 107)');
  expect(await css(page, `${switches('dark', 1)} >> .ge-switch__track`, 'background-color')).toBe('rgb(250, 250, 250)');
  // Warning banner #FFF8C5 with #EAC54F border.
  expect(await css(page, `#gallery-light-feedback .ge-banner-bar--warning`, 'background-color')).toBe('rgb(255, 248, 197)');
  expect(await css(page, `#gallery-light-feedback .ge-banner-bar--warning`, 'border-bottom-color')).toBe('rgb(234, 197, 79)');
});

test('hints, menus and dialogs work with pointer and keyboard', async ({ page }) => {
  await openGallery(page);
  const sheet = page.locator('#gallery-light-menus');
  const more = sheet.getByRole('button', { name: 'More page actions' });
  // Pointer hover shows the "Press to …" hint (react-aria shows hover tooltips once the pointer modality is known).
  await page.mouse.click(4, 4);
  await more.hover();
  await expect(page.getByRole('tooltip')).toHaveText('Press to see more page actions');
  await page.mouse.move(0, 0);
  // Keyboard: open the page menu, move, run an action; focus returns to the trigger.
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'More page actions' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Page history' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(sheet.getByText('Last action: history')).toBeVisible();
  await expect(more).toBeFocused();
  // Submenu with ArrowRight.
  await sheet.getByRole('button', { name: 'Insert' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'Insert' })).toBeVisible();
  await page.keyboard.press('End');
  await expect(page.getByRole('menuitem', { name: 'Diagram' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menu', { name: 'Diagram' })).toBeVisible();
  await page.screenshot({ path: join(SHOTS, 'submenu-light.png') });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page.locator('.ge-popover:not(.ge-popover--inline)')).toHaveCount(0);
  // Modal dialog: opens, traps focus, Escape closes, focus returns.
  const dialogs = page.locator('#gallery-light-dialogs');
  const open = dialogs.getByRole('button', { name: 'Open the merge dialog' });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Merge branches' });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 6; i++) await page.keyboard.press('Tab');
  expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.screenshot({ path: join(SHOTS, 'modal-light.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  // Picker: the caret stays in the search field while the list filters.
  const finder = page.locator('#gallery-light-dialogs').getByRole('searchbox', { name: 'Find a branch' });
  await finder.fill('gloss');
  await expect(page.locator('#gallery-light-dialogs').getByRole('option')).toHaveCount(1);
  await expect(finder).toBeFocused();
});

test('screenshots of every section, light and dark', async ({ page }) => {
  await openGallery(page);
  await page.addStyleTag({ content: '.gx-toc { position: static !important; }' });
  for (const theme of ['light', 'dark']) {
    for (const id of SECTIONS) {
      const section = page.locator(`#gallery-${theme}-${id}`);
      await section.scrollIntoViewIfNeeded();
      const shot = await section.screenshot({ path: join(SHOTS, `${theme}-${id}.png`), animations: 'disabled' });
      expect(shot.byteLength).toBeGreaterThan(1000);
    }
  }
});
