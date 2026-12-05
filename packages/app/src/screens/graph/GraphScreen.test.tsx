import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import type { GitStateView } from '../../services/types';
import { parseLocation, useLocation } from '../../router';
import { menuModel } from '../../overlays/BranchMenu';
import { GraphScreen } from './GraphScreen';
import { CommitScreen } from './CommitScreen';

const sha = (short: string) => short.padEnd(40, 'f');

/** The screen as App renders it: the route's `sha` / `path` go in as props. */
function Routed() {
  const { route } = useLocation();
  if (route.screen === 'commit') return <CommitScreen sha={route.sha} {...(route.path ? { path: route.path } : {})} />;
  return <GraphScreen {...(route.screen === 'graph' && route.sha ? { sha: route.sha } : {})} />;
}

function renderGraph(services: MockAppServices) {
  return render(
    <ServicesProvider services={services}>
      <Routed />
    </ServicesProvider>,
  );
}

const list = () => screen.getByRole('list', { name: 'Commits, newest first' });
const rowOf = (subject: string) => within(list()).getByText(subject).closest('button')!;
const aside = () => screen.getByRole('complementary');

beforeEach(() => {
  history.replaceState(null, '', '#/graph');
});
afterEach(() => cleanup());

describe('Git graph (Git graph board; FR-GIT-16)', () => {
  it('lists every branch’s commits with labels, the pending row on top and HEAD selected', async () => {
    renderGraph(createMockServices({ startWithRepository: true }));
    await screen.findByText('docs: first deploy guide');
    expect(screen.getByText('11 commits · 3 local · 4 remote')).toBeTruthy();
    const rows = within(list()).getAllByRole('button');
    expect(rows).toHaveLength(12);
    expect(rows[0]!.textContent).toContain('4 uncommitted changes');
    expect(rows[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(rows[1]!.textContent).toContain('docs/deploy-guide');
    expect(rows[1]!.textContent).toContain('Local branch docs/deploy-guide, checked out');
    expect(rowOf('runbooks: add database failover runbook').textContent).toContain('Local and origin/docs/runbooks');
    expect(rowOf('docs: draft search service page').textContent).toContain('Remote only: origin/docs/search-service');
    // Regression: a remote branch whose local branch is at another commit (here 2 ahead) was called "Remote only".
    const behind = rowOf('docs: add Friday deploy freeze').textContent;
    expect(behind).toContain('Remote origin/docs/deploy-guide; local docs/deploy-guide is at another commit');
    expect(behind).not.toContain('Remote only');
    expect(rowOf('docs: document staging smoke tests').textContent).toContain('Tag v2.13.0');
    // One line per parent, the pending row dashed.
    const lines = screen.getByTestId('graph-lines');
    expect(lines.querySelectorAll('path').length).toBe(12);
    expect(lines.querySelectorAll('path[stroke-dasharray]').length).toBe(1);
    expect(within(aside()).getByRole('heading', { name: 'docs: link hotfix process from deploy guide' })).toBeTruthy();
    expect(within(aside()).getByText('Sep 24, 2026 at 10:42')).toBeTruthy();
    await within(aside()).findByText('2 files changed');
    const file = within(aside()).getByRole('link', { name: /Deploy to production/ });
    expect(parseLocation(file.getAttribute('href')!).route).toEqual({ screen: 'commit', sha: sha('5b20d4e'), path: 'docs/guides/deploy.md' });
    expect(screen.getByText('Beginning of history')).toBeTruthy();
  });

  it('selects commits by click and ↑ / ↓, and explains merge commits', async () => {
    const user = userEvent.setup();
    renderGraph(createMockServices({ startWithRepository: true }));
    await user.click(await screen.findByText("Merge branch 'docs/glossary' into main"));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'graph', sha: sha('4fa0c19') }));
    expect(within(aside()).getByText(/Merge commit\. Changes are shown against its first parent/)).toBeTruthy();
    // The panel keeps to the message, the author and the files.
    expect(within(aside()).queryByText('Parents')).toBeNull();
    expect(within(aside()).queryByRole('button', { name: 'Branch from here' })).toBeNull();
    expect(within(aside()).queryByRole('button', { name: 'Browse at this commit' })).toBeNull();
    await user.click(rowOf('glossary: define p95 and SLO'));
    await waitFor(() => expect(within(aside()).getByRole('heading', { name: 'glossary: define p95 and SLO' })).toBeTruthy());
    expect(rowOf('glossary: define p95 and SLO').getAttribute('aria-pressed')).toBe('true');
    rowOf('glossary: define p95 and SLO').focus();
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(within(aside()).getByRole('heading', { name: 'docs: move deploy guide into guides/' })).toBeTruthy());
    expect(document.activeElement).toBe(rowOf('docs: move deploy guide into guides/'));
    await user.keyboard('{ArrowUp}{ArrowUp}');
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'graph', sha: sha('4fa0c19') }));
  });

  it('keeps the commit message short so the files get the panel; Show more expands it only when it is cut off', async () => {
    const user = userEvent.setup();
    renderGraph(createMockServices({ startWithRepository: true }));
    const message = await screen.findByTestId('commit-message');
    // happy-dom has no layout: nothing is cut off, so there is no toggle.
    expect(within(aside()).queryByRole('button', { name: /Show more/ })).toBeNull();
    expect(message.querySelector('.ge-graph-commit__body')!.className).toContain('is-clamped');
    // A clamped body taller than its box: the toggle appears.
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('is-clamped') && this.classList.contains('ge-graph-commit__body') ? 200 : 0;
      },
    });
    try {
      await user.click(rowOf('runbooks: add database failover runbook'));
      const more = await within(aside()).findByRole('button', { name: /Show more/ });
      expect(more.getAttribute('aria-expanded')).toBe('false');
      expect(more.getAttribute('aria-controls')).toBe(screen.getByTestId('commit-message').id);
      await user.click(more);
      const less = within(aside()).getByRole('button', { name: /Show less/ });
      expect(less.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByTestId('commit-message').className).toContain('is-expanded');
      expect(screen.getByTestId('commit-message').querySelector('.is-clamped')).toBeNull();
      await user.click(less);
      expect(within(aside()).getByRole('button', { name: /Show more/ })).toBeTruthy();
      // Another commit starts collapsed again.
      await user.click(rowOf('docs: fix links to moved guides'));
      await waitFor(() => expect(within(aside()).getByRole('heading', { name: 'docs: fix links to moved guides' }).className).toContain('is-clamped'));
    } finally {
      if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scroll);
    }
  });

  it('shows the uncommitted changes of the pending row and the way to commit them', async () => {
    const user = userEvent.setup();
    renderGraph(createMockServices({ startWithRepository: true }));
    await user.click(await screen.findByText('4 uncommitted changes'));
    await within(aside()).findByRole('heading', { name: 'Uncommitted changes' });
    expect(aside().textContent).toContain('4 changes on docs/deploy-guide');
    expect(within(aside()).getByText('Unstaged · 2')).toBeTruthy();
    expect(within(aside()).getByText('Staged · 2')).toBeTruthy();
    // Edits are on disk as they are made (D-36): no Unsaved group.
    expect(within(aside()).queryByRole('region', { name: 'Unsaved' })).toBeNull();
    expect(aside().textContent).not.toMatch(/unsaved/i);
    expect(aside().textContent).toContain('pipeline.png');
    expect(aside().textContent).toContain('84 KB');
    await user.click(within(aside()).getByRole('button', { name: /Review and commit/ }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'changes' });
  });

  it('filters the branch list and jumps to a branch’s tip', async () => {
    const user = userEvent.setup();
    renderGraph(createMockServices({ startWithRepository: true }));
    expect((await screen.findByRole('region', { name: 'Remote · origin' })).textContent).toContain('remote only');
    const side = screen.getByRole('region', { name: 'Branches' });
    await user.type(within(side).getByRole('searchbox', { name: 'Filter branches and tags' }), 'search');
    const items = within(side).getAllByRole('button', { pressed: false });
    expect(items.map((b) => b.textContent)).toEqual(['docs/search-serviceremote only']);
    await user.click(items[0]!);
    await waitFor(() => expect(within(aside()).getByRole('heading', { name: 'docs: draft search service page' })).toBeTruthy());
  });
});

describe('Git graph header: Fetch, Pull and Push (FR-GIT-03, FR-GIT-14)', () => {
  const headerButton = (label: string) => {
    const header = document.querySelector<HTMLElement>('.ge-graph-head')!;
    return within(header)
      .getAllByRole('button')
      .find((b) => b.textContent?.startsWith(label))!;
  };
  const withGit = (services: MockAppServices, extra: Partial<GitStateView>): MockAppServices => {
    const state = new ValueStore<GitStateView | null>({ ...services.git.state.get()!, ...extra });
    return { ...services, git: { ...services.git, state } };
  };

  it('pulls and pushes with the counts of the branch', async () => {
    renderGraph(
      withGit(createMockServices({ startWithRepository: true }), { upstream: { name: 'origin/docs/deploy-guide', ahead: 2, behind: 3, gone: false } }),
    );
    await screen.findByText('docs: first deploy guide');
    expect(headerButton('Pull').textContent).toBe('Pull3');
    expect(headerButton('Pull').hasAttribute('disabled')).toBe(false);
    expect(headerButton('Push').textContent).toBe('Push2');
    expect(headerButton('Push').hasAttribute('disabled')).toBe(false);
    expect(headerButton('Fetch').hasAttribute('disabled')).toBe(false);
  });

  it('offers what the Branch menu offers: no Push with nothing to push, no Pull for a branch that is not on the remote', async () => {
    const upToDate = renderGraph(
      withGit(createMockServices({ startWithRepository: true }), { upstream: { name: 'origin/docs/deploy-guide', ahead: 0, behind: 0, gone: false } }),
    );
    await screen.findByText('docs: first deploy guide');
    expect(headerButton('Push').hasAttribute('disabled')).toBe(true);
    expect(headerButton('Pull').hasAttribute('disabled')).toBe(false);
    upToDate.unmount();
    renderGraph(withGit(createMockServices({ startWithRepository: true }), { upstream: null }));
    await screen.findByText('docs: first deploy guide');
    // Push publishes it.
    expect(headerButton('Push').hasAttribute('disabled')).toBe(false);
    expect(headerButton('Pull').hasAttribute('disabled')).toBe(true);
  });

  it('waits for a pull stopped at conflicts: Pull and Push are disabled, as in the Branch menu, and their counts still show', async () => {
    // HEAD is detached until the pull is finished; git's state keeps the branch's upstream and its counts meanwhile.
    // Regression: both were enabled with their counts, Push failed with "You are not on a branch right now (detached
    // HEAD)" while the status bar named the branch, and Pull with "An operation is in progress".
    const mock = createMockServices({ startWithRepository: true });
    const stopped = {
      branch: null,
      headShortSha: '0ddcc48',
      upstream: { name: 'origin/docs/deploy-guide', ahead: 1, behind: 1, gone: false },
      operation: {
        kind: 'rebase' as const,
        id: 'rebase 5b20d4e 0ddcc48',
        oursLabel: 'origin/docs/deploy-guide',
        theirsLabel: 'docs/deploy-guide',
        startedByGitEdit: true,
        branch: 'docs/deploy-guide',
      },
    };
    const services = withGit(mock, stopped);
    renderGraph(services);
    await screen.findByText('docs: first deploy guide');
    expect(headerButton('Pull').textContent).toBe('Pull1');
    expect(headerButton('Pull').hasAttribute('disabled')).toBe(true);
    expect(headerButton('Push').textContent).toBe('Push1');
    expect(headerButton('Push').hasAttribute('disabled')).toBe(true);
    expect(headerButton('Fetch').hasAttribute('disabled')).toBe(false);
    // The same as the Branch menu says.
    const menu = menuModel(services.git.state.get()!, new Date(), null);
    expect(menu.find((i) => i.id === 'pull')?.disabled).toBe(true);
    expect(menu.find((i) => i.id === 'push')?.disabled).toBe(true);
  });

  it('waits for a pull stopped at a merge: Pull and Push are disabled though HEAD stays on the branch, and their counts still show', async () => {
    // A pull with `pull.rebase=false` (Q-18) or the `merge` pull strategy stops with HEAD on the branch and commits on
    // both sides. Regression: Push 3 was enabled and always failed with "The remote has new commits", whose "Pull, then
    // push" could not work either, while the status bar said Sync waits until the merge is finished.
    const stopped = {
      upstream: { name: 'origin/docs/deploy-guide', ahead: 3, behind: 1, gone: false },
      operation: {
        kind: 'merge' as const,
        id: 'merge 5b20d4e',
        oursLabel: 'docs/deploy-guide',
        theirsLabel: 'origin/docs/deploy-guide',
        startedByGitEdit: true,
      },
    };
    const services = withGit(createMockServices({ startWithRepository: true }), stopped);
    renderGraph(services);
    await screen.findByText('docs: first deploy guide');
    expect(headerButton('Pull').textContent).toBe('Pull1');
    expect(headerButton('Pull').hasAttribute('disabled')).toBe(true);
    expect(headerButton('Push').textContent).toBe('Push3');
    expect(headerButton('Push').hasAttribute('disabled')).toBe(true);
    expect(headerButton('Fetch').hasAttribute('disabled')).toBe(false);
    const menu = menuModel(services.git.state.get()!, new Date(), null);
    expect(menu.find((i) => i.id === 'pull')?.disabled).toBe(true);
    expect(menu.find((i) => i.id === 'push')?.disabled).toBe(true);
  });
});

describe('Commit diff (Git graph board, commit diff; FR-GIT-17)', () => {
  it('shows one file of the commit against its parent, with previous / next file', async () => {
    const user = userEvent.setup();
    history.replaceState(null, '', `#/commit?sha=${sha('5b20d4e')}`);
    const services = createMockServices({ startWithRepository: true });
    await services.settings.update({ diff: { ...services.settings.value.get().diff, view: 'source', layout: 'split' } });
    renderGraph(services);
    await screen.findByText('File 1 of 2');
    const side = screen.getByRole('region', { name: 'Commit' });
    expect(side.textContent).toContain('docs: link hotfix process from deploy guide');
    expect(side.textContent).toContain('Parent a41f9e0');
    expect(side.textContent).toContain('2 files changed');
    await waitFor(() => expect(screen.getByTestId('diff-columns').textContent).toContain('Beforea41f9e0'));
    expect(screen.getByTestId('diff-columns').textContent).toContain('After5b20d4e');
    expect(screen.getByRole('button', { name: 'Previous file' }).hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Next file' }));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'commit', sha: sha('5b20d4e'), path: 'docs/runbooks/hotfix.md' }));
    await screen.findByText('File 2 of 2');
    await waitFor(() => expect(screen.getByTestId('diff-panel').textContent).toContain('Use this process when a fix must ship during a deploy freeze.'));
    await user.click(within(side).getByRole('button', { name: /Git graph/ }));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'graph', sha: sha('5b20d4e') }));
  });
});
