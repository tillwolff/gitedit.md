import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenderResult } from '@gitedit/render';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { SAMPLE_XML } from '../services/mock/diagrams';
import type { DiagramImageOptions, DiagramRendererLike } from '../services/diagramRendering';
import { conversionFormat, convertedFileName, createDiagramRendering } from '../services/diagramRendering';
import type { AppServices } from '../services/types';
import { parseLocation } from '../router';
import { PageTreePanel } from '../shell/PageTreePanel';
import { StructureHost } from '../dialogs/structure/StructureHost';
import { useStructureStore } from '../dialogs/structure/store';
import { structureToasts } from '../dialogs/structure/flow';
import { openNewDiagram } from '../dialogs/structure/actions';
import { createRequestedDiagram, showCreatedDiagram, useDiagramStore } from '../overlays/diagramStore';
import { DiagramScreen } from '../screens/diagram/DiagramScreen';
import { diagramFileName, diagramStem, isPathTaken, renamedDiagramFileName, suggestDiagramStem } from './naming';
import { PLACEHOLDER_IMAGE, plainDiagramRefs, plainDiagramUrl } from './plainDiagrams';
import { PlainDiagramsBanner } from './PlainDiagramsBanner';
import { Rendered } from '../components/Rendered';

vi.setConfig({ testTimeout: 20_000 });

const FLOW = 'docs/guides/flow.drawio';
const DEPLOY = 'docs/guides/deploy.md';
const RENDERED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" viewBox="0 0 40 20"><rect width="40" height="20"/></svg>';
const loc = () => parseLocation(location.hash);

/** The hidden render instance, faked: counts renders and answers with a small SVG / PNG. */
function fakeRenderer() {
  const calls: string[] = [];
  const renderer: DiagramRendererLike = {
    renderSvg: async (xml: string) => (calls.push(`svg:${xml.length}`), { svg: RENDERED_SVG, xml }),
    renderPng: async (xml: string) => (calls.push(`png:${xml.length}`), { png: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), xml }),
    dispose: () => void calls.push('dispose'),
  };
  return { renderer, calls };
}

/** Mock services with draw.io, a plain `flow.drawio` in `guides/` and the deploy page showing it. */
async function servicesWithPlainDiagram(o: { renderer?: DiagramRendererLike | null } = {}) {
  const fake = fakeRenderer();
  const s = createMockServices({
    startWithRepository: true,
    latencyMs: 0,
    drawioBase: '/__drawio/31.5.3/',
    // The format-agnostic tree and conversion flows are checked on SVG (the fake renderer's PNG is no real image).
    diagramFormat: 'drawio.svg',
    ...(o.renderer === null ? {} : { diagramRenderer: o.renderer ?? fake.renderer }),
  });
  const plan = await s.workspace.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'flow.drawio', bytes: new TextEncoder().encode(SAMPLE_XML) });
  await s.workspace.apply(plan.id);
  s.mock.simulateExternalChange(DEPLOY, `${s.mock.pageText(DEPLOY)}\n![Flow](flow.drawio)\n`);
  return { s, ...fake };
}

beforeEach(() => {
  useStructureStore.setState({ dialog: null });
  useDiagramStore.setState({ request: null });
  for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
});
afterEach(() => {
  cleanup();
  history.replaceState(null, '', '#/welcome');
});

describe('naming for "New diagram" (FR-DIO-03)', () => {
  it('appends the default format unless the name carries a diagram extension, and suggests a free name', async () => {
    expect(diagramFileName(' flow ', 'drawio.svg')).toBe('flow.drawio.svg');
    expect(diagramFileName('flow.drawio.png', 'drawio.svg')).toBe('flow.drawio.png');
    expect(diagramFileName('flow', 'drawio.png')).toBe('flow.drawio.png');
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const tree = s.workspace.tree.get();
    expect(suggestDiagramStem(tree, 'docs/guides', 'drawio.svg')).toBe('diagram');
    const plan = await s.workspace.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'diagram.drawio.svg', bytes: new Uint8Array([1]) });
    await s.workspace.apply(plan.id);
    const after = s.workspace.tree.get();
    expect(isPathTaken(after, 'docs/guides/Diagram.drawio.svg')).toBe(true);
    expect(suggestDiagramStem(after, 'docs/guides', 'drawio.svg')).toBe('diagram-2');
    expect(suggestDiagramStem(after, 'docs/guides', 'drawio.png')).toBe('diagram');
  });
});

describe('naming for "Rename…" in the diagram editor', () => {
  it('keeps the format: the stem gets its ending, the same ending stays, another diagram ending is refused', () => {
    expect(diagramStem('overview.drawio.svg')).toBe('overview');
    expect(diagramStem('Flow.DRAWIO.PNG')).toBe('Flow');
    expect(diagramStem('plain.drawio')).toBe('plain');
    expect(renamedDiagramFileName(' system ', 'drawio.svg')).toBe('system.drawio.svg');
    expect(renamedDiagramFileName('system.drawio.svg', 'drawio.svg')).toBe('system.drawio.svg');
    expect(renamedDiagramFileName('v1.2', 'drawio.png')).toBe('v1.2.drawio.png');
    expect(renamedDiagramFileName('system.drawio.png', 'drawio.svg')).toBeNull();
    expect(renamedDiagramFileName('system.drawio', 'drawio.svg')).toBeNull();
    expect(renamedDiagramFileName('system.drawio.svg', 'drawio')).toBeNull();
  });
});

describe('plain .drawio references (FR-DIO-06)', () => {
  it('finds plain diagrams in pipeline and fixture HTML, once each, and ignores images and other diagrams', () => {
    const result = {
      blocks: [
        {
          html: '<p><img src="gitedit-asset://r/wt/docs/guides/flow.drawio" data-asset-path="docs/guides/flow.drawio" data-drawio="docs/guides/flow.drawio"></p>',
        },
        { html: '<p><img src="flow.drawio" alt="again"> <img src="../a%20b.drawio"> <img src="x.drawio.svg"> <img src="https://e.com/y.drawio"></p>' },
      ],
    } as unknown as RenderResult;
    expect(plainDiagramRefs(result, DEPLOY)).toEqual(['docs/guides/flow.drawio', 'docs/a b.drawio']);
  });

  it('the WYSIWYG image URL is a placeholder until the preview is ready', async () => {
    const { s } = await servicesWithPlainDiagram();
    expect(plainDiagramUrl(s, FLOW)).toBe(PLACEHOLDER_IMAGE);
    await waitFor(() => expect(s.diagrams.previews.get().get(FLOW)?.status).toBe('ready'));
    expect(plainDiagramUrl(s, FLOW).startsWith('data:image/svg+xml;base64,')).toBe(true);
  });
});

describe('DiagramService: previews and conversion (FR-DIO-06)', () => {
  it('renders a plain file once per content, and fails with UNSUPPORTED without draw.io', async () => {
    const { s, calls } = await servicesWithPlainDiagram();
    const first = await s.diagrams.preview(FLOW);
    expect(first).toMatchObject({ status: 'ready' });
    expect(first.status === 'ready' && atob(first.url.split(',')[1]!)).toBe(RENDERED_SVG);
    expect(await s.diagrams.preview(FLOW)).toBe(first);
    expect(calls).toEqual([`svg:${SAMPLE_XML.length}`]);
    expect(await s.diagrams.renderSvg('<mxfile/>')).toBe(RENDERED_SVG);

    const bare = createMockServices({ startWithRepository: true, latencyMs: 0 });
    await expect(bare.diagrams.renderSvg('<mxfile/>')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(await bare.diagrams.preview('docs/x.drawio')).toMatchObject({ status: 'error' });
  });

  it('a preview asked for while one renders reads the file again after it, at most once, and ends at the newest version (D-36)', async () => {
    // Regression: such a call got the render still running, so a picture rendered from the file before the diagram
    // editor's last write (it lands after the editor closed) stayed on the page.
    const disk = { xml: SAMPLE_XML, oid: 'v0' };
    const reads: string[] = [];
    const rendered: string[] = [];
    let open = () => {};
    const renderer: DiagramRendererLike = {
      renderSvg: async (xml: string) => {
        rendered.push(xml);
        // Slow: renders wait until the test lets them through.
        await new Promise<void>((r) => (open = r));
        return { svg: RENDERED_SVG, xml };
      },
      renderPng: async () => {
        throw new Error('no PNG here');
      },
      dispose: () => {},
    };
    const rendering = createDiagramRendering({
      editorBase: '/__drawio/31.5.3/',
      read: async () => (reads.push(disk.oid), { ...disk }),
      createRenderer: () => renderer,
    });
    const ready = async (p: Promise<unknown>) => {
      await vi.waitFor(() => expect(rendered.length).toBeGreaterThan(0));
      open();
      return p;
    };
    expect(await ready(rendering.preview(FLOW))).toMatchObject({ status: 'ready', oid: 'v0' });
    // The diagram editor has it open: its writes do not render it again.
    const unhold = rendering.hold(FLOW);
    disk.xml = SAMPLE_XML.replace('value="API"', 'value="v1"');
    disk.oid = 'v1';
    expect(await rendering.preview(FLOW)).toMatchObject({ oid: 'v0' });
    expect(rendered).toHaveLength(1);
    // It closes before its last write landed: the picture renders v1 ...
    unhold();
    await vi.waitFor(() => expect(rendered).toHaveLength(2));
    // ... and that write lands meanwhile; the page asks (more than once).
    disk.xml = SAMPLE_XML.replace('value="API"', 'value="v2"');
    disk.oid = 'v2';
    const asked = [rendering.preview(FLOW), rendering.preview(FLOW), rendering.preview(FLOW)];
    expect(asked[2]).toBe(asked[1]);
    open();
    await vi.waitFor(() => expect(rendered).toHaveLength(3));
    open();
    const answers = await Promise.all(asked);
    expect(answers.map((a) => a.status === 'ready' && a.oid)).toEqual(['v2', 'v2', 'v2']);
    expect(rendering.previews.get().get(FLOW)).toMatchObject({ status: 'ready', oid: 'v2' });
    expect(rendered.at(-1)).toContain('value="v2"');
    // One read per run: v0, v1 (the hold let go), v2 (the one that waited).
    expect(reads).toEqual(['v0', 'v1', 'v2']);
  });

  it('stores images with the repo’s export options: transparent, SVG theme and border; PNGs stay light (FR-DIO-09)', async () => {
    const seen: [string, unknown][] = [];
    const renderer: DiagramRendererLike = {
      renderSvg: async (xml, o) => (seen.push(['svg', o]), { svg: RENDERED_SVG, xml }),
      renderPng: async (xml, o) => (seen.push(['png', o]), { png: new Uint8Array([0x89]), xml }),
      dispose: () => {},
    };
    let options: DiagramImageOptions = { transparent: true, svgTheme: 'auto', border: 8 };
    const rendering = createDiagramRendering({
      editorBase: '/__drawio/31.5.3/',
      read: async () => ({ xml: SAMPLE_XML, oid: 'v0' }),
      createRenderer: () => renderer,
      imageOptions: () => options,
    });
    await rendering.writeImage(SAMPLE_XML, 'drawio.svg', 0);
    await rendering.writeImage(SAMPLE_XML, 'drawio.png', 1);
    await rendering.renderImage(SAMPLE_XML, 'drawio.svg');
    // Previews in the app are not stored images: draw.io's defaults.
    await rendering.renderSvg(SAMPLE_XML);
    options = { transparent: false, svgTheme: 'light', border: 0 };
    await rendering.writeImage(SAMPLE_XML, 'drawio.svg', 0);
    expect(seen).toEqual([
      ['svg', { transparent: true, border: 8, theme: 'auto', page: 0, cache: false }],
      ['png', { transparent: true, border: 8, page: 1, scale: 1, cache: false }],
      ['svg', { transparent: true, border: 8, theme: 'auto' }],
      ['svg', {}],
      ['svg', { page: 0, cache: false }],
    ]);
  });

  it('converts to the default image format with the links in pages, and Undo brings the plain file back', async () => {
    const { s } = await servicesWithPlainDiagram();
    expect(conversionFormat('drawio')).toBe('drawio.svg');
    expect(conversionFormat('drawio.png')).toBe('drawio.png');
    expect(convertedFileName(FLOW, 'drawio.svg')).toBe('flow.drawio.svg');
    const request = await s.diagrams.convertRequest(FLOW);
    expect(request).toMatchObject({ kind: 'convertDiagram', source: FLOW, newFileName: 'flow.drawio.svg' });
    expect(new TextDecoder().decode(request.bytes)).toContain('content="');
    const plan = await s.workspace.plan(request);
    expect(plan).toMatchObject({ label: 'Convert "flow.drawio" to "flow.drawio.svg"', resultPath: 'docs/guides/flow.drawio.svg', needsConfirmation: false });
    const applied = await s.workspace.apply(plan.id);
    expect(s.mock.pageText(DEPLOY)).toContain('![Flow](flow.drawio.svg)');
    const tree = s.workspace.tree.get()!;
    expect(tree.nodes.has('docs/guides/flow.drawio.svg')).toBe(true);
    expect(tree.nodes.has(FLOW)).toBe(false);
    expect((await s.diagrams.open('docs/guides/flow.drawio.svg')).xml).toContain('value="Web app"');
    await s.workspace.undo(applied.id);
    expect(s.mock.pageText(DEPLOY)).toContain('![Flow](flow.drawio)');
    expect(s.workspace.tree.get()!.nodes.has(FLOW)).toBe(true);
  });

  it('createAt stores a new diagram at the chosen path and never overwrites', async () => {
    const { s } = await servicesWithPlainDiagram();
    const created = await s.diagrams.createAt({ path: 'docs/guides/new.drawio.svg', xml: SAMPLE_XML, image: RENDERED_SVG });
    expect(created.path).toBe('docs/guides/new.drawio.svg');
    expect(s.workspace.tree.get()!.nodes.get('docs/guides/new.drawio.svg')?.kind).toBe('asset');
    await expect(s.diagrams.createAt({ path: FLOW, xml: SAMPLE_XML })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });
});

describe('the new-file request of the diagram editor (FR-DIO-03)', () => {
  it('the first write creates the file at the chosen path and shows its viewer behind the editor', async () => {
    const { s } = await servicesWithPlainDiagram();
    const request = { kind: 'new-file', path: 'docs/guides/arch.drawio.svg', format: 'drawio.svg' } as const;
    const created = await createRequestedDiagram(s, request, { format: 'drawio.svg', xml: SAMPLE_XML, image: RENDERED_SVG });
    expect(created.path).toBe('docs/guides/arch.drawio.svg');
    showCreatedDiagram(request, created.path);
    expect(loc()).toMatchObject({ route: { screen: 'diagram', path: created.path }, overlay: 'diagram', overlayParams: { path: created.path } });
  });
});

// happy-dom has no layout: give the tree's scroll viewport a size so the virtualizer renders rows.
const sized = (el: HTMLElement, value: number) => (el.classList?.contains('ge-page-tree__scroll') ? value : 0);
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, 783);
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, 263);
  },
});

describe('New diagram from the page tree and diagram rows (FR-DIO-03, FR-DIO-01)', () => {
  function mount(s: AppServices) {
    render(
      <ServicesProvider services={s}>
        <PageTreePanel />
        <StructureHost />
      </ServicesProvider>,
    );
  }
  const row = (name: string) => within(screen.getByRole('tree', { name: 'Pages' })).getByRole('treeitem', { name });

  it('offers New diagram in the folder menu, validates the name and opens the editor for the new file', async () => {
    const user = userEvent.setup();
    const { s } = await servicesWithPlainDiagram();
    mount(s);
    await waitFor(() => expect(row('guides')).toBeTruthy());
    fireEvent.contextMenu(row('guides'), { clientX: 100, clientY: 200 });
    const menu = await screen.findByRole('menu', { name: 'Page actions for guides' });
    await user.click(within(menu).getByRole('menuitem', { name: 'New diagram' }));
    const dialog = await screen.findByRole('dialog', { name: 'New diagram in guides/' });
    const field = within(dialog).getByRole('textbox', { name: 'File name' }) as HTMLInputElement;
    expect(field.value).toBe('diagram');
    expect(dialog.textContent).toContain('Creates guides/diagram.drawio.svg with your first change');
    await user.clear(field);
    await user.type(field, 'flow.drawio');
    expect(dialog.textContent).toContain('flow.drawio already exists in guides/.');
    await user.clear(field);
    await user.type(field, 'Release flow{Enter}');
    await waitFor(() => expect(loc().overlayParams).toEqual({ create: 'docs/guides/Release flow.drawio.svg' }));
    expect(loc().overlay).toBe('diagram');
    expect(useDiagramStore.getState().request).toEqual({ kind: 'new-file', path: 'docs/guides/Release flow.drawio.svg', format: 'drawio.svg' });
  });

  it('shows diagram files with assets hidden, opens the viewer on click and offers Edit and Convert in the row menu', async () => {
    const user = userEvent.setup();
    const { s } = await servicesWithPlainDiagram();
    expect(s.workspace.treeState.get().showAssets).toBe(false);
    mount(s);
    await waitFor(() => expect(row('flow.drawio')).toBeTruthy());
    expect(row('flow.drawio').querySelector('.ge-tree-row__icon svg')).toBeTruthy();
    expect(row('flow.drawio').className).not.toContain('is-asset');
    await user.click(row('flow.drawio'));
    await waitFor(() => expect(loc().route).toEqual({ screen: 'diagram', path: FLOW }));
    fireEvent.contextMenu(row('flow.drawio'), { clientX: 100, clientY: 200 });
    const menu = await screen.findByRole('menu', { name: 'Page actions for flow.drawio' });
    const items = within(menu)
      .getAllByRole('menuitem')
      .map((i) => i.textContent);
    expect(items[0]).toBe('Edit diagram');
    expect(items[1]).toContain('Convert to .drawio.svg');
    await user.click(within(menu).getByRole('menuitem', { name: 'Edit diagram' }));
    await waitFor(() => expect(loc()).toMatchObject({ overlay: 'diagram', overlayParams: { path: FLOW } }));
  });

  it('without draw.io there is no New diagram', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    mount(s);
    await waitFor(() => expect(row('guides')).toBeTruthy());
    fireEvent.contextMenu(row('guides'), { clientX: 100, clientY: 200 });
    const menu = await screen.findByRole('menu', { name: 'Page actions for guides' });
    expect(within(menu).queryByRole('menuitem', { name: 'New diagram' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('openNewDiagram suggests the next free name', async () => {
    const { s } = await servicesWithPlainDiagram();
    await s.diagrams.createAt({ path: 'docs/guides/diagram.drawio.svg', xml: SAMPLE_XML, image: RENDERED_SVG });
    render(
      <ServicesProvider services={s}>
        <StructureHost />
      </ServicesProvider>,
    );
    act(() => openNewDiagram(s.workspace.tree.get()!, 'docs/guides'));
    const dialog = await screen.findByRole('dialog', { name: 'New diagram in guides/' });
    expect((within(dialog).getByRole('textbox', { name: 'File name' }) as HTMLInputElement).value).toBe('diagram-2');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Diagram viewer (FR-DIO-01, FR-DIO-06)', () => {
  function mount(s: AppServices, path: string) {
    location.hash = `#/diagram?path=${encodeURIComponent(path)}`;
    render(
      <ServicesProvider services={s}>
        <DiagramScreen path={path} />
        <StructureHost />
      </ServicesProvider>,
    );
  }

  it('renders a plain file through the render instance, with Edit and Convert', async () => {
    const user = userEvent.setup();
    const { s } = await servicesWithPlainDiagram();
    mount(s, FLOW);
    const view = await screen.findByTestId('screen-diagram');
    expect(within(view).getByRole('heading', { level: 1 }).textContent).toBe('flow.drawio');
    expect(view.textContent).toContain('Plain draw.io file');
    const img = (await within(view).findByTestId('diagram-view-image')) as HTMLImageElement;
    expect(img.getAttribute('src')!.startsWith('data:image/svg+xml;base64,')).toBe(true);
    await user.click(within(view).getByRole('button', { name: 'Convert to .drawio.svg' }));
    await waitFor(() => expect(s.mock.pageText(DEPLOY)).toContain('![Flow](flow.drawio.svg)'));
    // The viewer follows the converted file.
    await waitFor(() => expect(loc().route).toEqual({ screen: 'diagram', path: 'docs/guides/flow.drawio.svg' }));
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy();
    await user.click(within(view).getByRole('button', { name: 'Edit diagram' }));
    expect(loc()).toMatchObject({ overlay: 'diagram', overlayParams: { path: FLOW } });
  });

  it('shows .drawio.svg files as they are and says so when a plain file cannot be rendered here', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    mount(s, 'docs/architecture/diagrams/overview.drawio.svg');
    const img = (await screen.findByTestId('diagram-view-image')) as HTMLImageElement;
    expect(img.getAttribute('src')!.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Edit diagram' })).toBeNull();
    cleanup();
    const plan = await s.workspace.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'flow.drawio', bytes: new TextEncoder().encode(SAMPLE_XML) });
    await s.workspace.apply(plan.id);
    mount(s, FLOW);
    expect((await screen.findByRole('alert')).textContent).toContain('The diagram cannot be shown here because the diagram editor is not available.');
  });
});

describe('plain diagrams on pages (FR-DIO-06)', () => {
  it('Read mode shows the rendered picture with a hint', async () => {
    const { s } = await servicesWithPlainDiagram();
    const page = await s.pages.view(DEPLOY);
    const { container } = render(
      <ServicesProvider services={s}>
        <Rendered result={page.rendered} path={DEPLOY} viewDiagrams />
      </ServicesProvider>,
    );
    await waitFor(() => {
      const img = container.querySelector<HTMLImageElement>('img[data-asset-path="docs/guides/flow.drawio"]');
      expect(img?.getAttribute('src')?.startsWith('data:image/svg+xml;base64,')).toBe(true);
      expect(img?.title).toContain('Plain .drawio file');
    });
  });

  it('a diagram write renders only that diagram again, and not while a diagram editor has it open (D-36, slow-disk audit)', async () => {
    // Regression: every write cleared every picture of the page and asked for all of them again (one file read each),
    // and re-rendered the open diagram after each of its writes.
    const { s, calls } = await servicesWithPlainDiagram();
    const OTHER = 'docs/guides/other.drawio';
    const plan = await s.workspace.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'other.drawio', bytes: new TextEncoder().encode(SAMPLE_XML) });
    await s.workspace.apply(plan.id);
    s.mock.simulateExternalChange(DEPLOY, `${s.mock.pageText(DEPLOY)}\n![Other](other.drawio)\n`);
    // Both were written in this session.
    const write = async (path: string, label: string) => {
      const file = await s.diagrams.open(path);
      await s.diagrams.save({ path, xml: SAMPLE_XML.replace('value="API"', `value="${label}"`), expectOid: file.oid });
    };
    await write(FLOW, 'one');
    await write(OTHER, 'one');
    const page = await s.pages.view(DEPLOY);
    const { container } = render(
      <ServicesProvider services={s}>
        <Rendered result={page.rendered} path={DEPLOY} viewDiagrams />
      </ServicesProvider>,
    );
    const shown = () => [...container.querySelectorAll<HTMLImageElement>('img[data-asset-path]')].map((i) => i.getAttribute('src') ?? '');
    await waitFor(() => expect(shown().every((src) => src.startsWith('data:image/svg+xml;base64,'))).toBe(true));
    expect(calls).toHaveLength(2);
    const preview = vi.spyOn(s.diagrams, 'preview');
    await act(() => write(OTHER, 'two'));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(preview.mock.calls.map(([p]) => p)).toEqual([OTHER]);
    // The diagram editor has flow.drawio open: its writes do not render it again until it lets go.
    const tracking = s.diagrams.track(FLOW, (await s.diagrams.open(FLOW)).oid, () => {});
    await act(() => write(FLOW, 'two'));
    await act(() => write(FLOW, 'three'));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(3);
    act(() => tracking.dispose());
    await waitFor(() => expect(calls).toHaveLength(4));
  });

  it('at a revision (the old side of a diff) shows the picture of that version, not the working tree', async () => {
    const { s, calls } = await servicesWithPlainDiagram();
    const preview = vi.spyOn(s.diagrams, 'preview');
    const page = await s.pages.view(DEPLOY);
    const { container } = render(
      <ServicesProvider services={s}>
        <Rendered result={page.rendered} path={DEPLOY} rev="2e9c0aa" />
      </ServicesProvider>,
    );
    await waitFor(() => {
      const img = container.querySelector<HTMLImageElement>('img[data-asset-path="docs/guides/flow.drawio"]');
      expect(img?.getAttribute('src')?.startsWith('data:image/svg+xml;base64,')).toBe(true);
    });
    expect(preview.mock.calls).toEqual([[FLOW, '2e9c0aa']]);
    // Not kept with the working-tree previews, rendered once per blob.
    expect(s.diagrams.previews.get().has(FLOW)).toBe(false);
    await s.diagrams.preview(FLOW, 'HEAD');
    expect(calls).toEqual([`svg:${SAMPLE_XML.length}`]);
  });

  it('the banner converts the file and updates the page link', async () => {
    const user = userEvent.setup();
    const { s } = await servicesWithPlainDiagram();
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`);
    render(
      <ServicesProvider services={s}>
        <PlainDiagramsBanner paths={[FLOW]} />
        <StructureHost />
      </ServicesProvider>,
    );
    expect(screen.getByText('flow.drawio is a plain .drawio file.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Convert to .drawio.svg' }));
    await waitFor(() => expect(s.mock.pageText(DEPLOY)).toContain('![Flow](flow.drawio.svg)'));
    // pages stay where they are
    expect(loc().route).toEqual({ screen: 'page', path: DEPLOY, mode: 'read' });
  });
});
