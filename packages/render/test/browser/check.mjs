// Browser check for @gitedit/render's DOM parts (not part of `pnpm test`):
//   node packages/render/test/browser/check.mjs [outDir]
// Builds this harness and the Mermaid sandbox with Vite, serves them on two origins with the production CSP shape
// (Trusted Types enforced, the sandbox framed only by the app origin), drives Chromium with Playwright and writes
// screenshots plus a JSON report to outDir (default: <tmp>/gitedit-render-check).
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile, mkdir, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '../..');
const out = resolve(process.argv[2] ?? join(tmpdir(), 'gitedit-render-check'));
const APP = 'http://127.0.0.1:5331';
const SANDBOX = 'http://127.0.0.1:5332';
const { build } = await import(pathToFileURL(createRequire(join(pkg, 'package.json')).resolve('vite')).href);
const { sandboxViteConfig } = await import(new URL('../../vite.sandbox.config.mjs', import.meta.url).href);
const { chromium } = createRequire(resolve(pkg, '../../apps/e2e/package.json'))('@playwright/test');

await build(sandboxViteConfig({ outDir: join(out, 'sandbox'), appOrigins: [APP] }));
await build({
  configFile: false,
  root: here,
  base: './',
  logLevel: 'warn',
  build: {
    outDir: join(out, 'app'),
    emptyOutDir: true,
    target: 'chrome140',
    modulePreload: { polyfill: false },
    rollupOptions: { input: join(here, 'harness.html') },
  },
});
await copyFile(join(here, 'page.md'), join(out, 'app', 'page.md'));

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.md': 'text/markdown', '.svg': 'image/svg+xml' };
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  `frame-src ${SANDBOX}`,
  "object-src 'none'",
  "base-uri 'none'",
  "require-trusted-types-for 'script'",
  'trusted-types gitedit-html gitedit-worker',
].join('; ');
const SANDBOX_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  `frame-ancestors ${APP}`,
].join('; ');

function serve(root, port, csp) {
  return new Promise((ok) => {
    const s = createServer(async (req, res) => {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(root, path === '/' ? 'harness.html' : path);
      try {
        const body = await readFile(file);
        res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Content-Security-Policy': csp, 'Cache-Control': 'no-store' });
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    s.listen(port, '127.0.0.1', () => ok(s));
  });
}

const servers = [await serve(join(out, 'app'), 5331, APP_CSP), await serve(join(out, 'sandbox'), 5332, SANDBOX_CSP)];
const report = { console: [], pageErrors: [] };
const browser = await chromium.launch();
try {
  for (const scheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 }, colorScheme: scheme, deviceScaleFactor: 1 });
    page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && report.console.push(`${scheme} ${m.type()}: ${m.text()}`));
    page.on('pageerror', (e) => report.pageErrors.push(`${scheme}: ${e.message}`));
    await page.goto(`${APP}/harness.html?sandbox=${encodeURIComponent(`${SANDBOX}/index.html`)}`);
    await page.waitForSelector('html[data-ready="true"]', { timeout: 60000 });
    report[scheme] = await page.evaluate(() => {
      const figs = [...document.querySelectorAll('figure.ge-mermaid')];
      return {
        result: window.harnessResult,
        violations: window.harnessViolations,
        trustedTypes: typeof window.trustedTypes !== 'undefined',
        figures: figs.map((f) => ({
          cls: f.className,
          error: f.querySelector('.ge-mermaid__error')?.textContent ?? null,
          readout: f.querySelector('.ge-mermaid__readout')?.textContent ?? null,
          svg: !!f.querySelector('.ge-mermaid__canvas')?.shadowRoot?.querySelector('svg'),
          label: f.querySelector('.ge-mermaid__canvas')?.getAttribute('aria-label') ?? null,
        })),
        sandboxFrames: [...document.querySelectorAll('iframe')].map((f) => ({ src: f.src, sandbox: f.getAttribute('sandbox') })),
        onErrorAttributes: document.querySelectorAll('[onerror]').length,
        scripts: document.querySelectorAll('#page script').length,
        katex: document.querySelectorAll('.katex').length,
        mathError: document.querySelector('.ge-math-error')?.textContent ?? null,
        shikiSpans: document.querySelectorAll('.shiki span[style]').length,
        alertTitles: [...document.querySelectorAll('.ge-alert__title')].map((e) => e.textContent),
        headingIds: [...document.querySelectorAll('#page h2, #page h3')].map((h) => h.id),
      };
    });
    await page.screenshot({ path: join(out, `page-${scheme}.png`), fullPage: true });
    if (scheme === 'light') {
      const fig = page.locator('figure.ge-mermaid').first();
      await fig.screenshot({ path: join(out, 'figure.png') });
      const readout = fig.locator('.ge-mermaid__readout');
      const before = await readout.textContent();
      await fig.getByRole('button', { name: 'Zoom in' }).click();
      const afterIn = await readout.textContent();
      await fig.getByRole('button', { name: 'Zoom out' }).click();
      await fig.getByRole('button', { name: 'Zoom out' }).click();
      const afterOut = await readout.textContent();
      await fig.getByRole('button', { name: 'Fit to width' }).click();
      const afterFit = await readout.textContent();
      const vp = fig.locator('.ge-mermaid__viewport');
      const box = await vp.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -300);
      await page.keyboard.up('Control');
      await page.waitForTimeout(100);
      const afterWheel = await readout.textContent();
      const scrollBefore = await page.evaluate(() => window.scrollY);
      await page.mouse.wheel(0, 200);
      await page.waitForTimeout(150);
      const scrollAfter = await page.evaluate(() => window.scrollY);
      await page.evaluate((y) => window.scrollTo(0, y), scrollBefore);
      const box2 = await vp.boundingBox();
      const t0 = await fig.locator('.ge-mermaid__canvas').evaluate((e) => getComputedStyle(e).transform);
      await page.mouse.move(box2.x + 100, box2.y + 40);
      await page.mouse.down();
      await page.mouse.move(box2.x + 160, box2.y + 60, { steps: 5 });
      await page.mouse.up();
      await page.waitForTimeout(50);
      const t1 = await fig.locator('.ge-mermaid__canvas').evaluate((e) => getComputedStyle(e).transform);
      await fig.getByRole('button', { name: 'Zoom in' }).hover();
      await page.waitForTimeout(700);
      await fig.screenshot({ path: join(out, 'figure-hint.png') });
      await fig.getByRole('button', { name: 'Open full screen' }).click();
      const overlayOpen = await page.locator('.ge-mermaid-overlay[role="dialog"]').isVisible();
      await page.waitForTimeout(100);
      const overlayState = await page.evaluate(() => {
        const v = document.querySelector('.ge-mermaid-overlay__viewport');
        const c = v.querySelector('.ge-mermaid__canvas');
        return {
          vw: v.clientWidth,
          vh: v.clientHeight,
          transform: getComputedStyle(c).transform,
          inline: c.style.transform,
          w: c.style.width,
          h: c.style.height,
          rect: c.getBoundingClientRect().toJSON(),
        };
      });
      await page.screenshot({ path: join(out, 'fullscreen.png') });
      await page.keyboard.press('Escape');
      const overlayClosed = (await page.locator('.ge-mermaid-overlay').count()) === 0;
      await page.locator('.ge-code__copy').first().click();
      await page.waitForTimeout(100);
      const copied = await page.evaluate(() => window.harnessCopied);
      const copyLabel = await page.locator('.ge-code__copy').first().textContent();
      await page.locator('a[data-link-kind="internal-page"]').first().click();
      await page.locator('a.ge-anchor[href="#staging"]').evaluate((a) => a.click());
      const anchorTop = await page.locator('#user-content-staging').evaluate((h) => Math.round(h.getBoundingClientRect().top));
      const navigations = await page.evaluate(() => window.harnessNavigations);
      report.interactions = {
        before,
        afterIn,
        afterOut,
        afterFit,
        afterWheel,
        plainWheelScrolledPage: scrollAfter !== scrollBefore,
        panned: t0 !== t1,
        overlayOpen,
        overlayState,
        overlayClosed,
        copied,
        copyLabel,
        navigations,
        anchorTop,
      };
    }
    await page.close();
  }
} finally {
  await browser.close();
  for (const s of servers) s.close();
}
await mkdir(out, { recursive: true });
await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
