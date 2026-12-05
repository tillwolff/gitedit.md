import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTool } from '@gitedit/ai';
import { GitEditError, isGitEditError, ValueStore, type RelPath } from '@gitedit/platform';
import { diagramModelPages, diffModelCells, modelCells, withElkLayout } from '@gitedit/drawio';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import { createMockAiEnvironment, mermaidToModel } from '../src/services/mock/ai';
import { SAMPLE_XML } from '../src/services/mock/diagrams';
import { createToolHost } from '../src/services/ai/toolHost';
import type { AiEnvironment } from '../src/services/ai/env';
import type { AiDiagramEditorHandle, AiDiagramPage } from '../src/services/types';

/**
 * The tool host's diagram preparation (FR-AI-26, FR-AI-41, FR-AI-43, D-43): what `edit_diagram` and `create_diagram`
 * do with what the agent sent before it reaches the open editor or a file. draw.io's own passes (`prepare`, `layout`,
 * `convert`) are spies; `prepare` marks the cells it was given, so the tests see which cells got the label passes and
 * that its output is what is written. What draw.io itself does with them is checked against the bundled draw.io in
 * `apps/e2e/tests/web/drawio-ai-shim.spec.ts`.
 */
const OVERVIEW = 'docs/architecture/diagrams/overview.drawio.svg' as RelPath;
const NEW = 'docs/architecture/diagrams/new.drawio' as RelPath;
const CHAT = { kind: 'chat' } as const;
const FLOWCHART = 'flowchart LR\n  A[Web app] --> B[API]';
const SMALL =
  '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="A" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell></root></mxGraphModel>';

let services: MockAppServices | null = null;
afterEach(() => {
  services?.dispose();
  services = null;
});

/** draw.io's prepare as the tests see it: `prepared=1;` in front of the style of each cell it was asked to prepare. */
function markPrepared(xml: string, cells: readonly string[] | null): string {
  return xml.replace(/<mxCell\b[^>]*>/g, (tag) => {
    const id = /\bid="([^"]*)"/.exec(tag)?.[1] ?? '';
    if (cells !== null && !cells.includes(id)) return tag;
    return /\bstyle="/.test(tag) ? tag.replace(/\bstyle="/, 'style="prepared=1;') : tag;
  });
}

const styleOf = (xml: string, id: string): string => new RegExp(`<mxCell id="${id}"[^>]*?style="([^"]*)"`).exec(xml)?.[1] ?? '';

async function overviewPage(): Promise<AiDiagramPage> {
  return (await diagramModelPages(SAMPLE_XML))[0]!;
}

function setup(o: { live?: AiDiagramEditorHandle | null } = {}) {
  const s = (services = createMockServices({ startWithRepository: true, latencyMs: 0 }));
  const base = createMockAiEnvironment({
    latencyMs: 0,
    now: () => new Date(),
    pages: () => new Map(),
    files: () => [],
    readFile: () => null,
    headText: () => null,
    checkText: () => [],
    replaceFile: () => {},
  }).env;
  const drawio = {
    ...base.drawio,
    convert: vi.fn(base.drawio.convert),
    prepare: vi.fn(async (xml: string, cells: readonly string[] | null) => markPrepared(xml, cells)),
    layout: vi.fn(async (xml: string, _specs: readonly string[]) => xml),
    render: vi.fn(base.drawio.render),
  };
  const onError = vi.fn();
  const env: AiEnvironment = { ...base, drawio, onError };
  let live = o.live ?? null;
  const host = createToolHost({
    services: () => s,
    env,
    appState: () => Promise.reject(new Error('not used')),
    diagram: () => live,
    noteImages: () => {},
  });
  return { s, drawio, host, onError, setLive: (h: AiDiagramEditorHandle | null) => void (live = h) };
}

/**
 * The open diagram editor (FR-AI-41) as the tool host sees it, showing `shown` (default the first page); `userEdit`
 * plays the user changing the page meanwhile, `show` the user switching pages.
 */
function fakeEditor(path: RelPath, page: AiDiagramPage, o: { readonly more?: readonly AiDiagramPage[]; readonly shown?: string } = {}) {
  let pages: readonly AiDiagramPage[] = [page, ...(o.more ?? [])];
  let shown = o.shown ?? page.id;
  const handle = {
    path,
    view: new ValueStore({ pageName: page.name as string | null, selected: 0 }),
    read: vi.fn(async () => ({ pages, currentPage: shown, selection: [] })),
    patch: vi.fn(async (r: { readonly pageId: string; readonly base: string; readonly xml: string; readonly by?: string }) => {
      const d = diffModelCells(r.base, r.xml);
      pages = pages.map((p) => (p.id === r.pageId ? { ...p, xml: r.xml } : p));
      return { changed: d.changed, removed: d.removed };
    }),
    convert: vi.fn(async (src: { readonly mermaid: string } | { readonly csv: string }) => ('mermaid' in src ? mermaidToModel(src.mermaid) : SMALL)),
    prepare: vi.fn(async (xml: string, cells: readonly string[] | null) => markPrepared(xml, cells)),
  } satisfies AiDiagramEditorHandle;
  const userEdit = (from: string, to: string) => void (pages = pages.map((p) => ({ ...p, xml: p.xml.replace(from, to) })));
  return { handle, userEdit, show: (id: string) => void (shown = id) };
}

async function savedPage(s: MockAppServices, path: RelPath): Promise<string> {
  return (await diagramModelPages((await s.diagrams.open(path)).xml))[0]!.xml;
}

/** A tool call as the agent makes it (`runTool` over the tool host), and its text. */
async function callTool(host: ReturnType<typeof setup>['host'], name: string, input: Record<string, unknown>): Promise<string> {
  const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
  const r = await runTool(name, input, { host, scope, access: 'edit', caller: CHAT });
  const text = r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  if (r.isError) throw new Error(text);
  return text;
}

/** A two-page diagram file: the overview's page, then a page Details (id dt). */
async function twoPageFile(host: ReturnType<typeof setup>['host'], path: RelPath): Promise<void> {
  const overview = await overviewPage();
  const file = `<mxfile><diagram id="${overview.id}" name="${overview.name}">${overview.xml}</diagram><diagram id="dt" name="Details">${SMALL}</diagram></mxfile>`;
  await host.createDiagram({ path }, { xml: file }, { caller: CHAT });
}

describe('edit_diagram on a file (FR-AI-26, D-43)', () => {
  it('prepares only the cells the change adds or changes, and writes what draw.io prepared', async () => {
    const { s, drawio, host } = setup();
    const page = await overviewPage();
    const out = await host.editDiagram(
      OVERVIEW,
      { page: null, xml: page.xml.replace('value="API"', 'value="API gateway"') },
      { expectVersion: null, caller: CHAT },
    );
    expect(drawio.prepare).toHaveBeenCalledTimes(1);
    expect(drawio.prepare.mock.calls[0]![1]).toEqual(['api']);
    expect(drawio.layout).not.toHaveBeenCalled();
    expect(out).toMatchObject({ applied: 'file', changed: 1, removed: 0, repaired: [], notes: [] });
    const saved = await savedPage(s, OVERVIEW);
    expect(modelCells(saved).find((c) => c.id === 'api')?.label).toBe('API gateway');
    expect(styleOf(saved, 'api')).toMatch(/^prepared=1;/);
    expect(styleOf(saved, 'web')).not.toContain('prepared=1');
  });

  it('does not run prepare when nothing changed', async () => {
    const { drawio, host } = setup();
    const page = await overviewPage();
    const out = await host.editDiagram(OVERVIEW, { page: null, xml: page.xml }, { expectVersion: null, caller: CHAT });
    expect(drawio.prepare).not.toHaveBeenCalled();
    expect(out).toMatchObject({ changed: 0, removed: 0 });
  });

  it('prepares the cells that operations add', async () => {
    const { drawio, host } = setup();
    await host.editDiagram(
      OVERVIEW,
      {
        page: null,
        operations: [
          {
            op: 'add',
            id: 'cache',
            cell: '<mxCell value="Cache" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="200" y="120" width="120" height="60" as="geometry"/></mxCell>',
          },
          {
            op: 'add',
            id: 'e3',
            cell: '<mxCell style="html=1;" edge="1" parent="1" source="api" target="cache"><mxGeometry relative="1" as="geometry"/></mxCell>',
          },
        ],
      },
      { expectVersion: null, caller: CHAT },
    );
    expect(drawio.prepare.mock.calls[0]![1]).toEqual(['cache', 'e3']);
  });

  it('uses layout arguments written after the XML; the ones passed win; prepare runs before the layout', async () => {
    const { drawio, host } = setup();
    const page = await overviewPage();
    const leaked = `${page.xml.replace('value="API"', 'value="API 2"')}\n</content>\n<parameter name="postLayout">elk\n<parameter name="direction">horizontal`;
    const out = await host.editDiagram(OVERVIEW, { page: null, xml: leaked, layout: { direction: 'vertical' } }, { expectVersion: null, caller: CHAT });
    expect(drawio.layout).toHaveBeenCalledTimes(1);
    expect(drawio.layout.mock.calls[0]![1]).toEqual(['verticalFlow']);
    expect(out.repaired).toEqual(['text around the diagram removed', 'used postLayout: elk, written after the diagram']);
    expect(drawio.prepare.mock.invocationCallOrder[0]!).toBeLessThan(drawio.layout.mock.invocationCallOrder[0]!);
  });

  it('checks what the layout returned once more and writes nothing when it can not be used', async () => {
    const { s, drawio, host } = setup();
    const page = await overviewPage();
    const before = (await s.diagrams.open(OVERVIEW)).oid;
    drawio.layout.mockResolvedValueOnce('<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>');
    const err = await host
      .editDiagram(
        OVERVIEW,
        { page: null, xml: page.xml.replace('value="API"', 'value="X"'), layout: { routing: 'libavoid' } },
        { expectVersion: null, caller: CHAT },
      )
      .catch((e: unknown) => e);
    expect(isGitEditError(err) && err.code).toBe('PARSE_ERROR');
    expect(String((err as Error).message)).toContain('needs a layer');
    expect(drawio.layout.mock.calls[0]![1]).toEqual(['libavoid']);
    expect(drawio.render).not.toHaveBeenCalled();
    expect((await s.diagrams.open(OVERVIEW)).oid).toBe(before);
  });

  it('a layout direction passed alone wins over one written after the XML', async () => {
    const { drawio, host } = setup();
    const page = await overviewPage();
    const leaked = `${page.xml.replace('value="API"', 'value="API 2"')}\n</content>\n<parameter name="postLayout">elk\n<parameter name="direction">vertical`;
    await callTool(host, 'edit_diagram', { path: OVERVIEW, xml: leaked, direction: 'horizontal' });
    expect(drawio.layout.mock.calls.map((c) => c[1])).toEqual([['horizontalFlow']]);
  });

  it('returns the version of the file as written, so the next edit can use it', async () => {
    const { s, drawio, host } = setup();
    await host.createDiagram({ path: NEW }, { xml: SMALL }, { caller: CHAT });
    const page = (await diagramModelPages((await s.diagrams.open(NEW)).xml))[0]!;
    // draw.io writes a page with its view settings, which saving a .drawio file drops.
    const render = drawio.render.getMockImplementation()!;
    drawio.render.mockImplementation(async (...args) => {
      const r = await render(...args);
      return { ...r, xml: r.xml.replace(/<mxGraphModel(?![^>]*\bdx=)/g, '<mxGraphModel dx="1000" dy="600"') };
    });
    const first = await callTool(host, 'edit_diagram', { path: NEW, xml: page.xml.replace('value="A"', 'value="A6"') });
    const version = /New version: (\S+)$/.exec(first)![1]!;
    await callTool(host, 'edit_diagram', { path: NEW, version, xml: page.xml.replace('value="A"', 'value="A7"') });
    expect(modelCells(await savedPage(s, NEW)).map((c) => c.label)).toContain('A7');
  });

  it('changes the named page of a closed file with several pages, from a whole mxfile sent back', async () => {
    const { s, host } = setup();
    await twoPageFile(host, NEW);
    const [overview, details] = await diagramModelPages((await s.diagrams.open(NEW)).xml);
    const sent = `<mxfile><diagram id="${overview!.id}" name="Overview">${overview!.xml.replace('value="API"', 'value="Not this"')}</diagram><diagram id="dt" name="Details">${details!.xml.replace('value="A"', 'value="A2"')}</diagram></mxfile>`;
    const out = await host.editDiagram(NEW, { page: 'Details', xml: sent }, { expectVersion: null, caller: CHAT });
    expect(out.notes).toEqual(['The mxfile held 2 pages; only page "Details" was changed (edit_diagram changes one page per call).']);
    const after = await diagramModelPages((await s.diagrams.open(NEW)).xml);
    expect(modelCells(after[1]!.xml).map((c) => c.label)).toContain('A2');
    expect(after[0]!.xml).toBe(overview!.xml);
    const two = `<mxfile><diagram id="x1" name="A">${SMALL}</diagram><diagram id="x2" name="B">${SMALL}</diagram></mxfile>`;
    const err = await host.editDiagram(NEW, { page: 'Details', xml: two }, { expectVersion: null, caller: CHAT }).catch((e: unknown) => e);
    expect(isGitEditError(err) && err.code).toBe('INVALID_ARGUMENT');
  });
});

describe('edit_diagram in the open diagram editor (FR-AI-41, D-43)', () => {
  it('prepares the cells changed against the page the agent read in the open editor, and patches what it prepared', async () => {
    const page = await overviewPage();
    const editor = fakeEditor(OVERVIEW, page);
    const { drawio, host } = setup({ live: editor.handle });
    const read = (await host.openDiagram())!;
    // The user renames the web app meanwhile: it is not part of the agent's change, so it is not prepared.
    editor.userEdit('value="Web app"', 'value="Website"');
    const out = await host.editDiagram(
      OVERVIEW,
      { page: null, xml: page.xml.replace('value="API"', 'value="API gateway"') },
      { expectVersion: read.version, caller: { kind: 'mcp', client: 'Cursor' } },
    );
    // The open editor prepares it: the hidden instance is not started for an edit without a layout pass.
    expect(editor.handle.prepare.mock.calls[0]![1]).toEqual(['api']);
    expect(drawio.prepare).not.toHaveBeenCalled();
    expect(drawio.layout).not.toHaveBeenCalled();
    const patch = editor.handle.patch.mock.calls[0]![0];
    expect(patch).toMatchObject({ pageId: page.id, base: page.xml, by: 'Cursor' });
    expect(styleOf(patch.xml, 'api')).toMatch(/^prepared=1;/);
    expect(out).toMatchObject({ applied: 'live', changed: 1, removed: 0 });
  });

  it('prepares a live edit with an ELK layout like a closed file, so its edges are in their containers before ELK runs', async () => {
    const page = await overviewPage();
    const editor = fakeEditor(OVERVIEW, page);
    const { drawio, host } = setup({ live: editor.handle });
    const read = (await host.openDiagram())!;
    await host.editDiagram(
      OVERVIEW,
      { page: null, xml: page.xml.replace('value="API"', 'value="API 11"'), layout: { postLayout: 'elk' } },
      { expectVersion: read.version, caller: CHAT },
    );
    expect(drawio.prepare.mock.calls[0]![1]).toEqual(['api']);
    expect(editor.handle.prepare).not.toHaveBeenCalled();
    expect(drawio.prepare.mock.invocationCallOrder[0]!).toBeLessThan(drawio.layout.mock.invocationCallOrder[0]!);
    expect(editor.handle.patch).toHaveBeenCalledTimes(1);
  });

  it('converts Mermaid with the open editor, not the hidden instance', async () => {
    const page = await overviewPage();
    const editor = fakeEditor(OVERVIEW, page);
    const { drawio, host } = setup({ live: editor.handle });
    const read = (await host.openDiagram())!;
    await host.editDiagram(OVERVIEW, { page: null, mermaid: FLOWCHART }, { expectVersion: read.version, caller: CHAT });
    expect(editor.handle.convert).toHaveBeenCalledWith({ mermaid: FLOWCHART });
    expect(drawio.convert).not.toHaveBeenCalled();
    expect(drawio.prepare).not.toHaveBeenCalled();
    expect(editor.handle.prepare).not.toHaveBeenCalled();
  });

  it('changes the page on screen with the same page of a whole mxfile sent back, never its first page', async () => {
    const overview = await overviewPage();
    const details: AiDiagramPage = { id: 'dt', name: 'Details', xml: SMALL };
    const editor = fakeEditor(OVERVIEW, overview, { more: [details], shown: 'dt' });
    const { host } = setup({ live: editor.handle });
    const read = (await host.openDiagram())!;
    const file = `<mxfile><diagram id="${overview.id}" name="${overview.name}">${overview.xml}</diagram><diagram id="dt" name="Details">${SMALL.replace('value="A"', 'value="A2"')}</diagram></mxfile>`;
    const out = await host.editDiagram(OVERVIEW, { page: null, xml: file }, { expectVersion: read.version, caller: CHAT });
    const patch = editor.handle.patch.mock.calls[0]![0];
    expect(patch.pageId).toBe('dt');
    expect(modelCells(patch.xml).map((c) => c.label)).toContain('A2');
    expect(modelCells(patch.xml).map((c) => c.id)).not.toContain('api');
    expect(out.notes).toEqual(['The mxfile held 2 pages; only page "Details" was changed (edit_diagram changes one page per call).']);
  });

  it('changes the page shown when the agent read the diagram, even when the user switched pages since', async () => {
    const overview = await overviewPage();
    const details: AiDiagramPage = { id: 'dt', name: 'Details', xml: SMALL };
    const editor = fakeEditor(OVERVIEW, overview, { more: [details] });
    const { host } = setup({ live: editor.handle });
    const read = (await host.openDiagram())!;
    editor.show('dt');
    await host.editDiagram(OVERVIEW, { page: null, xml: overview.xml.replace('value="API"', 'value="API 8"') }, { expectVersion: read.version, caller: CHAT });
    expect(editor.handle.patch.mock.calls[0]![0]).toMatchObject({ pageId: overview.id, base: overview.xml });
  });

  it('keeps the page of each read apart: another caller’s read with another page shown changes nothing', async () => {
    const overview = await overviewPage();
    const details: AiDiagramPage = { id: 'dt', name: 'Details', xml: SMALL };
    const editor = fakeEditor(OVERVIEW, overview, { more: [details] });
    const { host } = setup({ live: editor.handle });
    const chat = (await host.openDiagram())!;
    editor.show('dt');
    // An MCP client reads the same pages while Details is shown.
    const client = (await host.openDiagram())!;
    expect(client.version).not.toBe(chat.version);
    await host.editDiagram(OVERVIEW, { page: null, xml: overview.xml.replace('value="API"', 'value="API 10"') }, { expectVersion: chat.version, caller: CHAT });
    expect(editor.handle.patch.mock.calls[0]![0]).toMatchObject({ pageId: overview.id, base: overview.xml });
  });

  it('uses a one-page mxfile whatever its page id, and refuses a page of several that matches none', async () => {
    const overview = await overviewPage();
    const editor = fakeEditor(OVERVIEW, overview);
    const { host } = setup({ live: editor.handle });
    const read = (await host.openDiagram())!;
    const one = `<mxfile><diagram id="page-1" name="Page-1">${overview.xml.replace('value="API"', 'value="API 3"')}</diagram></mxfile>`;
    await host.editDiagram(OVERVIEW, { page: null, xml: one }, { expectVersion: read.version, caller: CHAT });
    expect(editor.handle.patch.mock.calls[0]![0].pageId).toBe(overview.id);
    const again = (await host.openDiagram())!;
    const two = `<mxfile><diagram id="x1" name="A">${SMALL}</diagram><diagram id="x2" name="B">${SMALL}</diagram></mxfile>`;
    const err = await host.editDiagram(OVERVIEW, { page: null, xml: two }, { expectVersion: again.version, caller: CHAT }).catch((e: unknown) => e);
    expect(isGitEditError(err) && err.code).toBe('INVALID_ARGUMENT');
    expect(String((err as Error).message)).toContain('"A" (id x1), "B" (id x2)');
    expect(editor.handle.patch).toHaveBeenCalledTimes(1);
  });
});

describe("draw.io's preparation is best effort (D-43)", () => {
  it('writes the page as the agent wrote it when the preparation fails, and reports the failure', async () => {
    const { s, drawio, host, onError } = setup();
    const page = await overviewPage();
    drawio.prepare.mockRejectedValueOnce(new GitEditError('TIMEOUT', 'The diagram editor did not answer in time.'));
    const out = await host.editDiagram(OVERVIEW, { page: null, xml: page.xml.replace('value="API"', 'value="API 4"') }, { expectVersion: null, caller: CHAT });
    expect(out).toMatchObject({ applied: 'file', changed: 1 });
    expect(onError).toHaveBeenCalledTimes(1);
    const saved = await savedPage(s, OVERVIEW);
    expect(modelCells(saved).find((c) => c.id === 'api')?.label).toBe('API 4');
    expect(styleOf(saved, 'api')).not.toContain('prepared=1');
  });

  it('writes the page as the agent wrote it when our checks refuse what draw.io returned', async () => {
    const { s, drawio, host, onError } = setup();
    const page = await overviewPage();
    drawio.prepare.mockResolvedValueOnce('<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>');
    const out = await host.editDiagram(OVERVIEW, { page: null, xml: page.xml.replace('value="API"', 'value="API 9"') }, { expectVersion: null, caller: CHAT });
    expect(out).toMatchObject({ applied: 'file', changed: 1 });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'PARSE_ERROR' }));
    expect(modelCells(await savedPage(s, OVERVIEW)).find((c) => c.id === 'api')?.label).toBe('API 9');
  });

  it('ends the call when draw.io can not read the XML, instead of writing what it would cut short', async () => {
    const { s, drawio, host, onError } = setup();
    const page = await overviewPage();
    const before = (await s.diagrams.open(OVERVIEW)).oid;
    drawio.prepare.mockRejectedValueOnce(new GitEditError('PARSE_ERROR', 'draw.io can not read this XML: …'));
    const err = await host
      .editDiagram(OVERVIEW, { page: null, xml: page.xml.replace('value="API"', 'value="API 5"') }, { expectVersion: null, caller: CHAT })
      .catch((e: unknown) => e);
    expect(isGitEditError(err) && err.code).toBe('PARSE_ERROR');
    expect(onError).not.toHaveBeenCalled();
    expect((await s.diagrams.open(OVERVIEW)).oid).toBe(before);
  });

  it('ends the call when the repository closed meanwhile (CANCELLED), and writes nothing', async () => {
    const { s, drawio, host } = setup();
    drawio.prepare.mockRejectedValueOnce(new GitEditError('CANCELLED', 'Cancelled.'));
    const err = await host.createDiagram({ path: NEW }, { xml: SMALL }, { caller: CHAT }).catch((e: unknown) => e);
    expect(isGitEditError(err) && err.code).toBe('CANCELLED');
    expect(drawio.render).not.toHaveBeenCalled();
    await expect(s.diagrams.open(NEW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('create_diagram (FR-AI-26, FR-AI-43, D-43)', () => {
  it('prepares every cell of a new diagram', async () => {
    const { drawio, host } = setup();
    const out = await host.createDiagram({ path: NEW }, { xml: SMALL }, { caller: CHAT });
    expect(drawio.prepare).toHaveBeenCalledWith(expect.any(String), null);
    expect(out).toMatchObject({ path: NEW, repaired: [], notes: [] });
  });

  it('draws Mermaid passed as xml as Mermaid, and tells the agent', async () => {
    const { drawio, host } = setup();
    const out = await host.createDiagram({ path: NEW }, { xml: FLOWCHART }, { caller: CHAT });
    expect(drawio.convert).toHaveBeenCalledWith({ mermaid: FLOWCHART });
    expect(drawio.prepare).not.toHaveBeenCalled();
    expect(out.notes).toEqual(['The xml argument held Mermaid, so it was drawn as Mermaid. Pass Mermaid as mermaid.']);
  });

  it('uses draw.io XML passed as mermaid as XML, and tells the agent', async () => {
    const { drawio, host } = setup();
    const out = await host.createDiagram({ path: NEW }, { mermaid: SMALL }, { caller: CHAT });
    expect(drawio.convert).not.toHaveBeenCalled();
    expect(drawio.prepare).toHaveBeenCalledWith(expect.any(String), null);
    expect(out.notes).toEqual(['The mermaid argument held draw.io XML, so it was used as XML. Pass draw.io XML as xml.']);
  });

  it("selects draw.io's ELK in a Mermaid flowchart instead of a layout pass; routing still runs", async () => {
    const { drawio, host } = setup();
    await host.createDiagram({ path: NEW }, { mermaid: FLOWCHART }, { caller: CHAT, layout: { postLayout: 'elk', direction: 'horizontal' } });
    expect(drawio.convert).toHaveBeenCalledWith({ mermaid: withElkLayout(FLOWCHART) });
    expect(drawio.layout).not.toHaveBeenCalled();
    await host.createDiagram(
      { path: 'docs/architecture/diagrams/two.drawio' as RelPath },
      { mermaid: FLOWCHART },
      { caller: CHAT, layout: { postLayout: 'elk', routing: 'libavoid' } },
    );
    expect(drawio.layout).toHaveBeenCalledTimes(1);
    expect(drawio.layout.mock.calls[0]![1]).toEqual(['libavoid']);
  });

  it('does not lay out other Mermaid types, and tells the agent', async () => {
    const { drawio, host } = setup();
    const sequence = 'sequenceDiagram\n  Web->>API: GET /pages';
    drawio.convert.mockResolvedValueOnce(SMALL);
    const out = await host.createDiagram({ path: NEW }, { mermaid: sequence }, { caller: CHAT, layout: { postLayout: 'elk' } });
    expect(drawio.convert).toHaveBeenCalledWith({ mermaid: sequence });
    expect(drawio.layout).not.toHaveBeenCalled();
    expect(out.notes).toEqual([
      'postLayout applies to Mermaid flowcharts only, so it was not used for this diagram type (sequencediagram); draw.io laid it out with its own layout.',
    ]);
  });

  it('converts CSV with the hidden instance and does not prepare it', async () => {
    const { drawio, host } = setup();
    await host.createDiagram({ path: NEW }, { csv: '## a CSV\nname\nWeb\nAPI' }, { caller: CHAT });
    expect(drawio.convert).toHaveBeenCalledWith({ csv: '## a CSV\nname\nWeb\nAPI' });
    expect(drawio.prepare).not.toHaveBeenCalled();
  });

  it('keeps every page of an mxfile with its id and name, and says which page the image shows', async () => {
    const { s, drawio, host } = setup();
    const file = `<mxfile><diagram id="ov" name="Overview">${SMALL}</diagram><diagram id="ov" name="Details">${SMALL.replace('value="A"', 'value="B"')}</diagram></mxfile>`;
    const out = await host.createDiagram({ path: 'docs/architecture/diagrams/two.drawio.svg' as RelPath }, { xml: file }, { caller: CHAT });
    expect(drawio.prepare).toHaveBeenCalledTimes(2);
    const pages = await diagramModelPages((await s.diagrams.open(out.path)).xml);
    expect(pages.map((p) => p.name)).toEqual(['Overview', 'Details']);
    expect(pages[0]!.id).toBe('ov');
    // A repeated id gets a new one: draw.io switches pages by id.
    expect(pages[1]!.id).not.toBe('ov');
    expect(modelCells(pages[1]!.xml).map((c) => c.label)).toContain('B');
    expect(out.notes).toEqual(['It has 2 pages ("Overview", "Details"); its image shows "Overview".']);
  });

  it("renders the page the repository's export setting names, and says so", async () => {
    const { s, drawio, host } = setup();
    vi.spyOn(s.diagrams, 'exportPage').mockReturnValue(1);
    const file = `<mxfile><diagram id="ov" name="Overview">${SMALL}</diagram><diagram id="dt" name="Details">${SMALL}</diagram></mxfile>`;
    const out = await host.createDiagram({ path: 'docs/architecture/diagrams/two.drawio.svg' as RelPath }, { xml: file }, { caller: CHAT });
    expect(drawio.render.mock.calls[0]![2]).toBe(1);
    expect(out.notes).toEqual(['It has 2 pages ("Overview", "Details"); its image shows "Details".']);
  });

  it('uses draw.io XML after a sentence that starts with a Mermaid keyword as XML', async () => {
    const { drawio, host } = setup();
    const out = await host.createDiagram({ path: NEW }, { xml: `flowchart of the login:\n${SMALL}` }, { caller: CHAT });
    expect(drawio.convert).not.toHaveBeenCalled();
    expect(drawio.prepare).toHaveBeenCalledWith(expect.any(String), null);
    expect(out.notes).toEqual([]);
    expect(out.repaired).toEqual(['text around the diagram removed']);
  });

  it('converts Mermaid that mentions draw.io tags in a label as Mermaid', async () => {
    const { drawio, host } = setup();
    const mermaid = 'flowchart LR\n  A["<mxGraphModel>"] --> B';
    const out = await host.createDiagram({ path: NEW }, { mermaid }, { caller: CHAT });
    expect(drawio.convert).toHaveBeenCalledWith({ mermaid });
    expect(out.notes).toEqual([]);
  });

  it('keeps the layout a Mermaid flowchart chose itself, and tells the agent postLayout was not used', async () => {
    const { drawio, host } = setup();
    const dagre = `---\nconfig:\n  layout: dagre\n---\n${FLOWCHART}`;
    const out = await host.createDiagram({ path: NEW }, { mermaid: dagre }, { caller: CHAT, layout: { postLayout: 'elk' } });
    expect(drawio.convert).toHaveBeenCalledWith({ mermaid: dagre });
    expect(drawio.layout).not.toHaveBeenCalled();
    expect(out.notes).toHaveLength(1);
    expect(out.notes![0]).toMatch(/^postLayout was not used: the Mermaid source chooses its own layout/);
  });

  it('asks whether the caller may write where the asset settings put a diagram next to a page before writing it (FR-AI-10)', async () => {
    const { s, host } = setup();
    const apply = vi.spyOn(s.workspace, 'apply');
    const discard = vi.spyOn(s.workspace, 'discardPlan');
    const asked: RelPath[] = [];
    const allow = (path: RelPath) => {
      asked.push(path);
      throw new GitEditError('PERMISSION_DENIED', 'AI changes only files in the docs (docs/).');
    };
    const out = host.createDiagram({ page: 'docs/guides/deploy.md' as RelPath, name: 'flow' }, { xml: SMALL }, { caller: CHAT, allow });
    await expect(out).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // Regression: the diagram was written first and only then deleted again, which fails for a file outside the docs.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/flow\.drawio\.png$/);
    expect(apply).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
  });
});
