import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { AppServices, GitStateView } from '../services/types';
import { parseLocation } from '../router';
import { branchToasts, useBranchDialogStore, useGitOpsStore } from '../dialogs/branch';
import { OverlayHost } from './OverlayHost';
import { menuModel } from './BranchMenu';

const NOW = new Date('2026-09-28T10:00:00Z');

function renderMenu(services: AppServices) {
  render(
    <ServicesProvider services={services}>
      <OverlayHost />
    </ServicesProvider>,
  );
  return screen.getByRole('menu', { name: 'Branch actions for docs/deploy-guide' });
}

const items = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole('menuitem')
    .map((i) => [
      i.querySelector('.ge-menu-item__label')?.textContent ?? '',
      i.querySelector('.ge-menu-item__meta')?.textContent ?? '',
      i.querySelector('.ge-menu-item__shortcut')?.textContent ?? '',
    ]);

const toastTitles = () => branchToasts.visibleToasts.map((t) => t.content.title);

beforeEach(() => {
  history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=branch-menu');
  for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
  useGitOpsStore.setState({ running: null });
  useBranchDialogStore.setState({ dialog: null });
});
afterEach(() => cleanup());

describe('Branch menu (Branch.md)', () => {
  it('lists the board items with their shortcut and meta', () => {
    const menu = renderMenu(createMockServices({ startWithRepository: true }));
    expect(items(menu)).toEqual([
      ['Open branch…', '', expect.stringMatching(/^(Ctrl B|⌘B)$/)],
      ['New branch…', '', ''],
      ['Delete branch…', '', ''],
      ['Compare with main', '', ''],
      ['Merge…', '', ''],
      ['Push 2 commits', '', ''],
      ['Pull', 'Up to date', ''],
      ['Fetch', '4 min ago', ''],
    ]);
    expect(within(menu).getAllByRole('separator')).toHaveLength(2);
    expect(within(menu).getByText('Merge…').getAttribute('title')).toBe('Press to merge another branch into this one, or this one into another');
  });

  it('opens the picker, compare and merge start', async () => {
    const menu = renderMenu(createMockServices({ startWithRepository: true }));
    fireEvent.click(within(menu).getByText('Open branch…'));
    // The menu closes after the action; closing must not take the picker down with it.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    let loc = parseLocation(location.hash);
    expect(loc.overlay).toBe('branch-picker');
    expect(loc.overlayParams).toEqual({ from: 'menu' });
    cleanup();

    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=branch-menu');
    fireEvent.click(within(renderMenu(createMockServices({ startWithRepository: true }))).getByText('Compare with main'));
    loc = parseLocation(location.hash);
    expect(loc.route).toEqual({ screen: 'compare', base: 'main', compare: 'docs/deploy-guide' });
    expect(loc.overlay).toBeNull();
    cleanup();

    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=branch-menu');
    fireEvent.click(within(renderMenu(createMockServices({ startWithRepository: true }))).getByText('Merge…'));
    expect(parseLocation(location.hash).overlay).toBe('merge-start');
  });

  it('opens the picker to delete a branch (FR-GIT-04)', async () => {
    const menu = renderMenu(createMockServices({ startWithRepository: true }));
    fireEvent.click(within(menu).getByText('Delete branch…'));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    const loc = parseLocation(location.hash);
    expect(loc.overlay).toBe('branch-picker');
    expect(loc.overlayParams).toEqual({ from: 'menu', mode: 'delete' });
    expect(await screen.findByRole('dialog', { name: 'Delete a branch' })).toBeTruthy();
  });

  it('opens the New branch dialog', () => {
    const menu = renderMenu(createMockServices({ startWithRepository: true }));
    fireEvent.click(within(menu).getByText('New branch…'));
    expect(useBranchDialogStore.getState().dialog).toEqual({ kind: 'new-branch' });
    expect(parseLocation(location.hash).overlay).toBeNull();
  });

  it('pushes in place: progress word, refreshed counts and an outcome toast (FR-GIT-03)', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 5 });
    const menu = renderMenu(services);
    fireEvent.click(within(menu).getByText('Push 2 commits'));
    await waitFor(() => expect(within(menu).getByText('Pushing…')).toBeTruthy());
    // The menu stays open while it runs.
    expect(screen.getByRole('menu')).toBe(menu);
    await waitFor(() => expect(toastTitles()).toContain('Pushed 2 commits to origin/docs/deploy-guide'));
    await waitFor(() => expect(items(screen.getByRole('menu'))[5]).toEqual(['Push', 'Up to date', '']));
    expect(services.git.state.get()?.upstream?.ahead).toBe(0);
  });

  it('shows a failed push as a toast with the guided action', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('git.push', 'NON_FAST_FORWARD', 'The remote has new commits.');
    const menu = renderMenu(services);
    fireEvent.click(within(menu).getByText('Push 2 commits'));
    await waitFor(() => expect(toastTitles()).toContain('The remote has new commits'));
    const toast = branchToasts.visibleToasts.find((t) => t.content.title === 'The remote has new commits')!;
    expect(toast.content.tone).toBe('error');
    expect(toast.content.action?.label).toBe('Pull, then push');
    await act(async () => {
      toast.content.action!.onAction();
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(services.git.state.get()?.upstream?.ahead).toBe(0));
  });

  it('fetches and reports what came in', async () => {
    const services = createMockServices({ startWithRepository: true });
    const menu = renderMenu(services);
    fireEvent.click(within(menu).getByText('Fetch'));
    await waitFor(() => expect(toastTitles()).toContain('Fetched'));
  });
});

const git = (extra: Partial<GitStateView> = {}): GitStateView => ({
  branch: 'docs/deploy-guide',
  headSha: 'a',
  headShortSha: 'a',
  upstream: { name: 'origin/docs/deploy-guide', ahead: 2, behind: 0, gone: false },
  lastFetchedAt: '2026-09-28T09:56:00Z',
  operation: null,
  locked: false,
  defaultBranch: 'main',
  protectedBranches: ['main'],
  currentIsProtected: false,
  identity: { name: null, email: null },
  caps: { hooks: true, signing: true, version: '2.45.0' } as unknown as GitStateView['caps'],
  syncing: false,
  ...extra,
});

describe('menuModel (inferred states, Branch.md §4)', () => {
  const pick = (m: ReturnType<typeof menuModel>, id: string) => m.find((i) => i.id === id)!;

  it('pluralises push and shows the pull count', () => {
    const m = menuModel(git({ upstream: { name: 'o', ahead: 1, behind: 3, gone: false } }), NOW, null);
    expect(pick(m, 'push').label).toBe('Push 1 commit');
    expect(pick(m, 'pull').meta).toBe('↓3');
  });

  it('offers Publish branch without an upstream and disables pull', () => {
    const m = menuModel(git({ upstream: null, lastFetchedAt: null }), NOW, null);
    expect(pick(m, 'push')).toMatchObject({ label: 'Publish branch', disabled: false });
    expect(pick(m, 'pull')).toMatchObject({ meta: 'Not on the remote', disabled: true });
    expect(pick(m, 'fetch').meta).toBe('Never');
  });

  it('says a branch deleted on the remote was deleted there, and offers to publish it again (FR-GIT-03)', () => {
    const m = menuModel(git({ upstream: { name: 'origin/docs/deploy-guide', ahead: 0, behind: 0, gone: true, deleted: true } }), NOW, null);
    expect(pick(m, 'push')).toMatchObject({ label: 'Publish again', disabled: false });
    expect(pick(m, 'pull')).toMatchObject({ meta: 'Deleted on the remote', disabled: true });
    // A clone of an empty repository tracks a branch the remote does not have yet: it is published, not again.
    const fresh = menuModel(git({ upstream: { name: 'origin/main', ahead: 0, behind: 0, gone: true } }), NOW, null);
    expect(pick(fresh, 'push').label).toBe('Publish branch');
    expect(pick(fresh, 'pull').meta).toBe('Not on the remote');
  });

  it('disables push, pull and fetch in a repository that is not connected to a remote', () => {
    const m = menuModel(git({ upstream: null, lastFetchedAt: null, hasRemote: false }), NOW, null);
    for (const id of ['push', 'pull', 'fetch']) expect(pick(m, id)).toMatchObject({ meta: 'No remote', disabled: true });
    expect(pick(m, 'push').label).toBe('Push');
  });

  it('shows the running operation and blocks the others', () => {
    const m = menuModel(git(), NOW, 'fetch');
    expect(pick(m, 'fetch')).toMatchObject({ meta: 'Fetching…', disabled: true });
    expect(pick(m, 'push').disabled).toBe(true);
  });

  it('switches Merge… to Open merge and blocks pull while a merge runs (FR-GIT-14)', () => {
    const m = menuModel(git({ operation: { kind: 'merge', id: 'merge 9f1c2ab', oursLabel: 'a', theirsLabel: 'b', startedByGitEdit: true } }), NOW, null);
    expect(pick(m, 'merge').label).toBe('Open merge');
    expect(pick(m, 'pull')).toMatchObject({ meta: 'Merge in progress', disabled: true });
  });

  it('waits with Push while a merge is in progress, as Sync does: a pull stopped at a merge stays on its branch (FR-GIT-14)', () => {
    // A pull with `pull.rebase=false` (Q-18) or the `merge` pull strategy stops with HEAD on the branch, commits on both
    // sides. Regression: Push 3 commits was offered and always failed with "The remote has new commits", whose "Pull,
    // then push" could not work either, while the status bar said Sync waits until the merge is finished.
    const merge = {
      kind: 'merge' as const,
      id: 'merge 9f1c2ab',
      oursLabel: 'docs/deploy-guide',
      theirsLabel: 'origin/docs/deploy-guide',
      startedByGitEdit: true,
    };
    const m = menuModel(git({ upstream: { name: 'origin/docs/deploy-guide', ahead: 3, behind: 1, gone: false }, operation: merge }), NOW, null);
    expect(pick(m, 'push')).toMatchObject({ label: 'Push 3 commits', disabled: true });
    expect(pick(m, 'pull')).toMatchObject({ meta: 'Merge in progress', disabled: true });
    // Every other operation waits too (a branch without an upstream is not published meanwhile either).
    const cherryPick = { ...merge, kind: 'cherry-pick' as const, id: 'cherry-pick 9f1c2ab', startedByGitEdit: false };
    expect(pick(menuModel(git({ operation: cherryPick }), NOW, null), 'push').disabled).toBe(true);
    expect(pick(menuModel(git({ upstream: null, operation: merge }), NOW, null), 'push')).toMatchObject({ label: 'Publish branch', disabled: true });
    expect(pick(menuModel(git({ operation: merge }), NOW, null), 'fetch').disabled).toBe(false);
  });

  it('opens a pull that stopped at conflicts (a rebase) as "Open pull", another tool’s rebase as "Open rebase" (FR-GIT-14)', () => {
    const op = { kind: 'rebase' as const, id: 'rebase 5b20d4e 0ddcc48', oursLabel: 'origin/main', theirsLabel: 'main', startedByGitEdit: true };
    const m = menuModel(git({ branch: null, operation: op }), NOW, null);
    expect(pick(m, 'merge').label).toBe('Open pull');
    expect(pick(m, 'pull')).toMatchObject({ meta: 'Pull in progress', disabled: true });
    expect(pick(menuModel(git({ operation: { ...op, startedByGitEdit: false } }), NOW, null), 'merge').label).toBe('Open rebase');
  });

  it('disables compare on the default branch', () => {
    expect(pick(menuModel(git({ branch: 'main' }), NOW, null), 'compare').disabled).toBe(true);
  });

  it('goes by the branch a stopped pull is on, though HEAD is detached until it is finished (FR-GIT-14)', () => {
    const rebase = { kind: 'rebase' as const, id: 'rebase 5b20d4e 0ddcc48', oursLabel: 'origin/main', theirsLabel: 'main', startedByGitEdit: true };
    // git's state keeps the branch's upstream meanwhile: Push counts its commits and waits for the pull, it does not
    // offer to publish a branch that is on the remote.
    const onMain = menuModel(
      git({
        branch: null,
        headShortSha: '0ddcc48',
        upstream: { name: 'origin/main', ahead: 1, behind: 1, gone: false },
        operation: { ...rebase, branch: 'main' },
      }),
      NOW,
      null,
    );
    expect(pick(onMain, 'push')).toMatchObject({ label: 'Push 1 commit', disabled: true });
    expect(pick(onMain, 'pull')).toMatchObject({ meta: 'Pull in progress', disabled: true });
    // The title says main: there is nothing to compare main with.
    expect(pick(onMain, 'compare').disabled).toBe(true);
    expect(
      pick(menuModel(git({ branch: null, headShortSha: '0ddcc48', operation: { ...rebase, branch: 'docs/deploy-guide' } }), NOW, null), 'compare').disabled,
    ).toBe(false);
    // A rebase started on a detached HEAD is on no branch: its commit can be compared with main.
    expect(pick(menuModel(git({ branch: null, headShortSha: '0ddcc48', upstream: null, operation: rebase }), NOW, null), 'compare').disabled).toBe(false);
  });
});

describe('Branch menu while a pull is stopped (FR-GIT-14)', () => {
  it('compares the branch being rebased with main, not the commit HEAD is detached at', () => {
    const mock = createMockServices({ startWithRepository: true });
    const current = mock.git.state.get()!;
    const stopped = new ValueStore<GitStateView | null>({
      ...current,
      branch: null,
      headShortSha: '0ddcc48',
      operation: {
        kind: 'rebase',
        id: 'rebase 5b20d4e 0ddcc48',
        oursLabel: 'origin/docs/deploy-guide',
        theirsLabel: 'docs/deploy-guide',
        startedByGitEdit: true,
        branch: 'docs/deploy-guide',
      },
    });
    const menu = renderMenu({ ...mock, git: { ...mock.git, state: stopped } });
    fireEvent.click(within(menu).getByText('Compare with main'));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'compare', base: 'main', compare: 'docs/deploy-guide' });
  });
});
