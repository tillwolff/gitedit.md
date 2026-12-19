import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, pageRoute, unexpectedErrors, type Launched } from './support';

/**
 * "Download into repo" in the built desktop app (F15, FR-ASSET-01): the image popover of an image from another website
 * has the host fetch it through Electron's `net` in the utilityProcess and store it as an asset of the page; the page
 * then shows the copy. The image server is local, so its origin is allowed through the e2e hook
 * `GITEDIT_TEST_LINK_ORIGINS` (the download refuses private addresses like the link check); `localhost` stays refused.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;
let server: Server;
let base = '';
let port = 0;
const DEPLOY = 'docs/guides/deploy.md';
/** 96 × 48 px, blue with a dark frame. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAAAwCAIAAABhdOiYAAAAbUlEQVR4nO3QQQ2AMADAwMlBDnKQg5zJwsHgR5NdUgHNjeOcWjR+P4gHCBAgQDGg6943QIAAAQIUDhAgQIAAhQMECBAgQOEAAQIECFA4QIAAAQIUDhAgQIAAhQMECBAgQOE+AQkQIECAKgF66QFKFeO0Ln0IZQAAAABJRU5ErkJggg==',
  'base64',
);
const served: string[] = [];

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  server = createServer((req, res) => {
    served.push(req.url ?? '');
    if (req.url === '/brand/logo.png') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(PNG);
    } else if (req.url === '/moved.png') {
      res.writeHead(302, { Location: '/brand/logo.png' });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  l = await launch('clean', { env: { GITEDIT_TEST_LINK_ORIGINS: base } });
  const file = join(l.repo, DEPLOY);
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n## Remote images\n\n![Logo](${base}/moved.png)\n\n![Local](http://localhost:${port}/brand/logo.png)\n`);
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
  server?.closeAllConnections();
  await new Promise((r) => server?.close(r));
});

test('"Download into repo" stores the image as an asset and the page shows the copy', async () => {
  const { win } = l;
  await go(win, pageRoute(DEPLOY, 'edit'));
  const prose = win.locator('.ProseMirror');
  await expect(prose).toBeVisible({ timeout: 20_000 });
  await prose.locator('h2', { hasText: 'Remote images' }).scrollIntoViewIfNeeded();
  await prose.locator('img[alt="Logo"]').dblclick();
  const dialog = win.getByRole('dialog', { name: 'Image' });
  await expect(dialog.getByText(`Image from 127.0.0.1:${port}`)).toBeVisible();
  await dialog.getByRole('button', { name: 'Download into repo' }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  expect(served).toEqual(['/moved.png', '/brand/logo.png']);
  // The page points at the copy (the fixture's asset folder setting decides where it went), and the copy is the image.
  await expect.poll(() => readFileSync(join(l.repo, DEPLOY), 'utf8'), { timeout: 15_000 }).not.toContain(`${base}/moved.png`);
  const text = readFileSync(join(l.repo, DEPLOY), 'utf8');
  const link = /!\[Logo\]\(([^)]+)\)/.exec(text)?.[1] ?? '';
  // Named after the address the page has (it redirected to logo.png).
  expect(link).toMatch(/moved\.png$/);
  const stored = join(l.repo, 'docs/guides', decodeURIComponent(link));
  expect(existsSync(stored)).toBe(true);
  expect(readFileSync(stored).equals(PNG)).toBe(true);
  await expect.poll(() => prose.locator('img[alt="Logo"]').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(96);
});

test('an image on this computer is not downloaded: the popover says why', async () => {
  const { win } = l;
  const prose = win.locator('.ProseMirror');
  await prose.locator('img[alt="Local"]').dblclick();
  const dialog = win.getByRole('dialog', { name: 'Image' });
  await dialog.getByRole('button', { name: 'Download into repo' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(/public websites only/, { timeout: 20_000 });
  expect(served).toEqual(['/moved.png', '/brand/logo.png']);
  expect(readFileSync(join(l.repo, DEPLOY), 'utf8')).toContain(`http://localhost:${port}/brand/logo.png`);
  await win.keyboard.press('Escape');
  expect(unexpectedErrors(l.errors).filter((m) => !/Content Security Policy|ERR_BLOCKED_BY_CLIENT|Failed to load resource/.test(m))).toEqual([]);
});
