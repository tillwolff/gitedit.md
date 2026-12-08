import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Smoke test and accessibility check of the built website (T20, NFR-11), served by `vite preview` with nginx.conf's
 * security headers (website.config.ts): every page loads under the production CSP with no error and nothing from
 * other servers, uses the bundled Geist fonts (T19), has working links, fits a phone, works with the keyboard and
 * without JavaScript, and passes axe's WCAG 2.2 AA rules in light and dark.
 */

/** Every page of the site, at the address nginx serves it (apps/website/vite.config.ts build inputs). */
const PAGES = [
  { path: '/', title: 'Writing documentation should be fun.' },
  { path: '/ai', title: 'AI beside the page. The last word stays yours.' },
  { path: '/release-notes', title: 'Release notes' },
  { path: '/imprint', title: 'Imprint' },
  { path: '/privacy', title: 'Privacy policy' },
  { path: '/code-signing-policy', title: 'Code signing policy' },
] as const;

/** Rules axe checks: WCAG 2.0, 2.1 and 2.2 at levels A and AA (NFR-11). */
const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

/** Paths nginx alone answers (redirects into the installers bucket, update feeds); the preview server has no route. */
const NGINX_ONLY = /^\/(download|updates)\//;

/**
 * Records what would show that a page is broken in production: console errors (CSP and Trusted Types violations are
 * reported there), uncaught exceptions, failed requests, error responses and requests to other servers.
 */
function watchProblems(page: Page, allowStatus: (url: string) => boolean = () => false): string[] {
  const problems: string[] = [];
  const origin = new URL(test.info().project.use.baseURL!).origin;
  page.on('console', (message) => {
    // Chromium also logs every error response; those are judged below.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== origin) problems.push(`request to another server: ${request.url()}`);
  });
  page.on('requestfailed', (request) => problems.push(`request failed: ${request.url()} (${request.failure()?.errorText})`));
  page.on('response', (response) => {
    if (response.status() >= 400 && !allowStatus(response.url())) problems.push(`${response.status()}: ${response.url()}`);
  });
  return problems;
}

async function axeViolations(page: Page): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_AA).analyze();
  return violations.map(({ id, help, nodes }) => `${id} (${help}): ${nodes.map((node) => node.target.join(' ')).join(', ')}`);
}

for (const { path, title } of PAGES) {
  test.describe(path, () => {
    test('loads under the production CSP with no errors and nothing from other servers', async ({ page }) => {
      const problems = watchProblems(page);
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      expect(response?.headers()['content-security-policy']).toContain("require-trusted-types-for 'script'");
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
      await page.waitForLoadState('networkidle');
      expect(problems).toEqual([]);
    });

    test('passes the WCAG 2.2 AA checks of axe in light and dark', async ({ page }) => {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await page.goto(path);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        expect({ colorScheme, violations: await axeViolations(page) }).toEqual({ colorScheme, violations: [] });
      }
    });

    test('fits a phone without scrolling sideways and passes axe there', async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await page.goto(path);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
      expect(await axeViolations(page)).toEqual([]);
    });

    test('starts with a skip link that moves the keyboard to the content', async ({ page }) => {
      await page.goto(path);
      await page.keyboard.press('Tab');
      const skip = page.getByRole('link', { name: 'Skip to content' });
      await expect(skip).toBeFocused();
      await expect(skip).toBeInViewport();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/#main$/);
      await page.keyboard.press('Tab');
      // The next stop is inside the content, not back in the header.
      expect(await page.evaluate(() => document.activeElement?.closest('main') !== null)).toBe(true);
    });
  });
}

test('uses the bundled Geist and Geist Mono fonts (T19)', async ({ page }) => {
  const fonts: string[] = [];
  page.on('response', (response) => {
    if (response.url().endsWith('.woff2') && response.ok()) fonts.push(new URL(response.url()).pathname);
  });
  // The release notes have code (Geist Mono) next to the text (Geist).
  await page.goto('/release-notes');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const loaded = await page.evaluate(() => [...document.fonts].filter((face) => face.status === 'loaded').map((face) => face.family.replaceAll('"', '')));
  expect(new Set(loaded)).toEqual(new Set(['Geist Variable', 'Geist Mono Variable']));
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(/^"Geist Variable"/);
  // Served by the site itself (content-hashed under /assets/). Which other subsets load depends on the characters of
  // the release notes, so only the Latin ones are required.
  for (const font of fonts) expect(font).toMatch(/^\/assets\/geist(-mono)?-[a-z0-9-]+-wght-normal-[\w-]+\.woff2$/);
  for (const family of ['geist', 'geist-mono']) expect(fonts.some((font) => font.startsWith(`/assets/${family}-latin-wght-normal-`))).toBe(true);
});

test('answers an unknown address with the 404 page', async ({ page }) => {
  const problems = watchProblems(page, (url) => new URL(url).pathname === '/no-such-page');
  const response = await page.goto('/no-such-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("This page doesn't exist.");
  await page.waitForLoadState('networkidle');
  expect(problems).toEqual([]);
  expect(await axeViolations(page)).toEqual([]);
});

test('links only to pages and anchors that exist', async ({ page, request }) => {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  /** Every link to the site's own pages: the address it names, and the page it was found on. */
  const links: { readonly from: string; readonly url: URL }[] = [];
  /** The ids on each page visited, by the address the page was served at. */
  const ids = new Map<string, Set<string>>();
  for (const { path } of [...PAGES, { path: '/404.html' }]) {
    await page.goto(path);
    ids.set(new URL(page.url()).pathname, new Set(await page.locator('[id]').evaluateAll((elements) => elements.map((element) => element.id))));
    const hrefs = await page.locator('a[href]').evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).href));
    for (const href of hrefs) {
      const url = new URL(href);
      if (url.origin === origin && !NGINX_ONLY.test(url.pathname)) links.push({ from: path, url });
    }
  }
  // The header and footer link every page.
  const targets = new Set(links.map(({ url }) => url.pathname));
  expect([...targets]).toEqual(expect.arrayContaining(PAGES.map(({ path }) => path)));
  for (const target of targets) expect({ target, status: (await request.get(target)).status() }).toEqual({ target, status: 200 });
  // Every anchor, on the same page or another one (`/#download`, `/release-notes#v0.9.0`), has its target.
  for (const { from, url } of links) {
    if (url.hash === '') continue;
    const link = `${url.pathname}${url.hash}`;
    const found = ids.get(url.pathname)?.has(decodeURIComponent(url.hash.slice(1))) ?? false;
    expect({ from, link, found }).toEqual({ from, link, found: true });
  }
});

test('points the download buttons at the visitor’s build when it is published', async ({ page }) => {
  // Chromium's User-Agent Client Hints, as a Windows PC sends them.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', {
      value: { platform: 'Windows', getHighEntropyValues: async () => ({ architecture: 'x86', bitness: '64' }) },
    });
  });
  await page.goto('/');
  // Every download button: the header's, the hero's and the download card's.
  const buttons = page.locator('[data-primary-download]');
  expect(await buttons.count()).toBeGreaterThan(1);
  for (const button of await buttons.all()) await expect(button).toHaveAttribute('href', '/download/windows');
  await expect(page.locator('.hero [data-primary-download]')).toHaveText('Download for Windows');
  // The newest version of the manifest (website.config.ts), and the platforms without a build say so.
  await expect(page.locator('[data-download="windows"]')).toContainText('Version 0.2.0');
  await expect(page.locator('[data-download="macos-arm64"]')).toContainText('Coming soon');
  await expect(page.locator('[data-download="linux-deb"]')).toContainText('Coming soon');
});

test('tells a visitor on a device without a build that it is coming', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', {
      value: { platform: 'macOS', getHighEntropyValues: async () => ({ architecture: 'arm', bitness: '64' }) },
    });
  });
  await page.goto('/');
  await expect(page.locator('[data-primary-hint]')).toContainText('There is no build for');
  for (const button of await page.locator('[data-primary-download]').all()) await expect(button).toHaveAttribute('href', '#download');
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('every page shows its content and the download buttons lead to the list', async ({ page }) => {
    for (const { path, title } of PAGES) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
    }
    await page.goto('/');
    await page.locator('.hero [data-primary-download]').click();
    await expect(page).toHaveURL(/#download$/);
    await expect(page.locator('#download')).toBeInViewport();
  });
});
