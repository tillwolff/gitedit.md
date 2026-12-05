import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { MOCK_PICKER_BRANCHES } from '../services/mock/data/git';
import { parseLocation } from '../router';
import { CommitPicker, paramFor, pickerView } from './CommitPicker';

const sha7 = (s: string) => s.slice(0, 7);
const view = (
  q: string,
  state = { branch: 'main' as string | null, commit: MOCK_PICKER_BRANCHES[0]!.commits.find((c) => c.shortSha === '2e9c0aa')!.sha as string | null },
) => pickerView(MOCK_PICKER_BRANCHES, state, q);
const names = (v: ReturnType<typeof view>) => v.groups.flatMap((g) => g.branches.map((b) => b.name));

describe('pickerView: the board example table (CommitPicker.md §4)', () => {
  it('default: all branches, 5 commits of main, 2e9c0aa selected', () => {
    const v = view('');
    expect(v.groups.map((g) => g.title)).toEqual(['Local branches', 'Remote branches']);
    expect(names(v)).toEqual(['main', 'docs/deploy-guide', 'docs/adr-template', 'docs/runbook-cleanup', 'origin/docs/api-reference', 'origin/release/3.2']);
    expect(v.commits).toHaveLength(5);
    expect(sha7(v.pickedSha)).toBe('2e9c0aa');
    expect(v.commitsLabel).toBe('Commits on main');
  });

  it('freeze: matching branches, only 7d3a1f2 on main, auto-picked', () => {
    const v = view('freeze');
    expect(names(v)).toEqual(['main', 'docs/deploy-guide', 'docs/runbook-cleanup', 'origin/release/3.2']);
    expect(v.commits.map((c) => c.shortSha)).toEqual(['7d3a1f2']);
    expect(sha7(v.pickedSha)).toBe('7d3a1f2');
  });

  it('9c41: sha prefix', () => {
    const v = view('9c41');
    expect(names(v)).toEqual(['main', 'docs/deploy-guide', 'docs/adr-template', 'origin/docs/api-reference']);
    expect(sha7(v.pickedSha)).toBe('9c41e07');
  });

  it('release: remote only, all its commits', () => {
    const v = view('release');
    expect(v.groups.map((g) => g.title)).toEqual(['Remote branches']);
    expect(v.current?.name).toBe('origin/release/3.2');
    expect(v.commits.length).toBe(2);
    expect(sha7(v.pickedSha)).toBe('b19d0f3');
  });

  it('zzz: no branch, "—", no commits and no commit message', () => {
    const v = view('zzz');
    expect(v.noBranches).toBe(true);
    expect(v.current).toBeNull();
    expect(v.branchName).toBe('—');
    expect(v.commitsLabel).toBe('Commits');
    expect(v.noCommits).toBe(false);
    expect(v.pickedSha).toBe('');
  });

  it('param for a pick: branch name at the tip, commit:<sha>:<branch> otherwise', () => {
    const main = MOCK_PICKER_BRANCHES[0]!;
    expect(paramFor(main, main.tipSha)).toBe('main');
    expect(paramFor(main, main.commits[2]!.sha)).toBe(`commit:${main.commits[2]!.sha}:main`);
  });
});

describe('CommitPicker overlay', () => {
  beforeEach(() => {
    location.hash = '#/compare?base=main&compare=docs%2Fdeploy-guide&overlay=commit-picker&o.side=base';
  });
  afterEach(() => cleanup());

  const mount = (side: 'base' | 'compare' = 'base', onClose = () => {}) => {
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <CommitPicker side={side} onClose={onClose} />
      </ServicesProvider>,
    );
    return services;
  };

  it('shows the base wording, branches with Current, commits with HEAD, the footer summary', async () => {
    mount();
    const dialog = await screen.findByRole('dialog', { name: 'Choose base commit' });
    const branches = within(dialog).getByRole('listbox', { name: 'Branches' });
    await waitFor(() => expect(within(branches).getByRole('option', { name: /^main/ }).getAttribute('aria-selected')).toBe('true'));
    expect(within(branches).getByText('Current')).toBeTruthy();
    const commits = within(dialog).getByRole('listbox', { name: 'Commits on main' });
    expect(within(commits).getAllByRole('option')).toHaveLength(5);
    expect(within(commits).getByText('HEAD')).toBeTruthy();
    expect(within(commits).getByText('Maria Keller · Sep 27')).toBeTruthy();
    expect(screen.getByTestId('commit-picker-summary').textContent).toBe('Basemain9c41e07');
    expect(within(dialog).getByPlaceholderText('Search branches, commit messages or hashes')).toBeTruthy();
  });

  it('searches, picks a commit and applies it to the base side', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await screen.findByRole('dialog', { name: 'Choose base commit' });
    await user.type(within(dialog).getByPlaceholderText('Search branches, commit messages or hashes'), 'freeze');
    await waitFor(() => expect(within(dialog).getByRole('listbox', { name: 'Commits on main' }).textContent).toContain('docs: add Friday deploy freeze'));
    expect(within(dialog).queryByText('HEAD')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Use this commit' }));
    const loc = parseLocation(location.hash);
    expect(loc.overlay).toBeNull();
    expect(loc.route).toMatchObject({ screen: 'compare', compare: 'docs/deploy-guide' });
    expect(loc.route.screen === 'compare' && loc.route.base).toMatch(/^commit:7d3a1f2[0-9a-f]*:main$/);
  });

  it('keyboard: ↓ moves the commit, ↵ uses it; branch click jumps to its tip', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await screen.findByRole('dialog', { name: 'Choose base commit' });
    await waitFor(() => within(dialog).getByRole('listbox', { name: 'Commits on main' }));
    await user.click(within(dialog).getByRole('option', { name: /docs\/adr-template/ }));
    expect(screen.getByTestId('commit-picker-summary').textContent).toBe('Basedocs/adr-templatee41b2d0');
    await user.click(within(dialog).getByPlaceholderText('Search branches, commit messages or hashes'));
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('commit-picker-summary').textContent).toBe('Basedocs/adr-template3f0a9c2');
    await user.keyboard('{Enter}');
    const route = parseLocation(location.hash).route;
    expect(route.screen === 'compare' && route.base).toMatch(/^commit:3f0a9c2[0-9a-f]*:docs\/adr-template$/);
  });

  it('keyboard in the branches list (NFR-11): ↓ moves the focus with the pick, ↵ uses the branch picked with the arrow', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await screen.findByRole('dialog', { name: 'Choose base commit' });
    const branches = within(dialog).getByRole('listbox', { name: 'Branches' });
    await waitFor(() => expect(within(branches).getByRole('option', { name: /^main/ }).getAttribute('aria-selected')).toBe('true'));
    within(dialog).getByPlaceholderText('Search branches, commit messages or hashes').focus();
    await user.tab();
    expect(document.activeElement?.textContent).toMatch(/^main/);
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('commit-picker-summary').textContent).toMatch(/^Basedocs\/deploy-guide/);
    expect(document.activeElement?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement?.textContent).toMatch(/^docs\/deploy-guide/);
    await user.keyboard('{Enter}');
    const route = parseLocation(location.hash).route;
    expect(route.screen === 'compare' && route.base).toBe('docs/deploy-guide');
  });

  it('keyboard in the commits list (NFR-11): ↓ moves the focus with the pick, ↵ uses the commit picked with the arrow', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await screen.findByRole('dialog', { name: 'Choose base commit' });
    const commits = await waitFor(() => within(dialog).getByRole('listbox', { name: 'Commits on main' }));
    const selected = within(commits)
      .getAllByRole('option')
      .find((o) => o.getAttribute('aria-selected') === 'true')!;
    selected.focus();
    expect(screen.getByTestId('commit-picker-summary').textContent).toBe('Basemain9c41e07');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('commit-picker-summary').textContent).toBe('Basemain7d3a1f2');
    expect(document.activeElement?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement?.textContent).toContain('7d3a1f2');
    await user.keyboard('{Enter}');
    const route = parseLocation(location.hash).route;
    expect(route.screen === 'compare' && route.base).toMatch(/^commit:7d3a1f2[0-9a-f]*:main$/);
  });

  it('compare side wording and the working tree pseudo revision (FR-DIFF-01)', async () => {
    location.hash = '#/compare?base=main&compare=docs%2Fdeploy-guide&overlay=commit-picker&o.side=compare';
    mount('compare');
    const user = userEvent.setup();
    const dialog = await screen.findByRole('dialog', { name: 'Choose commit to compare' });
    await waitFor(() =>
      expect(
        within(dialog)
          .getByRole('option', { name: /^docs\/deploy-guide/ })
          .getAttribute('aria-selected'),
      ).toBe('true'),
    );
    await user.click(within(dialog).getByRole('option', { name: 'Working tree' }));
    expect(screen.getByTestId('commit-picker-summary').textContent).toBe('CompareWorking tree');
    await user.click(within(dialog).getByRole('button', { name: 'Use this commit' }));
    expect(parseLocation(location.hash).route).toMatchObject({ screen: 'compare', base: 'main', compare: 'working-tree' });
  });

  it('Cancel closes without changing the route', async () => {
    let closed = 0;
    mount('base', () => closed++);
    const user = userEvent.setup();
    const dialog = await screen.findByRole('dialog', { name: 'Choose base commit' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(closed).toBe(1);
    expect(parseLocation(location.hash).route).toMatchObject({ base: 'main' });
  });
});
