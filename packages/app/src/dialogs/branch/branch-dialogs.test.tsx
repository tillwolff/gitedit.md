import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, ValueStore, runTask } from '@gitedit/platform';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import { BranchDialogHost, resetStartChangeOffers } from './BranchDialogHost';
import { parseLocation } from '../../router';
import { branchToasts, gitErrorToast, requestSwitchBranch, switchBranch, switchErrorToast, useBranchSwitchStore, type BranchSwitchProgress } from './flow';
import { openBranchDialog, openStartChange, useBranchDialogStore } from './store';

function renderHost(services: MockAppServices) {
  return render(
    <ServicesProvider services={services}>
      <BranchDialogHost />
    </ServicesProvider>,
  );
}

const toastTitles = () => branchToasts.visibleToasts.map((t) => t.content.title);
const input = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement;
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

beforeEach(() => {
  history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read');
  for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
  useBranchDialogStore.setState({ dialog: null });
  resetStartChangeOffers();
});
afterEach(() => cleanup());

describe('New branch (FR-GIT-04, FR-GIT-05 prefix)', () => {
  it('prefills the configured prefix, validates, creates and switches', async () => {
    const services = createMockServices({ startWithRepository: true });
    const create = vi.spyOn(services.git, 'createBranch');
    renderHost(services);
    act(() => openBranchDialog({ kind: 'new-branch' }));
    const field = await waitFor(() => input('Branch name'));
    expect(field.value).toBe('docs/');
    expect(screen.getByText('Branches in this repository start with docs/')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Create branch' }).hasAttribute('disabled') ||
        screen.getByRole('button', { name: 'Create branch' }).getAttribute('data-disabled'),
    ).toBeTruthy();

    type(field, 'docs/adr-template');
    expect(await screen.findByText('A branch named docs/adr-template already exists.')).toBeTruthy();
    type(field, 'docs/bad name');
    expect(await screen.findByText(/Branch names cannot contain spaces/)).toBeTruthy();

    type(field, 'docs/glossary-cleanup');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create branch' }).getAttribute('data-disabled')).toBeNull());
    // Work in progress → the carry / stash choice.
    fireEvent.click(await screen.findByRole('radio', { name: 'Stash them here and open the branch clean' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));
    await waitFor(() => expect(useBranchDialogStore.getState().dialog).toBeNull());
    expect(create).toHaveBeenCalledWith({ name: 'docs/glossary-cleanup', checkout: true, localChanges: 'stash' });
    expect(services.git.state.get()?.branch).toBe('docs/glossary-cleanup');
    expect(toastTitles()).toContain('Created docs/glossary-cleanup');
  });

  it('can create without switching', async () => {
    const services = createMockServices({ startWithRepository: true });
    const create = vi.spyOn(services.git, 'createBranch');
    renderHost(services);
    act(() => openBranchDialog({ kind: 'new-branch', initialName: 'docs/later' }));
    await waitFor(() => input('Branch name'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Switch to the new branch' }));
    expect(screen.queryByRole('radio')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create branch' }).getAttribute('data-disabled')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'docs/later', checkout: false }));
    expect(services.git.state.get()?.branch).toBe('docs/deploy-guide');
  });

  it('shows BRANCH_EXISTS from git at the field', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('git.createBranch', 'BRANCH_EXISTS', 'A branch named docs/x already exists.');
    renderHost(services);
    act(() => openBranchDialog({ kind: 'new-branch', initialName: 'docs/x' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create branch' }).getAttribute('data-disabled')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));
    expect(await screen.findByText('A branch named docs/x already exists.')).toBeTruthy();
    expect(useBranchDialogStore.getState().dialog).not.toBeNull();
  });
});

describe('Start a change (FR-GIT-05)', () => {
  async function onMain(services: MockAppServices) {
    await services.git.checkout({ name: 'main', localChanges: 'carry' }).result;
    expect(services.git.state.get()?.currentIsProtected).toBe(true);
  }

  it('is offered once when editing a protected branch and moves the edits to a prefixed branch', async () => {
    const services = createMockServices({ startWithRepository: true });
    await onMain(services);
    const create = vi.spyOn(services.git, 'createBranch');
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=edit');
    renderHost(services);
    const dialog = await screen.findByTestId('dialog-start-change');
    expect(dialog.textContent).toContain('main is protected.');
    const field = input('Name your change');
    expect(field.value).toBe('docs/deploy-to-production');
    expect(within(dialog).getByRole('button', { name: 'Keep editing on main' })).toBeTruthy();
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Start change' }).getAttribute('data-disabled')).toBeNull());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start change' }));
    await waitFor(() => expect(useBranchDialogStore.getState().dialog).toBeNull());
    expect(create).toHaveBeenCalledWith({ name: 'docs/deploy-to-production', checkout: true, localChanges: 'carry' });
    expect(services.git.state.get()?.branch).toBe('docs/deploy-to-production');
    expect(toastTitles()).toContain('You are on docs/deploy-to-production');
  });

  it('"Keep editing on main" dismisses it for the session', async () => {
    const services = createMockServices({ startWithRepository: true });
    await onMain(services);
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=edit');
    const view = renderHost(services);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing on main' }));
    await waitFor(() => expect(screen.queryByTestId('dialog-start-change')).toBeNull());
    view.unmount();
    renderHost(services);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('dialog-start-change')).toBeNull();
  });

  it('is offered again for the main of another repository opened in the same window', async () => {
    const services = createMockServices({ startWithRepository: true });
    await onMain(services);
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=edit');
    const view = renderHost(services);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing on main' }));
    await waitFor(() => expect(screen.queryByTestId('dialog-start-change')).toBeNull());
    view.unmount();
    // Another repository, also on its protected main.
    const other = createMockServices({ startWithRepository: true });
    await onMain(other);
    const current = other.repositories.current.get()!;
    Object.defineProperty(other.repositories, 'current', { value: new ValueStore({ ...current, id: 'another-repository' }) });
    renderHost(other);
    expect((await screen.findByTestId('dialog-start-change')).textContent).toContain('main is protected.');
  });

  it('is not offered in Read mode or on an unprotected branch', async () => {
    const services = createMockServices({ startWithRepository: true });
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=edit');
    renderHost(services);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('dialog-start-change')).toBeNull();
  });

  it('follows the app-wide mode when the URL names none: not offered while reading, offered once Edit is on', async () => {
    const services = createMockServices({ startWithRepository: true });
    await services.settings.update({ pageMode: 'read' });
    await onMain(services);
    // Pages opened from the tree carry no mode: they show in the app-wide mode (FR-EDIT-01).
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md');
    renderHost(services);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('dialog-start-change')).toBeNull();
    await act(() => services.settings.update({ pageMode: 'edit' }));
    expect(await screen.findByTestId('dialog-start-change')).toBeTruthy();
  });

  it('opens from a refused push with the push wording', async () => {
    const services = createMockServices({ startWithRepository: true });
    await onMain(services);
    renderHost(services);
    act(() => openStartChange({ reason: 'push' }));
    const dialog = await screen.findByTestId('dialog-start-change');
    expect(dialog.textContent).toContain('main is protected, so the push was refused.');
    expect(input('Name your change').value).toBe('docs/my-change');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });
});

describe('Switch prompt (FR-GIT-04)', () => {
  it('asks when there is work in progress, then switches with the choice', async () => {
    const services = createMockServices({ startWithRepository: true });
    const checkout = vi.spyOn(services.git, 'checkout');
    renderHost(services);
    await act(async () => requestSwitchBranch(services, 'docs/adr-template'));
    const dialog = await screen.findByTestId('dialog-switch-branch');
    expect(within(dialog).getByRole('heading').textContent).toBe('Open docs/adr-template?');
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Stash them here and open the branch clean' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open docs/adr-template' }));
    await waitFor(() => expect(checkout).toHaveBeenCalledWith({ name: 'docs/adr-template', localChanges: 'stash' }));
    await waitFor(() => expect(useBranchDialogStore.getState().dialog).toBeNull());
    expect(toastTitles()).toContain('Opened docs/adr-template');
  });

  it('switches right away without work in progress', async () => {
    const services = createMockServices({ startWithRepository: true });
    vi.spyOn(services.git, 'workInProgress').mockResolvedValue({ uncommittedChanges: 0 });
    renderHost(services);
    await act(async () => requestSwitchBranch(services, 'origin/feature/search-v2'));
    expect(useBranchDialogStore.getState().dialog).toBeNull();
    expect(services.git.state.get()?.branch).toBe('feature/search-v2');
    const toast = branchToasts.visibleToasts.find((t) => t.content.title === 'Opened feature/search-v2');
    expect(toast?.content.description).toBe('Made a local copy of origin/feature/search-v2.');
  });

  it('leaves only stashing when the changes cannot be carried', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('git.checkout', 'DIRTY_WORKTREE', 'Your changes would be overwritten.');
    renderHost(services);
    act(() => openBranchDialog({ kind: 'switch', name: 'main' }));
    const dialog = await screen.findByTestId('dialog-switch-branch');
    await within(dialog).findByRole('radio', { name: 'Take them to the new branch' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open main' }));
    expect(await within(dialog).findByText(/Your changes cannot come along/)).toBeTruthy();
    expect((within(dialog).getByRole('radio', { name: 'Take them to the new branch' }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stash and open main' }));
    await waitFor(() => expect(services.git.state.get()?.branch).toBe('main'));
  });

  it('offers "Put my changes back" when the switch set them aside and failed, and puts them back (regression)', async () => {
    // Regression: the error named the stash entry that keeps the changes, but nothing offered to put them back.
    const services = createMockServices({ startWithRepository: true });
    const before = services.git.changes.get()!.summary.changeCount;
    services.mock.keepSetAsideOnNextSwitch();
    renderHost(services);
    act(() => openBranchDialog({ kind: 'switch', name: 'main' }));
    const dialog = await screen.findByTestId('dialog-switch-branch');
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Stash them here and open the branch clean' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open main' }));
    expect(
      await within(dialog).findByText(/Your local changes were set aside as "Changes set aside on docs\/deploy-guide before switching to main"/),
    ).toBeTruthy();
    expect(services.git.changes.get()!.summary.changeCount).toBe(0);
    expect(services.mock.stashes()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Put my changes back' }));
    await waitFor(() => expect(services.git.changes.get()!.summary.changeCount).toBe(before));
    expect(services.mock.stashes()).toEqual([]);
    expect(toastTitles()).toContain('Your changes are back');
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Put my changes back' })).toBeNull());
    expect(within(dialog).queryByText(/set aside as/)).toBeNull();
    expect(services.git.state.get()?.branch).toBe('docs/deploy-guide');
  });

  // Regression (NFR-11): the focused Put my changes back left with the error it sat under, and the focus fell back to
  // the page body; the next Tab started at the top of the window, outside the dialog.
  it('Put my changes back from the keyboard keeps the focus in the dialog', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.keepSetAsideOnNextSwitch();
    renderHost(services);
    act(() => openBranchDialog({ kind: 'switch', name: 'main' }));
    const dialog = await screen.findByTestId('dialog-switch-branch');
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Stash them here and open the branch clean' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open main' }));
    const button = await within(dialog).findByRole('button', { name: 'Put my changes back' });
    const user = userEvent.setup();
    act(() => button.focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Put my changes back' })).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.closest('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
  });

  it('a switch from anywhere that failed with the changes kept: its toast puts them back first, then offers Retry', async () => {
    const services = createMockServices({ startWithRepository: true });
    const before = services.git.changes.get()!.summary.changeCount;
    services.mock.keepSetAsideOnNextSwitch();
    const err = await switchBranch(services, 'main', { localChanges: 'stash' }).catch((e: unknown) => e);
    const toast = switchErrorToast(services, err, 'main');
    expect(toast).toMatchObject({ title: 'Could not open main', action: { label: 'Put my changes back' }, secondaryAction: { label: 'Retry' } });
    expect(toast.description).toBe(
      'Another app holds a git lock. Wait for it to finish, then retry. Your local changes were set aside as "Changes set aside on docs/deploy-guide before switching to main" and are kept there.',
    );
    act(() => toast.action!.onAction());
    await waitFor(() => expect(services.git.changes.get()!.summary.changeCount).toBe(before));
    expect(toastTitles()).toContain('Your changes are back');
    // Once more (from a second toast): they are back already, so nothing is offered to try again.
    act(() => toast.action!.onAction());
    await waitFor(() => expect(toastTitles()).toContain('Your changes could not be put back'));
    const failed = branchToasts.visibleToasts.find((t) => t.content.title === 'Your changes could not be put back')!.content;
    expect(failed.description).toBe('These set-aside changes are no longer in the stash list: they were put back or removed in another tool.');
    expect(failed.action).toBeUndefined();
  });

  it('switches to the folder of a branch checked out in another worktree, without asking about local work', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    const checkout = vi.spyOn(services.git, 'checkout');
    renderHost(services);
    await act(async () => requestSwitchBranch(services, 'docs/release-notes'));
    expect(useBranchDialogStore.getState().dialog).toBeNull();
    expect(checkout).not.toHaveBeenCalled();
    expect(services.git.state.get()?.branch).toBe('docs/release-notes');
    expect(toastTitles()).toContain('Opened docs/release-notes');
  });

  it('focuses the window that already shows that folder', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    vi.spyOn(services.repositories, 'open').mockResolvedValue({ kind: 'opened-elsewhere', where: 'existing-window' });
    renderHost(services);
    await act(async () => requestSwitchBranch(services, 'docs/release-notes'));
    const toast = branchToasts.visibleToasts.find((t) => t.content.title === 'docs/release-notes is open in another window');
    expect(toast?.content.description).toBe('It is checked out in ~/src/platform-release-notes.');
    expect(services.git.state.get()?.branch).toBe('docs/deploy-guide');
  });

  it('a switch git refuses because of a worktree offers to open that folder', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    vi.spyOn(services.git, 'workInProgress').mockResolvedValue({ uncommittedChanges: 0 });
    // The list was read before another tool checked the branch out elsewhere.
    vi.spyOn(services.git, 'branches').mockRejectedValue(new GitEditError('LOCKED', 'busy'));
    const open = vi.spyOn(services.repositories, 'open');
    renderHost(services);
    await act(async () => requestSwitchBranch(services, 'docs/release-notes'));
    const toast = branchToasts.visibleToasts.find((t) => t.content.title === 'Could not open docs/release-notes');
    expect(toast?.content.action?.label).toBe('Open that folder');
    await act(async () => toast!.content.action!.onAction());
    await waitFor(() => expect(open).toHaveBeenCalledWith('/home/maria/src/platform-release-notes', { replace: true }));
  });
});

describe('Delete branch (FR-GIT-04)', () => {
  it('confirms, and asks again before losing unmerged commits', async () => {
    const services = createMockServices({ startWithRepository: true });
    const del = vi
      .spyOn(services.git, 'deleteBranch')
      .mockRejectedValueOnce(
        new GitEditError('CONFLICT', '"docs/runbook-cleanup" has commits that are not merged anywhere.', { details: { reason: 'unmerged' } }),
      )
      .mockResolvedValueOnce(undefined);
    const onDeleted = vi.fn();
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch: { name: 'docs/runbook-cleanup', ahead: 0, behind: 0, isProtected: false }, onDeleted }));
    const dialog = await screen.findByRole('alertdialog');
    expect(document.activeElement?.textContent).toBe('Cancel');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete branch' }));
    expect(await within(dialog).findByText('Its commits are not merged anywhere')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete anyway' }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('docs/runbook-cleanup'));
    expect(del.mock.calls).toEqual([
      ['docs/runbook-cleanup', { signal: expect.any(AbortSignal) }],
      ['docs/runbook-cleanup', { force: true, signal: expect.any(AbortSignal) }],
    ]);
    expect(toastTitles()).toContain('Deleted docs/runbook-cleanup');
  });
});

describe('Delete branch: its copy on the remote (FR-GIT-04)', () => {
  const branch = {
    name: 'docs/runbook-cleanup',
    kind: 'local' as const,
    ahead: 0,
    behind: 0,
    isProtected: false,
    remoteCopy: { name: 'origin/docs/runbook-cleanup', remote: 'origin' },
  };

  it('deletes it on the remote too when asked', async () => {
    const services = createMockServices({ startWithRepository: true });
    const local = vi.spyOn(services.git, 'deleteBranch');
    const remote = vi.spyOn(services.git, 'deleteRemoteBranch');
    const onDeleted = vi.fn();
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch, onDeleted }));
    const dialog = await screen.findByRole('alertdialog');
    const also = within(dialog).getByRole('checkbox', { name: 'Also delete it on origin' }) as HTMLInputElement;
    expect(also.checked).toBe(false);
    fireEvent.click(also);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete branch' }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('docs/runbook-cleanup'));
    // The upstream is deleted next, so it does not count as a merge.
    expect(local).toHaveBeenCalledWith('docs/runbook-cleanup', { withUpstream: true, signal: expect.any(AbortSignal) });
    expect(remote).toHaveBeenCalledWith('origin/docs/runbook-cleanup');
    expect(toastTitles()).toContain('Deleted docs/runbook-cleanup here and on origin');
  });

  it('asks before losing commits that are only on the branch and the upstream it deletes too', async () => {
    const services = createMockServices({ startWithRepository: true });
    const local = vi
      .spyOn(services.git, 'deleteBranch')
      .mockRejectedValueOnce(
        new GitEditError('CONFLICT', 'docs/runbook-cleanup has commits that are not merged anywhere.', { details: { reason: 'unmerged' } }),
      )
      .mockResolvedValueOnce(undefined);
    const remote = vi.spyOn(services.git, 'deleteRemoteBranch');
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Also delete it on origin' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete branch' }));
    expect(await within(dialog).findByText('Its commits are not merged anywhere')).toBeTruthy();
    expect(dialog.textContent).toContain('Deleting it anyway loses them.');
    expect(remote).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete anyway' }));
    await waitFor(() => expect(toastTitles()).toContain('Deleted docs/runbook-cleanup here and on origin'));
    expect(local.mock.calls[1]).toEqual(['docs/runbook-cleanup', { force: true, withUpstream: true, signal: expect.any(AbortSignal) }]);
  });

  it('leaves the remote branch alone by default, and offers nothing without a remote copy (the default branch)', async () => {
    const services = createMockServices({ startWithRepository: true });
    const remote = vi.spyOn(services.git, 'deleteRemoteBranch');
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch }));
    let dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete branch' }));
    await waitFor(() => expect(toastTitles()).toContain('Deleted docs/runbook-cleanup'));
    expect(remote).not.toHaveBeenCalled();
    const { remoteCopy: _none, ...withoutCopy } = branch;
    act(() => openBranchDialog({ kind: 'delete', branch: { ...withoutCopy, name: 'main' } }));
    dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
  });

  it('keeps the dialog for the remote branch when only that failed, and tries it again', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('git.deleteRemoteBranch', 'NETWORK', 'Could not reach github.com.');
    const local = vi.spyOn(services.git, 'deleteBranch');
    const remote = vi.spyOn(services.git, 'deleteRemoteBranch');
    const onDeleted = vi.fn();
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch, onDeleted }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Also delete it on origin' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete branch' }));
    expect(await within(dialog).findByText('docs/runbook-cleanup is still on origin')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toBe('The remote could not be reached. Your work is safe locally.');
    // The local branch is gone: the opener's list drops it now.
    expect(onDeleted).toHaveBeenCalledWith('docs/runbook-cleanup');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(toastTitles()).toContain('Deleted docs/runbook-cleanup here and on origin'));
    expect(local).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(2);
  });
});

describe('Delete branch: its folder (a git worktree; FR-GIT-04)', () => {
  const branch = {
    name: 'docs/release-notes',
    kind: 'local' as const,
    ahead: 1,
    behind: 0,
    isProtected: false,
    worktree: { absPath: '/home/maria/src/platform-release-notes', displayPath: '~/src/platform-release-notes' },
  };

  it('asks about unmerged commits, then about uncommitted files, before anything is removed', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    const del = vi
      .spyOn(services.git, 'deleteBranch')
      .mockRejectedValueOnce(new GitEditError('CONFLICT', 'Not merged.', { details: { reason: 'unmerged' } }))
      .mockRejectedValueOnce(new GitEditError('CONFLICT', 'The folder has changes that are not committed.', { details: { reason: 'dirty' } }))
      .mockResolvedValueOnce(undefined);
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove folder and delete' }));
    expect(await within(dialog).findByText('Its commits are not merged anywhere')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete anyway' }));
    expect(await within(dialog).findByText('Its folder has changes that are not committed')).toBeTruthy();
    expect(dialog.textContent).toContain('~/src/platform-release-notes has files that are not committed. Removing it anyway loses them.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove anyway' }));
    await waitFor(() => expect(toastTitles()).toContain('Deleted docs/release-notes and its folder'));
    // Every step is one call that checks first: nothing was removed before the last one.
    expect(del.mock.calls.map((c) => c[1])).toEqual([
      { removeWorktree: true, signal: expect.any(AbortSignal) },
      { force: true, removeWorktree: true, signal: expect.any(AbortSignal) },
      { force: true, removeWorktree: true, forceWorktree: true, signal: expect.any(AbortSignal) },
    ]);
  });

  it('Cancel stops a delete that is still removing the folder', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    let signal: AbortSignal | undefined;
    vi.spyOn(services.git, 'deleteBranch').mockImplementation(
      (_name, o) =>
        new Promise((_resolve, reject) => {
          signal = o?.signal;
          o?.signal?.addEventListener('abort', () => reject(new GitEditError('CANCELLED', 'The operation was cancelled.')));
        }),
    );
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove folder and delete' }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Deleting…' })).toBeTruthy());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(signal?.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('shows why a folder cannot be removed (open in a window) and keeps the branch', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    const del = vi.spyOn(services.git, 'deleteBranch').mockRejectedValueOnce(
      new GitEditError('CONFLICT', '/home/maria/src/platform-release-notes is open in a GitEdit.md window. Close that window first.', {
        details: { reason: 'open' },
      }),
    );
    renderHost(services);
    act(() => openBranchDialog({ kind: 'delete', branch }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove folder and delete' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Close that window first');
    expect(del).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole('button', { name: 'Remove folder and delete' })).toBeTruthy();
  });
});

describe('branch switch progress (FR-GIT-04)', () => {
  it('an open page’s edit that is not written yet is written before the checkout and comes along (D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const path = 'docs/runbooks/incident-response.md';
    const session = await services.pages.openEditor(path);
    const at = session.initial.text.length;
    const text = `${session.initial.text}Page the on-call lead first.\n`;
    session.update({ text, edits: [{ from: at, to: at, insert: 'Page the on-call lead first.\n' }] });
    expect(services.git.changes.get()!.groups.unstaged.some((e) => e.path === path)).toBe(false);
    await switchBranch(services, 'main', { localChanges: 'carry' });
    expect(services.git.state.get()?.branch).toBe('main');
    expect(services.git.changes.get()!.groups.unstaged.some((e) => e.path === path)).toBe(true);
    await session.close();
    expect(await services.pages.markdown(path)).toBe(text);
  });

  it('reports switching and loading while the switch runs, and clears when it ends or fails', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 5 });
    const seen: (BranchSwitchProgress | null)[] = [];
    const off = useBranchSwitchStore.subscribe((s) => seen.push(s.running));
    try {
      await switchBranch(services, 'origin/feature/search-v2', { localChanges: 'carry', wip: await services.git.workInProgress() });
      // Nothing is saved first: edits are on disk as they are made (D-36).
      expect(seen.map((r) => r && `${r.phase} ${r.target}`)).toEqual(['switching feature/search-v2', 'loading feature/search-v2', null]);
      seen.length = 0;
      services.mock.failNext('git.checkout', 'LOCKED', 'Another app holds a git lock.');
      await expect(switchBranch(services, 'main', { localChanges: 'carry', wip: null })).rejects.toMatchObject({ code: 'LOCKED' });
      expect(seen.at(-1)).toBeNull();
      expect(useBranchSwitchStore.getState().running).toBeNull();
    } finally {
      off();
    }
  });
});

describe('git error toasts (services/errors.ts guided actions)', () => {
  it('a missing or too old git offers "Open settings", which opens the Git section', () => {
    const services = createMockServices({ startWithRepository: true });
    for (const code of ['GIT_NOT_FOUND', 'GIT_TOO_OLD'] as const) {
      history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read');
      const toast = gitErrorToast(services, new GitEditError(code, 'git?'), 'fetch');
      expect(toast.action?.label).toBe('Open settings');
      toast.action!.onAction();
      expect(parseLocation(location.hash).route).toEqual({ screen: 'settings', section: 'git' });
    }
  });

  it('pull.ff=only on a branch that diverged offers both one-off ways, and after a rejected Push the one picked pushes (Q-18, FR-GIT-03)', async () => {
    const mock = createMockServices({ startWithRepository: true });
    const ffOnly = new GitEditError('NON_FAST_FORWARD', 'Not possible to fast-forward.', { details: { reason: 'ff-only' } });
    const calls: string[] = [];
    const services: MockAppServices = {
      ...mock,
      git: {
        ...mock.git,
        pull: (o) => {
          calls.push(`pull ${o?.strategy ?? 'as set'}`);
          return o ? mock.git.pull(o) : runTask('Pull', () => Promise.reject(ffOnly));
        },
        push: () => {
          calls.push('push');
          return mock.git.push();
        },
      },
    };
    // The push was rejected: "Pull, then push". The pull fails on the setting, so the push does not run again.
    const rejected = gitErrorToast(services, new GitEditError('NON_FAST_FORWARD', 'Updates were rejected.'), 'push');
    expect(rejected.action?.label).toBe('Pull, then push');
    rejected.action!.onAction();
    await waitFor(() => expect(toastTitles()).toEqual(['Both sides have new commits']));
    expect(calls).toEqual(['pull as set']);
    const toast = branchToasts.visibleToasts[0]!.content;
    expect([toast.action?.label, toast.secondaryAction?.label]).toEqual(['Put my commits on top', 'Merge them']);
    // Either way, this one pull goes as the user picked, then the push the user asked for goes through.
    toast.secondaryAction!.onAction();
    await waitFor(() => expect(calls).toEqual(['pull as set', 'pull merge', 'push']));
    calls.length = 0;
    gitErrorToast(services, ffOnly, 'pull').action!.onAction();
    await waitFor(() => expect(calls).toEqual(['pull rebase']));
  });
});
