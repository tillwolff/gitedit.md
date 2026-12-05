import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDiagramPath } from '@gitedit/drawio';
import { ValueStore } from '@gitedit/platform';
import { Button } from '@gitedit/ui';
import type { TreeSnapshot } from '@gitedit/workspace';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { AppServices } from '../services/types';
import { diagramEditorPool } from './editorPool';
import { treeHasDiagrams, useWarmDiagramEditor } from './useWarmDiagramEditor';

/**
 * These services with the draw.io files left out of the open repository's tree (the mock cannot delete assets), and a
 * function that lists them again.
 */
function withoutDiagrams(s: AppServices) {
  const tree = s.workspace.tree.get()!;
  const store = new ValueStore<TreeSnapshot | null>({ ...tree, nodes: new Map([...tree.nodes].filter(([, n]) => !isDiagramPath(n.path))) });
  const services: AppServices = { ...s, workspace: { ...s.workspace, tree: store } };
  return { services, restore: () => store.set(tree) };
}

/**
 * Warming the draw.io editor on the first hover or focus of an "Edit diagram" action (IMPLEMENTATION 3.9 "Start-up",
 * D-30): the preload where the editor's frame shares the page's main thread (dev:web), instead of on idle.
 */
function setup(o: { isolated?: boolean; repository?: boolean } = {}) {
  const s = createMockServices({
    startWithRepository: o.repository ?? true,
    latencyMs: 0,
    drawioBase: '/__drawio/31.5.3/',
    ...(o.isolated ? { drawioIsolated: true } : {}),
  });
  const pool = diagramEditorPool(s)!;
  // A warm-up leaves an instance in the pool, as the real one does (booting, ready or failed).
  let warm = false;
  vi.spyOn(pool, 'warm', 'get').mockImplementation(() => warm);
  vi.spyOn(pool, 'coolDown').mockImplementation(() => {
    warm = false;
  });
  const warmUp = vi.spyOn(pool, 'warmUp').mockImplementation(() => {
    warm = true;
  });
  return { s, pool, warmUp };
}

function EditAction() {
  const warm = useWarmDiagramEditor();
  return (
    <Button hint="Press to edit overview.drawio.svg" {...warm} onPress={() => {}}>
      Edit diagram
    </Button>
  );
}

function mount(s: AppServices) {
  render(
    <ServicesProvider services={s}>
      <button type="button">Before</button>
      <EditAction />
    </ServicesProvider>,
  );
  return screen.getByRole('button', { name: 'Edit diagram' });
}

afterEach(() => {
  cleanup();
});

describe('useWarmDiagramEditor', () => {
  it('warms the editor on the first hover, once, with the app theme', async () => {
    const user = userEvent.setup();
    const { s, warmUp } = setup();
    expect(s.diagrams.editorIsolated).toBe(false);
    const edit = mount(s);
    expect(warmUp).not.toHaveBeenCalled();
    await user.hover(edit);
    expect(warmUp).toHaveBeenCalledTimes(1);
    expect(warmUp).toHaveBeenCalledWith({ dark: false });
    // Not again while the pool holds the instance (the next hover or focus).
    await user.unhover(edit);
    await user.hover(edit);
    await user.click(edit);
    expect(warmUp).toHaveBeenCalledTimes(1);
  });

  it('warms the editor on the first keyboard focus, in the theme of the moment', async () => {
    const user = userEvent.setup();
    const { s, warmUp } = setup();
    await s.settings.update({ theme: 'dark' });
    const edit = mount(s);
    await user.tab();
    expect(warmUp).not.toHaveBeenCalled();
    await user.tab();
    expect(document.activeElement).toBe(edit);
    expect(warmUp).toHaveBeenCalledTimes(1);
    expect(warmUp).toHaveBeenCalledWith({ dark: true });
  });

  it('does nothing where the editor is isolated (the idle preload covers it), with the setting off, or without a repository', async () => {
    const user = userEvent.setup();
    const isolated = setup({ isolated: true });
    await user.hover(mount(isolated.s));
    expect(isolated.warmUp).not.toHaveBeenCalled();
    cleanup();

    const off = setup();
    await off.s.settings.update({ diagramEditorPreload: false });
    const edit = mount(off.s);
    await user.hover(edit);
    expect(off.warmUp).not.toHaveBeenCalled();
    // Turned on later: the next hover warms it.
    await off.s.settings.update({ diagramEditorPreload: true });
    await user.unhover(edit);
    await user.hover(edit);
    expect(off.warmUp).toHaveBeenCalledTimes(1);
    cleanup();

    // No open repository: no tree, so no diagrams.
    const closed = setup({ repository: false });
    await user.hover(mount(closed.s));
    expect(closed.warmUp).not.toHaveBeenCalled();
  });

  it('does nothing in an open repository without diagram files, and warms once one is listed again', async () => {
    const user = userEvent.setup();
    const { s, warmUp } = setup();
    const { services, restore } = withoutDiagrams(s);
    const tree = services.workspace.tree.get()!;
    expect(tree.nodes.size).toBeGreaterThan(1);
    expect(treeHasDiagrams(tree)).toBe(false);
    const edit = mount(services);
    await user.hover(edit);
    await user.click(edit);
    expect(warmUp).not.toHaveBeenCalled();
    // The same repository with its diagram listed again: the next hover warms it.
    restore();
    await user.unhover(edit);
    await user.hover(edit);
    expect(warmUp).toHaveBeenCalledTimes(1);
  });

  it('warms again on hover once the instance was dropped (the setting turned off and on, or used up)', async () => {
    const user = userEvent.setup();
    const { s, pool, warmUp } = setup();
    const edit = mount(s);
    await user.hover(edit);
    expect(warmUp).toHaveBeenCalledTimes(1);
    pool.coolDown();
    await user.unhover(edit);
    await user.hover(edit);
    expect(warmUp).toHaveBeenCalledTimes(2);
  });

  it('leaves a warm editor alone', async () => {
    const user = userEvent.setup();
    const { s, pool, warmUp } = setup();
    vi.spyOn(pool, 'warm', 'get').mockReturnValue(true);
    await user.hover(mount(s));
    expect(warmUp).not.toHaveBeenCalled();
  });

  it('does nothing without a bundled editor', async () => {
    const user = userEvent.setup();
    // `drawioIsolated` without a draw.io base: never isolated, so the hook reaches the missing pool.
    const s = createMockServices({ startWithRepository: true, latencyMs: 0, drawioIsolated: true });
    expect(s.diagrams.editorIsolated).toBe(false);
    expect(diagramEditorPool(s)).toBeNull();
    await user.hover(mount(s));
  });
});
