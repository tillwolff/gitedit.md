import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useBranchSwitchStore } from '../dialogs/branch/flow';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { AppShell } from './AppShell';
import { AppearanceSync, TREE_WIDTH_MAX, TREE_WIDTH_MIN, clampTreeWidth } from './Appearance';

function renderShell() {
  const services = createMockServices({ startWithRepository: true });
  render(
    <ServicesProvider services={services}>
      <AppearanceSync />
      <AppShell side={<div>side</div>}>main</AppShell>
    </ServicesProvider>,
  );
  return { services, handle: screen.getByRole('separator', { name: 'Side panel width' }) };
}

const treeWidth = (services: ReturnType<typeof createMockServices>) => services.settings.value.get().treeWidth;
const cssWidth = () => document.documentElement.style.getPropertyValue('--ge-tree-width');

describe('AppShell side panel divider (Main.md §2.1: 280 is the minimum)', () => {
  beforeEach(() => {
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
    window.innerWidth = 1440;
  });
  afterEach(() => {
    cleanup();
    document.documentElement.style.removeProperty('--ge-tree-width');
  });

  it('clamps the stored width to the design width and the maximum', () => {
    expect(clampTreeWidth(100)).toBe(TREE_WIDTH_MIN);
    expect(clampTreeWidth(10_000)).toBe(TREE_WIDTH_MAX);
    expect(clampTreeWidth(Number.NaN)).toBe(TREE_WIDTH_MIN);
    expect(clampTreeWidth(333.4)).toBe(333);
  });

  it('starts at the design width and exposes it as a separator value', () => {
    const { handle } = renderShell();
    expect(handle.getAttribute('aria-valuenow')).toBe('280');
    expect(handle.getAttribute('aria-valuemin')).toBe('280');
    expect(cssWidth()).toBe('280px');
  });

  it('widens while dragging and stores the width when the drag ends, never below 280', async () => {
    const { services, handle } = renderShell();
    fireEvent.pointerDown(handle, { button: 0, clientX: 280, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 400, pointerId: 1 });
    expect(cssWidth()).toBe('400px');
    expect(treeWidth(services)).toBe(280);
    fireEvent.pointerUp(handle, { clientX: 400, pointerId: 1 });
    await act(async () => {});
    expect(treeWidth(services)).toBe(400);
    expect(handle.getAttribute('aria-valuenow')).toBe('400');

    fireEvent.pointerDown(handle, { button: 0, clientX: 400, pointerId: 2 });
    fireEvent.pointerMove(handle, { clientX: 0, pointerId: 2 });
    fireEvent.pointerUp(handle, { clientX: 0, pointerId: 2 });
    await act(async () => {});
    expect(treeWidth(services)).toBe(280);
    expect(cssWidth()).toBe('280px');
  });

  it('keeps room for the main column in a narrow window', async () => {
    window.innerWidth = 800;
    const { services, handle } = renderShell();
    fireEvent.pointerDown(handle, { button: 0, clientX: 280, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 900, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 900, pointerId: 1 });
    await act(async () => {});
    expect(treeWidth(services)).toBe(400);
  });

  it('moves with the arrow keys, Home and End, and a double-click goes back to 280', async () => {
    const { services, handle } = renderShell();
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    await act(async () => {});
    expect(treeWidth(services)).toBe(296);
    fireEvent.keyDown(handle, { key: 'End' });
    await act(async () => {});
    expect(treeWidth(services)).toBe(TREE_WIDTH_MAX);
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    await act(async () => {});
    expect(treeWidth(services)).toBe(TREE_WIDTH_MAX - 16);
    fireEvent.keyDown(handle, { key: 'Home' });
    await act(async () => {});
    expect(treeWidth(services)).toBe(TREE_WIDTH_MIN);
    await act(async () => services.settings.update({ treeWidth: 500 }));
    fireEvent.doubleClick(handle);
    await act(async () => {});
    expect(treeWidth(services)).toBe(TREE_WIDTH_MIN);
  });
});

describe('AppShell Problems panel slot (FR-CHECK-05, Problems board)', () => {
  beforeEach(() => {
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
  });
  afterEach(() => {
    cleanup();
    useBranchSwitchStore.setState({ running: null });
  });

  it('puts the open panel at the bottom of the main column, above the status bar, and makes it inert while a branch opens', async () => {
    const services = createMockServices({ startWithRepository: true, seedProblems: true });
    render(
      <ServicesProvider services={services}>
        <AppShell>
          <div data-testid="screen-content">main</div>
        </AppShell>
      </ServicesProvider>,
    );
    expect(screen.queryByTestId('problems-panel')).toBeNull();
    await act(() => services.settings.update({ problemsPanel: { open: true, height: 280 } }));
    const panel = screen.getByTestId('problems-panel');
    const main = screen.getByRole('main');
    // The board: the tree keeps the full height; the panel follows the screen's content, with its divider above it.
    expect(panel.parentElement).toBe(main);
    expect(main.lastElementChild).toBe(panel);
    expect(panel.previousElementSibling).toBe(screen.getByRole('separator', { name: 'Problems panel height' }));
    expect(screen.getByTestId('screen-content').compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.compareDocumentPosition(screen.getByRole('contentinfo', { name: 'Status' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.closest('[inert]')).toBeNull();
    act(() => useBranchSwitchStore.setState({ running: { target: 'main', phase: 'switching' } }));
    expect(panel.closest('[inert]')).toBe(document.querySelector('.ge-frame__top'));
  });
});
