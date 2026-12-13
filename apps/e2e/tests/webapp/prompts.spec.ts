import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { watchProblems } from './problems';

/** The built service worker `vite preview` serves (webapp.config.ts). */
const SW_FILE = fileURLToPath(new URL('../../out/webapp/sw.js', import.meta.url));

/**
 * What the web app tells people about itself, under the enforced CSP: the demo banner (WebEditorDemo), "Reload to
 * update" once a new version waits (WebEditorUpdate), the desktop app's invitations (WebDesktopInvite), and the pages
 * shown instead of the app on a phone or in a browser without what it needs (WebUnsupported, WebUnsupportedBrowser).
 */

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';

test('the demo shows its banner, and Start over puts it back the way it started', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(`/demo#/page?path=${encodeURIComponent('docs/guides/testing.md')}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Testing' })).toBeVisible();
  await expect(page.getByText('It lives only in this browser and has nowhere to push.')).toBeVisible();
  await page.getByRole('button', { name: 'Start over' }).click();
  // Back on the deploy guide it opens with.
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/demo');
  await page.getByRole('button', { name: 'Open your own repository' }).click();
  await expect(page.getByRole('button', { name: /Open folder/ })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/');
  problems.check();
});

test('the agent button and Ctrl L show where the agent is', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  await page.getByTestId('agent-button').click();
  const invite = page.getByTestId('desktop-invite-ai');
  await expect(invite).toContainText('The agent works in the desktop app');
  await page.keyboard.press('Escape');
  await expect(invite).toBeHidden();
  await page.keyboard.press('Control+l');
  await expect(invite).toBeVisible();
  problems.check();
});

test('a phone gets "Open GitEdit.md on a computer"', async ({ browser }) => {
  const context = await browser.newContext({ userAgent: IPHONE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    const problems = watchProblems(page);
    await page.goto('/demo');
    await expect(page.getByRole('heading', { level: 1, name: 'Open GitEdit.md on a computer' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy link' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-support', 'phone');
    problems.check();
  } finally {
    await context.close();
  }
});

test('a browser without what the app needs is asked to update; the demo still runs there', async ({ page }) => {
  const problems = watchProblems(page);
  // A browser that cannot write files in the origin's storage (no `createWritable`).
  await page.addInitScript(() => {
    delete (FileSystemFileHandle.prototype as { createWritable?: unknown }).createWritable;
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: /^Update (Chrome|your browser) to use GitEdit\.md$/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Get the desktop app' })).toHaveAttribute('href', 'https://gitedit.md/#download');
  await expect(page.locator('html')).toHaveAttribute('data-support', 'old-browser');
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  problems.check();
});

test('a new version waits until "Reload to update", which reloads into it', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
  });
  // A new deployment: `sw.js` changes. The browser fetches it past Playwright's routing, so the served file itself
  // changes: another version (the same length, as the static server sent its size at start).
  const built = await readFile(SW_FILE, 'utf8');
  const version = /"([0-9a-f]{16})"/.exec(built)?.[1];
  expect(version).toBeTruthy();
  const next = [...version!].map((c) => (c === 'f' ? '0' : 'f')).join('');
  await writeFile(SW_FILE, built.replace(`"${version}"`, `"${next}"`));
  try {
    await page.evaluate(async () => void (await (await navigator.serviceWorker.getRegistration())?.update()));
  } finally {
    await writeFile(SW_FILE, built);
  }
  const prompt = page.getByTestId('web-update');
  await expect(prompt).toContainText('A new version of GitEdit.md is ready');
  // The new version waits: this tab still runs the one it started with.
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r?.waiting?.state))).toBe('installed');
  const reloaded = page.waitForEvent('framenavigated');
  await page.getByRole('button', { name: 'Reload to update' }).click();
  await reloaded;
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  await expect(prompt).toBeHidden();
  const state = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    return { waiting: reg?.waiting ?? null, controlled: navigator.serviceWorker.controller !== null };
  });
  expect(state).toEqual({ waiting: null, controlled: true });
  // The new version serves the page: its cache, not the first one's.
  expect(await page.evaluate(() => caches.keys())).toEqual([`gitedit-web-${next}`]);
  problems.check();
});
