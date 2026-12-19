import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { expect, test, type FrameLocator, type Locator } from '@playwright/test';
import { NOT_BUILT, built, clickCanvas, eventually, go, launch, openFolder, pageRoute, repoRoot, unexpectedErrors, type Launched } from './support';

/**
 * draw.io diagrams in the built app (FR-DIO-01..05, 08; IMPLEMENTATION 3.9; D-36), on `--state clean`:
 * - Edit mode: a click on the embedded `overview.drawio.svg` opens the diagram editor (bundled webapp on
 *   `gitedit-drawio://app/<version>/`); there is no Save: an edit is written to the diagram file about 1 s later
 *   ("Saved to working tree"; normalized: the baseline's `host`/`agent` kept, uncompressed XML), only that file
 *   changes, and the page shows the new image.
 * - Ctrl+S writes at once; Close writes what is pending, then closes without asking.
 * - The slash menu's "draw.io diagram" opens an empty diagram; its first change is written as
 *   `architecture.assets/diagram.drawio.png` (the default format, FR-DIO-03; asset strategy) and inserts `![Diagram](…)`
 *   into the page, which writes itself. The PNG on disk is a scale-1 image with the XML in one `tEXt mxfile` chunk, and
 *   Edit and Read mode show it at its pixel size.
 * - Read mode: a click on the diagram opens the read-only viewer (picture, zoom, no Save); its "Edit diagram" opens the
 *   editor.
 * - Multi-page (FR-DIO-07): a write while page 2 is open still writes an image of page 1 (SVG and PNG), keeps page 2
 *   open in the editor, and embeds both pages.
 * - The page tree's "New diagram" (FR-DIO-03): name dialog, editor; closing it untouched creates nothing; the first
 *   change creates the file in the folder, the viewer opens behind the editor and the file shows in the tree.
 * - Plain `.drawio` files (FR-DIO-06): a page shows the picture rendered by the hidden render instance, and the
 *   notice's "Convert to .drawio.png" renames and rewrites the file and updates the link; a `.drawio` opened from the
 *   tree shows the diagram viewer.
 * - The warm editor instance (IMPLEMENTATION 3.9 "Lifecycle"/"Start-up"): draw.io boots in the background after start-up
 *   (setting `diagramEditorPreload`, on by default) in a renderer process of its own (what makes the idle boot safe,
 *   D-30), the first open takes that frame, and after closing the same frame (never reloaded) opens the next diagram.
 * No console errors (CSP violations of the sandbox included).
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let l: Launched;
const PAGE = 'docs/architecture/README.md';
const DIAGRAM = 'docs/architecture/diagrams/overview.drawio.svg';
const diagramFile = () => join(l.repo, DIAGRAM);
const cells = (svg: string) => (svg.match(/&lt;mxCell /g) ?? []).length;

const editor = () => l.win.getByTestId('diagram-editor');
const treeRow = (name: string) => l.win.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name, exact: true });
/** A small plain draw.io file (two boxes and an edge). */
const PLAIN_XML =
  '<mxfile host="e2e">\n  <diagram id="p1" name="Page-1">\n    <mxGraphModel>\n      <root>\n        <mxCell id="0" />\n        <mxCell id="1" parent="0" />\n' +
  '        <mxCell id="a" value="Build" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="120" height="60" as="geometry" /></mxCell>\n' +
  '        <mxCell id="b" value="Release" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="200" y="0" width="120" height="60" as="geometry" /></mxCell>\n' +
  '        <mxCell id="e" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry" /></mxCell>\n' +
  '      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>\n';
const canvas = (): FrameLocator => editor().frameLocator('iframe');

/** Waits until draw.io loaded the diagram (the frame is shown once `load` answered). */
async function editorReady(): Promise<void> {
  await expect(editor()).toBeVisible({ timeout: 20_000 });
  await expect(editor().locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 45_000 });
  await expect(canvas().locator('.geDiagramContainer')).toBeVisible({ timeout: 20_000 });
  // The overlay's opening animation has ended (a click into the canvas during it lands on the scrim; seen on Windows).
  await expect(l.win.locator('.ge-diagram-scrim[data-entering]')).toHaveCount(0, { timeout: 10_000 });
}

/**
 * Adds a rectangle with the toolbar's Rectangle button. Not from the shapes panel: draw.io collapses that panel when it
 * starts on a small screen (a 1024 x 768 Windows runner), so its first shape is out of reach there.
 */
async function addShape(): Promise<void> {
  await canvas()
    .getByTitle(/^Rectangle/)
    .click();
}

/**
 * Ctrl+W in the canvas: draw.io passes it through and GitEdit closes the editor, which removes the frame. The key is held
 * until the editor is gone: with `keyboard.press`, the keyup can still be routed to the frame being torn down, is never
 * acknowledged, and `press` hangs until the test times out.
 */
async function closeWithCtrlW(): Promise<void> {
  const { keyboard } = l.win;
  await keyboard.down('Control');
  await keyboard.down('w');
  await expect(editor()).toBeHidden();
  await keyboard.up('w');
  await keyboard.up('Control');
}

/**
 * Selects everything on the canvas and duplicates it (a deterministic edit without knowing draw.io's layout). There is
 * no unsaved state to wait for (D-36): `settle` gives draw.io's change time to reach the editor, well inside its 1 s
 * write delay.
 */
async function duplicateAll(settle = 300): Promise<void> {
  await clickCanvas(l.win, canvas());
  await l.win.keyboard.press('Control+A');
  await l.win.keyboard.press('Control+D');
  await l.win.waitForTimeout(settle);
}

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('after start-up the diagram editor boots in the background, parked offscreen, in a process of its own', async () => {
  const parked = l.win.locator('.ge-drawio-parking > iframe');
  await expect(parked).toHaveCount(1, { timeout: 30_000 });
  await expect(l.win.locator('.ge-drawio-parking')).toHaveAttribute('aria-hidden', 'true');
  await parked.evaluate((f) => (f.dataset['e2e'] = 'preloaded'));
  // D-30: the idle boot is only safe because the editor's frame (its own site on `gitedit-drawio://`) runs in another OS
  // process than the app's page; on the page's main thread, draw.io's boot held typing for over a second (dev:web).
  const processes = await eventually(async () => {
    const r = await l.app.evaluate(({ BrowserWindow }, prefix) => {
      const main = BrowserWindow.getAllWindows()[0]!.webContents.mainFrame;
      const editorFrame = main.framesInSubtree.find((f) => f.url.startsWith(prefix));
      return { app: main.osProcessId, editor: editorFrame?.osProcessId ?? null, url: editorFrame?.url ?? null };
    }, 'gitedit-drawio://app/');
    expect(r.editor, 'the draw.io editor frame exists').not.toBeNull();
    return r;
  }, 30_000);
  expect(processes.editor, `${processes.url} runs in its own process`).not.toBe(processes.app);
});

test('Edit mode: click the diagram and edit: the change is written to the diagram file alone, and the page shows the new image', async () => {
  const { win } = l;
  const before = readFileSync(diagramFile(), 'utf8');
  const pageBefore = readFileSync(join(l.repo, PAGE), 'utf8');
  await go(win, pageRoute(PAGE, 'edit'));
  const img = win.locator('.ProseMirror .ge-ed-img--diagram img');
  await expect(img).toBeVisible({ timeout: 20_000 });
  await img.click();
  await editorReady();
  // The preloaded frame, moved in without reloading.
  await expect(editor().locator('iframe')).toHaveAttribute('data-e2e', 'preloaded');
  await expect(win.locator('.ge-drawio-parking > iframe')).toHaveCount(0);
  await expect(win).toHaveURL(/overlay=diagram/);
  await expect(editor().getByRole('heading', { name: 'overview.drawio.svg' })).toBeVisible();
  await expect(editor().getByRole('button', { name: 'Close' })).toBeVisible();
  // D-36: no Save, no Discard; every change is written.
  await expect(editor().getByRole('button', { name: /^Save/ })).toHaveCount(0);
  await l.shot('diagram-01-editor');

  await duplicateAll();
  await expect(editor().getByTestId('diagram-written')).toHaveText('Saved to working tree', { timeout: 15_000 });
  await expect(editor().getByRole('button', { name: 'Discard' })).toHaveCount(0);
  await l.shot('diagram-02-written');

  const after = readFileSync(diagramFile(), 'utf8');
  expect(after).not.toBe(before);
  expect(cells(after)).toBeGreaterThan(cells(before));
  // Normalized (IMPLEMENTATION 3.9): the fixture's prolog, host and agent survive; the XML stays uncompressed.
  expect(after.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg')).toBe(true);
  expect(after).toContain('content="&lt;mxfile host=&quot;Electron&quot;');
  expect(after).toContain('agent=&quot;GitEdit.md fixture&quot;');
  expect(after).toContain('&lt;mxGraphModel');
  // Writing the diagram does not touch the page.
  expect(readFileSync(join(l.repo, PAGE), 'utf8')).toBe(pageBefore);
  expect(l.git('status', '--porcelain')).toBe(` M ${DIAGRAM}\n`);

  // Ctrl+S without a change since writes nothing.
  const mtime = statSync(diagramFile()).mtimeMs;
  await win.keyboard.press('Control+S');
  await win.waitForTimeout(800);
  expect(statSync(diagramFile()).mtimeMs).toBe(mtime);

  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  // FR-DIO-05: the page image reloads (cache-busting token); the page itself did not change.
  await expect(img).toHaveAttribute('src', /\?v=[0-9a-f]+$/);
  expect(readFileSync(join(l.repo, PAGE), 'utf8')).toBe(pageBefore);
  await l.shot('diagram-03-page-refreshed');
});

test('Ctrl+S writes at once, and Close writes what is pending, then closes without asking', async () => {
  const { win } = l;
  const before = readFileSync(diagramFile(), 'utf8');
  await win.locator('.ProseMirror .ge-ed-img--diagram img').click();
  await editorReady();
  await duplicateAll();
  await win.keyboard.press('Control+S');
  await eventually(() => expect(cells(readFileSync(diagramFile(), 'utf8'))).toBeGreaterThan(cells(before)));
  const mid = readFileSync(diagramFile(), 'utf8');
  await duplicateAll();
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  await expect(win.getByRole('alertdialog')).toHaveCount(0);
  // Close returns at once; the write finishes after it.
  await eventually(() => expect(cells(readFileSync(diagramFile(), 'utf8'))).toBeGreaterThan(cells(mid)));
});

test('closing keeps the editor warm: the next open reuses the same frame and shows the diagram as it is on disk', async () => {
  const { win } = l;
  const parked = win.locator('.ge-drawio-parking > iframe');
  await expect(parked).toHaveCount(1);
  await parked.evaluate((f) => (f.dataset['e2e'] = 'kept'));
  const started = Date.now();
  await win.locator('.ProseMirror .ge-ed-img--diagram img').click();
  await editorReady();
  const ms = Date.now() - started;
  test.info().annotations.push({ type: 'warm open', description: `${ms} ms` });
  await expect(editor().locator('iframe')).toHaveAttribute('data-e2e', 'kept');
  // The diagram as on disk: nothing written yet, no note.
  await expect(editor().getByRole('button', { name: 'Close' })).toBeVisible();
  await expect(editor().getByTestId('diagram-written')).toHaveCount(0);
  await expect(editor().getByTestId('diagram-disk-note')).toHaveCount(0);
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
});

test('slash menu: a new diagram is stored as .drawio.png per the asset strategy by its first write and inserted into the page', async () => {
  const { win } = l;
  const pm = win.locator('.ProseMirror');
  const paragraph = pm.locator('p', { hasText: 'The platform is a set of services' });
  await paragraph.click();
  // The caret at the end of the paragraph, not of its first line: End stops where the line wraps, which depends on the
  // window's width, and Enter there would leave text after "/draw", which opens no slash menu.
  await paragraph.evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p);
    range.collapse(false);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  });
  await win.keyboard.press('Enter');
  await win.keyboard.type('/draw');
  await win.getByRole('option', { name: /draw\.io diagram/ }).click();
  await editorReady();
  await expect(editor().getByRole('heading', { name: 'New diagram' })).toBeVisible();
  await expect(editor().getByText('New .drawio.png file for README.md')).toBeVisible();
  // Nothing exists until the first change is written.
  expect(existsSync(join(l.repo, 'docs/architecture/architecture.assets'))).toBe(false);
  await addShape();
  await expect(editor().getByRole('heading', { name: 'diagram.drawio.png' })).toBeVisible({ timeout: 30_000 });
  await expect(editor().getByTestId('diagram-written')).toHaveText('Saved and added to the page');
  await expect(win).toHaveURL(/o\.path=docs%2Farchitecture%2Farchitecture\.assets%2Fdiagram\.drawio\.png/);
  const created = join(l.repo, 'docs/architecture/architecture.assets/diagram.drawio.png');
  expect(readdirSync(join(l.repo, 'docs/architecture/architecture.assets'))).toEqual(['diagram.drawio.png']);
  // The bytes on disk: a PNG of the shape at scale 1, one tEXt mxfile chunk (normalized XML), no pHYs (D-27).
  const png = readFileSync(created);
  const chunks = pngChunks(png);
  expect(chunks.map((c) => c.type)).toContain('IDAT');
  expect(chunks.map((c) => c.type)).not.toContain('pHYs');
  const text = chunks.filter((c) => c.type === 'tEXt');
  expect(text).toHaveLength(1);
  const xml = pngXml(png);
  expect(xml.startsWith('<mxfile host="GitEdit">\n')).toBe(true);
  expect(xml).toContain('vertex="1"');
  const size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  // The first sidebar shape (a 120×60 rectangle) plus its stroke.
  expect(size.width).toBeGreaterThan(100);
  expect(size.width).toBeLessThan(200);
  expect(size.height).toBeGreaterThan(40);
  expect(size.height).toBeLessThan(100);
  await l.shot('diagram-05-new-written');
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  // The Markdown went in at the caret, and the page writes itself (D-36).
  await expect(pm.locator('.ge-ed-img--diagram img')).toHaveCount(2);
  // Edit mode shows the PNG at its pixel size (not stretched, not upscaled).
  const shown = pm.locator('.ge-ed-img--diagram img[src*="diagram.drawio.png"]');
  await expect(shown).toBeVisible();
  await eventually(async () => expect(await renderedSize(shown)).toEqual({ ...naturalOf(size), width: size.width, height: size.height }));
  await eventually(() => {
    expect(readFileSync(join(l.repo, PAGE), 'utf8')).toContain('![Diagram](architecture.assets/diagram.drawio.png)');
  });
  // Read mode too.
  await go(win, pageRoute(PAGE, 'read'));
  const read = win.locator('.ge-markdown img[data-asset-path="docs/architecture/architecture.assets/diagram.drawio.png"]');
  await expect(read).toBeVisible({ timeout: 20_000 });
  await eventually(async () => expect(await renderedSize(read)).toEqual({ ...naturalOf(size), width: size.width, height: size.height }));
  await l.shot('diagram-06-png-read');
  await go(win, pageRoute(PAGE, 'edit'));
  await expect(pm).toBeVisible({ timeout: 20_000 });
});

test('Read mode: a click on the diagram opens the read-only viewer, Edit diagram the editor', async () => {
  const { win } = l;
  await go(win, pageRoute(PAGE, 'read'));
  const img = win.locator('.ge-markdown img[data-asset-path="docs/architecture/diagrams/overview.drawio.svg"]');
  await expect(img).toBeVisible({ timeout: 20_000 });
  // The rendered page shows the written version too.
  await expect(img).toHaveAttribute('src', /\?v=[0-9a-f]+$/);
  await img.click();
  const viewer = win.getByTestId('diagram-viewer');
  await expect(viewer).toBeVisible({ timeout: 20_000 });
  await expect(editor()).toBeHidden();
  await expect(viewer.getByTestId('diagram-viewer-image')).toHaveAttribute('src', /\?v=[0-9a-f]+$/);
  await expect(viewer.getByRole('button', { name: /^Save/ })).toHaveCount(0);
  await l.shot('diagram-06-read-viewer');
  await win.keyboard.press('Escape');
  await expect(viewer).toBeHidden();

  await img.click();
  await viewer.getByRole('button', { name: 'Edit diagram' }).click();
  await expect(viewer).toBeHidden();
  await editorReady();
  await closeWithCtrlW();
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('multi-page: a write with page 2 open still writes an image of page 1, and the file keeps both pages (FR-DIO-07)', async () => {
  const { win } = l;
  // A two-page diagram ("Alpha" 200×100 on page 1, "Beta" 400×60 on page 2) whose image shows page 2, as a version
  // that exported the open page would have written it. Real draw.io 31.5.3 exports (packages/drawio/test/fixtures).
  const fixtures = resolve(repoRoot, 'packages/drawio/test/fixtures');
  for (const format of ['svg', 'png'] as const) {
    const rel = `docs/architecture/diagrams/pages.drawio.${format}`;
    copyFileSync(join(fixtures, `export-twopage-p2.${format}`), join(l.repo, rel));
    await go(win, `${pageRoute(PAGE, 'edit')}&overlay=diagram&o.path=${encodeURIComponent(rel)}`);
    await editorReady();
    await expect(editor().getByRole('heading', { name: `pages.drawio.${format}` })).toBeVisible();
    // Open page 2 and edit it there. draw.io selects a page on pointerdown on its tab; Playwright's mouse clicks do not
    // reach the tab bar of the out-of-process frame reliably in Electron, so the tab gets the pointer events directly.
    const beta = canvas().locator('.gePageTab', { hasText: 'Beta page' });
    await beta.dispatchEvent('pointerdown', { bubbles: true, pointerType: 'mouse', isPrimary: true });
    await beta.dispatchEvent('pointerup', { bubbles: true, pointerType: 'mouse', isPrimary: true });
    await expect(canvas().locator('.gePageTab.geActivePage')).toHaveText('Beta page');
    await duplicateAll();
    await expect(editor().getByTestId('diagram-written')).toHaveText('Saved to working tree', { timeout: 30_000 });
    // The user's page did not change while the image of page 1 was made.
    await expect(canvas().locator('.gePageTab.geActivePage')).toHaveText('Beta page');

    const saved = readFileSync(join(l.repo, rel));
    if (format === 'svg') {
      const svg = saved.toString('utf8');
      const image = svg.slice(svg.indexOf('>', svg.indexOf('<svg')));
      expect(image).toContain('>Alpha<');
      expect(image).not.toContain('>Beta<');
      expect(svg.slice(0, svg.indexOf('>', svg.indexOf('<svg')))).toMatch(/ width="202px" height="102px"/);
    } else {
      expect({ width: saved.readUInt32BE(16), height: saved.readUInt32BE(20) }).toEqual({ width: 202, height: 102 });
    }
    // Both pages are in the file: page 1 untouched (spliced back verbatim, compressed if draw.io wrote it compressed),
    // page 2 with the edit (a duplicate of "Beta"), compressed only where draw.io wrote it compressed (Q-37, B5: the .svg
    // fixture has compressed pages, the .png one plain XML).
    const xml = diagramXml(saved, format);
    const before = diagramXml(readFileSync(join(fixtures, `export-twopage-p2.${format}`)), format);
    const page1 = (x: string) => /<diagram id="p1"[\s\S]*?<\/diagram>/.exec(x)![0];
    const page2 = (x: string) => /<diagram id="p2"[^>]*>([\s\S]*?)<\/diagram>/.exec(x)![1]!.trim();
    const compressed = (page: string) => !page.startsWith('<');
    expect(xml.match(/<diagram /g)).toHaveLength(2);
    expect(page1(xml)).toBe(page1(before));
    expect(compressed(page2(xml))).toBe(compressed(page2(before)));
    const model = compressed(page2(xml)) ? decompressedPage(page2(xml)) : page2(xml);
    expect(model.match(/value="Beta"/g)).toHaveLength(2);
    await l.shot(`diagram-07-multipage-${format}`);
    await editor().getByRole('button', { name: 'Close' }).click();
    await expect(editor()).toBeHidden();
  }
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('PNG diagrams of every size show at their pixel size, scaled down only to fit, never distorted (D-27)', async () => {
  const { win } = l;
  // Real draw.io 31.5.3 exports (packages/drawio/test/fixtures): 12×12, 2992×62, 122×2992 and 3992×2992 px.
  const fixtures = resolve(repoRoot, 'packages/drawio/test/fixtures');
  const names = ['tiny', 'wide', 'tall', 'large'] as const;
  for (const n of names) copyFileSync(join(fixtures, `export-${n}.png`), join(l.repo, `docs/architecture/diagrams/${n}.drawio.png`));
  const page = 'docs/architecture/sizes.md';
  writeFileSync(join(l.repo, page), `# Sizes\n\n${names.map((n) => `![${n}](diagrams/${n}.drawio.png)\n`).join('\n')}`);
  for (const mode of ['read', 'edit'] as const) {
    await go(win, pageRoute(page, mode));
    const root = mode === 'read' ? win.locator('.ge-markdown') : win.locator('.ProseMirror');
    for (const n of names) {
      const png = readFileSync(join(fixtures, `export-${n}.png`));
      const natural = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
      const img = root.locator(`img[src*="${n}.drawio.png"]`);
      await img.scrollIntoViewIfNeeded({ timeout: 20_000 });
      await eventually(async () => {
        const r = await renderedSize(img);
        expect({ width: r.naturalWidth, height: r.naturalHeight }).toEqual(natural);
        // Never upscaled; scaled down only to the content width; the aspect ratio holds (±1 px rounding).
        expect(r.width).toBeLessThanOrEqual(natural.width);
        expect(r.width).toBeGreaterThan(0);
        expect(Math.abs(r.height - (r.width * natural.height) / natural.width)).toBeLessThanOrEqual(1);
        if (natural.width <= 600) expect(r.width).toBe(natural.width);
      });
    }
    await l.shot(`diagram-08-sizes-${mode}`);
  }
});

/** PNG chunks (type and data) of a file. */
function pngChunks(png: Buffer): { type: string; data: Buffer }[] {
  const out: { type: string; data: Buffer }[] = [];
  for (let p = 8; p + 12 <= png.length;) {
    const len = png.readUInt32BE(p);
    out.push({ type: png.toString('latin1', p + 4, p + 8), data: png.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
  }
  return out;
}

/** The diagram XML of a `.drawio.svg` (`content`) or `.drawio.png` (`tEXt` chunk `mxfile`, URI-encoded). */
function diagramXml(file: Buffer, format: 'svg' | 'png'): string {
  if (format === 'png') return pngXml(file);
  const svg = file.toString('utf8');
  const root = svg.slice(svg.indexOf('<svg'), svg.indexOf('>', svg.indexOf('<svg')) + 1);
  return decodeXmlAttr(/ content="([^"]*)"/.exec(root)![1]!);
}

/** A page draw.io stored compressed (base64 of deflate-raw of the URI-encoded `mxGraphModel`), as XML. */
function decompressedPage(data: string): string {
  return decodeURIComponent(inflateRawSync(Buffer.from(data, 'base64')).toString('latin1'));
}

/** The diagram XML of a `.drawio.png` (`tEXt` chunk `mxfile`, URI-encoded). */
function pngXml(png: Buffer): string {
  const t = pngChunks(png).find((c) => c.type === 'tEXt' && c.data.toString('latin1', 0, 7) === 'mxfile\0');
  if (!t) throw new Error('No mxfile tEXt chunk: not (yet) a .drawio.png.');
  return decodeURIComponent(t.data.toString('latin1', 7));
}

function decodeXmlAttr(v: string): string {
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return v.replace(/&#(\d+);|&#x([0-9a-f]+);|&(lt|gt|quot|apos|amp);/gi, (_m, dec?: string, hex?: string, name?: string) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : (named[name ?? ''] ?? ''),
  );
}

const naturalOf = (size: { width: number; height: number }) => ({ naturalWidth: size.width, naturalHeight: size.height });

/** Natural and rendered size of an image (rounded CSS px). */
async function renderedSize(img: Locator) {
  return img.evaluate((el: HTMLImageElement) => {
    const r = el.getBoundingClientRect();
    return { naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight, width: Math.round(r.width), height: Math.round(r.height) };
  });
}

test('page tree: New diagram asks for a name; closed untouched it creates nothing; the first change creates the file', async () => {
  const { win } = l;
  await go(win, pageRoute('docs/guides/deploy.md', 'read'));
  await expect(treeRow('guides')).toBeVisible({ timeout: 20_000 });
  const newDiagram = async () => {
    await treeRow('guides').click({ button: 'right' });
    await win.getByRole('menu').getByRole('menuitem', { name: 'New diagram' }).click();
    const dialog = win.getByRole('dialog', { name: 'New diagram in guides/' });
    const field = dialog.getByRole('textbox', { name: 'File name' });
    await expect(field).toHaveValue('diagram');
    await field.fill('release-flow');
    await expect(dialog).toContainText('Creates guides/release-flow.drawio.png with your first change');
    return dialog;
  };
  const created = join(l.repo, 'docs/guides/release-flow.drawio.png');
  // Closed untouched: nothing is created.
  await (await newDiagram()).getByRole('button', { name: 'Create diagram' }).click();
  await editorReady();
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  expect(existsSync(created)).toBe(false);
  await expect(treeRow('release-flow.drawio.png')).toHaveCount(0);

  const dialog = await newDiagram();
  await l.shot('diagram-09-new-from-tree');
  await dialog.getByRole('button', { name: 'Create diagram' }).click();
  await editorReady();
  await expect(win).toHaveURL(/o\.create=docs%2Fguides%2Frelease-flow\.drawio\.png/);
  expect(existsSync(created)).toBe(false);
  await addShape();
  await expect(editor().getByRole('heading', { name: 'release-flow.drawio.png' })).toBeVisible({ timeout: 30_000 });
  expect(pngXml(readFileSync(created))).toContain('<mxfile host="GitEdit">');
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  // The viewer of the new file is behind the editor, and the tree shows (and selects) it with assets hidden.
  await expect(win.getByTestId('screen-diagram').getByRole('heading', { name: 'release-flow.drawio.png' })).toBeVisible();
  await expect(treeRow('release-flow.drawio.png')).toBeVisible({ timeout: 15_000 });
  await expect(treeRow('release-flow.drawio.png')).toHaveAttribute('aria-selected', 'true');
  await l.shot('diagram-10-viewer-new');
});

test('a plain .drawio on a page renders, and Convert writes .drawio.png (the default format) and updates the link', async () => {
  const { win } = l;
  const page = 'docs/guides/local-development.md';
  writeFileSync(join(l.repo, 'docs/guides/flow.drawio'), PLAIN_XML);
  writeFileSync(join(l.repo, page), `${readFileSync(join(l.repo, page), 'utf8')}\n![Flow](flow.drawio)\n`);
  await go(win, pageRoute(page, 'read'));
  const img = win.locator('.ge-markdown img[data-asset-path="docs/guides/flow.drawio"]');
  await expect(img).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/, { timeout: 60_000 });
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(50);
  const notice = win.getByRole('status').filter({ hasText: 'flow.drawio is a plain .drawio file.' });
  await expect(notice).toBeVisible();
  await l.shot('diagram-11-plain-rendered');
  await notice.getByRole('button', { name: 'Convert to .drawio.png' }).click();
  await eventually(() => {
    expect(existsSync(join(l.repo, 'docs/guides/flow.drawio.png'))).toBe(true);
    expect(existsSync(join(l.repo, 'docs/guides/flow.drawio'))).toBe(false);
    expect(readFileSync(join(l.repo, page), 'utf8')).toContain('![Flow](flow.drawio.png)');
    // The edit renames the file first and writes the PNG last (after the page's link): until then it still holds the XML.
    expect(pngXml(readFileSync(join(l.repo, 'docs/guides/flow.drawio.png')))).toContain('value="Release"');
  }, 60_000);
  // The page now shows the stored image and no longer the notice.
  await expect(win.locator('.ge-markdown img[data-asset-path="docs/guides/flow.drawio.png"]')).toBeVisible({ timeout: 20_000 });
  await expect(notice).toHaveCount(0);
  await l.shot('diagram-12-converted');
});

test('a .drawio opened from the tree shows the diagram viewer with Edit diagram', async () => {
  const { win } = l;
  writeFileSync(join(l.repo, 'docs/guides/legacy.drawio'), PLAIN_XML);
  await expect(treeRow('legacy.drawio')).toBeVisible({ timeout: 20_000 });
  await treeRow('legacy.drawio').click();
  const view = win.getByTestId('screen-diagram');
  await expect(view.getByRole('heading', { name: 'legacy.drawio' })).toBeVisible();
  await expect(view.getByTestId('diagram-view-image')).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/, { timeout: 60_000 });
  await expect(view.getByRole('button', { name: 'Convert to .drawio.png' })).toBeVisible();
  await l.shot('diagram-13-viewer-plain');
  await view.getByRole('button', { name: 'Edit diagram' }).click();
  await editorReady();
  await expect(editor().getByRole('heading', { name: 'legacy.drawio' })).toBeVisible();
  await closeWithCtrlW();
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
