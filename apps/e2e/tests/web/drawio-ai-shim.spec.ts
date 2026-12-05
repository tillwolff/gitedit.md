import { expect, test, type Frame, type Page } from '@playwright/test';
import { DRAWIO_VERSION, drawioEditorUrl, selectsElkLayout, withElkLayout } from '@gitedit/drawio';

/**
 * Contract of our AI shim (`packages/drawio/webapp/gitedit/ai.js`) with the bundled draw.io (D-34, D-43), in real
 * Chromium against dev:web, which serves the pinned webapp with our overlay on `/__drawio/<version>/`. The shim leans
 * on draw.io internals (Graph.normalizeModel, updateEdgeParent, getBoundingBoxFromGeometry, EditorUi.diffCells and
 * patchPage, the Mermaid converter with ELK), so a draw.io update that changes them fails here, not in a user's chat:
 * - prepare (FR-AI-26): a new diagram gets draw.io's whole clean-up and drawio-mcp's label passes; an edit gets them on
 *   the cells it adds or changes only, the user's other shapes stay byte for byte; idempotent, best effort, fast;
 * - patch (FR-AI-41): an AI edit of the open diagram changes only what the agent changed (one undo step, D-36);
 * - convert (FR-AI-43): `withElkLayout` makes draw.io's Mermaid converter lay a flowchart out with ELK;
 * - reference (FR-AI-42): says which draw.io draws the diagrams.
 * One draw.io frame in a same-origin harness page (the shim answers its parent window only) serves every case.
 * Owner: @gitedit/drawio (webapp/gitedit/ai.js, src/mermaid.ts).
 */

const BASE = `/__drawio/${DRAWIO_VERSION}/`;
const HARNESS = '/__drawio-ai-shim-harness.html';
const EMPTY_FILE =
  '<mxfile><diagram id="p1" name="Page-1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';

/** The parent page: answers draw.io's configure, loads an empty page on init, and relays shim requests. */
const harnessHtml = (src: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>draw.io AI shim</title></head>
<body style="margin:0">
<iframe id="f" title="Diagram editor" style="width:1200px;height:800px;border:0"></iframe>
<script>
  var frame = document.getElementById('f');
  var pending = {};
  var seq = 0;
  var onLoad = null;
  window.events = [];
  window.addEventListener('message', function (e) {
    if (e.source !== frame.contentWindow) return;
    var d = e.data;
    if (typeof d === 'string') {
      var m;
      try { m = JSON.parse(d); } catch (x) { return; }
      window.events.push(m.event);
      if (m.event === 'configure') frame.contentWindow.postMessage(JSON.stringify({ action: 'configure', config: {} }), location.origin);
      if (m.event === 'init') frame.contentWindow.postMessage(JSON.stringify({ action: 'load', xml: ${JSON.stringify(EMPTY_FILE)}, autosave: 1 }), location.origin);
      if (m.event === 'load' && onLoad) { var done = onLoad; onLoad = null; done(); }
    } else if (d && d.gitedit === 1 && d.id != null && pending[d.id]) {
      var resolve = pending[d.id];
      delete pending[d.id];
      resolve(d);
    }
  });
  window.ask = function (msg) {
    return new Promise(function (resolve) {
      var id = 'h' + (++seq);
      pending[id] = resolve;
      frame.contentWindow.postMessage(Object.assign({}, msg, { gitedit: 1, id: id }), location.origin);
    });
  };
  window.loadDiagram = function (xml) {
    return new Promise(function (resolve) {
      onLoad = resolve;
      frame.contentWindow.postMessage(JSON.stringify({ action: 'load', xml: xml, autosave: 1 }), location.origin);
    });
  };
  frame.src = ${JSON.stringify(src)};
</script>
</body></html>`;

interface Reply<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly error?: { readonly code: string; readonly message: string };
}

/** The harness page's globals (local to this spec: not merged into `Window`). */
interface Harness {
  readonly events: readonly string[];
  ask(msg: Readonly<Record<string, unknown>>): Promise<Reply<unknown>>;
  loadDiagram(xml: string): Promise<void>;
}

/** What the checks compare of a cell (absent geometry values read as draw.io's defaults). */
interface Cell {
  readonly parent: string | null;
  readonly value: string | null;
  readonly style: string;
  readonly source: string | null;
  readonly target: string | null;
  readonly geometry: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly relative: boolean;
    readonly inner: string;
  } | null;
}

let page: Page;
let frame: Frame;

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  page = await browser.newPage({ baseURL: baseURL!, viewport: { width: 1280, height: 900 } });
  await page.route(`**${HARNESS}`, (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: harnessHtml(drawioEditorUrl({ base: BASE, dark: false })) }),
  );
  await page.goto(HARNESS);
  // draw.io starts, asks for its configuration, then loads the empty page.
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Harness).events.includes('load')), {
      message: 'draw.io started in the harness (dev:web serves the fetched webapp: pnpm --filter @gitedit/drawio run fetch)',
      timeout: 90_000,
    })
    .toBe(true);
  frame = page.frames().find((f) => f.url().includes('gitedit.html'))!;
  expect(frame, 'the draw.io frame').toBeTruthy();
  const hello = await ask<{ version: string; ready: boolean }>({ type: 'hello' });
  expect(hello.result).toMatchObject({ version: DRAWIO_VERSION, ready: true });
});

test.afterAll(async () => {
  await page?.close();
});

async function ask<T>(msg: Readonly<Record<string, unknown>>): Promise<Reply<T>> {
  return (await page.evaluate((m) => (window as unknown as Harness).ask(m), msg)) as Reply<T>;
}

/** The shim's `prepare` (D-43): the prepared XML, or the test fails with the shim's error. */
async function prepare(xml: string, cells: readonly string[] | null): Promise<string> {
  const r = await ask<string>({ type: 'prepare', xml, cells });
  expect(r.error, 'prepare answered').toBeUndefined();
  return r.result!;
}

/**
 * The cells of model XML by id (parsed in the browser: Node has no DOMParser). A cell with data (Mermaid's shapes)
 * is an `mxCell` inside a `UserObject` or `object` that carries its id and its label.
 */
function cellsOf(xml: string): Promise<Record<string, Cell>> {
  return page.evaluate((x) => {
    const doc = new DOMParser().parseFromString(x, 'text/xml');
    const out: Record<string, unknown> = {};
    const num = (el: Element, name: string) => Number(el.getAttribute(name) ?? 0);
    for (const c of Array.from(doc.getElementsByTagName('mxCell'))) {
      const g = Array.from(c.children).find((e) => e.tagName === 'mxGeometry');
      const wrapper = c.parentElement && c.parentElement.tagName !== 'root' ? c.parentElement : null;
      out[(wrapper ?? c).getAttribute('id') ?? ''] = {
        parent: c.getAttribute('parent'),
        value: wrapper ? wrapper.getAttribute('label') : c.getAttribute('value'),
        style: c.getAttribute('style') ?? '',
        source: c.getAttribute('source'),
        target: c.getAttribute('target'),
        geometry: g
          ? {
              x: num(g, 'x'),
              y: num(g, 'y'),
              width: num(g, 'width'),
              height: num(g, 'height'),
              relative: g.getAttribute('relative') === '1',
              inner: Array.from(g.children)
                .map((e) => new XMLSerializer().serializeToString(e).replace(/ xmlns="[^"]*"/g, ''))
                .join(''),
            }
          : null,
      };
    }
    return out as Record<string, Cell>;
  }, xml);
}

/** The attributes of the model's own element (`mxGraphModel`). */
function modelAttributes(xml: string): Promise<Record<string, string>> {
  return page.evaluate((x) => {
    const el = new DOMParser().parseFromString(x, 'text/xml').documentElement;
    return Object.fromEntries(Array.from(el.attributes).map((a) => [a.name, a.value]));
  }, xml);
}

/** A style string's keys and values. */
function styleOf(style: string): Record<string, string> {
  return Object.fromEntries(
    style
      .split(';')
      .filter((kv) => kv.includes('='))
      .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]),
  );
}

const model = (cells: string, attributes = '') => `<mxGraphModel${attributes}><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel>`;
const vertex = (id: string, parent: string, value: string, style: string, x: number, y: number, w: number, h: number) =>
  `<mxCell id="${id}" value="${value}" style="${style}" vertex="1" parent="${parent}"><mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry"/></mxCell>`;
const edge = (
  id: string,
  parent: string,
  source: string,
  target: string,
  style: string,
  value?: string,
  geometry = '<mxGeometry relative="1" as="geometry"/>',
) =>
  `<mxCell id="${id}"${value !== undefined ? ` value="${value}"` : ''} style="${style}" edge="1" parent="${parent}" source="${source}" target="${target}">${geometry}</mxCell>`;
const edgeWithoutGeometry = (id: string, parent: string, source: string, target: string) =>
  `<mxCell id="${id}" style="html=1;" edge="1" parent="${parent}" source="${source}" target="${target}"/>`;

const BOX = 'rounded=0;whiteSpace=wrap;html=1;';
const ICON =
  'sketch=0;outlineConnect=0;html=1;shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.lambda;verticalLabelPosition=bottom;verticalAlign=top;align=center;';
const GAP = { labelBackgroundColor: 'default', defaultLabelBackgroundColor: 'page' };

/**
 * A user's page that draw.io's clean-up would change: a container that says expand=0 with a child that overhangs it,
 * an edge on the layer between two of its children (its common ancestor is the container) and an edge without a
 * geometry.
 */
const USER_CELLS =
  vertex('c', '1', 'Service', `${BOX}container=1;expand=0;`, 40, 40, 200, 100) +
  vertex('badge', 'c', '!', 'ellipse;whiteSpace=wrap;html=1;', 185, -15, 30, 30) +
  vertex('x', 'c', 'X', BOX, 20, 30, 60, 40) +
  vertex('y', 'c', 'Y', BOX, 110, 30, 60, 40) +
  vertex('a', '1', 'A', BOX, 40, 240, 80, 40) +
  edge(
    'exy',
    '1',
    'x',
    'y',
    'edgeStyle=orthogonalEdgeStyle;html=1;',
    undefined,
    '<mxGeometry relative="1" as="geometry"><mxPoint x="140" y="60" as="sourcePoint"/></mxGeometry>',
  ) +
  edgeWithoutGeometry('nogeo', '1', 'a', 'c');

test('prepare of a new diagram (cells null): draw.io’s whole clean-up, then the label passes; the model’s settings stay', async () => {
  const xml = model(
    vertex('c', '1', 'Group', `${BOX}container=1;`, 40, 40, 200, 120) +
      vertex('x', 'c', 'X', BOX, 20, 30, 60, 40) +
      vertex('y', 'c', 'Y', BOX, 110, 30, 60, 40) +
      vertex('z', 'c', 'Z', BOX, 180, 60, 60, 40) +
      edge('exy', '1', 'x', 'y', 'edgeStyle=orthogonalEdgeStyle;html=1;') +
      vertex('fn', '1', 'Lambda', ICON, 320, 60, 48, 48) +
      vertex('a', '1', 'A', BOX, 40, 300, 80, 40) +
      vertex('b', '1', 'B', BOX, 300, 300, 80, 40) +
      edge('eab', '1', 'a', 'b', 'edgeStyle=orthogonalEdgeStyle;html=1;', 'calls') +
      edgeWithoutGeometry('nogeo', '1', 'a', 'fn'),
    ' adaptiveColors="auto" grid="1" gridSize="10" page="0"',
  );
  const out = await prepare(xml, null);
  const cells = await cellsOf(out);
  // normalizeModel: the edge moves to the container (the common ancestor of its ends), the edge without a geometry
  // gets one, and the container grows around the child it clipped (never shrinks or moves).
  expect(cells['exy']!.parent).toBe('c');
  expect(cells['nogeo']!.geometry).toMatchObject({ relative: true });
  expect(cells['c']!.geometry).toMatchObject({ x: 40, y: 40, width: 240, height: 120 });
  // The label passes (drawio-mcp): the icon's label below it is part of its perimeter, every edge stops at its label,
  // and the label of the straight horizontal edge sits above the line and places itself.
  expect(styleOf(cells['fn']!.style)).toMatchObject({ labelPerimeter: '1' });
  for (const id of ['exy', 'eab', 'nogeo']) expect(styleOf(cells[id]!.style), id).toMatchObject(GAP);
  expect(styleOf(cells['eab']!.style)).toMatchObject({ verticalAlign: 'bottom', labelPlacement: 'auto' });
  expect(styleOf(cells['exy']!.style)).not.toHaveProperty('labelPlacement');
  // Boxes with their label inside get nothing.
  expect(cells['a']!.style).toBe(BOX);
  expect(await modelAttributes(out)).toMatchObject({ adaptiveColors: 'auto', grid: '1', gridSize: '10', page: '0' });
});

test('prepare of an edit leaves the user’s shapes byte for byte: only the cells of the change get the passes', async () => {
  // A plain box the AI adds needs nothing: the page comes back as it came.
  const plain = model(USER_CELLS + vertex('new1', '1', 'New', BOX, 300, 240, 80, 40), ' grid="1"');
  expect(await prepare(plain, ['new1'])).toBe(plain);
  // An icon with its label below gets labelPerimeter=1, and nothing else on the page changes.
  const icon = model(USER_CELLS + vertex('new2', '1', 'Lambda', ICON, 300, 240, 48, 48), ' grid="1"');
  const out = await prepare(icon, ['new2']);
  const before = await cellsOf(icon);
  const after = await cellsOf(out);
  expect(after['new2']!.style).toBe(`${ICON}labelPerimeter=1;`);
  expect({ ...after, new2: null }).toEqual({ ...before, new2: null });
  expect(await modelAttributes(out)).toEqual({ grid: '1' });
});

test('prepare of an edit cleans up the cells it adds: their container grows (not one that says expand=0), their edges move', async () => {
  const xml = model(
    // a plain container whose user badge overhangs it at the bottom
    vertex('p', '1', 'P', 'container=1;', 40, 40, 200, 100) +
      vertex('badge', 'p', '!', 'ellipse;', 185, 80, 30, 30) +
      vertex('x', 'p', 'X', BOX, 20, 30, 60, 40) +
      edge('exy', '1', 'x', 'badge', 'html=1;') +
      // the AI adds a child that overhangs on the right and an edge without a geometry on the layer
      vertex('k2', 'p', 'K2', BOX, 150, 20, 80, 40) +
      `<mxCell id="e2" value="calls" edge="1" parent="1" source="x" target="k2"/>` +
      // a container that says expand=0, and nested containers
      vertex('q', '1', 'Q', 'container=1;expand=0;', 40, 300, 100, 100) +
      vertex('k3', 'q', 'K3', BOX, 80, 80, 60, 40) +
      vertex('outer', '1', 'O', 'swimlane;', 300, 40, 200, 200) +
      vertex('inner', 'outer', 'I', 'container=1;', 100, 100, 100, 100) +
      vertex('k4', 'inner', 'K4', BOX, 40, 40, 80, 80),
  );
  const out = await prepare(xml, ['k2', 'e2', 'k3', 'k4']);
  const before = await cellsOf(xml);
  const after = await cellsOf(out);
  // The container grows for the AI's child only: wider, but not taller for the user's badge.
  expect(after['p']!.geometry).toMatchObject({ x: 40, y: 40, width: 230, height: 100 });
  expect(after['e2']!.parent).toBe('p');
  expect(after['e2']!.geometry).toMatchObject({ relative: true });
  expect(styleOf(after['e2']!.style)).toMatchObject(GAP);
  // expand=0 is the user's setting: not grown.
  expect(after['q']!.geometry).toEqual(before['q']!.geometry);
  // A container that grew makes its own container grow.
  expect(after['inner']!.geometry).toMatchObject({ x: 100, y: 100, width: 120, height: 120 });
  expect(after['outer']!.geometry).toMatchObject({ x: 300, y: 40, width: 220, height: 220 });
  // The user's cells are as they were: the edge between two children stays on the layer.
  for (const id of ['badge', 'x', 'exy', 'k3']) expect(after[id], id).toEqual(before[id]);
});

test('prepare is idempotent and returns a page that needs nothing byte for byte', async () => {
  const xml = model(
    vertex('a', '1', 'A', BOX, 40, 40, 80, 40) +
      vertex('b', '1', 'B', BOX, 300, 40, 80, 40) +
      vertex('fn', '1', 'Lambda', ICON, 160, 200, 48, 48) +
      edge('ab', '1', 'a', 'b', 'edgeStyle=orthogonalEdgeStyle;html=1;', 'calls') +
      edgeWithoutGeometry('afn', '1', 'a', 'fn'),
    ' grid="1"',
  );
  const once = await prepare(xml, null);
  expect(once).not.toBe(xml);
  expect(await prepare(once, null)).toBe(once);
  expect(await prepare(once, ['a', 'ab', 'afn', 'fn'])).toBe(once);
  const edit = await prepare(xml, ['ab']);
  expect(await prepare(edit, ['ab'])).toBe(edit);
  const boxes = model(vertex('a', '1', 'A', BOX, 40, 40, 80, 40) + vertex('b', '1', 'B', BOX, 300, 40, 80, 40), ' grid="1" page="0"');
  expect(await prepare(boxes, null)).toBe(boxes);
  // An edit that changed no cell the passes look at.
  expect(await prepare(once, [])).toBe(once);
});

test('prepare answers INVALID_ARGUMENT for XML other than one page’s mxGraphModel, and PARSE_ERROR for text that is no XML', async () => {
  for (const xml of [EMPTY_FILE, '<root><mxCell id="0"/></root>']) {
    const r = await ask<string>({ type: 'prepare', xml, cells: null });
    expect(r.ok, xml).toBe(false);
    expect(r.error?.code, xml).toBe('INVALID_ARGUMENT');
  }
  const text = await ask<string>({ type: 'prepare', xml: 'not xml', cells: null });
  expect(text.error?.code).toBe('PARSE_ERROR');
});

test('prepare is best effort, as drawio-mcp’s: what draw.io cannot do leaves the page as it came', async () => {
  /** Breaks one thing on the temporary graph prepare uses (or takes it away) until `undo`. */
  const sabotage = (how: 'normalize' | 'labels' | 'missing') =>
    frame.evaluate((h) => {
      type Graph = { normalizeModel?: () => void; getCellStyle?: () => void };
      const w = window as unknown as { geUndo: () => void; EditorUi: { prototype: { createTemporaryGraph?: (...a: unknown[]) => Graph } } };
      const ui = w.EditorUi.prototype;
      const temporary = ui.createTemporaryGraph!;
      w.geUndo = () => {
        ui.createTemporaryGraph = temporary;
      };
      ui.createTemporaryGraph =
        h === 'missing'
          ? undefined
          : function (this: unknown, ...args: unknown[]) {
              const g = temporary.apply(this, args);
              const fail = () => {
                throw new Error(h);
              };
              if (h === 'normalize') g.normalizeModel = fail;
              else g.getCellStyle = fail;
              return g;
            };
    }, how);
  const undo = () => frame.evaluate(() => (window as unknown as { geUndo: () => void }).geUndo());
  const xml = model(USER_CELLS + vertex('fn', '1', 'Lambda', ICON, 300, 240, 48, 48), ' grid="1"');
  // The clean-up fails: nothing half done, the label passes still run on the page as it came.
  await sabotage('normalize');
  try {
    const cells = await cellsOf(await prepare(xml, null));
    expect(cells['exy']!.parent).toBe('1');
    expect(cells['nogeo']!.geometry).toBeNull();
    expect(cells['c']!.geometry).toMatchObject({ width: 200, height: 100 });
    expect(styleOf(cells['fn']!.style)).toMatchObject({ labelPerimeter: '1' });
    // ... and a page the label passes leave alone comes back byte for byte.
    const boxes = model(vertex('k', '1', 'K', 'container=1;', 40, 40, 100, 100) + vertex('k1', 'k', 'K1', BOX, 80, 80, 60, 40));
    expect(await prepare(boxes, null)).toBe(boxes);
  } finally {
    await undo();
  }
  // The label passes fail, or draw.io has no temporary graph: the page as it came, no error.
  for (const how of ['labels', 'missing'] as const) {
    await sabotage(how);
    try {
      expect(await prepare(xml, null), how).toBe(xml);
      expect(await prepare(xml, ['fn']), how).toBe(xml);
    } finally {
      await undo();
    }
  }
  // Everything works again.
  expect(await prepare(xml, null)).not.toBe(xml);
});

test('prepare refuses XML the browser can not read (PARSE_ERROR), instead of dropping the cells after the error', async () => {
  const dup = model(
    vertex('a', '1', 'A', BOX, 0, 0, 80, 40).replace('vertex="1"', 'vertex="1" style="rounded=1;"') + vertex('b', '1', 'B', BOX, 120, 0, 80, 40),
  );
  for (const cells of [null, ['a']]) {
    const r = await ask<string>({ type: 'prepare', xml: dup, cells });
    expect(r.result, 'no shortened page').toBeUndefined();
    expect(r.error?.code).toBe('PARSE_ERROR');
  }
});

test('prepare of an edit grows the container around a transparent group the change grew, as the whole clean-up does', async () => {
  const xml = model(
    vertex('p', '1', 'P', 'container=1;', 0, 0, 200, 200) +
      vertex('grp', 'p', '', 'group;transparentBounds=1;', 20, 20, 100, 100) +
      vertex('k', 'grp', 'K', BOX, 150, 150, 80, 80),
  );
  const whole = await cellsOf(await prepare(xml, null));
  const scoped = await cellsOf(await prepare(xml, ['k']));
  expect(scoped['p']!.geometry).toMatchObject({ width: whole['p']!.geometry!.width, height: whole['p']!.geometry!.height });
  expect(scoped['p']!.geometry!.width).toBeGreaterThan(200);
});

test('prepare runs none of draw.io’s child layouts: the user’s shapes in a stack keep their places', async () => {
  const stack =
    vertex('s', '1', 'Stack', 'swimlane;childLayout=stackLayout;horizontalStack=0;resizeParent=1;resizeLast=0;', 0, 0, 200, 200) +
    vertex('s1', 's', 'one', BOX, 0, 30, 200, 30) +
    vertex('s2', 's', 'two', BOX, 0, 70, 200, 30);
  const xml = model(stack + vertex('s3', 's', 'Lambda', ICON, 0, 100, 48, 48));
  const before = await cellsOf(xml);
  const after = await cellsOf(await prepare(xml, ['s3']));
  expect(after['s1']!.geometry).toEqual(before['s1']!.geometry);
  expect(after['s2']!.geometry).toEqual(before['s2']!.geometry);
  expect(after['s3']!.geometry).toEqual(before['s3']!.geometry);
  expect(styleOf(after['s3']!.style)).toMatchObject({ labelPerimeter: '1' });
});

test('prepare of a large page (1,500 cells) takes well under a few seconds: one model update, no rendering', async () => {
  let cells = '';
  for (let i = 0; i < 750; i++) {
    const x = (i % 30) * 160;
    const y = Math.floor(i / 30) * 140;
    cells += i % 2 ? vertex(`v${i}`, '1', `Service ${i}`, BOX, x, y, 100, 50) : vertex(`v${i}`, '1', `Fn ${i}`, ICON, x, y, 48, 48);
    if (i > 0) cells += edge(`e${i}`, '1', `v${i - 1}`, `v${i}`, 'edgeStyle=orthogonalEdgeStyle;html=1;', `step ${i}`);
  }
  const xml = model(cells);
  // Notifications of the temporary graph's model while it runs (each one validates its view and places its labels):
  // one for the page, one for the batch; one per changed cell made a page of thousands of cells take minutes.
  await frame.evaluate(() => {
    type Model = { gePrepare?: boolean };
    type Edit = { notify(): void };
    const w = window as unknown as {
      geNotified: number;
      geRestore: () => void;
      mxGraphModel: { prototype: { createUndoableEdit(this: Model, ...a: unknown[]): Edit } };
      EditorUi: { prototype: { createTemporaryGraph(...a: unknown[]): { model: Model } } };
    };
    w.geNotified = 0;
    const models = w.mxGraphModel.prototype;
    const create = models.createUndoableEdit;
    models.createUndoableEdit = function (this: Model, ...args: unknown[]) {
      const edit = create.apply(this, args);
      const notify = edit.notify;
      edit.notify = () => {
        if (this.gePrepare) w.geNotified++;
        notify.apply(edit);
      };
      return edit;
    };
    const ui = w.EditorUi.prototype;
    const temporary = ui.createTemporaryGraph;
    ui.createTemporaryGraph = function (this: unknown, ...args: unknown[]) {
      const g = temporary.apply(this, args);
      g.model.gePrepare = true;
      return g;
    };
    w.geRestore = () => {
      models.createUndoableEdit = create;
      ui.createTemporaryGraph = temporary;
    };
  });
  const started = Date.now();
  const out = await prepare(xml, null);
  const ms = Date.now() - started;
  const notified = await frame.evaluate(() => {
    const w = window as unknown as { geNotified: number; geRestore: () => void };
    w.geRestore();
    return w.geNotified;
  });
  expect(ms, `prepare took ${ms} ms`).toBeLessThan(5000);
  expect(notified, 'model notifications of the temporary graph during prepare').toBeLessThanOrEqual(2);
  const after = await cellsOf(out);
  expect(styleOf(after['v0']!.style)).toMatchObject({ labelPerimeter: '1' });
  expect(styleOf(after['e1']!.style)).toMatchObject({ ...GAP, labelPlacement: 'auto' });
});

test('patch of the open diagram changes only what the agent changed: the user’s container and edges stay (D-36)', async () => {
  const file = `<mxfile><diagram id="pg" name="Page-1">${model(USER_CELLS)}</diagram></mxfile>`;
  await page.evaluate((x) => (window as unknown as Harness).loadDiagram(x), file);
  const pageModel = (fileXml: string) => /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(fileXml)![0];
  const read = await ask<{ xml: string; currentPage: string }>({ type: 'read' });
  expect(read.ok).toBe(true);
  const base = pageModel(read.result!.xml);
  const next = base.replace('</root>', `${vertex('new1', '1', 'New', BOX, 300, 240, 80, 40)}</root>`);
  const r = await ask<{ inserted: number; updated: number; removed: number; selected: number }>({ type: 'patch', pageId: 'pg', base, xml: next });
  expect(r.error).toBeUndefined();
  expect(r.result).toMatchObject({ inserted: 1, updated: 0, removed: 0 });
  const again = await ask<{ xml: string }>({ type: 'read' });
  const before = await cellsOf(base);
  const after = await cellsOf(pageModel(again.result!.xml));
  expect(after['new1']).toMatchObject({ parent: '1', value: 'New' });
  expect({ ...after, new1: null }).toEqual({ ...before, new1: null });
  expect(after['c']!.geometry).toMatchObject({ width: 200, height: 100 });
  expect(after['exy']!.parent).toBe('1');
  expect(after['nogeo']!.geometry).toBeNull();
});

test('patch cleans up the cells the agent adds: their container grows and their edge moves into it, the user’s stay', async () => {
  const file = `<mxfile><diagram id="pg" name="Page-1">${model(USER_CELLS)}</diagram></mxfile>`;
  await page.evaluate((x) => (window as unknown as Harness).loadDiagram(x), file);
  const pageModel = (fileXml: string) => /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(fileXml)![0];
  const base = pageModel((await ask<{ xml: string }>({ type: 'read' })).result!.xml);
  const added =
    vertex('q', '1', 'Queue', `${BOX}container=1;`, 300, 40, 100, 60) +
    vertex('k1', 'q', 'K1', BOX, 10, 10, 40, 30) +
    vertex('k2', 'q', 'K2', BOX, 70, 30, 60, 40) +
    edgeWithoutGeometry('ek', '1', 'k1', 'k2');
  const r = await ask<{ inserted: number; updated: number; removed: number; selected: number }>({
    type: 'patch',
    pageId: 'pg',
    base,
    xml: base.replace('</root>', `${added}</root>`),
  });
  expect(r.error).toBeUndefined();
  expect(r.result).toMatchObject({ inserted: 4, updated: 0, removed: 0 });
  const before = await cellsOf(base);
  const after = await cellsOf(pageModel((await ask<{ xml: string }>({ type: 'read' })).result!.xml));
  expect(after['q']!.geometry).toMatchObject({ width: 130, height: 70 });
  expect(after['ek']!.parent).toBe('q');
  expect(after['ek']!.geometry).toMatchObject({ relative: true });
  for (const id of Object.keys(before)) expect(after[id], id).toEqual(before[id]);
});

test('patch grows containers on the page as it is then: the user’s move or resize after the agent read it stays', async () => {
  const queue = vertex('q', '1', 'Queue', `${BOX}container=1;`, 300, 40, 100, 60) + vertex('k1', 'q', 'K1', BOX, 10, 10, 40, 30);
  await page.evaluate((x) => (window as unknown as Harness).loadDiagram(x), `<mxfile><diagram id="pg" name="Page-1">${model(queue)}</diagram></mxfile>`);
  const pageModel = (fileXml: string) => /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(fileXml)![0];
  const read = async () => pageModel((await ask<{ xml: string }>({ type: 'read' })).result!.xml);
  const base = await read();
  // The agent adds K3 low in the queue: the queue is too low for it in the agent's copy (60) and on the page (50).
  const next = base.replace('</root>', `${vertex('k3', 'q', 'K3', BOX, 10, 70, 40, 30)}</root>`);
  const live = await ask<string>({ type: 'prepare', xml: next, cells: ['k3'], live: true });
  expect((await cellsOf(live.result!))['q']!.geometry, 'the open editor’s prepare leaves the containers').toMatchObject({
    x: 300,
    y: 40,
    width: 100,
    height: 60,
  });
  expect((await cellsOf(await prepare(next, ['k3'])))['q']!.geometry, 'the hidden instance’s prepare grows them').toMatchObject({ height: 100 });
  // Meanwhile the user moves the queue and makes it smaller.
  const now = await read();
  const userQueue = /<mxCell id="q"[\s\S]*?<\/mxCell>/.exec(now)![0];
  const moved = userQueue.replace(/<mxGeometry [^>]*?as="geometry"/, '<mxGeometry x="500" y="300" width="60" height="50" as="geometry"');
  expect((await ask({ type: 'patch', pageId: 'pg', base: now, xml: now.replace(userQueue, moved) })).error).toBeUndefined();
  const r = await ask({ type: 'patch', pageId: 'pg', base, xml: live.result! });
  expect(r.error).toBeUndefined();
  const after = await cellsOf(await read());
  expect(after['k3']).toMatchObject({ parent: 'q' });
  // Where the user put it, grown only as far as K3 needs.
  expect(after['q']!.geometry).toMatchObject({ x: 500, y: 300, width: 60, height: 100 });
});

test('patch reads the styles the change sets: a container the edit marks expand=0 keeps its size, one it unmarks grows', async () => {
  const pageModel = (fileXml: string) => /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(fileXml)![0];
  const read = async () => pageModel((await ask<{ xml: string }>({ type: 'read' })).result!.xml);
  for (const [from, to, width] of [
    [`${BOX}container=1;`, `${BOX}container=1;expand=0;`, 200],
    [`${BOX}container=1;expand=0;`, `${BOX}container=1;`, 240],
  ] as const) {
    const user = vertex('c', '1', 'Service', from, 40, 40, 200, 100) + vertex('x', 'c', 'X', BOX, 20, 30, 60, 40);
    await page.evaluate((x) => (window as unknown as Harness).loadDiagram(x), `<mxfile><diagram id="pg" name="Page-1">${model(user)}</diagram></mxfile>`);
    const base = await read();
    // One edit changes the container's style and moves X out to the right.
    const next = base.replace(`style="${from}"`, `style="${to}"`).replace(/(<mxCell id="x"[^>]*>\s*<mxGeometry [^>]*?)\bx="20"/, '$1x="180"');
    expect(next).toContain('x="180"');
    expect(next).toContain(`style="${to}"`);
    const r = await ask({ type: 'patch', pageId: 'pg', base, xml: next });
    expect(r.error).toBeUndefined();
    expect((await cellsOf(await read()))['c']!.geometry, to).toMatchObject({ width });
  }
});

test('patch puts a new edge where its ends are now: the user’s ungrouping after the agent read the page stays', async () => {
  const group =
    vertex('g', '1', '', `${BOX}container=1;`, 40, 40, 300, 120) + vertex('x', 'g', 'X', BOX, 20, 30, 60, 40) + vertex('y', 'g', 'Y', BOX, 200, 30, 60, 40);
  await page.evaluate((x) => (window as unknown as Harness).loadDiagram(x), `<mxfile><diagram id="pg" name="Page-1">${model(group)}</diagram></mxfile>`);
  const pageModel = (fileXml: string) => /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(fileXml)![0];
  const read = async () => pageModel((await ask<{ xml: string }>({ type: 'read' })).result!.xml);
  const base = await read();
  // The agent connects X and Y, on the layer as written: in its copy they are in the group.
  const next = base.replace('</root>', `${edge('exy', '1', 'x', 'y', 'html=1;')}</root>`);
  const live = await ask<string>({ type: 'prepare', xml: next, cells: ['exy'], live: true });
  expect((await cellsOf(live.result!))['exy']!.parent, 'the open editor’s prepare leaves the edge where it was written').toBe('1');
  // Meanwhile the user takes X and Y out of the group and deletes it.
  const now = await read();
  const ungrouped = now.replace(/<mxCell id="g"[\s\S]*?<\/mxCell>/, '').replace(/(<mxCell id="[xy]"[^>]*?)parent="g"/g, '$1parent="1"');
  expect((await ask({ type: 'patch', pageId: 'pg', base: now, xml: ungrouped })).error).toBeUndefined();
  expect((await ask({ type: 'patch', pageId: 'pg', base, xml: live.result! })).error).toBeUndefined();
  const after = await cellsOf(await read());
  expect(after['g']).toBeUndefined();
  expect(after['exy']).toMatchObject({ parent: '1', source: 'x', target: 'y' });
});

test('patch refuses XML the browser can not read and leaves the open diagram as it is', async () => {
  const file = `<mxfile><diagram id="pg" name="Page-1">${model(USER_CELLS)}</diagram></mxfile>`;
  await page.evaluate((x) => (window as unknown as Harness).loadDiagram(x), file);
  const pageModel = (fileXml: string) => /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(fileXml)![0];
  const base = pageModel((await ask<{ xml: string }>({ type: 'read' })).result!.xml);
  const broken = base.replace('<mxCell id="x"', '<mxCell style="a=1;" style="b=1;" id="x"');
  const r = await ask<unknown>({ type: 'patch', pageId: 'pg', base, xml: broken });
  expect(r.error?.code).toBe('PARSE_ERROR');
  const after = pageModel((await ask<{ xml: string }>({ type: 'read' })).result!.xml);
  expect(await cellsOf(after)).toEqual(await cellsOf(base));
});

test.describe('Mermaid with withElkLayout: draw.io’s converter lays a flowchart out with ELK (FR-AI-43, D-43)', () => {
  const FLOW = ['flowchart TD', '  A[Start] --> B{Check}', '  B -->|yes| C[Done]', '  B -->|no| D[Retry]', '  D --> E[Wait]', '  E --> A', '  B --> F[Log]'];
  const SOURCES: Record<string, string> = {
    'a bare flowchart': FLOW.join('\n'),
    'a title frontmatter': ['---', 'title: Checks', '---', ...FLOW].join('\n'),
    'a CRLF source with a frontmatter': ['---', 'title: Checks', '---', ...FLOW].join('\r\n'),
    // These two depend on withElkLayout editing the frontmatter in place / moving it above the comments.
    'a frontmatter after a blank line': ['', '---', 'title: Checks', '---', ...FLOW].join('\n'),
    'a frontmatter after a %% comment': ['%% the checks', '---', 'title: Checks', '---', ...FLOW].join('\n'),
    'a frontmatter after a %%{init}%% directive': ['%%{init: {"theme": "neutral"}}%%', '---', 'title: Checks', '---', ...FLOW].join('\n'),
    'a graph': ['graph LR', ...FLOW.slice(1)].join('\n'),
    'a config with a theme': ['---', 'config:', '  theme: neutral', '---', ...FLOW].join('\n'),
    'an empty config': ['---', 'config:', '---', ...FLOW].join('\n'),
    'a config with flowchart settings': ['---', 'config:', '  flowchart:', '    curve: linear', '---', ...FLOW].join('\n'),
    'a %% comment before the diagram': ['%% the checks', ...FLOW].join('\n'),
    'an inline JSON config': ['---', 'config: {"theme": "neutral"}', '---', ...FLOW].join('\n'),
    'a frontmatter after a line with a non-breaking space': ['\u00a0', '---', 'title: Checks', '---', ...FLOW].join('\n'),
    'a frontmatter after a directive over several lines': ['%%{init: {', '  "theme": "neutral"', '}}%%', '---', 'title: Checks', '---', ...FLOW].join('\n'),
  };
  /** Sources whose own config draw.io reads or ignores in ways a text search gets wrong: selectsElkLayout must agree. */
  const OWN_CHOICES: Record<string, string> = {
    'layout: ELK': ['---', 'config:', '  layout: ELK', '---', ...FLOW].join('\n'),
    'layout: elk.layered': ['---', 'config:', '  layout: elk.layered', '---', ...FLOW].join('\n'),
    'layout: elk.mrtree': ['---', 'config:', '  layout: elk.mrtree', '---', ...FLOW].join('\n'),
    'layout: elk after a comment': ['%% c', '---', 'config:', '  layout: elk', '---', ...FLOW].join('\n'),
    'layout: elk outside config': ['---', 'layout: elk', '---', ...FLOW].join('\n'),
    'a defaultRenderer directive after the diagram': [...FLOW, '%%{init: {"flowchart": {"defaultRenderer": "elk"}}}%%'].join('\n'),
    'a defaultRenderer directive in single quotes': ["%%{init: {'flowchart': {'defaultRenderer': 'elk'}}}%%", ...FLOW].join('\n'),
    'dagre with defaultRenderer elk': ['---', 'config:', '  layout: dagre', '  flowchart:', '    defaultRenderer: elk', '---', ...FLOW].join('\n'),
    'flowchart-elk': ['flowchart-elk TD', ...FLOW.slice(1)].join('\n'),
  };

  /** Installs counters on draw.io's ELK run and on its 31.x post-pass. */
  async function spy(): Promise<void> {
    await frame.evaluate(() => {
      const w = window as unknown as {
        geElk?: { layoutSync: number; postPass: number };
        ELK?: { prototype: { layoutSync?: (...a: unknown[]) => unknown } };
        EditorUi: { prototype: { applyMermaidElkPostPass?: (...a: unknown[]) => unknown } };
      };
      if (w.geElk) return;
      const counts = { layoutSync: -1, postPass: -1 };
      w.geElk = counts;
      const elk = w.ELK?.prototype;
      const layoutSync = elk?.layoutSync;
      if (elk && layoutSync) {
        counts.layoutSync = 0;
        elk.layoutSync = function (this: unknown, ...args: unknown[]) {
          counts.layoutSync++;
          return layoutSync.apply(this, args);
        };
      }
      const ui = w.EditorUi.prototype;
      const post = ui.applyMermaidElkPostPass;
      counts.postPass = 0;
      if (post)
        ui.applyMermaidElkPostPass = function (this: unknown, ...args: unknown[]) {
          counts.postPass++;
          return post.apply(this, args);
        };
    });
  }

  /** Converts Mermaid with the shim; the vertices' labels and geometry, and what ran. */
  async function convert(mermaid: string): Promise<{ vertices: string; layoutSync: number; postPass: number }> {
    await frame.evaluate(() => {
      const c = (window as unknown as { geElk: { layoutSync: number; postPass: number } }).geElk;
      if (c.layoutSync >= 0) c.layoutSync = 0;
      c.postPass = 0;
    });
    const r = await ask<string>({ type: 'convert', mermaid });
    expect(r.error, `convert ${JSON.stringify(mermaid)}`).toBeUndefined();
    const cells = await cellsOf(r.result!);
    const vertices = Object.values(cells)
      .filter((c) => c.geometry && !c.geometry.relative && c.value)
      .map((c) => `${c.value!.replace(/<[^>]+>/g, '')}@${c.geometry!.x},${c.geometry!.y},${c.geometry!.width},${c.geometry!.height}`)
      .sort()
      .join(' ');
    const counts = await frame.evaluate(() => (window as unknown as { geElk: { layoutSync: number; postPass: number } }).geElk);
    return { vertices, ...counts };
  }

  test.beforeAll(async () => {
    test.setTimeout(60_000);
    await spy();
  });

  for (const [name, src] of Object.entries(SOURCES)) {
    test(`ELK lays out ${name}`, async () => {
      const plain = await convert(src);
      const elk = await convert(withElkLayout(src));
      expect(plain.layoutSync, 'no ELK without the selector (dagre)').toBeLessThanOrEqual(0);
      expect(elk.vertices, 'the ELK layout places the shapes differently from dagre').not.toBe(plain.vertices);
      // Secondary: the path draw.io took. If a draw.io update changes it, check withElkLayout's TSDoc and D-43.
      expect(elk.layoutSync, 'ELK.prototype.layoutSync ran in the Mermaid converter (-1: draw.io has no ELK.layoutSync)').toBeGreaterThanOrEqual(1);
      expect(elk.postPass, 'EditorUi.applyMermaidElkPostPass (draw.io 31) did not run').toBe(0);
      expect(selectsElkLayout(withElkLayout(src))).toBe(true);
    });
  }

  test('selectsElkLayout says whether draw.io lays a source out with ELK', async () => {
    for (const [name, src] of Object.entries(OWN_CHOICES))
      for (const source of [src, withElkLayout(src)]) {
        const r = await convert(source);
        expect(r.layoutSync >= 1, `${name}${source === src ? '' : ' (withElkLayout)'}`).toBe(selectsElkLayout(source));
      }
  });

  test('a sequence diagram is not laid out with ELK', async () => {
    const src = ['sequenceDiagram', '  Alice->>Bob: Hello', '  Bob-->>Alice: Hi'].join('\n');
    const plain = await convert(src);
    const elk = await convert(withElkLayout(src));
    expect(elk.vertices).toBe(plain.vertices);
    expect(elk.layoutSync).toBeLessThanOrEqual(0);
  });
});

test('the references say which draw.io draws the diagrams', async () => {
  const r = await ask<string>({ type: 'reference', topic: 'xml' });
  expect(r.error).toBeUndefined();
  expect(r.result!.split('\n')[0]).toContain(`draw.io ${DRAWIO_VERSION}.`);
});
