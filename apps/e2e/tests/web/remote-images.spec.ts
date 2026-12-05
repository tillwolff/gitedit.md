import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Images from other websites in dev:web (Settings "Images from other websites: Load | Click to load", Q-28,
 * FR-ASSET-01, NFR-08): with "Click to load", Read, Edit, the Source preview and the page's diffs make no request to
 * the image's website until its placeholder is pressed; Playwright sees every request the page makes, so "no request"
 * is checked on the network, not on attributes. The mock pages have no remote images: the spec adds some to the page
 * through the mock's "changed on disk" hook before the page opens. The image host is a reserved `.test` name answered
 * by a route (nothing leaves the machine).
 * Owner: rendering and editor (packages/render/src/dom/remote-images.ts, packages/editor image node view).
 */

const PAGE = 'docs/guides/deploy.md';
const HOST = 'images.gitedit-e2e.test';
const STATUS = `https://${HOST}/status.png`;
const COVERAGE = `https://${HOST}/coverage.png`;
const PLAIN = `https://${HOST}/plain.png`;
/** 96 × 48 px, blue with a dark frame. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAAAwCAIAAABhdOiYAAAAbUlEQVR4nO3QQQ2AMADAwMlBDnKQg5zJwsHgR5NdUgHNjeOcWjR+P4gHCBAgQDGg6943QIAAAQIUDhAgQIAAhQMECBAgQOEAAQIECFA4QIAAAQIUDhAgQIAAhQMECBAgQOE+AQkQIECAKgF66QFKFeO0Ln0IZQAAAABJRU5ErkJggg==',
  'base64',
);
const SECTION = [
  '',
  '## Remote images',
  '',
  `![Build status](${STATUS}) and a badge [![Coverage](${COVERAGE})](https://example.com/coverage) and ![](${PLAIN})`,
  '',
].join('\n');

test.use({ viewport: { width: 1440, height: 1000 } });

/** Every request to the image host, in order (answered with {@link PNG}). */
async function watchImages(page: Page): Promise<string[]> {
  const seen: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).host === HOST) seen.push(r.url());
  });
  await page.route(`https://${HOST}/**`, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  return seen;
}

/** Starts dev:web, sets the setting, adds the remote images to the page, then opens it in `mode`. */
async function openPage(page: Page, mode: 'read' | 'edit' | 'source', remoteImages: 'load' | 'click-to-load'): Promise<void> {
  await page.goto('/?latency=0&repo=1');
  await page.waitForFunction(() => !!window.__gitedit);
  await page.evaluate(
    async ([path, section, setting]) => {
      const s = window.__gitedit.services;
      await s.settings.update({ remoteImages: setting as 'load' | 'click-to-load' });
      s.mock.simulateExternalChange(path, `${s.mock.pageText(path) ?? ''}${section}`);
    },
    [PAGE, SECTION, remoteImages] as const,
  );
  await page.evaluate(([path, m]) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=${m}`), [PAGE, mode] as const);
  if (mode === 'read') await page.getByRole('heading', { level: 2, name: 'Remote images' }).waitFor();
  if (mode === 'edit') await page.locator('.ge-ed-prose h2', { hasText: 'Remote images' }).waitFor();
  if (mode === 'source') await page.getByRole('textbox', { name: 'Markdown source' }).waitFor();
}

/** Lets the page settle long enough for any image request to have been made. */
const settle = (page: Page) => page.waitForTimeout(600);

/**
 * Focuses the editor and waits out prosemirror-view's post-focus timer, so that clicks and keys after it are not undone.
 * When the editor gains focus, prosemirror-view writes its own selection back to the DOM 20 ms later if the DOM
 * selection differs from the last one it read. Under load that timer fires late, between a key's native caret move and
 * ProseMirror reading it, and puts the caret back (a click that focuses the editor followed by keys flaked this way).
 * The timer is queued when the focus class appears; a page timer queued after it with a longer delay runs after it,
 * however busy the page is. A click in the focused editor queues no new timer.
 */
async function focusEditor(page: Page, prose: Locator): Promise<void> {
  await prose.focus();
  await expect(prose).toHaveClass(/(^|\s)ProseMirror-focused(\s|$)/);
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
}

const loaded = (page: Page, scope: string, src: string) =>
  page.evaluate(
    ([sel, url]) =>
      [...document.querySelectorAll<HTMLImageElement>(`${sel} img`)].some((i) => i.getAttribute('src') === url && i.complete && i.naturalWidth === 96),
    [scope, src] as const,
  );

test.describe('Images from other websites', () => {
  test('Read: "Click to load" makes no request until a placeholder is pressed (mouse and keyboard), then "Load all"', async ({ page }) => {
    const requests = await watchImages(page);
    // The setting through the Settings screen, as a user changes it.
    await page.goto('/?latency=0&repo=1#/settings?section=editing');
    await page.getByRole('group', { name: 'Images from other websites' }).getByRole('button', { name: 'Click to load' }).click();
    expect(await page.evaluate(() => window.__gitedit.services.settings.value.get().remoteImages)).toBe('click-to-load');
    await page.evaluate(
      ([path, section]) => {
        const m = window.__gitedit.services.mock;
        m.simulateExternalChange(path, `${m.pageText(path) ?? ''}${section}`);
      },
      [PAGE, SECTION] as const,
    );
    await page.evaluate((path) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=read`), PAGE);
    const article = page.locator('.ge-read__article');
    await article.getByRole('heading', { level: 2, name: 'Remote images' }).scrollIntoViewIfNeeded();
    await settle(page);
    expect(requests).toEqual([]);

    const status = article.getByRole('button', { name: 'Build status. Image from images.gitedit-e2e.test. Press to load' });
    const coverage = article.getByRole('button', { name: 'Coverage. Image from images.gitedit-e2e.test. Press to load' });
    const plain = article.getByRole('button', { name: 'Image from images.gitedit-e2e.test. Press to load', exact: true });
    await expect(status).toBeVisible();
    await expect(coverage).toBeVisible();
    await expect(plain).toBeVisible();
    await expect(status).toHaveAttribute('data-hint', 'Press to load this image from images.gitedit-e2e.test');
    // "Load all images on this page" once, next to the first placeholder.
    await expect(article.getByRole('button', { name: 'Load all images on this page' })).toHaveCount(1);

    // A pointer press on the linked badge loads it and does not follow the link (no system browser).
    await page.evaluate(() => {
      const system = window.__gitedit.services.system;
      (window as unknown as { opened: string[] }).opened = [];
      system.openExternal = async (url: string) => void (window as unknown as { opened: string[] }).opened.push(url);
    });
    await coverage.click();
    await expect.poll(() => requests).toEqual([COVERAGE]);
    await expect.poll(() => loaded(page, '.ge-read__article', COVERAGE)).toBe(true);
    await expect(page).toHaveURL(/#\/page\?path=docs%2Fguides%2Fdeploy\.md$/);
    expect(await page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual([]);

    // The keyboard: Tab from the last control before the section (the code block's Copy) reaches the first
    // placeholder; Enter loads it.
    await article.getByRole('button', { name: 'Copy code' }).last().focus();
    await page.keyboard.press('Tab');
    await expect(status).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => requests).toEqual([COVERAGE, STATUS]);
    await expect.poll(() => loaded(page, '.ge-read__article', STATUS)).toBe(true);
    // The focus stays where the placeholder was: on its image.
    expect(await page.evaluate(() => (document.activeElement as HTMLImageElement | null)?.getAttribute('src'))).toBe(STATUS);

    // One image waits: no "Load all" any more; pressing the last one loads it.
    await expect(article.getByRole('button', { name: 'Load all images on this page' })).toHaveCount(0);
    await plain.click();
    await expect.poll(() => requests).toEqual([COVERAGE, STATUS, PLAIN]);
    await expect(article.locator('.ge-remote-image')).toHaveCount(0);
  });

  test('"Load all images on this page" loads every image; Edit shows them too', async ({ page }) => {
    const requests = await watchImages(page);
    await openPage(page, 'read', 'click-to-load');
    await settle(page);
    expect(requests).toEqual([]);
    await page.getByRole('button', { name: 'Load all images on this page' }).click();
    await expect.poll(() => [...requests].sort()).toEqual([COVERAGE, PLAIN, STATUS]);
    for (const url of [STATUS, COVERAGE, PLAIN]) await expect.poll(() => loaded(page, '.ge-read__article', url)).toBe(true);

    // The page remembers it for this session: Edit shows the images without placeholders.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.locator('.ge-ed-prose h2', { hasText: 'Remote images' }).waitFor();
    await expect(page.locator('.ge-ed-img--waiting')).toHaveCount(0);
    for (const url of [STATUS, COVERAGE, PLAIN]) await expect.poll(() => loaded(page, '.ge-ed-prose', url)).toBe(true);
  });

  test('Edit: placeholders in the editor; Enter on the selected image loads it; the preview follows; the page stays unchanged', async ({ page }) => {
    const requests = await watchImages(page);
    await openPage(page, 'edit', 'click-to-load');
    const fileText = () => page.evaluate((p) => window.__gitedit.services.mock.pageText(p), PAGE);
    const before = await fileText();
    const prose = page.locator('.ge-ed-prose');
    await prose.locator('h2', { hasText: 'Remote images' }).scrollIntoViewIfNeeded();
    await settle(page);
    expect(requests).toEqual([]);
    await expect(prose.locator('.ge-ed-img--waiting')).toHaveCount(3);
    const status = prose.getByRole('button', { name: 'Build status. Image from images.gitedit-e2e.test. Press to load' });
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute('title', 'Press to load this image from images.gitedit-e2e.test');

    // The keyboard: the caret at the start of the paragraph (before the image), ArrowRight selects the image, Enter loads it.
    await focusEditor(page, prose);
    await prose.locator('h2', { hasText: 'Remote images' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await expect(prose.locator('.ge-ed-img.is-selected')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect.poll(() => requests).toEqual([STATUS]);
    await expect.poll(() => loaded(page, '.ge-ed-prose', STATUS)).toBe(true);
    // Enter loaded the image: no alt text popover, no new paragraph.
    await expect(page.getByRole('dialog', { name: 'Image' })).toBeHidden();

    // A pointer press on the linked badge.
    await prose.getByRole('button', { name: 'Coverage. Image from images.gitedit-e2e.test. Press to load' }).click();
    await expect.poll(() => requests).toEqual([STATUS, COVERAGE]);
    await expect.poll(() => loaded(page, '.ge-ed-prose', COVERAGE)).toBe(true);
    // Loading images is not an edit: nothing is written to the file.
    await settle(page);
    expect(await fileText()).toBe(before);

    // Source with the preview (Split is on by default): loaded images show there too, the last one still waits there.
    await page.evaluate((path) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=source`), PAGE);
    await page.getByRole('textbox', { name: 'Markdown source' }).waitFor();
    const preview = page.getByRole('region', { name: 'Preview' });
    await expect(preview).toBeVisible();
    await preview.getByRole('heading', { name: 'Remote images' }).scrollIntoViewIfNeeded();
    await expect.poll(() => loaded(page, '[data-testid="source-preview-scroller"]', STATUS)).toBe(true);
    await expect(preview.getByRole('button', { name: 'Image from images.gitedit-e2e.test. Press to load', exact: true })).toBeVisible();
    await settle(page);
    expect(requests).toEqual([STATUS, COVERAGE]);
    expect(
      await page.evaluate((path) => window.__gitedit.services.mock.pageText(path)?.endsWith('![](https://images.gitedit-e2e.test/plain.png)\n'), PAGE),
    ).toBe(true);
  });

  test('switching the setting updates the open page; "Load" (the default) loads at once', async ({ page }) => {
    const requests = await watchImages(page);
    await openPage(page, 'read', 'click-to-load');
    await page.getByRole('heading', { level: 2, name: 'Remote images' }).scrollIntoViewIfNeeded();
    await settle(page);
    expect(requests).toEqual([]);
    await page.evaluate(() => window.__gitedit.services.settings.update({ remoteImages: 'load' }));
    await expect.poll(() => [...requests].sort()).toEqual([COVERAGE, PLAIN, STATUS]);
    await expect(page.locator('.ge-remote-image')).toHaveCount(0);
    for (const url of [STATUS, COVERAGE, PLAIN]) await expect.poll(() => loaded(page, '.ge-read__article', url)).toBe(true);
    // Back to "Click to load": the images go away again behind their placeholders.
    await page.evaluate(() => window.__gitedit.services.settings.update({ remoteImages: 'click-to-load' }));
    await expect(page.locator('.ge-read__article .ge-remote-image')).toHaveCount(3);
    await expect(page.locator('.ge-read__article img[src^="https:"]')).toHaveCount(0);
  });
});
