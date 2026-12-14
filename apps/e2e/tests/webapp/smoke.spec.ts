import { expect, test } from './fixtures';
import { watchProblems } from './problems';

/**
 * The web app (apps/web) built and served like its Docker image, under nginx.conf's CSP with Trusted Types enforced:
 * the start page at `/` with the repo worker running, the website's demo link `/demo` (F48), and the service worker that keeps
 * the app working offline after one visit. Every test fails on a CSP violation or an uncaught error.
 */

test('the start page opens at the root under the enforced CSP', async ({ page }) => {
  const problems = watchProblems(page);
  const response = await page.goto('/');
  const csp = response?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("require-trusted-types-for 'script'");
  await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible();
  await expect(page.getByText('Repositories in this browser')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-services', 'real');
  // The repo worker started under the CSP (worker-src, the gitedit-worker policy) and opened OPFS and IndexedDB.
  await expect(page.locator('html')).toHaveAttribute('data-repo-worker', 'ready');
  // F58: the workspace, markdown and checks workers wait for the first repository.
  await expect(page.locator('html')).toHaveAttribute('data-workers', 'idle');
  problems.check();
  // Trusted Types are enforced: a plain string never becomes HTML (this reports the one violation the test expects).
  const sink = await page.evaluate(() => {
    try {
      document.createElement('div').innerHTML = '<b>x</b>';
      return 'allowed';
    } catch {
      return 'blocked';
    }
  });
  expect(sink).toBe('blocked');
});

test('Open local folder is offered only by a browser with a folder picker (Chromium)', async ({ page, browserName }) => {
  const problems = watchProblems(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible();
  const local = page.getByRole('button', { name: /Open local folder…/ });
  if (browserName === 'chromium') await expect(local).toBeVisible();
  else await expect(local).toHaveCount(0);
  problems.check();
});

test('/demo opens the sample repository on its deploy guide', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  await expect(page.getByRole('button', { name: /acme\/platform/ }).first()).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/demo');
  // The demo never touches the browser's storage.
  await expect(page.locator('html')).not.toHaveAttribute('data-repo-worker', /.*/);
  problems.check();
});

test('/demo/<name> falls back to the demo it has, and a link into the demo keeps its place', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo/unknown');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  await page.goto(`/demo#/page?path=${encodeURIComponent('docs/guides/testing.md')}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Testing' })).toBeVisible();
  problems.check();
});

test('the app opens offline after one visit (service worker)', async ({ page, appNetwork, browserName }) => {
  const problems = watchProblems(page);
  // The origin `appNetwork` can switch off (the configured one, except in WebKit: fixtures.ts).
  const at = (path: string) => new URL(path, appNetwork.origin).href;
  await page.goto(at('/demo'));
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-service-worker', 'registered');
  // Installed and controlling this page (clients.claim), with the shell cached.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
  });
  await appNetwork.setOffline(true);
  try {
    // Answered by the worker (from its cache: the network is off), not by the browser's own cache. Only Chromium tells
    // Playwright which answers came from a service worker.
    const answer = await page.goto(at('/'));
    if (browserName === 'chromium') expect(answer?.fromServiceWorker()).toBe(true);
    await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible();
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
    await page.goto(at('/demo'));
    await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible();
  } finally {
    await appNetwork.setOffline(false);
  }
  problems.check();
});

test('the manifest names the app and its icons', async ({ request }) => {
  const response = await request.get('/manifest.webmanifest');
  expect(response.ok()).toBe(true);
  const manifest = (await response.json()) as { name: string; start_url: string; icons: { src: string }[] };
  expect(manifest.name).toBe('GitEdit.md');
  expect(manifest.start_url).toBe('/');
  for (const icon of manifest.icons) expect((await request.get(icon.src)).ok()).toBe(true);
});
