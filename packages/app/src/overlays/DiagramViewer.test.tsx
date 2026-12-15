import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '@gitedit/platform';
import type { DrawioClientEvent, DrawioClientState } from '@gitedit/drawio/dom';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { SAMPLE_XML } from '../services/mock/diagrams';
import type { AppServices } from '../services/types';
import { parseLocation } from '../router';
import { Rendered } from '../components/Rendered';
import { OverlayHost } from './OverlayHost';
import { openDiagramViewer, useDiagramStore } from './diagramStore';
import { diagramEditorPool } from '../diagrams/editorPool';

// "Edit diagram" mounts the editor. Its frame boots nothing here: a real one would fetch the draw.io webapp from a
// server tests do not run, and happy-dom reports the aborted request at teardown.
vi.mock('@gitedit/drawio/dom', async (importOriginal) => {
  const real = await importOriginal<typeof import('@gitedit/drawio/dom')>();
  class IdleDrawioClient {
    readonly iframe = document.createElement('iframe');
    readonly state: DrawioClientState = 'booting';
    readonly events = new Emitter<DrawioClientEvent>();
    constructor(o: { readonly container: HTMLElement }) {
      o.container.appendChild(this.iframe);
    }
    load(): Promise<string> {
      return new Promise(() => {});
    }
    focus() {}
    dispose() {
      this.iframe.remove();
    }
  }
  return { ...real, DrawioClient: IdleDrawioClient };
});

vi.setConfig({ testTimeout: 20_000 });

const PAGE = 'docs/architecture/README.md';
const OVERVIEW = 'docs/architecture/diagrams/overview.drawio.svg';
const REV = '7d3a1f2'.padEnd(40, 'f');
const loc = () => parseLocation(location.hash);

afterEach(() => {
  cleanup();
  useDiagramStore.setState({ request: null });
  history.replaceState(null, '', '#/welcome');
});

async function mountPage(s: AppServices, rev: string | null = null) {
  history.replaceState(null, '', `#/page?path=${encodeURIComponent(PAGE)}&mode=read`);
  const page = await s.pages.view(PAGE);
  const r = render(
    <ServicesProvider services={s}>
      <Rendered result={page.rendered} path={PAGE} rev={rev} viewDiagrams />
      <OverlayHost />
    </ServicesProvider>,
  );
  const img = await waitFor(() => {
    const el = r.container.querySelector<HTMLImageElement>(`img[data-asset-path="${OVERVIEW}"]`);
    expect(el).toBeTruthy();
    return el!;
  });
  return { ...r, img };
}

describe('Read mode: a click on a diagram opens the read-only viewer (FR-DIO-05)', () => {
  it('opens the viewer, not the editor, with the picture and Edit diagram', async () => {
    const user = userEvent.setup();
    const s = createMockServices({ startWithRepository: true, latencyMs: 0, drawioBase: '/__drawio/31.5.3/' });
    const { img } = await mountPage(s);
    await user.click(img);
    expect(loc()).toMatchObject({ overlay: 'diagram-view', overlayParams: { path: OVERVIEW }, route: { screen: 'page', path: PAGE, mode: 'read' } });
    const viewer = await screen.findByTestId('diagram-viewer');
    expect(screen.queryByTestId('diagram-editor')).toBeNull();
    expect(viewer.textContent).toContain('Read-only');
    expect((await screen.findByTestId('diagram-viewer-image')).getAttribute('src')).toBe(s.pages.assetUrl(OVERVIEW));
    // Nothing in the viewer edits: no Save.
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();

    // "Edit diagram" switches to the editor in place of the viewer.
    await user.click(screen.getByRole('button', { name: 'Edit diagram' }));
    expect(loc()).toMatchObject({ overlay: 'diagram', overlayParams: { path: OVERVIEW } });
    expect(useDiagramStore.getState().request).toEqual({ kind: 'edit', path: OVERVIEW });
  });

  it('hovering Edit diagram warms the editor up where it shares the page (dev:web; IMPLEMENTATION 3.9 "Start-up")', async () => {
    const user = userEvent.setup();
    const s = createMockServices({ startWithRepository: true, latencyMs: 0, drawioBase: '/__drawio/31.5.3/' });
    const warmUp = vi.spyOn(diagramEditorPool(s)!, 'warmUp').mockImplementation(() => {});
    const { img } = await mountPage(s);
    // The pointer on the diagram in the page already warms it (T26).
    await user.click(img);
    expect(warmUp).toHaveBeenCalledTimes(1);
    warmUp.mockClear();
    await screen.findByTestId('diagram-viewer');
    expect(warmUp).not.toHaveBeenCalled();
    // The pool here never becomes warm (warmUp is a stub), so Edit diagram's hover asks again.
    await user.hover(screen.getByRole('button', { name: 'Edit diagram' }));
    expect(warmUp).toHaveBeenCalledTimes(1);
    expect(warmUp).toHaveBeenCalledWith({ dark: false });
  });

  it('works without draw.io (no Edit diagram) and closes with Close', async () => {
    const user = userEvent.setup();
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const { img } = await mountPage(s);
    await user.click(img);
    await screen.findByTestId('diagram-viewer');
    expect(screen.queryByRole('button', { name: 'Edit diagram' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(loc().overlay).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('diagram-viewer')).toBeNull());
  });

  it('Escape closes the viewer', async () => {
    const user = userEvent.setup();
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(PAGE)}&mode=read`);
    render(
      <ServicesProvider services={s}>
        <OverlayHost />
      </ServicesProvider>,
    );
    act(() => openDiagramViewer(OVERVIEW));
    await screen.findByTestId('diagram-viewer');
    await user.keyboard('{Escape}');
    expect(loc().overlay).toBeNull();
  });

  it('an old version shows the diagram at that revision, without Edit diagram', async () => {
    const user = userEvent.setup();
    const s = createMockServices({ startWithRepository: true, latencyMs: 0, drawioBase: '/__drawio/31.5.3/' });
    const { img } = await mountPage(s, REV);
    await user.click(img);
    expect(loc()).toMatchObject({ overlay: 'diagram-view', overlayParams: { path: OVERVIEW, rev: REV } });
    await screen.findByTestId('diagram-viewer');
    expect(screen.getByText(`${OVERVIEW} · version ${REV.slice(0, 7)}`)).toBeTruthy();
    expect((await screen.findByTestId('diagram-viewer-image')).getAttribute('src')).toBe(s.pages.assetUrl(OVERVIEW, REV));
    expect(screen.queryByRole('button', { name: 'Edit diagram' })).toBeNull();
  });

  it('zoom controls follow the picture once its size is known', async () => {
    const user = userEvent.setup();
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(PAGE)}&mode=read`);
    render(
      <ServicesProvider services={s}>
        <OverlayHost />
      </ServicesProvider>,
    );
    act(() => openDiagramViewer(OVERVIEW));
    const image = (await screen.findByTestId('diagram-viewer-image')) as HTMLImageElement;
    Object.defineProperty(image, 'naturalWidth', { value: 400 });
    Object.defineProperty(image, 'naturalHeight', { value: 200 });
    fireEvent.load(image);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zoom in' }).hasAttribute('disabled')).toBe(false));
    const before = screen.getByTestId('diagram-viewer-level').textContent;
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    await waitFor(() => expect(screen.getByTestId('diagram-viewer-level').textContent).not.toBe(before));
  });

  it('a plain .drawio in an old version does not open the viewer (no picture there)', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const plan = await s.workspace.plan({
      kind: 'createFile',
      folder: 'docs/architecture',
      fileName: 'flow.drawio',
      bytes: new TextEncoder().encode(SAMPLE_XML),
    });
    await s.workspace.apply(plan.id);
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(PAGE)}&mode=read`);
    const page = await s.pages.view(PAGE);
    const html = '<p><img src="flow.drawio" alt="Flow"></p>';
    const result = { ...page.rendered, blocks: [{ ...page.rendered.blocks[0]!, html }] };
    const { container } = render(
      <ServicesProvider services={s}>
        <Rendered result={result} path={PAGE} rev={REV} viewDiagrams />
      </ServicesProvider>,
    );
    const img = await waitFor(() => container.querySelector<HTMLImageElement>('img[data-asset-path="docs/architecture/flow.drawio"]')!);
    fireEvent.click(img);
    expect(loc().overlay).toBeNull();
  });
});
