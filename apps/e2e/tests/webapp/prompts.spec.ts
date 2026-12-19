import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Page } from '@playwright/test';
import { DEMO_START, expect, test } from './fixtures';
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
  await expect(page.getByRole('heading', { level: 1, name: 'Testing' })).toBeVisible(DEMO_START);
  await expect(page.getByText('It lives only in this browser and has nowhere to push.')).toBeVisible();
  await page.getByRole('button', { name: 'Start over' }).click();
  // Back on the deploy guide it opens with.
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  expect(new URL(page.url()).pathname).toBe('/demo');
  await page.getByRole('button', { name: 'Open your own repository' }).click();
  await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/');
  problems.check();
});

test('the agent button and Ctrl L show where the agent is', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  await page.getByTestId('agent-button').click();
  const invite = page.getByTestId('desktop-invite-ai');
  await expect(invite).toContainText('The agent works in the desktop app');
  await page.keyboard.press('Escape');
  await expect(invite).toBeHidden();
  // Cmd L where the browser says it runs on a Mac (Playwright's WebKit does on every system: `osOf`), else Ctrl L.
  const mod = await page.evaluate(() => (/Mac|iPhone|iPad/i.test(`${navigator.platform} ${navigator.userAgent}`) ? 'Meta' : 'Control'));
  await page.keyboard.press(`${mod}+l`);
  await expect(invite).toBeVisible();
  problems.check();
});

test('a phone gets "Open GitEdit.md on a computer"', async ({ browser, browserName }) => {
  // Firefox has no mobile emulation (`isMobile`); the phone's user agent, size and touch are what the app looks at.
  const context = await browser.newContext({ userAgent: IPHONE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: browserName !== 'firefox' });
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
  await expect(page.getByRole('heading', { level: 1, name: /^Update (Chrome|Firefox|Safari|your browser) to use GitEdit\.md$/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Get the desktop app' })).toHaveAttribute('href', 'https://gitedit.md/#download');
  await expect(page.locator('html')).toHaveAttribute('data-support', 'old-browser');
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  problems.check();
});

test('a window that gives the site no file storage says so instead of the start page; the demo still runs there', async ({ page }) => {
  const problems = watchProblems(page);
  // As Safari's and Firefox's private windows do: the API is there, the folder is refused.
  await page.addInitScript(() => {
    StorageManager.prototype.getDirectory = () => Promise.reject(new DOMException('The operation is insecure.', 'SecurityError'));
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'This window can’t keep repositories' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-support', 'no-storage');
  await expect(page.locator('html')).not.toHaveAttribute('data-repo-worker', /.*/);
  await page.getByRole('link', { name: 'Try the demo' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  problems.check();
});

test('a new version waits until "Reload to update", which reloads into it; other tabs are asked, not reloaded', async ({ page, context, browserName }) => {
  // The browsers' projects run in parallel against the same build: one test at a time changes the served `sw.js`, and
  // it holds the lock from before its pages install a worker until the file is back, so no page of another browser's
  // test has installed the changed version (waiting for the lock is part of the test's time).
  test.setTimeout(150_000);
  const unlock = await lockServedWorker();
  try {
    await newVersionTest(page, context, browserName);
  } finally {
    await unlock();
  }
});

async function newVersionTest(page: Page, context: BrowserContext, browserName: string): Promise<void> {
  const problems = watchProblems(page);
  const controlled = async (p: Page) => {
    await p.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
    });
  };
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  await controlled(page);
  const other = await context.newPage();
  await other.goto('/demo');
  await expect(other.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  await controlled(other);
  // A mark that a reload would lose.
  await other.evaluate(() => ((globalThis as { __notReloaded?: boolean }).__notReloaded = true));

  // A new deployment: `sw.js` changes. The browser fetches it past Playwright's routing, so the served file itself
  // changes, to another version of the same length (the static server sent its size at start), swapped in at once
  // (a rename) and kept until the end, so the browser's own checks after the reload find the same version.
  const original = await readFile(SW_FILE, 'utf8');
  const version = /"([0-9a-f]{16})"/.exec(original)?.[1];
  // Another version per browser, so no browser's test ever finds the version another one installed.
  const shift = 1 + ['chromium', 'firefox', 'webkit'].indexOf(browserName);
  const next = [...(version ?? '')].map((c) => ((parseInt(c, 16) + shift) % 16).toString(16)).join('');
  try {
    expect(version).toBeTruthy();
    await swapIn(original.replace(`"${version}"`, `"${next}"`));
    await page.evaluate(async () => void (await (await navigator.serviceWorker.getRegistration())?.update()));
    const prompt = page.getByTestId('web-update');
    await expect(prompt).toContainText('A new version of GitEdit.md is ready');
    await expect(prompt).toContainText('The demo starts over when it reloads');
    // The new version waits: this tab still runs the one it started with.
    expect(await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r?.waiting?.state))).toBe('installed');
    const reloaded = page.waitForEvent('framenavigated');
    await page.getByRole('button', { name: 'Reload to update' }).click();
    await reloaded;
    await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
    await expect(prompt).toBeHidden();
    // Another check finds nothing newer: the new version runs and nothing waits.
    const state = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      await reg?.update();
      return { waiting: reg?.waiting?.state ?? null, controlled: navigator.serviceWorker.controller !== null, caches: (await caches.keys()).sort() };
    });
    // The other tab still runs the old version: its cache stays, so its chunks still load (F58 review, W3).
    expect(state).toEqual({ waiting: null, controlled: true, caches: [`gitedit-web-${next}`, `gitedit-web-${version}`].sort() });

    // The other tab was not reloaded behind the user's back: it asks, and its button reloads it.
    await expect(other.getByTestId('web-update')).toBeVisible();
    expect(await other.evaluate(() => (globalThis as { __notReloaded?: boolean }).__notReloaded)).toBe(true);
    const otherReloaded = other.waitForEvent('framenavigated');
    await other.getByRole('button', { name: 'Reload to update' }).click();
    await otherReloaded;
    await expect(other.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
    await expect(other.getByTestId('web-update')).toBeHidden();
  } finally {
    await swapIn(original);
    await other.close();
  }
  problems.check();
}

/**
 * Waits until no other test (in another browser's worker process) changes the served `sw.js`, then holds it: a folder
 * next to it that only one process can create. Resolves with the release.
 */
async function lockServedWorker(): Promise<() => Promise<void>> {
  const lock = `${SW_FILE}.lock`;
  for (let tries = 0; ; tries++) {
    try {
      await mkdir(lock);
      return () => rm(lock, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || tries > 1200) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * Replaces the served `sw.js` in one step (a parallel test never reads half a file). On Windows a rename over a file
 * that another process has open (the preview server sending it to another browser's test) fails with EPERM, EACCES
 * or EBUSY until that read ends (a virus scan of the new file does the same): it is tried again for up to 10 s, as
 * graceful-fs does. Beta PR 172's Windows run failed here when swapping the original back.
 */
async function swapIn(content: string): Promise<void> {
  const temp = `${SW_FILE}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, content);
  for (let tries = 0; ; tries++) {
    try {
      await rename(temp, SW_FILE);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') || tries >= 100) {
        await rm(temp, { force: true });
        throw err;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
