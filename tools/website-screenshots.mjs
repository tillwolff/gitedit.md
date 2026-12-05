#!/usr/bin/env node
/**
 * Regenerates the product screenshots on the landing page (apps/website/public/screenshots/<name>-{light,dark}.webp)
 * from the real app: the shared app in Chromium against `pnpm dev:web` (mock services, the same states as the design
 * boards and `#/gallery`), at the boards' frame of 1440 x 1024, once per colour scheme.
 *
 *   pnpm dev:web                              # in one terminal (http://127.0.0.1:5317)
 *   node tools/website-screenshots.mjs        # in another; GITEDIT_WEB_URL overrides the address, GITEDIT_CHROMIUM the browser
 *   node tools/website-screenshots.mjs ai-chat ai-ask   # only these screenshots
 *
 * Playwright comes from apps/e2e (the site itself has no dependencies); Chromium is installed once per machine with
 * `pnpm --filter @gitedit/e2e exec playwright install chromium`. No WebP encoder is needed: the PNG is re-encoded by
 * Chromium's canvas.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(new URL('../apps/e2e/package.json', import.meta.url))('@playwright/test');

const BASE = process.env['GITEDIT_WEB_URL'] ?? 'http://127.0.0.1:5317';
const OUT = fileURLToPath(new URL('../apps/website/public/screenshots/', import.meta.url));
const DEPLOY = encodeURIComponent('docs/guides/deploy.md');
const WEBP_QUALITY = 0.9;

/** One screenshot per designed state: the file name, dev:web options, the hash route, an optional setup step and height. */
const SHOTS = [
  // Cropped above the end of the mock page, where the Markdown of an admonition dialect (not supported) shows as text.
  { name: 'read', search: 'latency=0&repo=1', hash: `/page?path=${DEPLOY}&mode=read`, ready: 'main', height: 940 },
  { name: 'edit', search: 'latency=0&repo=1', hash: `/page?path=${DEPLOY}&mode=edit`, ready: '.ge-ed-prose' },
  { name: 'history', search: 'latency=0&repo=1', hash: `/history?path=${DEPLOY}&sha=${'7d3a1f2'.padEnd(40, 'f')}`, ready: 'main' },
  { name: 'graph', search: 'latency=0&repo=1', hash: '/graph', ready: 'main' },
  {
    name: 'merge',
    search: 'latency=0&repo=1',
    hash: '/merge',
    ready: 'main',
    // The Merge board's state: a merge with conflicts in progress.
    prepare: async (page) => {
      await page.evaluate(() => window.__gitedit.services.mock.startMergeSession());
      await page.getByText('No merge in progress').waitFor({ state: 'detached' });
    },
  },
  { name: 'problems', search: 'latency=0&repo=1&problems=1', hash: `/page?path=${DEPLOY}&mode=edit`, ready: '.ge-ed-prose' },
  // The AI page (/ai): the AiChat, AiAskSelection, AiCommitSuggest and AiMcpApprove boards, with the scripted provider of dev:web.
  {
    name: 'ai-chat',
    search: 'latency=0&repo=1&ai=edit&ai-demo=open',
    hash: `/page?path=${DEPLOY}&mode=edit`,
    ready: '.ge-ed-prose',
    // Sent once the chat shows what is on screen, so the scripted agent edits the open page.
    prepare: async (page) => {
      await page
        .getByText('Ask about this page, or say what to change')
        .or(page.getByPlaceholder(/Ask about this page/))
        .first()
        .waitFor();
      await page.waitForTimeout(1500);
      await page.evaluate(() => window.__gitedit.services.ai.send('Add the smoke test command to the deploy steps'));
      await page.getByText('Done.').first().waitFor();
    },
  },
  {
    name: 'ai-ask',
    search: 'latency=0&repo=1&ai=edit',
    hash: `/page?path=${DEPLOY}&mode=edit`,
    ready: '.ge-ed-prose',
    // Agent in the selection toolbar, on the paragraph under Pipeline.
    prepare: async (page) => {
      await page.locator('.ge-ed-prose p', { hasText: 'Every tag runs through' }).first().click({ clickCount: 3 });
      await page
        .getByRole('button', { name: /^Agent/ })
        .nth(1)
        .click();
      await page.getByText('Fix grammar').waitFor();
    },
  },
  {
    name: 'ai-commit',
    search: 'latency=0&repo=1&ai=edit',
    hash: '/changes',
    ready: 'main',
    prepare: async (page) => {
      await page.getByRole('button', { name: 'Suggest' }).click();
      await page.locator('textarea').filter({ hasText: 'docs:' }).first().waitFor();
    },
  },
  {
    name: 'ai-tools',
    search: 'latency=0&repo=1&ai=edit&mcp=edit&ai-demo=mcp-approve',
    hash: `/page?path=${DEPLOY}&mode=read`,
    ready: 'main',
    prepare: async (page) => {
      await page.getByRole('button', { name: 'Allow', exact: true }).waitFor();
    },
  },
];
const only = process.argv.slice(2);
const unknown = only.filter((name) => !SHOTS.some((shot) => shot.name === name));
if (unknown.length) throw new Error(`Unknown screenshot: ${unknown.join(', ')}. Known: ${SHOTS.map((shot) => shot.name).join(', ')}.`);

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env['GITEDIT_CHROMIUM'] || undefined });
try {
  for (const colorScheme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1, colorScheme, reducedMotion: 'reduce' });
    const encoder = await context.newPage();
    for (const shot of SHOTS.filter((s) => only.length === 0 || only.includes(s.name))) {
      const page = await context.newPage();
      await page.goto(`${BASE}/?${shot.search}#${shot.hash}`);
      await page.waitForFunction(() => !!window.__gitedit);
      await page.locator(shot.ready).first().waitFor();
      await shot.prepare?.(page);
      // No hover hint in the picture.
      await page.mouse.move(1000, 640);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 400))));
      });
      const png = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 1440, height: shot.height ?? 1024 } });
      await page.close();
      const webp = await encoder.evaluate(
        async ([base64, quality]) => {
          const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
          const canvas = new OffscreenCanvas(image.width, image.height);
          canvas.getContext('2d').drawImage(image, 0, 0);
          const blob = await canvas.convertToBlob({ type: 'image/webp', quality });
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let binary = '';
          for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(binary);
        },
        [png.toString('base64'), WEBP_QUALITY],
      );
      const file = `${OUT}${shot.name}-${colorScheme}.webp`;
      writeFileSync(file, Buffer.from(webp, 'base64'));
      console.log(`${shot.name}-${colorScheme}.webp  ${Math.round(Buffer.from(webp, 'base64').length / 1024)} kB`);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
