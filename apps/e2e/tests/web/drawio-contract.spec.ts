import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Frame, type Page } from '@playwright/test';
import {
  DRAWIO_VERSION,
  PASS_THROUGH_KEYS,
  diagramPages,
  drawioEditorUrl,
  extractDiagramXml,
  normalizeDiagramSave,
  pngSize,
  readPngChunks,
  readPngDiagram,
  type DiagramFormat,
} from '@gitedit/drawio';
import { webappDir } from '@gitedit/drawio/webapp';

/**
 * Contract tests of GitEdit.md with the real bundled draw.io (T12; IMPLEMENTATION 3.9 "CI gates for every draw.io
 * update"), so a draw.io pin update that breaks opening, writing or the editor's tools fails here and not for a user.
 * Our own `DrawioClient` (`@gitedit/drawio/dom`) drives draw.io in a same-origin harness page on dev:web, which serves
 * the pinned, pruned webapp with our entry page and shim on `/__drawio/<version>/` under the sandbox's CSP (no network):
 * 1. the embed protocol: `configure`, `init`, `load`, `autosave`, `export` in every format and page selection, `merge`,
 *    the `passThroughKeys` shortcuts and `openLink`;
 * 2. golden normalizer checks on what this draw.io exports: a no-op save writes nothing, a one-shape edit changes only
 *    that shape's lines, and a written file saved again is byte for byte the same;
 * 3. no request leaves the webapp's origin, and none fails, in any test (checked after each); a diagram that points at
 *    an image on the internet does not fetch it;
 * 4. the blank-PNG guard: draw.io's 1×1 image of an empty page is what the normalizer refuses for a page with shapes;
 * 5. our shim: draw.io's network URLs pinned to null, `window.open` off, the `xmlsvg` page selection and actual size;
 * 6. a tour: every shape of every sidebar library can be drawn (its stencil loads, its image file is in the webapp),
 *    every template of the templates dialog is in the webapp, and math labels typeset with the bundled MathJax.
 * The AI shim's own contract (prepare, patch, convert, references) is `drawio-ai-shim.spec.ts`; the editor in the
 * built app is `electron/flows-diagram*.spec.ts`. Owner: @gitedit/drawio.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const BASE = `/__drawio/${DRAWIO_VERSION}/`;
const HARNESS = '/__drawio-contract-harness.html';
/** dev:web (Vite) serves any file of the workspace on `/@fs/<absolute path>`: the harness imports our client from source. */
const fsUrl = (path: string) => `/@fs/${resolve(ROOT, path).split(sep).join('/').replace(/^\//, '')}`;

/** The harness: our `DrawioClient` in a 1200×800 container, every client event recorded. */
const harnessHtml = () => `<!doctype html>
<html><head><meta charset="utf-8"><title>draw.io contract</title></head>
<body style="margin:0">
<div id="c" style="width:1200px;height:800px"></div>
<script type="module">
  import { DrawioClient } from ${JSON.stringify(fsUrl('packages/drawio/src/dom/index.ts'))};
  const client = new DrawioClient({ url: ${JSON.stringify(drawioEditorUrl({ base: BASE, dark: false }))}, container: document.getElementById('c') });
  client.iframe.style.cssText = 'width:1200px;height:800px;border:0;display:block';
  window.events = [];
  client.events.subscribe((e) => window.events.push(e.type === 'error' ? { type: 'error', code: e.error.code } : e));
  window.client = client;
  window.b64 = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
</script>
</body></html>`;

/** What a test reads of a `DrawioClientEvent` (states and errors are not checked here). */
type Event =
  | { readonly type: 'change'; readonly xml: string; readonly currentPage?: number }
  | { readonly type: 'command'; readonly command: string }
  | { readonly type: 'open-link'; readonly href: string; readonly target?: string }
  | { readonly type: 'view' | 'state' | 'error' };

/** The harness page's globals (local to this spec: not merged into `Window`). */
interface Harness {
  readonly events: Event[];
  readonly client: {
    readonly state: string;
    ready(): Promise<void>;
    load(xml: string): Promise<string>;
    merge(xml: string): Promise<void>;
    getXml(): Promise<string>;
    exportSvg(o?: Record<string, unknown>): Promise<{ svg: string; xml: string; currentPage?: number }>;
    exportPng(o?: Record<string, unknown>): Promise<{ png: Uint8Array; xml: string; currentPage?: number; scale?: number }>;
    setDark(dark: boolean): Promise<void>;
    ai<T>(type: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  };
  b64(bytes: Uint8Array): string;
}

/** What the frame's checks reach of draw.io (its globals; typed here only as far as the tests use them). */
interface DrawioWindow {
  readonly geContractUi: DrawioUi;
  readonly Draw: { loadPlugin(cb: (ui: DrawioUi) => void): void };
  readonly Editor: { readonly passThroughKeys?: unknown[]; readonly suppressNewWindows?: boolean; readonly enableAi?: boolean };
  readonly mxUtils: { parseXml(xml: string): Document };
  readonly mxCellRenderer: { readonly defaultShapes: Record<string, unknown> };
  readonly mxStencilRegistry: { getStencil(name: string): unknown };
  readonly MathJax?: unknown;
  readonly [key: string]: unknown;
}
interface DrawioUi {
  readonly editor: { readonly graph: DrawioGraph };
  readonly pages: readonly { getId(): string }[];
  readonly currentPage: { getId(): string };
  selectPage(page: unknown): void;
  readonly actions: { get(name: string): { funct(): void; isEnabled(): boolean } | null };
}
interface DrawioGraph {
  readonly view: { readonly scale: number };
  zoomTo(scale: number): void;
  getModel(): { beginUpdate(): void; endUpdate(): void; getCell(id: string): unknown; setValue(cell: unknown, value: string): void };
  getDefaultParent(): unknown;
  insertVertex(parent: unknown, id: string | null, value: string, x: number, y: number, w: number, h: number, style?: string): unknown;
}

let page: Page;
let frame: Frame;
/** Requests to another origin than the app's: the frame's CSP lets none through, and none may be attempted. */
let offsite: string[] = [];
/** Requests to another origin the frame's CSP blocked. */
let blocked: string[] = [];
/** Answers with an error status (a file draw.io needs is missing from the pruned webapp). */
let failed: string[] = [];
/** Console errors and uncaught exceptions of the page and the frame (CSP violations included). */
let errors: string[] = [];

const events = () => page.evaluate(() => (window as unknown as Harness).events.slice());
const clearEvents = () => page.evaluate(() => void (window as unknown as Harness).events.splice(0));

/** A cell of a page model. */
const vertex = (id: string, value: string, x: number, y: number, style = 'rounded=1;whiteSpace=wrap;html=1;') =>
  `<mxCell id="${id}" value="${value}" style="${style}" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="120" height="60" as="geometry"/></mxCell>`;
const edge = (id: string, source: string, target: string) =>
  `<mxCell id="${id}" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="${source}" target="${target}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
const diagram = (id: string, name: string, cells: string, attrs = '') =>
  `<diagram id="${id}" name="${name}"><mxGraphModel${attrs}><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram>`;
/** Two pages with labels that tell their images apart. */
const TWO_PAGES = `<mxfile host="e2e">${diagram('p1', 'Page-1', vertex('a', 'Alpha', 0, 0) + vertex('b', 'Bravo', 200, 0) + edge('e1', 'a', 'b'))}${diagram(
  'p2',
  'Page-2',
  vertex('c', 'Charlie', 0, 0),
  ' background="#E1D5E7"',
)}</mxfile>`;
const EMPTY = `<mxfile host="e2e">${diagram('p1', 'Page-1', '')}</mxfile>`;

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  const origin = new URL(baseURL!).origin;
  page = await browser.newPage({ baseURL: baseURL!, viewport: { width: 1280, height: 900 } });
  const isOffsite = (url: string) => !url.startsWith('data:') && !url.startsWith('blob:') && new URL(url).origin !== origin;
  // Chromium reports a request the CSP then blocks too: only an answer (or a network error) means it left.
  page.on('response', (r) => {
    if (isOffsite(r.url())) offsite.push(r.url());
    else if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
  });
  page.on('requestfailed', (r) => {
    if (isOffsite(r.url())) (/^csp$|BLOCKED_BY_CSP/i.test(r.failure()?.errorText ?? '') ? blocked : offsite).push(r.url());
  });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route(`**${HARNESS}`, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: harnessHtml() }));
  await page.goto(HARNESS);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Partial<Harness>).client?.state ?? 'none'), {
      message: 'draw.io started in the harness (dev:web serves the fetched webapp: pnpm --filter @gitedit/drawio run fetch)',
      timeout: 90_000,
    })
    .toBe('idle');
  frame = page.frames().find((f) => f.url().includes('gitedit.html'))!;
  expect(frame, 'the draw.io frame').toBeTruthy();
  // draw.io's EditorUi, through its plugin hook (after start-up it calls back at once; embed mode starts only once).
  await frame.evaluate(
    () =>
      new Promise<void>((done) =>
        (window as unknown as DrawioWindow).Draw.loadPlugin((ui) => (((window as unknown as { geContractUi: DrawioUi }).geContractUi = ui), done())),
      ),
  );
});

test.afterAll(async () => {
  await page?.close();
});

test.afterEach(() => {
  const o = offsite;
  const f = failed;
  const e = errors;
  offsite = [];
  failed = [];
  errors = [];
  blocked = [];
  expect(o, 'requests to another origin').toEqual([]);
  expect(f, 'requests that failed (a file missing from the pruned webapp?)').toEqual([]);
  expect(e, 'console errors').toEqual([]);
});

async function load(xml: string): Promise<string> {
  return page.evaluate((x) => (window as unknown as Harness).client.load(x), xml);
}

async function exportSvg(o: Record<string, unknown> = {}): Promise<{ svg: string; xml: string; currentPage?: number }> {
  return page.evaluate((opts) => (window as unknown as Harness).client.exportSvg(opts), o);
}

async function exportPng(o: Record<string, unknown> = {}): Promise<{ png: Uint8Array; xml: string; currentPage?: number }> {
  const r = await page.evaluate(async (opts) => {
    const h = window as unknown as Harness;
    const e = await h.client.exportPng(opts);
    return { png: h.b64(e.png), xml: e.xml, ...(e.currentPage !== undefined ? { currentPage: e.currentPage } : {}) };
  }, o);
  return { ...r, png: new Uint8Array(Buffer.from(r.png, 'base64')) };
}

const getXml = () => page.evaluate(() => (window as unknown as Harness).client.getXml());

/** Labels drawn in an SVG export (draw.io draws HTML labels in `foreignObject` and a text fallback). */
const drawn = (svg: string, label: string) => svg.includes(`>${label}<`);

/** Selects a page of the open diagram by index, as the user's page tabs do. */
const selectPage = (index: number) =>
  frame.evaluate((i) => {
    const ui = (window as unknown as DrawioWindow).geContractUi;
    ui.selectPage(ui.pages[i]);
  }, index);

// --- 1. the embed protocol -------------------------------------------------------------------------------------------

test('configure and init: draw.io asks for our configuration before it starts and takes all of it', async () => {
  const cfg = await frame.evaluate(() => {
    const w = window as unknown as DrawioWindow;
    return { passThroughKeys: w.Editor.passThroughKeys?.length ?? 0, suppressNewWindows: w.Editor.suppressNewWindows === true };
  });
  expect(cfg).toEqual({ passThroughKeys: PASS_THROUGH_KEYS.length, suppressNewWindows: true });
});

test('load answers with the diagram draw.io loaded; every change comes back as autosave with uncompressed XML', async () => {
  const loaded = await load(TWO_PAGES);
  expect(diagramPages(loaded).map((p) => p.id)).toEqual(['p1', 'p2']);
  expect(await page.evaluate(() => (window as unknown as Harness).client.state)).toBe('ready');
  await clearEvents();
  await frame.evaluate(() => {
    const g = (window as unknown as DrawioWindow).geContractUi.editor.graph;
    g.getModel().beginUpdate();
    try {
      g.insertVertex(g.getDefaultParent(), 'added', 'Delta', 400, 0, 120, 60, 'rounded=1;html=1;');
    } finally {
      g.getModel().endUpdate();
    }
  });
  await expect.poll(async () => (await events()).filter((e) => e.type === 'change').length).toBeGreaterThan(0);
  const change = (await events()).findLast((e) => e.type === 'change') as Extract<Event, { type: 'change' }>;
  expect(change.xml).toContain('<mxGraphModel');
  expect(change.xml).toContain('id="added"');
  expect(change.xml).toContain('value="Delta"');
  expect(change.currentPage).toBe(0);
  // getXml (export format `xml`) is the same diagram, uncompressed, with every page.
  const xml = await getXml();
  expect(diagramPages(xml).map((p) => p.id)).toEqual(['p1', 'p2']);
  expect(xml).toContain('value="Delta"');
  expect(xml).not.toContain('compressed="true"');
});

test('SVG export (xmlsvg): the first page, the open page or a page by id, with every page embedded', async () => {
  await load(TWO_PAGES);
  await selectPage(1);
  const first = await exportSvg({ page: 'first' });
  expect(drawn(first.svg, 'Alpha')).toBe(true);
  expect(drawn(first.svg, 'Charlie')).toBe(false);
  expect(first.currentPage).toBe(1);
  // The embedded XML holds both pages (in the `content` attribute) whichever page the image shows.
  expect(diagramPages(first.xml).map((p) => p.id)).toEqual(['p1', 'p2']);
  expect(diagramPages((await extractDiagramXml(new TextEncoder().encode(first.svg), 'drawio.svg'))!).map((p) => p.id)).toEqual(['p1', 'p2']);
  const open = await exportSvg({ page: 'current' });
  expect(drawn(open.svg, 'Charlie')).toBe(true);
  expect(drawn(open.svg, 'Alpha')).toBe(false);
  await selectPage(0);
  const byId = await exportSvg({ page: { id: 'p2' } });
  expect(drawn(byId.svg, 'Charlie')).toBe(true);
  expect(drawn(byId.svg, 'Alpha')).toBe(false);
  // The user's page stays open (the shim draws another page in a temporary graph).
  expect(await frame.evaluate(() => (window as unknown as DrawioWindow).geContractUi.currentPage.getId())).toBe('p1');
});

test('SVG export options: border, transparent and the dark and adaptive themes', async () => {
  await load(TWO_PAGES);
  const width = (svg: string) => Number(/<svg[^>]*\swidth="([\d.]+)px"/.exec(svg)?.[1] ?? NaN);
  const plain = await exportSvg();
  const bordered = await exportSvg({ border: 10 });
  expect(width(bordered.svg) - width(plain.svg)).toBe(20);
  const p2 = await exportSvg({ page: { id: 'p2' } });
  expect(p2.svg).toMatch(/#E1D5E7/i);
  const transparent = await exportSvg({ page: { id: 'p2' }, transparent: true });
  expect(transparent.svg).not.toMatch(/background(-color)?:\s*#E1D5E7/i);
  const light = await exportSvg({ theme: 'light' });
  const auto = await exportSvg({ theme: 'auto' });
  const dark = await exportSvg({ theme: 'dark' });
  const scheme = (svg: string) => /<svg[^>]*style="[^"]*color-scheme: ([a-z ]+);/.exec(svg)?.[1];
  expect([scheme(light.svg), scheme(auto.svg), scheme(dark.svg)]).toEqual(['light', 'light dark', 'dark']);
  expect(auto.svg).toContain('light-dark(');
});

test('PNG export (xmlpng): scale 1, the XML in a chunk, the page asked for', async () => {
  await load(TWO_PAGES);
  const first = await exportPng({ page: 'first' });
  const second = await exportPng({ page: { id: 'p2' }, background: '#E1D5E7' });
  for (const e of [first, second]) {
    expect(diagramPages((await readPngDiagram(e.png))!).map((p) => p.id)).toEqual(['p1', 'p2']);
  }
  // Page 1: two 120×60 boxes 200 apart (plus the edge) at scale 1; page 2: one box.
  expect(pngSize(first.png)).toEqual({ width: 322, height: 62 });
  expect(pngSize(second.png)).toEqual({ width: 122, height: 62 });
  const doubled = await exportPng({ page: 'first', scale: 2 });
  expect(pngSize(doubled.png).width).toBeGreaterThanOrEqual(640);
});

test('the blank-PNG guard: draw.io’s image of an empty page is the 1×1 image the normalizer refuses for a page with shapes', async () => {
  await load(EMPTY);
  const blank = await exportPng();
  expect(pngSize(blank.png)).toEqual({ width: 1, height: 1 });
  // An empty page writes its 1×1 image…
  const empty = await normalizeDiagramSave({ format: 'drawio.png', path: 'docs/empty.drawio.png', baseline: null, xml: blank.xml, image: blank.png });
  expect(empty.bytes).not.toBeNull();
  // …but the same image for a page with shapes is draw.io's blank export (canvas unavailable) and is never written.
  await expect(
    normalizeDiagramSave({ format: 'drawio.png', path: 'docs/two.drawio.png', baseline: null, xml: TWO_PAGES, image: blank.png }),
  ).rejects.toMatchObject({
    code: 'INTERNAL',
  });
});

test('merge: a newer version is patched into the open diagram; the open page and the user’s view stay', async () => {
  await load(TWO_PAGES);
  await selectPage(1);
  await page.evaluate(
    (x) => (window as unknown as Harness).client.merge(x),
    TWO_PAGES.replace('value="Alpha"', 'value="Alpha 2"').replace('value="Charlie"', 'value="Charlie 2"'),
  );
  expect(await frame.evaluate(() => (window as unknown as DrawioWindow).geContractUi.currentPage.getId())).toBe('p2');
  const xml = await getXml();
  expect(xml).toContain('value="Alpha 2"');
  expect(xml).toContain('value="Charlie 2"');
});

test('passThroughKeys: Ctrl+S, Ctrl+W, Ctrl+P, Ctrl+Shift+P and F6 come back to GitEdit as commands', async () => {
  await load(TWO_PAGES);
  await frame.locator('.geDiagramContainer').click({ position: { x: 600, y: 500 } });
  await clearEvents();
  for (const k of PASS_THROUGH_KEYS) {
    await page.keyboard.press(`${k.ctrl ? 'Control+' : ''}${k.shift ? 'Shift+' : ''}${k.alt ? 'Alt+' : ''}${k.key.length === 1 ? k.key.toUpperCase() : k.key}`);
  }
  await expect.poll(async () => (await events()).flatMap((e) => (e.type === 'command' ? [e.command] : []))).toEqual(PASS_THROUGH_KEYS.map((k) => k.command));
});

test('openLink: a link in a label is handed to GitEdit and the frame stays where it is', async () => {
  const link = 'https://example.com/docs';
  await load(`<mxfile host="e2e">${diagram('p1', 'Page-1', vertex('l', `&lt;a href=&quot;${link}&quot;&gt;Docs&lt;/a&gt;`, 40, 40))}</mxfile>`);
  await clearEvents();
  const before = frame.url();
  await frame.locator('.geDiagramContainer a', { hasText: 'Docs' }).click();
  await expect.poll(async () => (await events()).filter((e) => e.type === 'open-link')).toEqual([{ type: 'open-link', href: link }]);
  expect(frame.url()).toBe(before);
});

// --- 2. golden normalizer checks on this draw.io's output ------------------------------------------------------------

/** What a write of the open diagram sends to the normalizer for each format (as the app's diagram writes do). */
async function save(format: DiagramFormat, path: string, baseline: Uint8Array | null) {
  const xml = await getXml();
  const image =
    format === 'drawio.svg' ? (await exportSvg({ actualSize: true })).svg : format === 'drawio.png' ? (await exportPng({ actualSize: true })).png : undefined;
  return normalizeDiagramSave({ format, path, baseline, xml, ...(image !== undefined ? { image } : {}) });
}

const FORMATS: readonly DiagramFormat[] = ['drawio', 'drawio.svg', 'drawio.png'];

test('a no-op save of a file draw.io wrote writes nothing, and a written file saved again is byte for byte the same', async () => {
  for (const format of FORMATS) {
    const path = `docs/two.${format}`;
    await load(TWO_PAGES);
    // A new file: draw.io's export, normalized.
    const created = await save(format, path, null);
    expect(created.bytes, format).not.toBeNull();
    // Opened again and saved without a change: nothing to write.
    await load((await extractDiagramXml(created.bytes!, format))!);
    expect((await save(format, path, created.bytes)).bytes, `${format}: a no-op save`).toBeNull();
  }
  // The real exports recorded for the normalizer's unit tests (test/fixtures) too.
  const fixtures = join(ROOT, 'packages/drawio/test/fixtures');
  for (const [file, format] of [
    ['write-editor-p1.svg', 'drawio.svg'],
    ['write-editor-p1.png', 'drawio.png'],
    ['export-hello.svg', 'drawio.svg'],
    ['export-hello.png', 'drawio.png'],
  ] as const) {
    const bytes = new Uint8Array(readFileSync(join(fixtures, file)));
    await load((await extractDiagramXml(bytes, format))!);
    expect((await save(format, `docs/${file}`, bytes)).bytes, `${file}: a no-op save`).toBeNull();
  }
});

test('a one-shape edit changes only that shape’s lines (.drawio and .drawio.svg)', async () => {
  for (const format of ['drawio', 'drawio.svg'] as const) {
    const path = `docs/two.${format}`;
    await load(TWO_PAGES);
    const base = (await save(format, path, null)).bytes!;
    await load((await extractDiagramXml(base, format))!);
    await frame.evaluate(() => {
      const m = (window as unknown as DrawioWindow).geContractUi.editor.graph.getModel();
      m.setValue(m.getCell('b'), 'Bravo 2');
    });
    const next = (await save(format, path, base)).bytes!;
    const lines = (b: Uint8Array) => {
      const text = new TextDecoder().decode(b);
      // A .drawio.svg holds the XML in one attribute, with its line breaks as `&#10;`.
      return format === 'drawio.svg' ? (/ content="([^"]*)"/.exec(text)?.[1] ?? '').split('&#10;') : text.split('\n');
    };
    const a = lines(base);
    const b = lines(next);
    expect(b.length, format).toBe(a.length);
    const changed = b.filter((l, i) => l !== a[i]);
    expect(changed, format).toHaveLength(1);
    expect(changed[0], format).toContain('Bravo 2');
  }
});

// --- 3. no network ---------------------------------------------------------------------------------------------------

test('a diagram with an image on the internet loads and exports without fetching it', async () => {
  await load(
    `<mxfile host="e2e">${diagram('p1', 'Page-1', vertex('i', '', 0, 0, 'shape=image;image=https://example.com/logo.png;') + vertex('t', 'Text', 200, 0))}</mxfile>`,
  );
  await exportSvg();
  await exportPng();
  // The CSP blocks the image: no request leaves (checked after each test), the frame says so on its console.
  await expect.poll(() => blocked).toContain('https://example.com/logo.png');
  expect(errors.filter((e) => !/example\.com/.test(e) && !/status of 404/.test(e))).toEqual([]);
  errors = [];
  // To inline the image into the export draw.io then asks its own server's image proxy, which the webapp does not have.
  expect(failed.filter((f) => !f.includes('/proxy?url=https%3A%2F%2Fexample.com'))).toEqual([]);
  failed = [];
});

// --- 5. our shim -----------------------------------------------------------------------------------------------------

test('the shim pins draw.io’s network URLs to null and turns window.open off', async () => {
  const r = await frame.evaluate(() => {
    const w = window as unknown as DrawioWindow & { open(url: string): unknown };
    const urls = [
      'EXPORT_URL',
      'DRAWIO_BASE_URL',
      'DRAWIO_VIEWER_URL',
      'ICONSEARCH_PATH',
      'NOTIFICATIONS_URL',
      'DRAWIO_LOG_URL',
      'PLANT_URL',
      'RT_WEBSOCKET_URL',
    ];
    return { urls: urls.filter((k) => w[k] !== null), open: w.open('https://example.com/') };
  });
  expect(r).toEqual({ urls: [], open: null });
});

test('actual size: an export of the open page at another zoom is the export at 100 %', async () => {
  await load(TWO_PAGES);
  const at = async (scale: number) => {
    await frame.evaluate((s) => (window as unknown as DrawioWindow).geContractUi.editor.graph.zoomTo(s), scale);
    // The image, not the XML it embeds (whose view attributes follow the zoom) or draw.io's random SVG id.
    const svg = (await exportSvg({ page: 'current', actualSize: true })).svg.replace(/ge-svg-[\w-]+/g, 'ge-svg').replace(/ content="[^"]*"/, '');
    const png = readPngChunks((await exportPng({ page: 'current', actualSize: true })).png).filter(
      (c) => c.type !== 'tEXt' && c.type !== 'zTXt' && c.type !== 'iTXt',
    );
    return { svg, png: png.map((c) => `${c.type}:${Buffer.from(c.data).toString('base64')}`) };
  };
  const full = await at(1);
  const zoomed = await at(0.73);
  expect(zoomed.svg).toBe(full.svg);
  expect(zoomed.png).toEqual(full.png);
});

test('setDark switches the editor’s theme without a reload', async () => {
  await page.evaluate(() => (window as unknown as Harness).client.setDark(true));
  expect(await frame.evaluate(() => document.body.classList.contains('geDarkMode') || document.documentElement.classList.contains('geDarkMode'))).toBe(true);
  await page.evaluate(() => (window as unknown as Harness).client.setDark(false));
});

// --- 6. the tour -----------------------------------------------------------------------------------------------------

/** Every file of the webapp as served (our overlay over the pinned webapp), relative, POSIX, case kept. */
function webappFiles(): Set<string> {
  const out = new Set<string>();
  for (const dir of [webappDir(), join(ROOT, 'packages/drawio/webapp')]) {
    for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (e.isFile()) out.add(relative(dir, join(e.parentPath, e.name)).split(sep).join('/'));
    }
  }
  return out;
}

/** The shape names and image paths of styles (`shape=…`, `image=…`), inline stencils and `data:` images left out. */
function styleRefs(styles: readonly string[]): { shapes: Set<string>; images: Set<string> } {
  const shapes = new Set<string>();
  const images = new Set<string>();
  for (const style of styles) {
    for (const kv of style.split(';')) {
      const i = kv.indexOf('=');
      if (i < 0) continue;
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (k === 'shape' && !v.startsWith('stencil(')) shapes.add(v);
      if (k === 'image' && v && !v.startsWith('data:')) images.add(v);
    }
  }
  return { shapes, images };
}

/** The shapes draw.io can not draw (no built-in shape, no stencil after loading its library). */
const undrawable = (names: Set<string>) =>
  frame.evaluate(
    (list) => {
      const w = window as unknown as DrawioWindow;
      return list.filter((n) => {
        try {
          return w.mxCellRenderer.defaultShapes[n] == null && w.mxStencilRegistry.getStencil(n) == null;
        } catch {
          return true;
        }
      });
    },
    [...names],
  );

/**
 * What the pinned draw.io's own libraries and templates get wrong (upstream, not our pruning): image names whose letter
 * case differs from the file (they work only on a case-insensitive file system, as on Windows), a style missing a `;`,
 * and shape names draw.io draws as a plain rectangle. A new entry here after a pin update is a file our pruning lost, or
 * a library draw.io broke: check it before adding it.
 */
const UPSTREAM_GAPS = {
  shapes: [
    'rect',
    'text',
    'mxgraph.android.rect',
    'mxgraph.gmdl.rect',
    'mxgraph.electrical.rot_mech.verticalLabelPosition=bottom',
    'mxgraph.pid.filters.liquid_Filter_(bag,_candle,_cartridge)',
  ],
  images: [
    'img/lib/azure2/management_governance/solutions.svg',
    'img/lib/azure2/networking/IP_Address_Manager.svg',
    'img/lib/azure2/other/Arc_Data_Services.svg',
    'img/lib/azure2/other/Database_Instance_for_SAP.svg',
    'img/lib/mscae/aspect=fixed',
  ],
};

test('tour: every shape of every sidebar library can be drawn, and every image it uses is in the webapp', async () => {
  test.setTimeout(120_000);
  const index = await page.evaluate(() =>
    (window as unknown as Harness).client.ai<{ style?: string; xml?: string; lib: string | null }[]>('shapes', {}, 60_000),
  );
  // Every library of draw.io's "More shapes" is in the index.
  expect(new Set(index.map((s) => s.lib)).size).toBeGreaterThan(60);
  expect(index.length).toBeGreaterThan(10_000);
  const styles = await frame.evaluate((entries) => {
    const w = window as unknown as DrawioWindow;
    const out: string[] = [];
    for (const s of entries) {
      if (s.style != null) out.push(s.style);
      if (s.xml) for (const c of Array.from(w.mxUtils.parseXml(s.xml).getElementsByTagName('mxCell'))) out.push(c.getAttribute('style') ?? '');
    }
    return out;
  }, index);
  const refs = styleRefs(styles);
  expect(refs.shapes.size).toBeGreaterThan(5_000);
  const files = webappFiles();
  const external = [...refs.images].filter((u) => /^[a-z]+:/i.test(u));
  expect(external, 'images on the internet').toEqual([]);
  expect({
    shapes: (await undrawable(refs.shapes)).sort(),
    images: [...refs.images].filter((u) => !files.has(u)).sort(),
  }).toEqual({ shapes: [...UPSTREAM_GAPS.shapes].sort(), images: [...UPSTREAM_GAPS.images].sort() });
});

test('tour: draw.io’s templates dialog stays off (it needs draw.io’s online services)', async () => {
  // draw.io offers "Insert template" only when it is online; locked down it is not, so users never meet a dialog whose
  // templates pull libraries from the internet. A draw.io update that offers it offline fails here: check its requests.
  const r = await frame.evaluate(() => {
    const ui = (window as unknown as DrawioWindow).geContractUi as DrawioUi & { isOffline(): boolean };
    return { offline: ui.isOffline() };
  });
  expect(r).toEqual({ offline: true });
});

test('tour: math labels typeset with the bundled MathJax, also in the image', async () => {
  await load(`<mxfile host="e2e">${diagram('p1', 'Page-1', vertex('m', '$$\\sqrt{x^2+1}$$', 0, 0, 'text;html=1;'), ' math="1"')}</mxfile>`);
  await expect.poll(() => frame.evaluate(() => document.querySelectorAll('.geDiagramContainer mjx-container').length), { timeout: 30_000 }).toBeGreaterThan(0);
  const { svg } = await exportSvg();
  expect(svg).toMatch(/mjx|MathJax/);
});
