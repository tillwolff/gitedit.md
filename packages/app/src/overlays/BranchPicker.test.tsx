import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import { parseLocation } from '../router';
import { BranchDialogHost, branchToasts, useBranchDialogStore, useBranchSwitchStore } from '../dialogs/branch';
import { OverlayHost } from './OverlayHost';
import { BranchPicker, type BranchPickerProps } from './BranchPicker';

function renderPicker(services: MockAppServices, props: Partial<BranchPickerProps> = {}) {
  const onClose = vi.fn();
  const onCancel = vi.fn();
  render(
    <ServicesProvider services={services}>
      <BranchPicker onClose={onClose} onCancel={onCancel} {...props} />
      <BranchDialogHost />
    </ServicesProvider>,
  );
  return { onClose, onCancel, input: screen.getByRole('combobox', { name: 'Find a branch' }) };
}

/** `[section, name, flags, sync, when]` per row; `*` marks the highlighted one. */
function rows() {
  const list = screen.getByRole('listbox', { name: 'Branches' });
  return within(list)
    .queryAllByRole('option')
    .filter((o) => o.classList.contains('ge-branch-row'))
    .map((o) => {
      const section = o.closest('[role="group"]')?.querySelector('[role="presentation"] span')?.textContent ?? '';
      const flags = [o.querySelector('.ge-chip') ? 'current' : '', o.querySelector('.ge-branch-row__protected') ? 'protected' : ''].filter(Boolean).join(',');
      return [
        `${o.getAttribute('aria-selected') === 'true' ? '*' : ''}${section}`,
        o.querySelector('.ge-branch-row__label')?.textContent,
        flags,
        o.querySelector('.ge-branch-row__sync')?.textContent,
        o.querySelector('.ge-branch-row__when')?.textContent,
      ];
    });
}

const primary = () => screen.getAllByRole('button').find((b) => b.className.includes('ge-button--primary'))!;
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
const toastTitles = () => branchToasts.visibleToasts.map((t) => t.content.title);

beforeEach(() => {
  history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=branch-picker');
  for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
  useBranchDialogStore.setState({ dialog: null });
});
afterEach(() => cleanup());

describe('Branch picker: the board states (BranchPicker.md §4)', () => {
  it('default: Recent, Local, Remote with main highlighted, "Open main"', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true }));
    await screen.findByText('Local branches');
    expect(rows()).toEqual([
      ['*Recent', 'main', 'protected', '↑0 ↓3', '2 days ago'],
      ['Recent', 'docs/adr-template', '', '↑1 ↓0', '3 days ago'],
      ['Local branches', 'docs/deploy-guide', 'current', '↑2 ↓0', 'now'],
      ['Local branches', 'main', 'protected', '↑0 ↓3', '2 days ago'],
      ['Local branches', 'docs/adr-template', '', '↑1 ↓0', '3 days ago'],
      ['Local branches', 'docs/runbook-cleanup', '', '↑0 ↓0', 'Sep 18'],
      ['Remote branches', 'origin/docs/api-reference', '', '', 'Jonas · Sep 26'],
      ['Remote branches', 'origin/feature/search-v2', '', '', 'Priya · Sep 22'],
      ['Remote branches', 'origin/release/3.2', '', '', 'Maria · Sep 14'],
    ]);
    expect(screen.getByText('Opening one makes a local copy')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Open branch' })).toBeTruthy();
    expect(screen.getByText('Now on').textContent).toContain('docs/deploy-guide');
    expect(primary().textContent).toBe('Open main');
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-activedescendant')).toBe(screen.getAllByRole('option')[0]!.id);
    expect(screen.getAllByTitle('Protected: changes start a new branch')).toHaveLength(2);
    // The carry-over band (4 uncommitted changes in the mock seed; nothing is unsaved since D-36).
    await screen.findByText('You have 4 uncommitted changes');
    expect(screen.queryByText(/unsaved/i)).toBeNull();
    expect((screen.getByRole('radio', { name: 'Take them to the new branch' }) as HTMLInputElement).checked).toBe(true);
  });

  it('query "docs": no Recent, the picked main is filtered out → "Open branch" disabled', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true }));
    await screen.findByText('Local branches');
    type(input, 'docs');
    expect(rows().map((r) => [r[0], r[1]])).toEqual([
      ['Local branches', 'docs/deploy-guide'],
      ['Local branches', 'docs/adr-template'],
      ['Local branches', 'docs/runbook-cleanup'],
      ['Remote branches', 'origin/docs/api-reference'],
    ]);
    expect(primary().textContent).toBe('Open branch');
    expect(primary().hasAttribute('disabled') || primary().getAttribute('data-disabled') === 'true').toBe(true);
  });

  it('query "release": remote only', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true }));
    await screen.findByText('Local branches');
    type(input, 'release');
    expect(rows().map((r) => r[1])).toEqual(['origin/release/3.2']);
  });

  it('query "zzz": empty state with "Create branch … from docs/deploy-guide"; ↵ creates it', async () => {
    const services = createMockServices({ startWithRepository: true });
    const createBranch = vi.spyOn(services.git, 'createBranch');
    const { input, onClose } = renderPicker(services);
    await screen.findByText('Local branches');
    type(input, 'zzz');
    expect(screen.getByText('No branch matches “zzz”.')).toBeTruthy();
    expect(screen.getByText('Create branch “zzz” from docs/deploy-guide')).toBeTruthy();
    expect(primary().textContent).toBe('Open branch');
    await waitFor(() => expect(screen.getByRole('option', { name: /Create branch/ }).getAttribute('aria-disabled')).toBeNull());
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(createBranch).toHaveBeenCalledWith({ name: 'zzz', checkout: true, localChanges: 'carry' });
    expect(services.git.state.get()?.branch).toBe('zzz');
    expect(toastTitles()).toContain('Created zzz');
  });

  it('refuses an invalid new name with git’s reason', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true }));
    await screen.findByText('Local branches');
    type(input, 'bad name');
    await screen.findByText(/Branch names cannot contain spaces/);
    expect(screen.getByRole('option', { name: /Create branch/ }).getAttribute('aria-disabled')).toBe('true');
  });

  it('current branch → "Already on this branch"; a remote one → "Open feature/search-v2"; stash radio', async () => {
    renderPicker(createMockServices({ startWithRepository: true }));
    await screen.findByText('Local branches');
    const option = (name: string, section = 'Local branches') =>
      screen.getAllByRole('option').find((o) => o.getAttribute('data-branch') === name && o.closest('[role="group"]')?.textContent?.startsWith(section))!;
    fireEvent.click(option('docs/deploy-guide'));
    expect(primary().textContent).toBe('Already on this branch');
    fireEvent.click(option('origin/feature/search-v2', 'Remote branches'));
    expect(primary().textContent).toBe('Open feature/search-v2');
    await screen.findByRole('radio', { name: 'Stash them here and open the branch clean' });
    fireEvent.click(screen.getByRole('radio', { name: 'Stash them here and open the branch clean' }));
    expect((screen.getByRole('radio', { name: 'Stash them here and open the branch clean' }) as HTMLInputElement).checked).toBe(true);
  });

  it('↑/↓ move across sections and wrap', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true }));
    await screen.findByText('Local branches');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(rows()[1]![0]).toBe('*Recent');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(rows()[8]![0]).toBe('*Remote branches');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(rows()[0]![0]).toBe('*Recent');
  });
});

describe('Branch picker: switching (FR-GIT-04)', () => {
  it('checks out with the chosen policy and closes', async () => {
    const services = createMockServices({ startWithRepository: true });
    const checkout = vi.spyOn(services.git, 'checkout');
    const { input, onClose } = renderPicker(services);
    await screen.findByRole('radio', { name: 'Stash them here and open the branch clean' });
    fireEvent.click(screen.getByRole('radio', { name: 'Stash them here and open the branch clean' }));
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(checkout).toHaveBeenCalledWith({ name: 'main', localChanges: 'stash' });
    expect(services.git.state.get()?.branch).toBe('main');
    expect(toastTitles()).toContain('Opened main');
    expect(branchToasts.visibleToasts.find((t) => t.content.title === 'Opened main')?.content.description).toMatch(/set aside on docs\/deploy-guide/);
  });

  it('when git cannot carry the changes, switches the choice to stash and says why', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('git.checkout', 'DIRTY_WORKTREE', 'Your changes would be overwritten.');
    const { onClose } = renderPicker(services);
    await screen.findByRole('radio', { name: 'Take them to the new branch' });
    fireEvent.click(primary());
    // Closes at once (the switch shows its progress app-wide); still mounted here, so the failure shows inline.
    expect(onClose).toHaveBeenCalled();
    await screen.findByText(/Your changes cannot come along/);
    const carry = screen.getByRole('radio', { name: 'Take them to the new branch' }) as HTMLInputElement;
    expect(carry.disabled).toBe(true);
    expect((screen.getByRole('radio', { name: 'Stash them here and open the branch clean' }) as HTMLInputElement).checked).toBe(true);
  });

  it('closes at once; a switch that fails after it closed reopens it with the same branch and the reason', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 5 });
    services.mock.failNext('git.checkout', 'DIRTY_WORKTREE', 'Your changes would be overwritten.');
    render(
      <ServicesProvider services={services}>
        <OverlayHost />
      </ServicesProvider>,
    );
    await screen.findByRole('radio', { name: 'Take them to the new branch' });
    expect(primary().textContent).toBe('Open main');
    fireEvent.click(primary());
    expect(parseLocation(location.hash).overlay).toBeNull();
    expect(screen.queryByTestId('overlay-open-branch')).toBeNull();
    await screen.findByText(/Your changes cannot come along/);
    expect(parseLocation(location.hash).overlay).toBe('branch-picker');
    // The reopened picker loads the branch list again, then highlights the same branch.
    await waitFor(() => expect(primary().textContent).toBe('Open main'));
    expect((screen.getByRole('radio', { name: 'Stash them here and open the branch clean' }) as HTMLInputElement).checked).toBe(true);
    expect(useBranchSwitchStore.getState()).toMatchObject({ running: null, failure: null });
  });

  it('shows a lock held elsewhere inline with Retry (FR-GIT-12)', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('git.checkout', 'LOCKED', 'Another app holds a git lock.');
    const { onClose } = renderPicker(services);
    await screen.findByText('Local branches');
    fireEvent.click(primary());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Another app holds a git lock');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('a switch that set the changes aside and failed offers to put them back, in the reopened picker too (FR-GIT-04)', async () => {
    // Regression: the failure named the stash entry that keeps the changes, but nothing offered to put them back.
    const services = createMockServices({ startWithRepository: true, latencyMs: 5 });
    const before = services.git.changes.get()!.summary.changeCount;
    services.mock.keepSetAsideOnNextSwitch();
    render(
      <ServicesProvider services={services}>
        <OverlayHost />
      </ServicesProvider>,
    );
    fireEvent.click(await screen.findByRole('radio', { name: 'Stash them here and open the branch clean' }));
    fireEvent.click(primary());
    // The picker closed at once and reopens with the failure.
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Your local changes were set aside as "Changes set aside on docs/deploy-guide before switching to main"');
    expect(
      within(alert)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Put my changes back', 'Retry']);
    fireEvent.click(within(alert).getByRole('button', { name: 'Put my changes back' }));
    await waitFor(() => expect(services.git.changes.get()!.summary.changeCount).toBe(before));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(toastTitles()).toContain('Your changes are back');
    expect(services.mock.stashes()).toEqual([]);
  });

  it('Cancel and Esc go back (to the Branch menu from the host when opened from it)', async () => {
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=branch-picker&o.from=menu');
    render(
      <ServicesProvider services={createMockServices({ startWithRepository: true })}>
        <OverlayHost />
      </ServicesProvider>,
    );
    await screen.findByText('Local branches');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(parseLocation(location.hash).overlay).toBe('branch-menu');
  });
});

describe('Branch picker: branches checked out in other worktrees', () => {
  const option = (name: string) => screen.getAllByRole('option').find((o) => o.getAttribute('data-branch') === name)!;

  it('marks them, replaces the carry-over band with a note and offers delete (with the folder)', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true, worktrees: true }));
    await screen.findByText('Local branches');
    expect(screen.getAllByTitle('Checked out in ~/src/platform-release-notes: opening it switches to that folder')).toHaveLength(1);
    fireEvent.click(option('docs/release-notes'));
    expect(primary().textContent).toBe('Open docs/release-notes');
    expect(screen.getByTestId('branch-worktree-note').textContent).toBe(
      'docs/release-notes is checked out in ~/src/platform-release-notes. Opening it switches to that folder; changes stay in the folder you made them in.',
    );
    expect(screen.queryByTestId('local-changes-choice')).toBeNull();
    expect(screen.getByText('Delete', { selector: '.ge-key-hint span' })).toBeTruthy();
    expect(option('docs/release-notes').querySelector('.ge-branch-row__delete')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Delete' });
    expect((await screen.findByRole('alertdialog')).textContent).toContain('so that folder is removed first');
  });

  it('switches this window to that folder instead of checking the branch out here', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    const checkout = vi.spyOn(services.git, 'checkout');
    const open = vi.spyOn(services.repositories, 'open');
    const { input, onClose } = renderPicker(services);
    await screen.findByText('Local branches');
    fireEvent.click(option('docs/release-notes'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(toastTitles()).toContain('Opened docs/release-notes'));
    expect(open).toHaveBeenCalledWith('/home/maria/src/platform-release-notes', { replace: true });
    expect(checkout).not.toHaveBeenCalled();
    expect(services.git.state.get()?.branch).toBe('docs/release-notes');
    expect(branchToasts.visibleToasts.find((t) => t.content.title === 'Opened docs/release-notes')?.content.description).toBe(
      'Switched to the folder ~/src/platform-release-notes, where it is checked out. Your uncommitted changes stay in ~/src/platform.',
    );
    // The page that was open stays open; the branch this window showed is now the other folder's.
    expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: 'docs/guides/deploy.md' });
    const list = await services.git.branches();
    expect(list.local.find((b) => b.name === 'docs/deploy-guide')?.worktree?.displayPath).toBe('~/src/platform');
    expect(list.local.find((b) => b.name === 'docs/release-notes')?.worktree).toBeUndefined();
  });

  it('when that folder was deleted, offers to open the branch here (prune, then switch)', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    const prune = vi.spyOn(services.git, 'pruneWorktrees');
    const { input } = renderPicker(services);
    await screen.findByText('Local branches');
    fireEvent.click(option('docs/old-draft'));
    fireEvent.keyDown(input, { key: 'Enter' });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('docs/old-draft was checked out in ~/src/platform-old-draft, but that folder is gone.');
    // Opening it here switches this window, so the carry-over choice is back instead of the "opens there" note.
    expect(screen.queryByTestId('branch-worktree-note')).toBeNull();
    expect(screen.getByTestId('local-changes-choice')).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: 'Open it here' }));
    await waitFor(() => expect(services.git.state.get()?.branch).toBe('docs/old-draft'));
    expect(prune).toHaveBeenCalledOnce();
    expect(toastTitles()).toContain('Opened docs/old-draft');
  });

  it('a failure after the picker closed reopens it with "Open it here"', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true, latencyMs: 5 });
    render(
      <ServicesProvider services={services}>
        <OverlayHost />
      </ServicesProvider>,
    );
    await screen.findByText('Local branches');
    fireEvent.click(option('docs/old-draft'));
    fireEvent.click(primary());
    expect(parseLocation(location.hash).overlay).toBeNull();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('but that folder is gone');
    await waitFor(() => expect(primary().textContent).toBe('Open docs/old-draft'));
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Open it here' }));
    await waitFor(() => expect(services.git.state.get()?.branch).toBe('docs/old-draft'));
  });
});

describe('Branch picker: delete (FR-GIT-04)', () => {
  it('Del on a local branch asks first, then removes it from the list', async () => {
    const services = createMockServices({ startWithRepository: true });
    const del = vi.spyOn(services.git, 'deleteBranch');
    const { input } = renderPicker(services);
    await screen.findByText('Local branches');
    fireEvent.keyDown(input, { key: 'ArrowDown' }); // recent:docs/adr-template
    expect(screen.getByText('Delete', { selector: '.ge-key-hint span' })).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Delete' });
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('heading').textContent).toBe('Delete branch “docs/adr-template”?');
    expect(dialog.textContent).toContain('It has 1 commit that is not on the remote yet.');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete branch' })));
    await waitFor(() => expect(del).toHaveBeenCalledWith('docs/adr-template', { signal: expect.any(AbortSignal) }));
    await waitFor(() => expect(rows().some((r) => r[1] === 'docs/adr-template')).toBe(false));
    expect(toastTitles()).toContain('Deleted docs/adr-template');
  });

  it('never offers deleting the current or a protected branch', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true }));
    await screen.findByText('Local branches');
    // recent:main (protected) is highlighted by default.
    expect(screen.queryByText('Delete', { selector: '.ge-key-hint span' })).toBeNull();
    fireEvent.keyDown(input, { key: 'Delete' });
    expect(useBranchDialogStore.getState().dialog).toBeNull();
  });
});

describe('Branch picker: "Delete a branch" mode (FR-GIT-04, BranchDelete board)', () => {
  const danger = () => screen.getAllByRole('button').find((b) => b.className.includes('ge-button--danger'))!;

  it('lists local and remote branches, picks the first deletable one and says why others cannot go', async () => {
    const { input } = renderPicker(createMockServices({ startWithRepository: true }), { mode: 'delete' });
    await screen.findByText('Local branches');
    expect(screen.getByRole('heading', { name: 'Delete a branch' })).toBeTruthy();
    expect(screen.queryByText('Recent')).toBeNull();
    expect(screen.getByText('Deleted for everyone')).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(rows()[2]?.[0]).toBe('*Local branches');
    expect(rows()[2]?.[1]).toBe('docs/adr-template');
    expect(danger().textContent).toBe('Delete docs/adr-template');
    fireEvent.keyDown(input, { key: 'ArrowUp' }); // main (protected)
    expect(screen.getByTestId('branch-undeletable-note').textContent).toBe('main is protected. It cannot be deleted here.');
    expect(danger().hasAttribute('disabled') || danger().getAttribute('data-disabled') !== null).toBe(true);
    fireEvent.keyDown(input, { key: 'ArrowUp' }); // docs/deploy-guide (current)
    expect(screen.getByTestId('branch-undeletable-note').textContent).toBe('You are on docs/deploy-guide. Open another branch to delete this one.');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useBranchDialogStore.getState().dialog).toBeNull();
  });

  it('deletes a remote branch on the remote after confirming', async () => {
    const services = createMockServices({ startWithRepository: true });
    const del = vi.spyOn(services.git, 'deleteRemoteBranch');
    const { input } = renderPicker(services, { mode: 'delete' });
    await screen.findByText('Remote branches');
    type(input, 'search-v2');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(danger().textContent).toBe('Delete origin/feature/search-v2');
    fireEvent.keyDown(input, { key: 'Enter' });
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('heading').textContent).toBe('Delete “feature/search-v2” on origin?');
    expect(dialog.textContent).toContain('for everyone who works on this repository');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete on origin' })));
    await waitFor(() => expect(del).toHaveBeenCalledWith('origin/feature/search-v2'));
    await waitFor(() => expect(rows().some((r) => r[1] === 'origin/feature/search-v2')).toBe(false));
    expect(toastTitles()).toContain('Deleted feature/search-v2 on origin');
    expect(screen.getByRole('dialog', { name: 'Delete a branch' })).toBeTruthy();
  });

  it('offers deleting remote rows in the Open branch picker too, but not the default branch', async () => {
    const services = createMockServices({ startWithRepository: true });
    const { input } = renderPicker(services);
    await screen.findByText('Remote branches');
    type(input, 'api-reference');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByText('Delete', { selector: '.ge-key-hint span' })).toBeTruthy();
    expect(
      screen
        .getByRole('option', { name: /origin\/docs\/api-reference/ })
        .querySelector('.ge-branch-row__delete')
        ?.getAttribute('title'),
    ).toBe('Press to delete origin/docs/api-reference');
  });
});

describe('Branch picker: deleting a branch open in another folder (FR-GIT-04)', () => {
  it('removes the folder, then deletes the branch', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    const deleteBranch = vi.spyOn(services.git, 'deleteBranch');
    const { input } = renderPicker(services, { mode: 'delete' });
    await screen.findByText('Local branches');
    type(input, 'release-notes');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.queryByTestId('branch-undeletable-note')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('It is open in ~/src/platform-release-notes, so that folder is removed first.');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Remove folder and delete' })));
    await waitFor(() => expect(toastTitles()).toContain('Deleted docs/release-notes and its folder'));
    expect(deleteBranch).toHaveBeenCalledWith('docs/release-notes', { removeWorktree: true, signal: expect.any(AbortSignal) });
    await waitFor(() => expect(rows().some((r) => r[1] === 'docs/release-notes')).toBe(false));
  });

  it("never offers the branch of the repository's main folder (this window is another folder)", async () => {
    const services = createMockServices({ startWithRepository: true });
    const real = await services.git.branches();
    const main = { absPath: '/home/maria/src/platform', displayPath: '~/src/platform', main: true };
    vi.spyOn(services.git, 'branches').mockResolvedValue({
      ...real,
      local: real.local.map((b) => (b.name === 'docs/runbook-cleanup' ? { ...b, worktree: main } : b)),
    });
    const { input } = renderPicker(services, { mode: 'delete' });
    await screen.findByText('Local branches');
    type(input, 'runbook');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('branch-undeletable-note').textContent).toBe(
      "docs/runbook-cleanup is open in the repository's main folder, ~/src/platform. Open another branch there to delete this one.",
    );
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useBranchDialogStore.getState().dialog).toBeNull();
  });

  it('a folder that is already gone is not mentioned and not removed', async () => {
    const services = createMockServices({ startWithRepository: true, worktrees: true });
    const deleteBranch = vi.spyOn(services.git, 'deleteBranch');
    const { input } = renderPicker(services, { mode: 'delete' });
    await screen.findByText('Local branches');
    type(input, 'old-draft');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).not.toContain('platform-old-draft');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete branch' })));
    await waitFor(() => expect(toastTitles()).toContain('Deleted docs/old-draft'));
    expect(deleteBranch).toHaveBeenCalledWith('docs/old-draft', { signal: expect.any(AbortSignal) });
  });
});

describe('Branch picker: "Use …" selection mode (MergeStart)', () => {
  it('chooses a name without switching', async () => {
    const services = createMockServices({ startWithRepository: true });
    const checkout = vi.spyOn(services.git, 'checkout');
    const onChoose = vi.fn();
    const { input, onClose } = renderPicker(services, { mode: 'choose', title: 'Merge from', onChoose, initialPick: 'docs/adr-template' });
    await screen.findByText('Local branches');
    expect(screen.getByRole('heading', { name: 'Merge from' })).toBeTruthy();
    expect(screen.queryByText('Opening one makes a local copy')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(primary().textContent).toBe('Use docs/adr-template');
    type(input, 'deploy');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(primary().textContent).toBe('Use docs/deploy-guide');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChoose).toHaveBeenCalledWith('docs/deploy-guide', expect.objectContaining({ name: 'docs/deploy-guide', kind: 'local' }));
    expect(onClose).toHaveBeenCalled();
    expect(checkout).not.toHaveBeenCalled();
  });
});
