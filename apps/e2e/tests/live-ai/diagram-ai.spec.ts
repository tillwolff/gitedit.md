import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type FrameLocator, type Locator } from '@playwright/test';
import { diagramFormatOf, diagramModelPages, extractDiagramXml, pngSize } from '@gitedit/drawio';
import { NOT_BUILT, built, clickCanvas, go, launch, openFolder, pageRoute, type Launched } from '../electron/support';
import { liveProviders, newChat, openChat, sendChat, setUpProvider, type LiveProvider, type ToolCall } from './ai-ui';

/**
 * The diagram AI flows against a real model (T14; FR-AI-26, FR-AI-41 to FR-AI-43, D-34, D-43), in the built app with the
 * real bundled draw.io. The diagram tools lean on draw.io internals (the shim's `prepare`, `patch`, `convert` and
 * `shapes`: `Graph.normalizeModel`, `diffCells` / `patchPage`, `parseMermaidDiagram`, `importCsv`, the `Sidebar`
 * palettes, ELK and libavoid), which a draw.io update can change; the contract tests (`web/drawio-contract.spec.ts`,
 * `web/drawio-ai-shim.spec.ts`) check them with fixed input, these with what a model writes:
 * - XML with draw.io's icons: `search_shapes` finds AWS icons, `create_diagram` (xml, routing libavoid) writes them;
 * - Mermaid: `create_diagram` converts a flowchart with draw.io's converter (ELK) into a `.drawio.png`;
 * - CSV: `create_diagram` imports draw.io CSV into a `.drawio`;
 * - the open diagram: `get_open_diagram` and `edit_diagram` change the diagram in the editor as one undo step, which the
 *   editor writes; the user's shapes stay;
 * - a closed diagram: `edit_diagram` renames one shape of a file and leaves the rest of it.
 * Every diagram tool call must succeed (a model that recovers from a failed conversion with hand-written XML would hide
 * the breakage). Run after every draw.io pin update; meant for the live AI checks before releases too (G11). After
 * `pnpm --filter @gitedit/desktop build`:
 *   GITEDIT_LIVE_ANTHROPIC_API_KEY=… pnpm --filter @gitedit/e2e exec playwright test --project=live-ai
 * Each provider configured in the `GITEDIT_LIVE_*` environment (`liveProviders` in `ai-ui.ts`) runs the flows once.
 * Skipped when none is. Owner: @gitedit/drawio with the app's AI.
 */

const PAGE = 'docs/architecture/README.md';
const DIAGRAM = 'docs/architecture/diagrams/overview.drawio.svg';
const DIR = 'docs/architecture/diagrams';
/** The diagram tools (D-34): every call of one must succeed. */
const DIAGRAM_TOOLS = new Set(['get_open_diagram', 'get_drawio_reference', 'search_shapes', 'edit_diagram', 'create_diagram']);
const PROVIDERS = liveProviders();

// A model answer with a few tool calls takes up to a few minutes.
test.setTimeout(6 * 60_000);

let l: Launched;
const file = (path: string) => join(l.repo, path);

/** The page models of a diagram file on disk (`.drawio`, `.drawio.svg`, `.drawio.png`). */
async function pagesOf(path: string): Promise<{ readonly cells: readonly Cell[] }[]> {
  const xml = await extractDiagramXml(new Uint8Array(readFileSync(file(path))), diagramFormatOf(path)!);
  expect(xml, `${path} holds a diagram`).not.toBeNull();
  return (await diagramModelPages(xml!)).map((p) => ({ cells: cellsOf(p.xml) }));
}

interface Cell {
  readonly id: string;
  readonly value: string;
  readonly style: string;
  readonly vertex: boolean;
  readonly edge: boolean;
  readonly source: string | null;
  readonly target: string | null;
}

/** The cells of a page model, with the label of a `UserObject` / `object` wrapper (Mermaid's shapes carry data). */
function cellsOf(model: string): Cell[] {
  const out: Cell[] = [];
  const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
  const unescape = (s: string) =>
    s
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#10;/g, '\n')
      .replace(/&amp;/g, '&');
  // `<UserObject label="…" id="…"><mxCell …>` or a plain `<mxCell …>`.
  for (const m of model.matchAll(/(<(?:UserObject|object)\b[^>]*>\s*)?<mxCell\b[^>]*>/g)) {
    const wrapper = m[1] ?? null;
    const cell = m[0].slice(wrapper?.length ?? 0);
    out.push({
      id: attr(wrapper ?? cell, 'id') ?? '',
      // A CSV import's shapes carry their data as attributes and show it through placeholders (`label="%name%"`).
      value: unescape(
        (wrapper ? (attr(wrapper, 'label') ?? '').replace(/%(\w+)%/g, (all, key: string) => attr(wrapper, key) ?? all) : attr(cell, 'value')) ?? '',
      ),
      style: unescape(attr(cell, 'style') ?? ''),
      vertex: attr(cell, 'vertex') === '1',
      edge: attr(cell, 'edge') === '1',
      source: attr(cell, 'source'),
      target: attr(cell, 'target'),
    });
  }
  return out;
}

/** The text of a label without its HTML (draw.io labels with `html=1`). */
const text = (value: string) =>
  value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const vertexLabelled = (cells: readonly Cell[], label: RegExp) => cells.find((c) => c.vertex && label.test(text(c.value)));
/** Whether an edge joins the two cells, either way. */
const joined = (cells: readonly Cell[], a: Cell, b: Cell) =>
  cells.some((e) => e.edge && ((e.source === a.id && e.target === b.id) || (e.source === b.id && e.target === a.id)));

/**
 * Sends `message` in the open chat and waits for the answer. Fails on a notice (a provider error) and on any diagram
 * tool call that failed; returns the tool calls of the answer. `panel`: where the message box is (default the page's).
 */
async function ask(message: string, panel?: Locator): Promise<readonly ToolCall[]> {
  const { calls, answer, notices } = await sendChat(l.win, message, panel);
  expect(notices, 'notices in the answer').toEqual([]);
  expect(
    calls.filter((c) => DIAGRAM_TOOLS.has(c.name) && c.status !== 'done').map((c) => `${c.name}: ${c.summary}`),
    `diagram tool calls that failed (the answer: ${answer.slice(0, 600)})`,
  ).toEqual([]);
  return calls;
}

const called = (calls: readonly ToolCall[]) => calls.map((c) => c.name);

/** Launches the app on the fixture repository with the provider set up and the chat open beside the page. */
async function setUp(p: LiveProvider): Promise<void> {
  l = await launch('clean');
  await openFolder(l);
  const model = await setUpProvider(l.win, p);
  console.log(`[live-ai] ${p.label}: ${model.name} (${model.ref.id})`);
  await go(l.win, pageRoute(PAGE, 'edit'));
  await openChat(l.win);
}

if (PROVIDERS.length === 0) {
  // One skipped test says why, instead of "No tests found" (which fails the run).
  test('the diagram AI flows against a real model', () => {
    test.skip(true, 'Set GITEDIT_LIVE_ANTHROPIC_API_KEY (or the OpenAI-compatible variables) to run them.');
  });
}

for (const provider of PROVIDERS) {
  test.describe(provider.label, () => {
    test.describe.configure({ mode: 'serial' });

    test.beforeAll(async () => {
      test.skip(!built(), NOT_BUILT);
      test.setTimeout(3 * 60_000);
      await setUp(provider);
    });

    test.afterAll(async () => {
      await l?.close();
    });

    test('XML with draw.io’s icons: search_shapes finds them, create_diagram writes them, connected', async () => {
      await newChat(l.win);
      const path = `${DIR}/live-aws.drawio.svg`;
      const calls = await ask(
        [
          `Create a new diagram at exactly ${path} with create_diagram, as draw.io XML (the xml argument), with routing "libavoid".`,
          'It shows an AWS Lambda function labelled "Resize" with an arrow to an Amazon S3 bucket labelled "Images".',
          'Find the two AWS icons with search_shapes first and use the styles it returns. Do not insert the diagram into a page.',
          'If a tool fails, stop and tell me the error instead of trying another way.',
        ].join(' '),
      );
      expect(called(calls)).toEqual(expect.arrayContaining(['search_shapes', 'create_diagram']));
      expect(existsSync(file(path)), `${path} was written`).toBe(true);
      const [p] = await pagesOf(path);
      const lambda = vertexLabelled(p!.cells, /resize/i);
      const s3 = vertexLabelled(p!.cells, /images/i);
      expect(lambda, 'the Lambda shape').toBeTruthy();
      expect(s3, 'the S3 shape').toBeTruthy();
      // Icons from draw.io's AWS library (its style keys), not plain boxes.
      expect(`${lambda!.style} ${s3!.style}`).toMatch(/mxgraph\.aws4/);
      expect(joined(p!.cells, lambda!, s3!), 'an arrow joins them').toBe(true);
    });

    test('Mermaid: create_diagram converts a flowchart with draw.io’s converter into a .drawio.png', async () => {
      await newChat(l.win);
      const path = `${DIR}/live-mermaid.drawio.png`;
      const calls = await ask(
        [
          `Create a new diagram at exactly ${path} with create_diagram from this Mermaid source, passed unchanged as the mermaid argument:`,
          '\n\nflowchart LR\n  A[Write] --> B[Review]\n  B --> C[Publish]\n\n',
          'Do not insert it into a page. If a tool fails, stop and tell me the error instead of trying another way.',
        ].join(''),
      );
      expect(called(calls)).toContain('create_diagram');
      const png = new Uint8Array(readFileSync(file(path)));
      // A real image of the diagram, not draw.io's 1×1 blank.
      expect(pngSize(png).width).toBeGreaterThan(100);
      const [p] = await pagesOf(path);
      const [write, review, publish] = [/^write$/i, /^review$/i, /^publish$/i].map((re) => vertexLabelled(p!.cells, re));
      expect([write, review, publish].every(Boolean), `the three steps in ${p!.cells.map((c) => text(c.value)).join(' | ')}`).toBe(true);
      expect(joined(p!.cells, write!, review!)).toBe(true);
      expect(joined(p!.cells, review!, publish!)).toBe(true);
    });

    test('CSV: create_diagram imports draw.io CSV into a .drawio', async () => {
      await newChat(l.win);
      const path = `${DIR}/live-csv.drawio`;
      const csv = [
        '# label: %name%',
        '# style: rounded=1;whiteSpace=wrap;html=1;',
        '# connect: {"from": "manager", "to": "name", "invert": true, "style": "endArrow=blockThin;endFill=1;"}',
        '# layout: horizontaltree',
        'name,manager',
        'Ada,',
        'Grace,Ada',
        'Linus,Ada',
      ].join('\n');
      const calls = await ask(
        `Create a new diagram at exactly ${path} with create_diagram from this draw.io CSV import text, passed unchanged as the csv argument:\n\n${csv}\n\nDo not insert it into a page. If a tool fails, stop and tell me the error instead of trying another way.`,
      );
      expect(called(calls)).toContain('create_diagram');
      const [p] = await pagesOf(path);
      const [ada, grace, linus] = [/^ada$/i, /^grace$/i, /^linus$/i].map((re) => vertexLabelled(p!.cells, re));
      expect([ada, grace, linus].every(Boolean), `the three people in ${p!.cells.map((c) => text(c.value)).join(' | ')}`).toBe(true);
      expect(joined(p!.cells, ada!, grace!)).toBe(true);
      expect(joined(p!.cells, ada!, linus!)).toBe(true);
    });

    test('a closed diagram: edit_diagram renames one shape and leaves the others', async () => {
      await newChat(l.win);
      const path = `${DIR}/live-csv.drawio`;
      const before = (await pagesOf(path))[0]!.cells;
      const calls = await ask(
        `In ${path}, rename the shape "Linus" to "Linus T." with edit_diagram. Change nothing else. If a tool fails, stop and tell me the error.`,
      );
      expect(called(calls)).toContain('edit_diagram');
      const after = (await pagesOf(path))[0]!.cells;
      expect(vertexLabelled(after, /^linus t\.$/i), 'the renamed shape').toBeTruthy();
      // Every other cell is still there with its label.
      for (const c of before.filter((x) => !/^linus$/i.test(text(x.value)))) {
        expect(
          after.some((a) => a.id === c.id && text(a.value) === text(c.value)),
          `cell ${c.id} (${text(c.value)}) kept`,
        ).toBe(true);
      }
    });

    test('the open diagram: edit_diagram changes it in the editor as one undo step, and the editor writes it', async () => {
      // Opening the editor, a model answer (up to 5 minutes) and two writes.
      test.setTimeout(9 * 60_000);
      const { win } = l;
      const before = (await pagesOf(DIAGRAM))[0]!.cells;
      const gateway = vertexLabelled(before, /api gateway/i);
      expect(gateway, 'the fixture’s API gateway shape').toBeTruthy();
      // Open the diagram in the editor from the page (Edit mode), then the chat beside it.
      await go(win, pageRoute(PAGE, 'edit'));
      const img = win.locator('.ProseMirror .ge-ed-img--diagram img').first();
      await expect(img).toBeVisible({ timeout: 20_000 });
      await img.click();
      const editor = win.getByTestId('diagram-editor');
      await expect(editor.locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 45_000 });
      const canvas: FrameLocator = editor.frameLocator('.ge-diagram__frame iframe');
      await expect(canvas.locator('.geDiagramContainer')).toBeVisible({ timeout: 20_000 });
      // The chat stays open from the page; the editor shows it beside the diagram (its Agent button toggles it).
      const agent = editor.getByTestId('diagram-agent-button');
      if ((await agent.getAttribute('aria-pressed')) !== 'true') await agent.click();
      await expect(editor.getByTestId('chat-input')).toBeVisible();
      await newChat(l.win);
      const calls = await ask(
        [
          'In the diagram open in the editor, add a new box labelled "Cache" to the right of the "API gateway" shape and an arrow from "API gateway" to it.',
          'Read it with get_open_diagram, then change it with edit_diagram using operations (add the box and the arrow). Keep every other shape as it is.',
          'If a tool fails, stop and tell me the error.',
        ].join(' '),
        editor,
      );
      expect(called(calls)).toEqual(expect.arrayContaining(['get_open_diagram', 'edit_diagram']));
      // The editor writes the change like the user's own (D-36).
      await expect
        .poll(async () => vertexLabelled((await pagesOf(DIAGRAM))[0]!.cells, /^cache$/i) !== undefined, {
          message: 'the editor wrote the change',
          timeout: 30_000,
        })
        .toBe(true);
      const after = (await pagesOf(DIAGRAM))[0]!.cells;
      const cache = vertexLabelled(after, /^cache$/i)!;
      expect(joined(after, vertexLabelled(after, /api gateway/i)!, cache), 'an arrow from the API gateway to Cache').toBe(true);
      for (const c of before) {
        expect(
          after.some((a) => a.id === c.id && text(a.value) === text(c.value)),
          `the user’s cell ${c.id} (${text(c.value)}) kept`,
        ).toBe(true);
      }
      // One undo step takes the whole AI change back, and that is written too.
      await clickCanvas(win, canvas);
      await win.keyboard.press('Control+Z');
      await expect
        .poll(async () => vertexLabelled((await pagesOf(DIAGRAM))[0]!.cells, /^cache$/i) === undefined, {
          message: 'Undo took the change back',
          timeout: 30_000,
        })
        .toBe(true);
      expect((await pagesOf(DIAGRAM))[0]!.cells.filter((c) => c.vertex || c.edge)).toHaveLength(before.filter((c) => c.vertex || c.edge).length);
    });
  });
}
