import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { createMockServices } from '../../services/mock/index';
import { parseLocation } from '../../router';
import { takeFocusOnOpen } from '../../shell/pageModes';
import { StructureHost } from './StructureHost';
import { convertToLeaf, deleteNode, duplicateNode, newPageFrom, openNewPage } from './actions';
import type { AppliedEditView, EditPlanView } from '../../services/types';
import { followAiEdit, mapPathThroughPlan, runEdit, structureToasts } from './flow';
import { moveChoices } from './MoveDialog';
import { useStructureStore } from './store';
import { targetFromNode } from './flow';

function mount() {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
  render(
    <ServicesProvider services={services}>
      <StructureHost />
    </ServicesProvider>,
  );
  return services;
}
const nodeOf = (services: ReturnType<typeof mount>, id: string) => {
  const tree = services.workspace.tree.get()!;
  return { tree, node: tree.nodes.get(id)! };
};

describe('Structural dialogs and the WorkspaceEdit flow (FR-TREE-05..09, IMPLEMENTATION 3.8)', () => {
  beforeEach(() => {
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
    useStructureStore.setState({ dialog: null });
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
  });
  afterEach(() => cleanup());

  it('shows service notifications without an undo action as toasts, but leaves failed tasks to their flow', async () => {
    const services = mount();
    const emitter = services.notifications as unknown as { emit(n: { id: string; kind: string; message: string; action?: object }): void };
    act(() => emitter.emit({ id: 'n1', kind: 'warning', message: 'Your changes set aside on docs/x could not be put back.' }));
    act(() => emitter.emit({ id: 'n2', kind: 'error', message: 'Push failed', action: { label: 'Retry', kind: 'retry-task', targetId: 't1' } }));
    expect(await screen.findByText('Your changes set aside on docs/x could not be put back.')).toBeTruthy();
    expect(screen.queryByText('Push failed')).toBeNull();
  });

  it('a notice of set-aside changes kept in a stash entry offers to put them back; one of changes back over others opens Changes (FR-GIT-04)', async () => {
    // Regression: the notice named the stash entry that keeps the changes, but nothing offered to put them back.
    const services = mount();
    const before = services.git.changes.get()!.summary.changeCount;
    services.mock.keepSetAsideOnNextSwitch();
    const err = (await services.git.checkout({ name: 'main', localChanges: 'stash' }).result.catch((e: unknown) => e)) as {
      details: { stash: { oid: string } };
    };
    const emitter = services.notifications as unknown as { emit(n: object): void };
    const message = 'Your set-aside changes could not be put back automatically: Locked. They are kept in the stash "x".';
    act(() =>
      emitter.emit({ id: 'n1', kind: 'warning', message, action: { label: 'Put my changes back', kind: 'restore-stash', targetId: err.details.stash.oid } }),
    );
    await screen.findByText(message);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Put my changes back' }));
    await waitFor(() => expect(services.git.changes.get()!.summary.changeCount).toBe(before));
    expect(await screen.findByText('Your changes are back')).toBeTruthy();

    const back = 'Your changes on docs/x are back, but some overlap changes made since.';
    act(() => emitter.emit({ id: 'n2', kind: 'warning', message: back, action: { label: 'Review changes', kind: 'open-changes', targetId: '' } }));
    await screen.findByText(back);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Review changes' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'changes' });
  });

  it('clears the toasts (errors stay until dismissed) when another repository opens or the repository closes', async () => {
    const services = mount();
    const emitter = services.notifications as unknown as { emit(n: { id: string; kind: string; message: string }): void };
    act(() => emitter.emit({ id: 'n1', kind: 'error', message: 'Committed 7b59bb5, but the push failed.' }));
    expect(await screen.findByText('Committed 7b59bb5, but the push failed.')).toBeTruthy();
    // Something about this repository (a branch switch, a refresh) leaves it alone.
    const current = services.repositories.current as unknown as { get(): { id: string } | null; set(v: unknown): void };
    const repo = current.get()!;
    act(() => current.set({ ...repo }));
    expect(structureToasts.visibleToasts).toHaveLength(1);
    act(() => current.set({ ...repo, id: 'another-repository' }));
    expect(structureToasts.visibleToasts).toHaveLength(0);
    act(() => emitter.emit({ id: 'n2', kind: 'error', message: 'A failed restore.' }));
    await screen.findByText('A failed restore.');
    act(() => current.set(null));
    expect(structureToasts.visibleToasts).toHaveLength(0);
  });

  it('New page: the file name follows the title, applies without a preview and opens the page in Edit', async () => {
    const user = userEvent.setup();
    const services = mount();
    const { tree } = nodeOf(services, 'docs/guides/');
    act(() => openNewPage(tree, 'docs/guides'));
    const dialog = await screen.findByRole('dialog', { name: 'New page in guides/' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Title' }), 'Rollback plan');
    expect(dialog.textContent).toContain('Creates guides/rollback-plan.md');
    await user.click(within(dialog).getByRole('button', { name: 'Create page' }));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/rollback-plan.md', mode: 'edit' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy();
    // Its editor takes the keyboard focus when it opens (not the button that opened the dialog).
    expect(takeFocusOnOpen('docs/guides/rollback-plan.md')).toBe(true);
  });

  it('New page validates the file name inline', async () => {
    const user = userEvent.setup();
    const services = mount();
    const { tree, node } = nodeOf(services, 'docs/guides/testing.md');
    act(() => newPageFrom(tree, node));
    const dialog = await screen.findByRole('dialog', { name: 'New page in guides/' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Title' }), 'X');
    const name = within(dialog).getByRole('textbox', { name: 'File name' });
    await user.clear(name);
    await user.type(name, 'bad:name?.md');
    expect(dialog.textContent).toContain('This file name is not valid on every system.');
  });

  it('Undo from the toast reverts the edit and returns to where the user was', async () => {
    const user = userEvent.setup();
    const services = mount();
    const { node } = nodeOf(services, 'docs/guides/deploy.md');
    await act(() => duplicateNode(services, node));
    const copy = parseLocation(location.hash).route;
    expect(copy).toMatchObject({ screen: 'page' });
    expect((copy as { path: string }).path).not.toBe('docs/guides/deploy.md');
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/deploy.md', mode: 'read' }));
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.has((copy as { path: string }).path)).toBe(false));
  });

  it('Cancel in the preview discards the plan and changes nothing', async () => {
    const user = userEvent.setup();
    const services = mount();
    const discard = vi.spyOn(services.workspace, 'discardPlan');
    await act(() => runEdit(services, { kind: 'move', source: 'docs/glossary.md', targetFolder: 'docs/guides', before: null }));
    const preview = await screen.findByRole('dialog');
    expect(within(preview).getByRole('list', { name: 'Files that will change' }).textContent).toContain('guides/glossary.md');
    await user.click(within(preview).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
    expect(services.workspace.tree.get()!.nodes.has('docs/glossary.md')).toBe(true);
  });

  it('an apply error shows a toast with "Try again" for a stale plan', async () => {
    const services = mount();
    services.mock.failNext('workspace.apply', 'STALE_PLAN', 'The files changed since this edit was planned.');
    await act(() => runEdit(services, { kind: 'duplicate', page: 'docs/glossary.md' }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('FR-TREE-08: deleting the last child of a folder page offers to convert it back to a page', async () => {
    const user = userEvent.setup();
    const services = mount();
    const plan = vi.spyOn(services.workspace, 'plan');
    for (const id of ['docs/runbooks/database-failover.md', 'docs/runbooks/incident-response.md']) {
      const { tree, node } = nodeOf(services, id);
      act(() => deleteNode(tree, node));
      const dialog = await screen.findByRole('alertdialog', { name: /^Delete “/ });
      await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Delete page' }).getAttribute('disabled')).toBeNull());
      await user.click(within(dialog).getByRole('button', { name: 'Delete page' }));
      await waitFor(() => expect(services.workspace.tree.get()!.nodes.has(id)).toBe(false));
      await waitFor(() => expect(screen.queryByRole('alertdialog', { name: /^Delete “/ })).toBeNull());
    }
    const offer = await screen.findByRole('dialog', { name: 'Runbooks has no child pages left' });
    expect(offer.textContent).toContain('runbooks/README.md becomes runbooks.md');
    await user.click(within(offer).getByRole('button', { name: 'Convert to page' }));
    await waitFor(() => expect(plan).toHaveBeenCalledWith({ kind: 'toLeafPage', folderPage: 'docs/runbooks/README.md' }));
  });

  it('Convert to page is offered from the menus only for a childless folder page', async () => {
    const services = mount();
    const { tree, node } = nodeOf(services, 'docs/runbooks/');
    act(() => convertToLeaf(tree, node));
    expect(useStructureStore.getState().dialog).toBeNull();
  });

  it('Move choices exclude the node itself and its subtree and mark the current folder', () => {
    const services = createMockServices({ startWithRepository: true });
    const tree = services.workspace.tree.get()!;
    const arch = targetFromNode(tree.nodes.get('docs/architecture/')!, tree);
    const choices = moveChoices(tree, arch);
    expect(choices[0]!.kind).toBe('home');
    expect(choices.find((c) => c.folder === 'docs/architecture')).toBeUndefined();
    expect(choices.find((c) => c.folder === 'docs')?.current).toBe(true);
    const deploy = targetFromNode(tree.nodes.get('docs/guides/deploy.md')!, tree);
    expect(moveChoices(tree, deploy).find((c) => c.folder === 'docs/guides')?.current).toBe(true);
  });

  it('Move to… moves without a position, so the folder keeps its order (FR-TREE-04)', async () => {
    // Regression: the dialog asked for `before: null` (a custom position at the end), which wrote a new order file into
    // a folder sorted alphabetically.
    const user = userEvent.setup();
    const services = mount();
    const plan = vi.spyOn(services.workspace, 'plan');
    const { tree, node } = nodeOf(services, 'docs/guides/testing.md');
    act(() => useStructureStore.setState({ dialog: { kind: 'move', target: targetFromNode(node, tree) } }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('option', { name: /Runbooks/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Move here' }));
    await waitFor(() => expect(plan).toHaveBeenCalled());
    expect(plan.mock.calls[0]![0]).toStrictEqual({ kind: 'move', source: 'docs/guides/testing.md', targetFolder: 'docs/runbooks' });
  });

  it('Move to… says so when the page left the tree while the dialog was open, instead of a Move here that does nothing', async () => {
    // Regression: the dialog opened for a page whose rename was just undone; the tree then dropped that node, and Move
    // here stayed enabled but returned without a word (flows-edit e2e on a loaded PC).
    const user = userEvent.setup();
    const services = mount();
    const plan = vi.spyOn(services.workspace, 'plan');
    const { tree, node } = nodeOf(services, 'docs/guides/testing.md');
    const renamed = { ...targetFromNode(node, tree), nodeId: 'docs/guides/testing-guide.md', path: 'docs/guides/testing-guide.md', name: 'testing-guide.md' };
    act(() => useStructureStore.setState({ dialog: { kind: 'move', target: renamed } }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('“Testing” was moved, renamed or deleted meanwhile. Close this and pick it again in the page tree.');
    await user.click(within(dialog).getByRole('option', { name: /Runbooks/ }));
    const moveHere = within(dialog).getByRole('button', { name: 'Move here' });
    expect((moveHere as HTMLButtonElement).disabled).toBe(true);
    await user.click(moveHere);
    expect(plan).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('maps the current page through moved files and folders', () => {
    const plan = {
      files: [
        { path: 'docs/ops/runbooks', from: 'docs/runbooks', change: 'move' as const, isAsset: false },
        { path: 'docs/guides/release.md', from: 'docs/guides/deploy.md', change: 'move' as const, isAsset: false },
      ],
    } as unknown as Parameters<typeof mapPathThroughPlan>[0];
    expect(mapPathThroughPlan(plan, 'docs/guides/deploy.md')).toBe('docs/guides/release.md');
    expect(mapPathThroughPlan(plan, 'docs/runbooks/README.md')).toBe('docs/ops/runbooks/README.md');
    expect(mapPathThroughPlan(plan, 'docs/glossary.md')).toBeNull();
  });

  it('follows an AI rename keeping the rest of the route: the revision on History, the mode and section of a page (FR-AI-24)', () => {
    const plan = { files: [{ path: 'docs/guides/release.md', from: 'docs/guides/deploy.md', change: 'move', isAsset: false }] } as unknown as EditPlanView;
    const sha = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    history.replaceState(null, '', `#/history?path=docs%2Fguides%2Fdeploy.md&sha=${sha}`);
    followAiEdit(plan, { id: 'applied-history' } as AppliedEditView, null);
    // Regression: the revision was dropped, and History selected the newest commit instead of the one on screen.
    expect(parseLocation(location.hash).route).toEqual({ screen: 'history', path: 'docs/guides/release.md', sha });
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=source&anchor=deploy-steps');
    followAiEdit(plan, { id: 'applied-page' } as AppliedEditView, null);
    expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/release.md', mode: 'source', anchor: 'deploy-steps' });
  });
});
