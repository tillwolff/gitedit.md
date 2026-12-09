import { expect, test, type Page } from '@playwright/test';

/**
 * Find on this page in Read mode (F49, FR-EDIT-17) in real Chromium: Ctrl+F opens the find bar over the rendered page,
 * every match is highlighted with the CSS Custom Highlight API (the diagram's own "Smoke tests" label is not counted),
 * Enter brings the next match into view, Esc closes the bar and removes the highlights.
 * Owner: app (packages/app/src/screens/page/read).
 */

const DEPLOY = 'docs/guides/deploy.md';

// The boards' frame: 1440 x 1024 (280 tree + 1160 main); short enough that the last match is below the fold.
test.use({ viewport: { width: 1440, height: 700 } });

const highlights = (page: Page) =>
  page.evaluate(() => {
    const h = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights;
    return { all: h.get('ge-read-find-match')?.size ?? 0, current: h.get('ge-read-find-current')?.values().next().value?.toString() ?? null };
  });

/** Whether the current match lies inside the visible part of the Read scroller. */
const currentInView = (page: Page) =>
  page.evaluate(() => {
    const range = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('ge-read-find-current')?.values().next().value;
    const scroller = document.querySelector('[data-testid="read-scroller"]');
    if (!range || !scroller) return false;
    const r = range.getBoundingClientRect();
    const v = scroller.getBoundingClientRect();
    return r.height > 0 && r.top >= v.top && r.bottom <= v.bottom;
  });

test('Ctrl+F finds text on the page in Read mode (F49)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/?latency=0&repo=1#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`);
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible({ timeout: 30_000 });
  // The pipeline diagram is drawn (its labels are SVG text, which find leaves out).
  await expect(page.locator('.ge-read__article svg').getByText('Smoke tests')).toHaveCount(1, { timeout: 15_000 });

  await page.keyboard.press('ControlOrMeta+f');
  const find = page.getByRole('textbox', { name: 'Find on this page' });
  await expect(find).toBeFocused();
  await find.fill('smoke tests');
  const count = page.getByTestId('read-find-count');
  await expect(count).toHaveText('1 of 3');
  await expect.poll(() => highlights(page)).toEqual({ all: 2, current: 'smoke\ntests' });
  expect(await currentInView(page)).toBe(true);

  await find.press('Enter');
  await expect(count).toHaveText('2 of 3');
  await find.press('Enter');
  await expect(count).toHaveText('3 of 3');
  await expect.poll(() => highlights(page)).toEqual({ all: 2, current: 'smoke tests' });
  // The last match ("If the smoke tests fail …") was below the fold: it is scrolled into view.
  await expect.poll(() => currentInView(page)).toBe(true);
  expect(await page.getByTestId('read-scroller').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  await find.press('Shift+Enter');
  await expect(count).toHaveText('2 of 3');
  await find.fill('nowhere on this page');
  await expect(count).toHaveText('No results');

  await find.fill('Deploy');
  await expect(count).toHaveText(/^\d+ of \d+$/);
  await find.press('Escape');
  await expect(page.getByTestId('read-find')).toHaveCount(0);
  await expect.poll(() => highlights(page)).toEqual({ all: 0, current: null });
  expect(errors).toEqual([]);
});
