import type { Page } from '@playwright/test';
import { browserKeepsFiles, expect, expectKeepsNoFilesHere, KEEPS_NO_FILES, test } from './fixtures';
import { watchProblems } from './problems';

/**
 * The web plan's phase 2 gate (D-60): open a public repository without signing in, then read it offline. The app is
 * built for the local relay and git host of `git-host.setup.ts` (`webapp.config.ts`): the clone runs through the relay
 * with TLS in the tab, as it does against GitHub. Under the enforced CSP; fails on a violation or an uncaught error.
 */

const REPO_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/acme/platform.git`;
const PRIVACY = "GitEdit doesn't store or have access to your files. Your git actions are encrypted, so we can't read any data that goes through our servers.";

async function openRepository(page: Page, url: string): Promise<void> {
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await dialog.getByRole('textbox', { name: 'Repository address' }).fill(url);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
}

test('opens a public repository without signing in, then reads it offline', async ({ page, appNetwork, browserName }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  // The origin `appNetwork` can switch off (the configured one, except in WebKit: fixtures.ts).
  const at = (path: string) => new URL(path, appNetwork.origin).href;
  await page.goto(at('/'));
  await expect(page.getByText(PRIVACY, { exact: true })).toBeVisible();
  // A first visit offers the demo.
  await expect(page.getByRole('heading', { name: 'Try it with the demo repository' })).toBeVisible();

  // An SSH address gets the HTTPS address of the same repository offered.
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  const field = dialog.getByRole('textbox', { name: 'Repository address' });
  await field.fill('git@github.com:acme/platform.git');
  await expect(dialog.getByText('Browsers can’t use SSH addresses. Use the HTTPS address of the same repository.')).toBeVisible();
  await dialog.getByRole('button', { name: /Use this address/ }).click();
  await expect(field).toHaveValue('https://github.com/acme/platform.git');
  await expect(dialog.getByText('GitHub · acme/platform')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  if (!(await browserKeepsFiles(page))) {
    // Only Playwright's WebKit on Windows (fixtures.ts): the app says so before it downloads anything.
    expectKeepsNoFilesHere(browserName);
    await openRepository(page, REPO_URL);
    await expect(dialog.getByText(KEEPS_NO_FILES)).toBeVisible({ timeout: 30_000 });
    problems.check();
    return;
  }

  await openRepository(page, REPO_URL);
  // Downloaded into the browser and opened at the docs root the repository suggests (docs/), read-only.
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('heading', { level: 2, name: /Pages\s*docs\// })).toBeVisible();
  // Read-only (D-60): the tree has no New page button.
  await expect(page.getByRole('button', { name: 'New page' })).toHaveCount(0);
  await page.goto(at(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`));
  await expect(page.getByRole('heading', { level: 1, name: /^Deploy/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit' })).toBeDisabled();
  await expect(page.getByText('Run the pipeline, then check the dashboard.')).toBeVisible();
  // The image comes from the repository in the browser.
  const image = page.getByRole('img', { name: 'Pipeline' });
  await expect(image).toBeVisible();
  expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(120);
  // Video and audio come in parts (Range), as players ask for them to seek.
  const clip = (await image.getAttribute('src'))!.replace(/docs\/img\/pipeline\.svg.*$/, 'docs/media/clip.mp4');
  const part = await page.evaluate(async (url) => {
    const r = await fetch(url, { headers: { Range: 'bytes=2-5' } });
    return { status: r.status, range: r.headers.get('Content-Range'), body: await r.text() };
  }, clip);
  expect(part).toEqual({ status: 206, range: 'bytes 2-5/10', body: '2345' });
  // A reload (as "Reload to update" does) reopens the repository on the same page.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: /^Deploy/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible();

  // Offline: the app, the repository, its pages and its history are all in the browser.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
  });
  await appNetwork.setOffline(true);
  try {
    await page.goto(at('/'));
    // Really offline: what no cache holds does not load. (Chromium and Firefox also tell the page so; WebKit's test
    // takes the server away instead, fixtures.ts.)
    expect(
      await page.evaluate(() =>
        fetch('/not-cached', { cache: 'no-store' }).then(
          () => 'answered',
          () => 'failed',
        ),
      ),
    ).toBe('failed');
    if (browserName !== 'webkit') expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const row = page.getByRole('button', { name: /^acme\/platform, valid\.test/ });
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible();
    await page.goto(at(`/#/page?path=${encodeURIComponent('docs/README.md')}`));
    await expect(page.getByRole('heading', { level: 1, name: /^Platform docs/ })).toBeVisible();
    await page.goto(at(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`));
    await expect(page.getByText('Run the pipeline, then check the dashboard.')).toBeVisible();
    await expect(page.getByRole('img', { name: 'Pipeline' })).toBeVisible();
  } finally {
    await appNetwork.setOffline(false);
  }
  problems.check();
});

test('a repository that is not there says so, and nothing is kept', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/');
  await openRepository(page, REPO_URL.replace('platform.git', 'missing.git'));
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await expect(dialog.getByRole('alert').or(dialog.getByRole('status'))).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { name: 'Try it with the demo repository' })).toBeVisible();
  problems.check();
});
