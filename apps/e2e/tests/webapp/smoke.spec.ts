import { DEMO_START, expect, START_PAGE, test } from './fixtures';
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
  await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible(START_PAGE);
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
  await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible(START_PAGE);
  const local = page.getByRole('button', { name: /Open local folder…/ });
  if (browserName === 'chromium') await expect(local).toBeVisible();
  else await expect(local).toHaveCount(0);
  problems.check();
});

test('#/gallery leads to the start page: the web app has no gallery of sample data (F58 review, round 3)', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/#/gallery');
  await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible(START_PAGE);
  await expect(page.getByTestId('screen-gallery')).toHaveCount(0);
  expect(new URL(page.url()).hash).not.toContain('gallery');
  problems.check();
});

test('/demo opens the sample repository on its deploy guide', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  await expect(page.getByRole('button', { name: /acme\/platform/ }).first()).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/demo');
  // A real git repository in the demo's own memory (the real services over the repo worker), in every browser.
  await expect(page.locator('html')).toHaveAttribute('data-services', 'real');
  await expect(page.locator('html')).toHaveAttribute('data-repo-worker', 'ready');
  // The app's own list of repositories in this browser never shows it.
  await page.goto('/');
  await expect(page.getByText('Repositories in this browser')).toBeVisible();
  await expect(page.getByText('acme/platform')).toHaveCount(0);
  problems.check();
});

test('/demo/<name> falls back to the demo it has, and a link into the demo keeps its place', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo/unknown');
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  await page.goto(`/demo#/page?path=${encodeURIComponent('docs/guides/testing.md')}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Testing' })).toBeVisible(DEMO_START);
  problems.check();
});

test('the app opens offline after one visit (service worker)', async ({ page, appNetwork, browserName }) => {
  const problems = watchProblems(page);
  // The origin `appNetwork` can switch off (the configured one, except in WebKit: fixtures.ts).
  const at = (path: string) => new URL(path, appNetwork.origin).href;
  await page.goto(at('/demo'));
  await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  await expect(page.locator('html')).toHaveAttribute('data-service-worker', 'registered');
  // Installed and controlling this page (clients.claim), with the shell cached.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
  });
  // The demo's repository is cached once the worker controls the page (main.tsx `keepForOffline`).
  await expect
    .poll(() =>
      page.evaluate(async () => {
        for (const name of await caches.keys())
          for (const r of await (await caches.open(name)).keys()) if (/\/demo-platform-[\w-]+\.zip$/.test(r.url)) return true;
        return false;
      }),
    )
    .toBe(true);
  problems.check();
  // Offline, the demo's page asks for code grammars and math fonts no cache holds (they load on first use, and the first
  // visit loaded them before the service worker controlled it); the app shows that code plain. WebKit also reports
  // every such failed load as an uncaught error of the page (`TypeError: Load failed` and the file's address): those
  // two, for the app's own files, are no error of the app's.
  if (browserName === 'webkit') problems.allow((p) => p === 'uncaught: TypeError: Load failed' || /^uncaught: \S*\/assets\/[\w.-]+\.?$/.test(p));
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
    await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
  } finally {
    await appNetwork.setOffline(false);
  }
  problems.check();
});

test('says it is loading until the app renders, instead of a blank page (first visit)', async ({ page }) => {
  const problems = watchProblems(page);
  // Holds the app's entry script back, like a slow first visit.
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let hits = 0;
  await page.route(/\/assets\/index-[^/]*\.js$/, async (route) => {
    hits++;
    await held;
    await route.continue();
  });
  try {
    await page.goto('/demo', { waitUntil: 'commit' });
    const loading = page.getByRole('status').filter({ hasText: 'Loading GitEdit.md…' });
    await expect(loading).toBeVisible();
    release();
    await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
    await expect(loading).toHaveCount(0);
    // The entry script was held back (a renamed chunk would make this test prove nothing). The service worker's
    // install can fetch it a second time for its cache.
    expect(hits).toBeGreaterThanOrEqual(1);
  } finally {
    release();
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

test('serves the licence texts of what the app includes, as About links them (F58)', async ({ request }) => {
  const notices = await request.get('/licenses/THIRD-PARTY-NOTICES.txt');
  expect(notices.ok()).toBe(true);
  expect(notices.headers()['content-type']).toMatch(/^text\/plain/);
  const text = await notices.text();
  // A package of the page, one only a worker bundles, and a Rust crate inside the TLS client.
  for (const name of ['react', 'isomorphic-git', 'rustls']) expect(text, `${name} is in the notices`).toMatch(new RegExp(`^${name} \\d`, 'm'));
  expect(await (await request.get('/licenses/LICENSE.txt')).text()).toContain('GNU AFFERO GENERAL PUBLIC LICENSE');
});

test('Settings shows the web build version and its release history under CSP (#183)', async ({ page }) => {
  const problems = watchProblems(page);
  const { version } = await (await page.request.get('/build.json')).json();
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click(START_PAGE);
  await page.getByRole('button', { name: 'Version and release notes' }).click();
  await expect(page.getByText(version, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy version' })).toBeVisible();
  const history = page.getByRole('region', { name: 'Release notes', exact: true });
  await expect(history.getByRole('article').first()).toHaveAccessibleName(`Version ${version}`);
  await expect(history.getByRole('article').last()).toHaveAccessibleName('Version 0.1.0');
  problems.check();
});
