import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, pageRoute, unexpectedErrors, type Launched } from './support';

/**
 * Images from other websites in the built desktop app (Q-28, FR-ASSET-01, NFR-08): the real render pipeline in the
 * markdown worker holds the URL back (`data-remote-src`, no `src`), the production CSP with Trusted Types is in force,
 * and with "Click to load" (set in Settings) neither Read nor Edit requests the image until its placeholder is
 * pressed. The image host is a reserved `.test` name answered by a route; every request the window makes is seen.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;
const DEPLOY = 'docs/guides/deploy.md';
const HOST = 'images.gitedit-e2e.test';
const LOGO = `https://${HOST}/logo.png`;
const BADGE = `https://${HOST}/badge.png`;
/** 96 × 48 px, blue with a dark frame. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAAAwCAIAAABhdOiYAAAAbUlEQVR4nO3QQQ2AMADAwMlBDnKQg5zJwsHgR5NdUgHNjeOcWjR+P4gHCBAgQDGg6943QIAAAQIUDhAgQIAAhQMECBAgQOEAAQIECFA4QIAAAQIUDhAgQIAAhQMECBAgQOE+AQkQIECAKgF66QFKFeO0Ln0IZQAAAABJRU5ErkJggg==',
  'base64',
);
const requests: string[] = [];

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  const file = join(l.repo, DEPLOY);
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n## Remote images\n\n![Logo](${LOGO})\n\nA badge: ![Build](${BADGE})\n`);
  l.win.on('request', (r) => {
    if (r.url().includes(HOST)) requests.push(r.url());
  });
  await l.win.route(`https://${HOST}/**`, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('"Click to load" set in Settings: Read shows placeholders from the real pipeline and requests nothing until pressed', async () => {
  const { win } = l;
  await go(win, '#/settings?section=editing');
  await win.getByRole('group', { name: 'Images from other websites' }).getByRole('button', { name: 'Click to load' }).click();
  await go(win, pageRoute(DEPLOY));
  const article = win.locator('.ge-read__article');
  await article.getByRole('heading', { level: 2, name: 'Remote images' }).scrollIntoViewIfNeeded({ timeout: 20_000 });
  await win.waitForTimeout(800);
  expect(requests).toEqual([]);
  // The worker's HTML never carried the URL in src.
  expect(await article.locator(`img[data-remote-src="${LOGO}"]`).evaluate((i) => i.hasAttribute('src'))).toBe(false);
  const logo = article.getByRole('button', { name: 'Logo. Image from images.gitedit-e2e.test. Press to load' });
  await expect(logo).toBeVisible();
  await logo.click();
  await expect.poll(() => requests).toEqual([LOGO]);
  await expect.poll(() => article.locator(`img[src="${LOGO}"]`).evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(96);
  // The other image still waits.
  await expect(article.getByRole('button', { name: 'Build. Image from images.gitedit-e2e.test. Press to load' })).toBeVisible();
  expect(requests).toEqual([LOGO]);
});

test('Edit shows the loaded image and a placeholder for the other; pressing it loads it; nothing else is requested', async () => {
  const { win } = l;
  const before = readFileSync(join(l.repo, DEPLOY), 'utf8');
  await win.getByRole('button', { name: 'Edit', exact: true }).click();
  const prose = win.locator('.ProseMirror');
  await expect(prose).toBeVisible({ timeout: 20_000 });
  await prose.locator('h2', { hasText: 'Remote images' }).scrollIntoViewIfNeeded();
  await expect.poll(() => prose.locator(`img[src="${LOGO}"]`).count()).toBe(1);
  const build = prose.getByRole('button', { name: 'Build. Image from images.gitedit-e2e.test. Press to load' });
  await expect(build).toBeVisible();
  await win.waitForTimeout(500);
  expect(requests).toEqual([LOGO]);
  await build.click();
  await expect.poll(() => requests).toEqual([LOGO, BADGE]);
  await expect.poll(() => prose.locator(`img[src="${BADGE}"]`).evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(96);
  // Loading an image is not an edit: nothing is written to the file.
  await win.waitForTimeout(800);
  expect(readFileSync(join(l.repo, DEPLOY), 'utf8')).toBe(before);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('main blocks an image the page code let through by mistake, and lets a pressed host through (B7)', async () => {
  const { win } = l;
  // A bug in the app's own code: an image from a host nobody pressed an image of gets its URL directly.
  const ROGUE = 'https://rogue.gitedit-e2e.test/pixel.png';
  await win.route('https://rogue.gitedit-e2e.test/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  const load = (url: string) =>
    win.evaluate(
      (src) =>
        new Promise<string>((resolve) => {
          const img = document.createElement('img');
          img.addEventListener('load', () => resolve(`loaded ${img.naturalWidth}`));
          img.addEventListener('error', () => resolve('blocked'));
          img.src = src;
        }),
      url,
    );
  expect(await load(`${ROGUE}?n=1`)).toBe('blocked');
  // The host of a pressed image may serve other images (a srcset, a <picture> source).
  expect(await load(`https://${HOST}/logo@2x.png`)).toBe('loaded 96');
  // With "Load" every image goes through again.
  await go(win, '#/settings?section=editing');
  await win.getByRole('group', { name: 'Images from other websites' }).getByRole('button', { name: 'Load', exact: true }).click();
  await expect.poll(() => load(`${ROGUE}?n=2`)).toBe('loaded 96');
  // The blocked request is the only error: Chromium logs it as blocked by main's filter.
  expect(unexpectedErrors(l.errors).filter((m) => !m.includes(`net::ERR_BLOCKED_BY_CLIENT (${ROGUE}?n=1)`))).toEqual([]);
});
