import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, pageRoute, toasts, unexpectedErrors, type Launched } from './support';

/**
 * Print and export in the built desktop app (FR-MD-13): the page menu's "Export as HTML…" and "Export as PDF…", the
 * tree's export of a folder, and "Print…". The Save dialog is replaced in main (a native dialog cannot be scripted), and
 * so is printing (it would open the system's print dialog). The HTML is checked for being self-contained: the formula's
 * fonts, the diagram's SVG and the repository picture are inside it, with no script and no app URL; the PDF is rendered
 * by main in its hidden window without script.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;
const DEPLOY = 'docs/guides/deploy.md';
/** 2 × 2 px. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP8z8DAwMDAxMDAwAAAGgUBAR4ri3cAAAAASUVORK5CYII=', 'base64');

const treeRow = (name: string) => l.win.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name, exact: true });

/** The next Save dialog answers `path`. */
async function saveTo(path: string): Promise<void> {
  await l.app.evaluate(({ dialog }, p) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: p })) as typeof dialog.showSaveDialog;
  }, path);
}

async function pageMenu(item: string): Promise<void> {
  await l.win.getByRole('button', { name: 'More page actions' }).click();
  await l.win.getByRole('menu', { name: 'Page actions' }).getByRole('menuitem', { name: item }).click();
}

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  const file = join(l.repo, DEPLOY);
  writeFileSync(join(l.repo, 'docs/guides/export-pixel.png'), PNG);
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}\n## Export check\n\nThe area is $a^2 + b^2$.\n\n\`\`\`mermaid\ngraph TD; Start-->Done\n\`\`\`\n\n![Pixel](export-pixel.png)\n\nSee [the steps](#export-check).\n`,
  );
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('Export as HTML… writes one self-contained file: formulas, diagrams and pictures inside, no script', async () => {
  const { win } = l;
  await go(win, pageRoute(DEPLOY));
  await expect(win.locator('.ge-read__article').getByRole('heading', { name: 'Export check' })).toBeAttached({ timeout: 20_000 });
  const out = join(l.tmp, 'deploy.html');
  await saveTo(out);
  await pageMenu('Export as HTML…');
  await expect.poll(() => existsSync(out), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => toasts(win)).toContainEqual(expect.stringContaining('deploy.html'));
  const html = readFileSync(out, 'utf8');
  expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toContain('gitedit-asset:');
  expect(html).not.toContain('app://');
  expect(html).toMatch(/<h2 id="user-content-export-check"[^>]*>Export check<\/h2>/);
  // The formula with KaTeX's fonts embedded, the diagram as SVG in its own shadow root, the picture as data.
  expect(html).toContain('class="katex');
  expect(html).toMatch(/@font-face\{[^}]*url\(data:font\/woff2;base64,/);
  expect(html).toMatch(/<template shadowrootmode="open">[\s\S]*<svg/);
  expect(html).toContain(`<img src="data:image/png;base64,${PNG.toString('base64')}" alt="Pixel"`);
  expect(html).toContain('href="#user-content-export-check"');
  // The page styles came along, with their light colours.
  expect(html).toContain('.ge-markdown');
  expect(html).not.toContain('light-dark(');
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('the exported file shows the diagram and the formula in a browser without the app', async () => {
  // A plain Chromium, outside the app: what someone who gets the file sees.
  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    await page.goto(pathToFileURL(join(l.tmp, 'deploy.html')).href);
    const diagram = page.locator('.ge-export-diagram div');
    await expect.poll(() => diagram.evaluate((el) => el.shadowRoot?.querySelector('svg') !== null)).toBe(true);
    await expect(page.locator('.katex').first()).toBeVisible();
    expect(await page.locator('img[alt="Pixel"]').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(2);
  } finally {
    await browser.close();
  }
});

test('Export as PDF… renders the page into a PDF in main', async () => {
  const out = join(l.tmp, 'deploy.pdf');
  await saveTo(out);
  await pageMenu('Export as PDF…');
  await expect.poll(() => existsSync(out) && readFileSync(out).subarray(0, 5).toString('latin1'), { timeout: 60_000 }).toBe('%PDF-');
  expect(readFileSync(out).length).toBeGreaterThan(5_000);
  // Main's hidden window is gone again.
  await expect.poll(() => l.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
});

test('the page tree exports a folder with every page in it', async () => {
  const out = join(l.tmp, 'guides.html');
  await saveTo(out);
  await treeRow('guides').click({ button: 'right' });
  await l.win
    .getByRole('menu')
    .getByRole('menuitem', { name: /Export as HTML/ })
    .click();
  await expect.poll(() => existsSync(out), { timeout: 30_000 }).toBe(true);
  const html = readFileSync(out, 'utf8');
  expect(html).toContain('<nav class="ge-export-toc ge-markdown" aria-label="Contents"><h1>guides</h1>');
  expect((html.match(/<section class="ge-export-page ge-markdown"/g) ?? []).length).toBe(3);
});

test('Print… hands the page to the system’s print dialog', async () => {
  await l.app.evaluate(({ webContents }) => {
    const g = globalThis as unknown as { printed?: string[] };
    g.printed = [];
    const proto = Object.getPrototypeOf(webContents.getAllWebContents()[0]) as {
      print(this: Electron.WebContents, o: unknown, cb: (ok: boolean, reason: string) => void): void;
    };
    proto.print = function (_o, cb) {
      g.printed!.push(this.getTitle());
      cb(true, '');
    };
  });
  await pageMenu('Print…');
  await expect.poll(() => l.app.evaluate(() => (globalThis as unknown as { printed?: string[] }).printed)).toEqual(['Deploy to production']);
  await expect.poll(() => l.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
});
