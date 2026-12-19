import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDiagramPath } from '@gitedit/drawio';
import { ValueStore } from '@gitedit/platform';
import type { TreeSnapshot } from '@gitedit/workspace';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { AppServices, WebShellService } from '../services/types';
import { DiagramEditorPreload } from './DiagramEditorPreload';
import { diagramEditorPool } from './editorPool';
import { treeHasDiagrams, warmDiagramEditorOnIntent } from './useWarmDiagramEditor';

/**
 * The start-up preload of the draw.io editor (IMPLEMENTATION 3.9 "Start-up", setting `diagramEditorPreload`, D-30):
 * on idle only where the editor's frame has a process of its own (`isolated`, the desktop; default here).
 */
function setup(o: { drawio?: boolean; repository?: boolean; isolated?: boolean; readOnly?: boolean; web?: boolean } = {}) {
  const s = createMockServices({
    startWithRepository: o.repository ?? true,
    ...(o.web ? { web: webShell() } : {}),
    ...(o.readOnly ? { readOnly: true } : {}),
    latencyMs: 0,
    ...(o.drawio === false ? {} : { drawioBase: '/__drawio/31.5.3/' }),
    drawioIsolated: o.isolated ?? true,
  });
  const pool = diagramEditorPool(s);
  const warmUp = pool ? vi.spyOn(pool, 'warmUp').mockImplementation(() => {}) : null;
  const coolDown = pool ? vi.spyOn(pool, 'coolDown').mockImplementation(() => {}) : null;
  return { s, pool, warmUp, coolDown };
}

/** The web app's shell (`services.app.web`), with nothing else to do here. */
function webShell(): WebShellService {
  return {
    demo: false,
    startOverDemo: vi.fn(),
    leaveDemo: vi.fn(),
    openDemo: vi.fn(),
    updateReady: new ValueStore(false),
    reloadToUpdate: vi.fn(),
  };
}

function mount(s: AppServices) {
  return render(
    <ServicesProvider services={s}>
      <DiagramEditorPreload />
    </ServicesProvider>,
  );
}

/** Lets the tree load and the preload's delay and idle callback pass. */
async function settle() {
  for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(2000));
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('DiagramEditorPreload', () => {
  it('boots the editor in the background once the repository with diagrams has loaded (setting on by default)', async () => {
    const { s, warmUp } = setup();
    expect(s.diagrams.editorIsolated).toBe(true);
    expect(s.settings.value.get().diagramEditorPreload).toBe(true);
    mount(s);
    expect(warmUp).not.toHaveBeenCalled();
    await settle();
    expect(warmUp).toHaveBeenCalledWith({ dark: false });
  });

  it('with the setting off it does not boot, and turning it off drops a preloaded editor', async () => {
    const { s, warmUp, coolDown } = setup();
    await s.settings.update({ diagramEditorPreload: false });
    mount(s);
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
    expect(coolDown).toHaveBeenCalled();

    await act(() => s.settings.update({ diagramEditorPreload: true }));
    await settle();
    expect(warmUp).toHaveBeenCalledTimes(1);
    coolDown!.mockClear();
    await act(() => s.settings.update({ diagramEditorPreload: false }));
    expect(coolDown).toHaveBeenCalledTimes(1);
  });

  it('never boots on idle where the editor shares the page (same origin, dev:web): that held typing for over a second', async () => {
    const { s, warmUp } = setup({ isolated: false });
    expect(s.diagrams.editorIsolated).toBe(false);
    mount(s);
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
    // Nor when the setting is turned on again, or the tree changes.
    await act(() => s.settings.update({ diagramEditorPreload: false }));
    await act(() => s.settings.update({ diagramEditorPreload: true }));
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
  });

  it('a theme change reboots a warm editor with the new theme on idle where it has its own process (desktop)', async () => {
    const { s, pool, warmUp } = setup({ isolated: true });
    vi.spyOn(pool!, 'warm', 'get').mockReturnValue(true);
    mount(s);
    await settle();
    warmUp!.mockClear();
    await act(() => s.settings.update({ theme: 'dark' }));
    await settle();
    expect(warmUp).toHaveBeenCalledTimes(1);
    expect(warmUp).toHaveBeenCalledWith({ dark: true });
  });

  it('where the editor shares the page, nothing reboots a warm (or failed) editor on idle: not a theme change, the setting or a new tree', async () => {
    const { s, pool, warmUp, coolDown } = setup({ isolated: false });
    vi.spyOn(pool!, 'warm', 'get').mockReturnValue(true);
    mount(s);
    await settle();
    await act(() => s.settings.update({ theme: 'dark' }));
    await settle();
    await act(() => s.settings.update({ diagramEditorPreload: false }));
    await act(() => s.settings.update({ diagramEditorPreload: true }));
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
    // Turning the setting off still drops an instance that was never opened.
    expect(coolDown).toHaveBeenCalled();
  });

  it('a theme change boots no cold editor where it shares the page (never opened, never warmed on hover)', async () => {
    const { s, warmUp } = setup({ isolated: false });
    mount(s);
    await settle();
    await act(() => s.settings.update({ theme: 'dark' }));
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
  });

  it('does not boot in an open repository without diagram files, and boots once one is listed again', async () => {
    const { s, warmUp } = setup();
    const tree = s.workspace.tree.get()!;
    expect(tree.titlesComplete).toBe(true);
    const store = new ValueStore<TreeSnapshot | null>({ ...tree, nodes: new Map([...tree.nodes].filter(([, n]) => !isDiagramPath(n.path))) });
    expect(store.get()!.nodes.size).toBeGreaterThan(1);
    expect(treeHasDiagrams(store.get()!)).toBe(false);
    // The mock cannot delete assets: these services list the repository without its diagram.
    mount({ ...s, workspace: { ...s.workspace, tree: store } });
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
    act(() => store.set(tree));
    await settle();
    expect(warmUp).toHaveBeenCalledTimes(1);
  });

  it('does not boot in a read-only repository (the web app: read-only clones and local folders)', async () => {
    const { s, warmUp } = setup({ isolated: true, readOnly: true });
    expect(s.repositories.current.get()?.readOnlyReason).toBeTruthy();
    mount(s);
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
  });

  it('never boots on idle in the web app, even where the sandbox origin isolates the editor: draw.io loads on first use (F58)', async () => {
    const { s, warmUp } = setup({ isolated: true, web: true });
    expect(s.diagrams.editorIsolated).toBe(true);
    mount(s);
    await settle();
    expect(warmUp).not.toHaveBeenCalled();
  });

  it('waits for a repository, and does nothing without a bundled editor', async () => {
    const closed = setup({ repository: false });
    mount(closed.s);
    await settle();
    expect(closed.warmUp).not.toHaveBeenCalled();
    cleanup();

    const none = setup({ drawio: false });
    expect(none.pool).toBeNull();
    mount(none.s);
    await settle();
  });
});

describe('warmDiagramEditorOnIntent (hover on "Edit diagram" or on a diagram in a page, T26)', () => {
  it('boots the editor where it shares the page, once, and not where it has its own process, in a read-only repository or with the setting off', async () => {
    const shared = setup({ isolated: false });
    await settle();
    warmDiagramEditorOnIntent(shared.s);
    expect(shared.warmUp).toHaveBeenCalledWith({ dark: false });

    const isolated = setup({ isolated: true });
    await settle();
    warmDiagramEditorOnIntent(isolated.s);
    expect(isolated.warmUp).not.toHaveBeenCalled();

    // The web app has no idle preload, so the pointer warms an isolated editor up too (T26, F58).
    const web = setup({ isolated: true, web: true });
    await settle();
    warmDiagramEditorOnIntent(web.s);
    expect(web.warmUp).toHaveBeenCalledWith({ dark: false });

    const readOnly = setup({ isolated: false, readOnly: true });
    await settle();
    expect(readOnly.s.repositories.current.get()?.readOnlyReason).toBeTruthy();
    warmDiagramEditorOnIntent(readOnly.s);
    expect(readOnly.warmUp).not.toHaveBeenCalled();

    const off = setup({ isolated: false });
    await settle();
    await off.s.settings.update({ diagramEditorPreload: false });
    warmDiagramEditorOnIntent(off.s);
    expect(off.warmUp).not.toHaveBeenCalled();
  });
});
