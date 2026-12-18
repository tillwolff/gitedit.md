import { browserKeepsFiles, expect, expectKeepsNoFilesHere, test } from './fixtures';
import { watchProblems } from './problems';

/**
 * The web app's sandbox origin (D-60; apps/web-sandbox): Mermaid renders in the sandbox's frame, a plain draw.io file
 * in draw.io's hidden render frame and a Word document in the viewer's frame, both on another site than the app (`localhost` here, the app is on
 * `127.0.0.1`), under the app's enforced CSP, whose frame-src allows that origin only. The sandbox lets only the app
 * frame its pages (`webapp.config.ts` builds and serves it). In Chromium, Firefox and WebKit (`fixtures.ts`); where the
 * browser keeps no files (Playwright's WebKit on Windows) nothing can be downloaded, so only the headers are checked.
 */

const REPO_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/acme/platform.git`;
const SANDBOX = `http://localhost:${process.env['GITEDIT_WEBAPP_SANDBOX_PORT']}`;

test('Mermaid, draw.io and a Word document render in frames of the sandbox origin', async ({ page, baseURL, browserName }) => {
  const problems = watchProblems(page);
  // Only the app may frame the sandbox's pages; the app frames nothing else.
  const mermaid = await page.request.get(`${SANDBOX}/mermaid/index.html`);
  expect(mermaid.headers()['content-security-policy']?.endsWith(`; frame-ancestors ${baseURL}`)).toBe(true);
  const app = await page.request.get('/');
  expect(app.headers()['content-security-policy']).toContain(`; frame-src ${SANDBOX};`);

  await page.goto('/');
  if (!(await browserKeepsFiles(page))) {
    // Only Playwright's WebKit on Windows (fixtures.ts): no repository can be downloaded to show diagrams from.
    expectKeepsNoFilesHere(browserName);
    return;
  }
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await dialog.getByRole('textbox', { name: 'Repository address' }).fill(REPO_URL);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });

  await page.goto(`/#/page?path=${encodeURIComponent('docs/guides/architecture.md')}`);
  await expect(page.getByRole('heading', { level: 1, name: /^Architecture/ })).toBeVisible();
  await expect(page.locator('figure.ge-mermaid--ready .ge-mermaid__canvas svg').first()).toBeVisible({ timeout: 30_000 });
  const drawing = page.locator('.ge-markdown img[data-asset-path="docs/img/flow.drawio"]');
  await expect(drawing).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/, { timeout: 60_000 });
  await expect.poll(() => drawing.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(50);

  // Both ran in frames of the sandbox origin, not the app's.
  const frames = page.frames().map((f) => f.url());
  expect(frames).toContain(`${SANDBOX}/mermaid/index.html`);
  expect(frames.some((url) => url.startsWith(`${SANDBOX}/drawio/`))).toBe(true);

  // A Word document in the viewer (D-40) on the same origin.
  await page.goto(`/#/file?path=${encodeURIComponent('docs/img/summary.docx')}`);
  const viewer = page.locator('[data-testid="file-office"] iframe');
  await expect(viewer).toHaveAttribute('src', `${SANDBOX}/office/index.html`);
  await expect(page.frameLocator('[data-testid="file-office"] iframe').getByText('Q3 summary')).toBeVisible({ timeout: 30_000 });
  problems.check();
});

test('Mermaid, a Word document and draw.io render offline after one visit (the sandbox origin has a service worker)', async ({
  page,
  context,
  browserName,
}) => {
  // Playwright's WebKit switches only the app's server off, through a proxy (fixtures.ts), and the sandbox is built for
  // the app's own origin, which that proxy is not: there nothing would show that the frames come from a cache.
  test.skip(browserName === 'webkit', "Playwright's WebKit cannot switch the sandbox origin off");
  test.setTimeout(150_000);
  const problems = watchProblems(page);
  await page.goto('/');
  if (!(await browserKeepsFiles(page))) {
    expectKeepsNoFilesHere(browserName);
    return;
  }
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await dialog.getByRole('textbox', { name: 'Repository address' }).fill(REPO_URL);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });
  // Opening a repository framed the sandbox's offline page, whose worker cached Mermaid and the viewer at install.
  await expect(page.locator('html')).toHaveAttribute('data-sandbox-offline', 'ready', { timeout: 90_000 });
  await expect(page.locator('iframe[src$="/offline/index.html"]')).toHaveCount(0);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
  });

  await context.setOffline(true);
  try {
    // Never shown online in this test: everything comes from the two workers' caches.
    await page.goto(`/#/page?path=${encodeURIComponent('docs/guides/architecture.md')}`);
    await page.reload();
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    await expect(page.getByRole('heading', { level: 1, name: /^Architecture/ })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('figure.ge-mermaid--ready .ge-mermaid__canvas svg').first()).toBeVisible({ timeout: 30_000 });
    expect(page.frames().map((f) => f.url())).toContain(`${SANDBOX}/mermaid/index.html`);
    // Offline the app frames no offline page again.
    await expect(page.locator('iframe[src$="/offline/index.html"]')).toHaveCount(0);

    await page.goto(`/#/file?path=${encodeURIComponent('docs/img/summary.docx')}`);
    await expect(page.frameLocator('[data-testid="file-office"] iframe').getByText('Q3 summary')).toBeVisible({ timeout: 30_000 });
  } finally {
    await context.setOffline(false);
  }

  // draw.io is not cached at install (about 60 MB): what a visit used works offline afterwards.
  const drawing = page.locator('.ge-markdown img[data-asset-path="docs/img/flow.drawio"]');
  await page.goto(`/#/page?path=${encodeURIComponent('docs/guides/architecture.md')}`);
  await page.reload();
  await expect(drawing).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/, { timeout: 60_000 });
  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: /^Architecture/ })).toBeVisible({ timeout: 30_000 });
    // Rendered now, offline: previews are kept in memory only, so this picture is draw.io's from the worker's cache.
    await expect(drawing).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/, { timeout: 60_000 });
  } finally {
    await context.setOffline(false);
  }
  problems.check();
});
