import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitEditError, runTask, ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../services/context';
import type { AppServices, GitStateView, SyncOutcomeView, UpdateView } from '../services/types';
import { createMockServices } from '../services/mock/index';
import { parseLocation } from '../router';
import { useUiStore } from '../store';
import { branchToasts, closeBranchDialog, useBranchDialogStore, useBranchSwitchStore } from '../dialogs/branch';
import { StatusBar, branchAriaLabel, syncAriaLabel } from './StatusBar';

const statusText = () => screen.getByRole('contentinfo', { name: 'Status' }).textContent ?? '';

describe('StatusBar (StatusBar.md; FR-GIT-03, FR-GIT-04, FR-EDIT-15, FR-EDIT-16)', () => {
  beforeEach(() => {
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
    useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null });
  });
  afterEach(() => cleanup());

  it('shows the board content for Main: branch, ↑2 ↓0, fetched, saved, Run checks, LF, UTF-8, Markdown', () => {
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    const branch = screen.getByRole('button', { name: 'Branch docs/deploy-guide. Open branch menu' });
    expect(branch.getAttribute('aria-haspopup')).toBe('menu');
    expect(branch.getAttribute('aria-expanded')).toBe('false');
    expect(branch.getAttribute('data-overlay-anchor')).toBe('branch-menu');
    expect(screen.getByRole('button', { name: '2 commits to push, 0 to pull. Sync now' }).textContent).toBe('↑2 ↓0');
    expect(statusText()).toContain('Fetched 4 min ago');
    expect(statusText()).toContain('Saved to working tree');
    expect(statusText()).toMatch(/Saved to working treeRun checksLFUTF-8Markdown$/);
    expect(statusText()).not.toContain('Ln ');
  });

  it('puts the checks entry between the save state and LF, with a divider on each side (StatusBar board, FR-CHECK-04)', () => {
    const services = createMockServices({ startWithRepository: true, seedProblems: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    const entry = screen.getByTestId('checks-entry');
    const before = entry.previousElementSibling!;
    const after = entry.nextElementSibling!;
    expect(before.className).toBe('ge-sbar__divider');
    expect(before.previousElementSibling!.className).toBe('ge-sbar__save-slot');
    expect(after.className).toBe('ge-sbar__divider');
    expect(after.nextElementSibling!.textContent).toBe('LF');
    expect(statusText()).toMatch(/Saved to working tree12 problemsLFUTF-8Markdown$/);
    const count = screen.getByRole('button', { name: '12 problems. Show the problems panel' });
    expect(count.className).toContain('ge-sbar__problems');
  });

  it('shows the page side and the checks entry before the git state loads', () => {
    const mock = createMockServices({ startWithRepository: true });
    const git = new ValueStore<GitStateView | null>(null);
    const services = { ...mock, git: { ...mock.git, state: git } };
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    expect(screen.queryByRole('button', { name: /^Branch / })).toBeNull();
    expect(statusText()).toBe('Saved to working treeRun checksLFUTF-8Markdown');
    expect(screen.getByRole('button', { name: 'Run checks' })).toBeTruthy();
    act(() => git.set(mock.git.state.get()));
    expect(screen.getByRole('button', { name: 'Branch docs/deploy-guide. Open branch menu' })).toBeTruthy();
    expect(statusText()).toMatch(/^docs\/deploy-guide.*Fetched 4 min ago.*Saved to working treeRun checksLFUTF-8Markdown$/);
  });

  it('offers no Sync or Publish in a repository that is not connected to a remote (FR-GIT-03)', () => {
    const mock = createMockServices({ startWithRepository: true });
    const git = new ValueStore<GitStateView | null>({ ...mock.git.state.get()!, upstream: null, lastFetchedAt: null, hasRemote: false });
    const services = { ...mock, git: { ...mock.git, state: git } };
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    expect(screen.queryByRole('button', { name: /Publish|Sync/ })).toBeNull();
    expect(statusText()).not.toContain('Never fetched');
    expect(screen.getByTitle('This repository is not connected to a remote, so there is nothing to sync with.').textContent).toBe('No remote');
  });

  it('says a branch deleted on the remote was deleted there and offers the main branch, not Publish (FR-GIT-03)', async () => {
    const mock = createMockServices({ startWithRepository: true });
    const upstream = { name: 'origin/docs/deploy-guide', ahead: 0, behind: 0, gone: true, deleted: true };
    const git = new ValueStore<GitStateView | null>({ ...mock.git.state.get()!, upstream });
    let syncs = 0;
    const sync = mock.git.sync;
    const services = { ...mock, git: { ...mock.git, state: git, sync: () => (syncs++, sync()) } };
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    const button = screen.getByRole('button', { name: 'This branch was deleted on the remote. Switch to main' });
    expect(button.textContent).toBe('—Deleted on the remote');
    expect(screen.queryByText('Publish')).toBeNull();
    await userEvent.setup().click(button);
    // The uncommitted changes of the mock: the switch asks what to do with them first.
    await waitFor(() => expect(useBranchDialogStore.getState().dialog).toMatchObject({ kind: 'switch', name: 'main' }));
    expect(syncs).toBe(0);
    act(() => closeBranchDialog());
  });

  it('shows the cursor and the saved, saving, not saved and read-only states from the page screen (D-36)', () => {
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    act(() => useUiStore.setState({ cursor: { line: 47, column: 2 }, saveState: 'saved', fileInfo: { eolLabel: 'CRLF', encodingLabel: 'UTF-8 BOM' } }));
    expect(statusText()).toContain('Ln 47, Col 2');
    expect(statusText()).toContain('Saved to working tree');
    // A slow disk keeps the last change off it (the page screen decides when; D-36).
    act(() => useUiStore.setState({ saveState: 'saving' }));
    expect(statusText()).toContain('Saving…');
    expect(statusText()).not.toContain('Saved to working tree');
    // It shows while the user types: its spinner stands still (an animation delays every keystroke by a frame).
    expect(screen.getByRole('progressbar', { name: 'Saving' }).classList.contains('is-still')).toBe(true);
    act(() => useUiStore.setState({ saveState: 'failed' }));
    expect(statusText()).toContain('Not saved');
    expect(statusText()).not.toContain('Saved to working tree');
    expect(statusText()).toContain('CRLF');
    expect(statusText()).toContain('UTF-8 BOM');
    act(() => useUiStore.setState({ cursor: null, saveState: 'readonly' }));
    expect(statusText()).toContain('Read-only revision');
    expect(statusText()).not.toContain('Ln 47');
  });

  it('shows the drafts earlier versions kept and opens "Recover unsaved changes" (NFR-05, D-28, D-36)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedDrafts: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    const button = screen.getByRole('button', { name: '2 kept drafts. Review unsaved changes' });
    expect(button.textContent).toBe('2 kept drafts');
    await user.click(button);
    expect(parseLocation(location.hash).overlay).toBe('recovery');
    await act(() => services.pages.discardDraft('docs/guides/testing.md'));
    expect(screen.getByTestId('kept-drafts').textContent).toBe('1 kept draft');
    await act(() => services.pages.discardDraft('docs/guides/local-development.md'));
    expect(screen.queryByTestId('kept-drafts')).toBeNull();
  });

  it('shows no kept-drafts button without drafts', () => {
    render(
      <ServicesProvider services={createMockServices({ startWithRepository: true })}>
        <StatusBar />
      </ServicesProvider>,
    );
    expect(screen.queryByTestId('kept-drafts')).toBeNull();
  });

  it('shows no page state on the File screen and in the diagram viewer (D-40)', () => {
    // Regression: a PDF, CSV, image or ZIP showed "Saved to working tree" and the last page's "LF · UTF-8 · Markdown".
    act(() => useUiStore.setState({ saveState: 'saved', fileInfo: { eolLabel: 'CRLF', encodingLabel: 'UTF-8 BOM' } }));
    for (const hash of ['#/file?path=docs%2Ffiles%2Fdoc.pdf', '#/diagram?path=docs%2Farchitecture%2Fdiagrams%2Foverview.drawio.svg']) {
      location.hash = hash;
      render(
        <ServicesProvider services={createMockServices({ startWithRepository: true })}>
          <StatusBar />
        </ServicesProvider>,
      );
      expect(statusText()).toMatch(/Run checks$/);
      for (const page of ['Saved to working tree', 'CRLF', 'UTF-8', 'Markdown']) expect(statusText()).not.toContain(page);
      cleanup();
    }
    // Back on a page: its state again.
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
    render(
      <ServicesProvider services={createMockServices({ startWithRepository: true })}>
        <StatusBar />
      </ServicesProvider>,
    );
    expect(statusText()).toMatch(/Saved to working treeRun checksCRLFUTF-8 BOMMarkdown$/);
  });

  it('is read-only on the History screen (time travel, FR-GIT-09)', () => {
    location.hash = '#/history?path=docs%2Fguides%2Fdeploy.md&sha=7d3a1f2';
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    expect(statusText()).toContain('Read-only revision');
  });

  it('opens the git graph, and shows it pressed there and on a commit diff (FR-GIT-16)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    const graph = screen.getByRole('button', { name: 'Git graph' });
    expect(graph.getAttribute('aria-current')).toBeNull();
    await user.click(graph);
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'graph' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Git graph' }).getAttribute('aria-current')).toBe('page'));
    act(() => {
      location.hash = '#/commit?sha=5b20d4e&path=docs%2Fguides%2Fdeploy.md';
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Git graph' }).className).toContain('is-pressed'));
  });

  it('opens and closes the Branch menu from the trigger, pressed while open', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    await user.click(screen.getByRole('button', { name: /^Branch docs\/deploy-guide/ }));
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBe('branch-menu'));
    const branch = screen.getByRole('button', { name: /^Branch docs\/deploy-guide/ });
    expect(branch.getAttribute('aria-expanded')).toBe('true');
    expect(branch.className).toContain('is-pressed');
    await user.click(branch);
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBeNull());
    expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/deploy.md', mode: 'read' });
  });

  it('syncs (pull then push), spinning while it runs, and shows a failure in the error colour', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    await user.click(screen.getByRole('button', { name: /commits to push/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '0 commits to push, 0 to pull. Sync now' }).textContent).toBe('↑0 ↓0'));
    expect(statusText()).toContain('Fetched just now');

    services.mock.failNext('git.sync', 'NETWORK', 'offline');
    await user.click(screen.getByRole('button', { name: /commits to push/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('No connection');
    expect(alert.className).toContain('ge-sbar__error');
  });

  it('a failed sync whose guide has a way out offers it in a toast too: both one-off pulls on pull.ff=only (Q-18)', async () => {
    // Regression: the status bar kept only the guide's title, so the way out was only in the Branch menu.
    const user = userEvent.setup();
    const mock = createMockServices({ startWithRepository: true });
    const calls: string[] = [];
    const ffOnly = new GitEditError('NON_FAST_FORWARD', 'Not possible to fast-forward, aborting.', { details: { reason: 'ff-only' } });
    const services: AppServices = {
      ...mock,
      git: {
        ...mock.git,
        sync: () => runTask<SyncOutcomeView>('Sync', () => Promise.reject(ffOnly)),
        pull: (o) => (calls.push(`pull ${o?.strategy ?? ''}`), mock.git.pull(o)),
        push: () => (calls.push('push'), mock.git.push()),
      },
    };
    for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    await user.click(screen.getByRole('button', { name: '2 commits to push, 0 to pull. Sync now' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Both sides have new commits');
    const offered = () => branchToasts.visibleToasts.map((t) => [t.content.title, t.content.action?.label, t.content.secondaryAction?.label]);
    await waitFor(() => expect(offered()).toEqual([['Both sides have new commits', 'Put my commits on top', 'Merge them']]));
    act(() => branchToasts.visibleToasts[0]!.content.action!.onAction());
    await waitFor(() => expect(calls).toEqual(['pull rebase', 'push']));
    for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);

    // An overlap still in a page: the toast leads to Changes.
    const overlap = new GitEditError('MERGE_CONFLICT', 'Getting started still has both versions.', { details: { reason: 'overlap', paths: ['docs/a.md'] } });
    services.git.sync = () => runTask<SyncOutcomeView>('Sync', () => Promise.reject(overlap));
    await user.click(screen.getByRole('button', { name: /commits to push/ }));
    await waitFor(() => expect(offered()).toEqual([['Sort out the overlapping changes first', 'Review changes', undefined]]));
    for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
  });

  it('says when a sync stopped at conflicts, with the way to resolve them (FR-GIT-07)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true });
    const real = services.git.sync.bind(services.git);
    services.git.sync = () => {
      const task = real();
      return { ...task, result: task.result.then((o) => ({ ...o, pulled: 'conflicts' as const, pushed: 'skipped' as const })) };
    };
    for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    await user.click(screen.getByRole('button', { name: /commits to push/ }));
    await waitFor(() => expect(branchToasts.visibleToasts.map((t) => t.content.title)).toEqual(['The pull stopped at conflicts']));
    expect(branchToasts.visibleToasts[0]?.content.action?.label).toBe('Resolve conflicts');
    expect(screen.queryByRole('alert')).toBeNull();
    for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
  });

  it('while a branch opens: spinner, what the switch is doing, and the branch menu is disabled', () => {
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    expect(screen.getByTestId('branch-switch-status').textContent).toBe('');
    act(() => useBranchSwitchStore.setState({ running: { target: 'main', phase: 'switching' } }));
    expect(screen.getByTestId('branch-switch-status').textContent).toBe('Opening main…');
    expect(screen.getByRole('progressbar', { name: 'Opening main…' })).toBeTruthy();
    const branch = screen.getByRole('button', { name: /^Branch docs\/deploy-guide/ });
    expect(branch.getAttribute('aria-disabled')).toBe('true');
    act(() => branch.click());
    expect(parseLocation(location.hash).overlay).toBeNull();
    act(() => useBranchSwitchStore.setState({ running: { target: 'main', phase: 'loading' } }));
    expect(screen.getByTestId('branch-switch-status').textContent).toBe('Loading the pages of main…');
    act(() => useBranchSwitchStore.setState({ running: null }));
    expect(screen.getByTestId('branch-switch-status').textContent).toBe('');
    expect(branch.getAttribute('aria-disabled')).toBeNull();
  });

  it('offers a downloaded update, asks before restarting, and shows the install (D-35)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, updates: 'ready' });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    const entry = screen.getByRole('button', { name: 'Update to 0.9.0' });
    expect(entry.nextElementSibling?.className).toBe('ge-sbar__save-slot');
    await user.click(entry);
    const dialog = await screen.findByRole('alertdialog', { name: 'Restart to update?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restart and update' }));
    await waitFor(() => expect(screen.getByTestId('update-entry').textContent).toBe('Installing 0.9.0…'));
  });

  it('sends a failed install to Settings > Updates, and shows nothing while up to date or downloading', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, updates: 'ready' });
    render(
      <ServicesProvider services={services}>
        <StatusBar />
      </ServicesProvider>,
    );
    act(() => (services.app.updates!.state as ValueStore<UpdateView | null>).update((v) => v && { ...v, error: { code: 'IO_ERROR', message: 'Disk full.' } }));
    const entry = screen.getByRole('button', { name: 'Update to 0.9.0' });
    expect(entry.className).toContain('ge-sbar__warning');
    await user.click(entry);
    expect(parseLocation(location.hash).route).toEqual({ screen: 'settings', section: 'updates' });
    cleanup();

    for (const updates of ['up-to-date', 'downloading', 'error', 'not-installed'] as const) {
      render(
        <ServicesProvider services={createMockServices({ startWithRepository: true, updates })}>
          <StatusBar />
        </ServicesProvider>,
      );
      expect(screen.queryByTestId('update-entry')).toBeNull();
      cleanup();
    }
  });

  it('labels detached HEAD and pluralizes', () => {
    expect(branchAriaLabel({ branch: null, headShortSha: '5b20d4e', operation: null })).toBe('Detached at 5b20d4e. Open branch menu');
    // A stopped pull detaches HEAD, but the user is still on the branch being rebased.
    const pull = {
      kind: 'rebase',
      id: 'rebase 5b20d4e 0ddcc48',
      oursLabel: 'origin/main',
      theirsLabel: 'main',
      startedByGitEdit: true,
      branch: 'main',
    } as const;
    expect(branchAriaLabel({ branch: null, headShortSha: '5b20d4e', operation: pull })).toBe('Branch main. Open branch menu');
    expect(syncAriaLabel(1, 3)).toBe('1 commit to push, 3 to pull. Sync now');
  });
});
