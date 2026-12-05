import { expect, test } from '@playwright/test';

test('dev:web renders the Welcome screen with the recent repositories', async ({ page }) => {
  await page.goto('/?latency=0');
  await expect(page.getByTestId('screen-welcome')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Docs that live in git.' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'GitEdit.md' })).toBeVisible();
  await expect(page.getByText('acme/platform')).toBeVisible();
});

test('opening a recent repository shows the page shell (tree, page, status bar)', async ({ page }) => {
  await page.goto('/?latency=0');
  await page.getByText('acme/platform').click();
  await expect(page.getByTestId('app-shell')).toBeVisible();
  await expect(page.getByTestId('screen-page-read')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Deploy to production', level: 1 })).toBeVisible();
  await expect(page.getByRole('tree', { name: 'Pages' })).toContainText('Backend services');
  await expect(page.getByRole('button', { name: /^Branch docs\/deploy-guide/ })).toBeVisible();
  await expect(page.getByText('Saved to working tree')).toBeVisible();
});

test('every designed state in the gallery is reachable', async ({ page }) => {
  await page.goto('/?latency=0&repo=1#/gallery');
  // The gallery is a lazy chunk (every UI kit component): the dev server transforms it on first use, after `goto`'s
  // load event, which takes longer than 5 s while the Electron suites run alongside.
  await expect(page.getByTestId('screen-gallery')).toBeVisible({ timeout: 30_000 });
  const links = page.getByRole('link');
  expect(await links.count()).toBeGreaterThanOrEqual(16);
});
