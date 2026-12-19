import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Emitter, GitEditError, ValueStore, runTask } from '@gitedit/platform';
import { aiChangedLabel } from '@gitedit/ui';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import type { AppServices, ChangeEntry, ChangesView, CommitOutcomeView, GitStateView, Invalidation } from '../../services/types';
import { parseLocation } from '../../router';
import { ChangesScreen } from './ChangesScreen';
import {
  commitLabel,
  commitMeta,
  commitScope,
  discardCopy,
  identityNote,
  linkedRepositoryNote,
  notRunNotes,
  orderByPage,
  resolveSelection,
  rowAction,
} from './model';

function mount(services: AppServices = createMockServices({ startWithRepository: true })) {
  render(
    <ServicesProvider services={services}>
      <ChangesScreen />
    </ServicesProvider>,
  );
  return services;
}

const panel = () => screen.getByRole('region', { name: 'Changes' });
const group = (name: string) => within(panel()).getByRole('region', { name });
const treeLabel = (row: HTMLElement) => row.querySelector('.ge-tree-row__label')?.textContent;
const commitButton = () => within(screen.getByRole('form', { name: 'Commit' })).getByRole('button', { name: /^Commit( all)?( \d+ files?)?$/ });

describe('ChangesScreen (Changes.md; FR-GIT-01, FR-GIT-02, FR-GIT-15)', () => {
  beforeEach(() => {
    location.hash = '#/changes';
  });
  afterEach(() => cleanup());

  it('lists Unstaged · 2, Staged · 2 with status letters, counts and group actions; no Unsaved group (D-36)', async () => {
    mount();
    await waitFor(() => expect(within(panel()).getByText('Staged · 2')).toBeTruthy());
    expect(within(panel()).getByText('Unstaged · 2')).toBeTruthy();
    expect(within(group('Unstaged')).getByRole('img', { name: 'Added' })).toBeTruthy();
    expect(group('Staged').textContent).toContain('84 KB');
    for (const label of ['Stage all', 'Unstage all']) expect(within(panel()).getByRole('button', { name: label })).toBeTruthy();
    // Every edit is on disk as it is made: no Unsaved group, no Save all, no unsaved dots, no AI dots without AI changes.
    expect(within(panel()).queryByRole('region', { name: 'Unsaved' })).toBeNull();
    expect(within(panel()).queryByText(/Unsaved|Save to stage/)).toBeNull();
    expect(within(panel()).queryByRole('button', { name: /^Save/ })).toBeNull();
    expect(within(panel()).queryByRole('img', { name: /Unsaved|^Changed by/ })).toBeNull();
    expect(within(panel()).getByText('docs/deploy-guide')).toBeTruthy();
    expect(within(panel()).getByRole('link', { name: 'Compare commits' }).getAttribute('href')).toBe('#/compare');
  });

  it('offers Retry when another tool holds a git lock, and Retry does it again (FR-GIT-12)', async () => {
    const services = mount(createMockServices({ startWithRepository: true }));
    const user = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 2')).toBeTruthy());
    (services as MockAppServices).mock.failNext('git.stage', 'LOCKED', "Unable to create 'index.lock': File exists.");
    await user.click(within(panel()).getByRole('button', { name: 'Stage all' }));
    const alert = await within(panel()).findByRole('alert');
    expect(alert.textContent).toContain('Another tool is using git');
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(panel()).getByText('Staged · 4')).toBeTruthy());
    expect(within(panel()).queryByRole('alert')).toBeNull();
    // A failure without a retry (nothing to try again) offers only Dismiss.
    (services as MockAppServices).mock.failNext('git.unstage', 'INVALID_ARGUMENT', 'Nope.');
    await user.click(within(panel()).getByRole('button', { name: 'Unstage all' }));
    const other = await within(panel()).findByRole('alert');
    expect(within(other).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(within(other).getByRole('button', { name: 'Dismiss' })).toBeTruthy();
  });

  it('selects the first staged file and shows its diff with the Staged chip', async () => {
    mount();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Deploy to production', level: 2 })).toBeTruthy());
    const row = within(group('Staged')).getAllByRole('link')[0]!;
    expect(row.getAttribute('aria-current')).toBe('true');
    expect(within(group('Staged')).getByRole('button', { name: 'Unstage guides/deploy.md' })).toBeTruthy();
    expect(screen.getByTestId('diff-panel').textContent).toContain('Staged');
  });

  it('selecting a row loads its diff and puts the selection in the route', async () => {
    mount();
    const user = userEvent.setup();
    await waitFor(() => within(group('Unstaged')).getByText('Backend services'));
    await user.click(within(group('Unstaged')).getByText('Backend services'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'changes', group: 'unstaged', path: 'docs/architecture/backend.md' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Backend services', level: 2 })).toBeTruthy());
    expect(screen.getByTestId('diff-panel').textContent).toContain('Unstaged');
  });

  it('stages and unstages a file; the selection follows the file', async () => {
    const services = mount();
    const user = userEvent.setup();
    await waitFor(() => within(group('Unstaged')).getByText('Backend services'));
    await user.click(within(group('Unstaged')).getByText('Backend services'));
    await user.click(within(group('Unstaged')).getByRole('button', { name: 'Stage architecture/backend.md' }));
    await waitFor(() => expect(within(panel()).getByText('Staged · 3')).toBeTruthy());
    expect(services.git.changes.get()!.groups.staged.some((e) => e.path === 'docs/architecture/backend.md')).toBe(true);
    await waitFor(() => expect(within(group('Staged')).getByRole('button', { name: 'Unstage architecture/backend.md' })).toBeTruthy());
    await user.click(within(panel()).getByRole('button', { name: 'Unstage all' }));
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 4')).toBeTruthy());
    expect(within(panel()).queryByRole('region', { name: 'Staged' })).toBeNull();
    // Nothing staged: the commit button commits every unstaged change.
    expect(commitButton().textContent).toBe('Commit all 4 files');
    expect(commitButton().hasAttribute('disabled') || commitButton().hasAttribute('data-disabled')).toBe(false);
  });

  it('commits all unstaged changes when nothing is staged', async () => {
    const services = mount();
    const user = userEvent.setup();
    await waitFor(() => expect(commitButton().textContent).toBe('Commit 2 files'));
    await user.click(within(panel()).getByRole('button', { name: 'Unstage all' }));
    await waitFor(() => expect(commitButton().textContent).toBe('Commit all 4 files'));
    await user.click(commitButton());
    const done = await screen.findByTestId('commit-done');
    expect(done.textContent).toContain('4 files');
    await waitFor(() => expect(services.git.changes.get()!.groups.unstaged).toHaveLength(0));
    expect(services.git.changes.get()!.groups.staged).toHaveLength(0);
  });

  it('reverts a single file from its row, staged rows back to the last commit', async () => {
    const services = mount();
    const user = userEvent.setup();
    await waitFor(() => within(group('Unstaged')).getByText('Backend services'));
    await user.click(within(group('Unstaged')).getByRole('button', { name: 'Revert architecture/backend.md' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Revert Backend services?');
    await user.click(within(dialog).getByRole('button', { name: 'Revert file' }));
    await waitFor(() => expect(services.git.changes.get()!.groups.unstaged.some((e) => e.path === 'docs/architecture/backend.md')).toBe(false));
    const staged = services.git.changes.get()!.groups.staged[0]!;
    await user.click(within(group('Staged')).getByRole('button', { name: `Revert ${staged.displayPath}` }));
    const second = await screen.findByRole('alertdialog');
    expect(second.textContent).toMatch(/to the last commit\?|Remove /);
    await user.click(within(second).getByRole('button', { name: /Revert file|Remove file/ }));
    await waitFor(() => expect(services.git.changes.get()!.groups.staged.some((e) => e.path === staged.path)).toBe(false));
  });

  // Regression (NFR-11): the row's focused Stage, Unstage or Revert button left with the file, and the focus fell back
  // to the page body; the next Tab started at the top of the window again.
  it('list view: Stage, Unstage and Revert from the keyboard move the focus to the row now in that place, else the one before, else the Changes heading', async () => {
    mount();
    const user = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 2')).toBeTruthy());
    const press = async (name: string) => {
      act(() => within(panel()).getByRole('button', { name }).focus());
      await user.keyboard('{Enter}');
    };
    const link = (g: string, name: RegExp) => within(group(g)).getByRole('link', { name });
    // Stage the first unstaged file: the one after it is in its place now.
    await press('Stage architecture/backend.md');
    await waitFor(() => expect(within(panel()).getByText('Staged · 3')).toBeTruthy());
    expect(document.activeElement).toBe(link('Unstaged', /Data model/));
    // Unstage the last staged file: the one before it.
    await press('Unstage architecture/backend.md');
    await waitFor(() => expect(within(panel()).getByText('Staged · 2')).toBeTruthy());
    expect(document.activeElement).toBe(link('Staged', /pipeline\.png/));
    // Revert, confirmed from the keyboard in the dialog.
    await press('Revert architecture/data-model.md');
    const dialog = await screen.findByRole('alertdialog');
    act(() => within(dialog).getByRole('button', { name: 'Remove file' }).focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 1')).toBeTruthy());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(link('Unstaged', /Backend services/));
    // The group's last file: the group is gone, the Changes heading has the focus.
    await press('Stage architecture/backend.md');
    await waitFor(() => expect(within(panel()).queryByRole('region', { name: 'Unstaged' })).toBeNull());
    expect(document.activeElement).toBe(within(panel()).getByRole('heading', { name: 'Changes', level: 2 }));
  });

  it('tree view: Stage, Unstage and Revert from the keyboard move the focus to the row that followed the file, else the one before, else the Changes heading', async () => {
    const services = createMockServices({ startWithRepository: true });
    await services.settings.update({ diff: { ...services.settings.value.get().diff, changesFileView: 'tree' } });
    mount(services);
    const user = userEvent.setup();
    const tree = (g: string) => within(group(g)).getByRole('tree', { name: `${g} files` });
    await waitFor(() => within(tree('Unstaged')).getByText('Backend services'));
    const focused = () =>
      document.activeElement?.getAttribute('role') === 'treeitem' ? treeLabel(document.activeElement as HTMLElement) : document.activeElement?.tagName;
    const keyboard = async (from: string, buttonName: string) => {
      // From the row, Tab to its Revert and then its Stage / Unstage button.
      const row = within(panel()).getByRole('treeitem', { name: new RegExp(`^${from}`) });
      act(() => row.focus());
      await user.tab();
      if (!buttonName.startsWith('Revert')) await user.tab();
      expect(document.activeElement?.getAttribute('aria-label')).toBe(buttonName);
      await user.keyboard('{Enter}');
    };
    const labels = (g: string) =>
      within(tree(g))
        .getAllByRole('treeitem')
        .map((r) => treeLabel(r));
    // Unstaged: Architecture > Backend services, Data model. Staging Backend services puts Data model in its place.
    await keyboard('Backend services', 'Stage architecture/backend.md');
    await waitFor(() => expect(within(panel()).getByText('Staged · 3')).toBeTruthy());
    expect(labels('Unstaged')).toEqual(['Architecture', 'Data model']);
    expect(focused()).toBe('Data model');
    expect(tree('Unstaged').contains(document.activeElement)).toBe(true);
    // Staged, the last row (its folder goes with it): the row before them.
    expect(labels('Staged')).toEqual(['Architecture', 'Backend services', 'guides', 'Deploy to production', 'deploy.assets', 'pipeline.png']);
    await keyboard('pipeline.png', 'Unstage guides/deploy.assets/');
    await waitFor(() => expect(within(panel()).getByText('Staged · 2')).toBeTruthy());
    expect(labels('Staged')).toEqual(['Architecture', 'Backend services', 'guides', 'Deploy to production']);
    expect(focused()).toBe('Deploy to production');
    expect(tree('Staged').contains(document.activeElement)).toBe(true);
    // Revert, confirmed from the keyboard in the dialog: its folder goes with it, and the row that followed it, the
    // next folder, has the focus (not the row now at its old index).
    expect(labels('Unstaged')).toEqual(['Architecture', 'Data model', 'guides', 'deploy.assets', 'pipeline.png']);
    await keyboard('Data model', 'Revert architecture/data-model.md');
    const dialog = await screen.findByRole('alertdialog');
    act(() => within(dialog).getByRole('button', { name: 'Remove file' }).focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 1')).toBeTruthy());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(labels('Unstaged')).toEqual(['guides', 'deploy.assets', 'pipeline.png']);
    expect(focused()).toBe('guides');
    expect(tree('Unstaged').contains(document.activeElement)).toBe(true);
    // The group's last file: the group is gone, the Changes heading has the focus.
    await keyboard('pipeline.png', 'Stage guides/deploy.assets/');
    await waitFor(() => expect(within(panel()).queryByRole('region', { name: 'Unstaged' })).toBeNull());
    expect(document.activeElement).toBe(within(panel()).getByRole('heading', { name: 'Changes', level: 2 }));
  });

  // Regression (NFR-11): the place was the row's index among the group's rows, folders included. When the file was the
  // only change in its folders, they went with it, and the focus skipped the rows that followed it.
  it('tree view: Stage from the keyboard moves the focus to the row that followed the file when its folders go too', async () => {
    const mock = createMockServices({ startWithRepository: true });
    await mock.settings.update({ diff: { ...mock.settings.value.get().diff, changesFileView: 'tree' } });
    const file = (path: string): ChangeEntry => ({
      path,
      displayPath: path,
      title: path.split('/').pop()!.replace(/\.md$/, ''),
      isAsset: false,
      pagePath: path,
      status: 'M',
    });
    const view = (unstaged: ChangeEntry[], staged: ChangeEntry[]): ChangesView => ({
      groups: { unstaged, staged, conflicted: [] },
      summary: { changeCount: unstaged.length + staged.length, pageCount: unstaged.length + staged.length },
    });
    const changes = new ValueStore<ChangesView | null>(view([file('a/b/c/x.md'), file('y.md'), file('z.md'), file('w.md')], []));
    const stage = async (paths: readonly string[]) => {
      const cur = changes.get()!;
      changes.set(
        view(
          cur.groups.unstaged.filter((e) => !paths.includes(e.path)),
          [...cur.groups.staged, ...cur.groups.unstaged.filter((e) => paths.includes(e.path))],
        ),
      );
    };
    mount({ ...mock, git: { ...mock.git, changes, stage } });
    const user = userEvent.setup();
    const labels = () => within(group('Unstaged')).getAllByRole('treeitem').map(treeLabel);
    await waitFor(() => expect(labels()).toEqual(['a', 'b', 'c', 'x', 'w', 'y', 'z']));
    act(() => within(group('Unstaged')).getByRole('button', { name: 'Stage a/b/c/x.md' }).focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(labels()).toEqual(['w', 'y', 'z']));
    expect(treeLabel(document.activeElement as HTMLElement)).toBe('w');
    // The last row, its place now past the end: the row before it.
    act(() => within(group('Unstaged')).getByRole('button', { name: 'Stage z.md' }).focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(labels()).toEqual(['w', 'y']));
    expect(treeLabel(document.activeElement as HTMLElement)).toBe('y');
  });

  // Regression (NFR-11): a group's head button (Stage all, Unstage all, Mark resolved) left with its group, and the focus
  // fell back to the page body.
  it('Stage all, Unstage all and Mark resolved from the keyboard move the focus to the Changes heading when their group is gone', async () => {
    mount();
    const user = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 2')).toBeTruthy());
    const heading = () => within(panel()).getByRole('heading', { name: 'Changes', level: 2 });
    for (const [action, gone, other] of [
      ['Stage all', 'Unstaged', 'Staged · 4'],
      ['Unstage all', 'Staged', 'Unstaged · 4'],
    ] as const) {
      act(() => within(group(gone)).getByRole('button', { name: action }).focus());
      await user.keyboard('{Enter}');
      await waitFor(() => expect(within(panel()).queryByRole('region', { name: gone })).toBeNull());
      expect(within(panel()).getByText(other)).toBeTruthy();
      expect(document.activeElement).toBe(heading());
    }
    cleanup();
    // Mark resolved, with no operation in progress.
    const mock = createMockServices({ startWithRepository: true });
    const page: ChangeEntry = {
      path: 'docs/guides/deploy.md',
      displayPath: 'guides/deploy.md',
      title: 'Deploy',
      isAsset: false,
      pagePath: 'docs/guides/deploy.md',
      status: 'U',
    };
    const changes = new ValueStore<ChangesView | null>({ groups: { unstaged: [], staged: [], conflicted: [page] }, summary: { changeCount: 1, pageCount: 1 } });
    const stage = async () =>
      changes.set({ groups: { unstaged: [], staged: [{ ...page, status: 'M' }], conflicted: [] }, summary: { changeCount: 1, pageCount: 1 } });
    mount({ ...mock, git: { ...mock.git, changes, stage } });
    await waitFor(() => expect(within(panel()).getByText('Conflicted · 1')).toBeTruthy());
    act(() => within(group('Conflicted')).getByRole('button', { name: 'Mark resolved' }).focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(panel()).queryByRole('region', { name: 'Conflicted' })).toBeNull());
    expect(document.activeElement).toBe(heading());
  });

  it('an edit is an Unstaged change once written; AI changes not committed yet carry the purple AI dot (FR-AI-27, D-36)', async () => {
    const services = mount(createMockServices({ startWithRepository: true, writeDelayMs: 0 }));
    const user = userEvent.setup();
    await waitFor(() => within(panel()).getByText('Unstaged · 2'));
    // The user's own edit: the page joins Unstaged when it is written, without a dot.
    const own = await services.pages.openEditor('docs/runbooks/incident-response.md');
    act(() => own.update({ text: `${own.initial.text}More.\n`, edits: [{ from: own.initial.text.length, to: own.initial.text.length, insert: 'More.\n' }] }));
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 3')).toBeTruthy());
    expect(within(panel()).queryByRole('img', { name: /^Changed by/ })).toBeNull();
    // An AI edit (Claude Code over MCP) of another page: written like the user's, and its row gets the dot.
    const session = await services.pages.openEditor('docs/guides/local-development.md');
    act(() => session.applyAiEdit!([{ from: 0, to: 0, insert: 'Set up in ten minutes.\n\n' }], { by: 'Claude Code' }));
    await waitFor(() => expect(within(panel()).getByText('Unstaged · 4')).toBeTruthy());
    expect(aiChangedLabel('Claude Code')).toBe('Changed by Claude Code, not committed yet');
    const dot = within(group('Unstaged')).getByRole('img', { name: 'Changed by Claude Code, not committed yet' });
    expect(dot.getAttribute('title')).toBe('Changed by Claude Code, not committed yet');
    expect(dot.classList.contains('is-ai')).toBe(true);
    expect(dot.closest('.ge-file-row')?.textContent).toContain('Local development');
    expect(within(panel()).getAllByRole('img', { name: /^Changed by/ })).toHaveLength(1);
    // Staged, still not committed: the dot stays; committing it drops the mark and the dot.
    await user.click(within(group('Unstaged')).getByRole('button', { name: 'Stage guides/local-development.md' }));
    await waitFor(() => expect(within(group('Staged')).getByRole('img', { name: 'Changed by Claude Code, not committed yet' })).toBeTruthy());
    await act(async () => {
      await services.git.commit({ message: 'docs: local setup', signoff: false }).result;
    });
    await waitFor(() => expect(within(panel()).queryByRole('img', { name: /^Changed by/ })).toBeNull());
    await act(async () => {
      await session.close();
      await own.close();
    });
  });

  it('discards with confirmation from "More change actions" (FR-GIT-01)', async () => {
    const services = mount();
    const user = userEvent.setup();
    await waitFor(() => within(group('Unstaged')).getByText('Backend services'));
    await user.click(within(group('Unstaged')).getByText('Backend services'));
    await user.click(within(panel()).getByRole('button', { name: 'More change actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Revert architecture/backend.md…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Revert Backend services?');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(services.git.changes.get()!.groups.unstaged).toHaveLength(2);
    await user.click(within(panel()).getByRole('button', { name: 'More change actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Discard all unstaged changes…' }));
    const all = await screen.findByRole('alertdialog');
    await user.click(within(all).getByRole('button', { name: 'Discard all' }));
    await waitFor(() => expect(services.git.changes.get()!.groups.unstaged).toHaveLength(0));
  });

  it('"Show as" and "Names" in the ⋯ menu switch to the tree and to file names, and stay in the settings (Changes board)', async () => {
    const services = mount();
    const user = userEvent.setup();
    await waitFor(() => within(group('Staged')).getByText('Deploy to production'));
    await user.click(within(panel()).getByRole('button', { name: 'More change actions' }));
    expect((await screen.findByRole('menuitemradio', { name: 'List' })).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menuitemradio', { name: 'Tree' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('menuitemradio', { name: 'Page titles' }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('menuitemradio', { name: 'Tree' }));
    await waitFor(() => expect(services.settings.value.get().diff.changesFileView).toBe('tree'));

    // Staged: the guides folder holds the page and its asset folder; the selected page keeps its Unstage action.
    const staged = within(group('Staged')).getByRole('tree', { name: 'Staged files' });
    const status = (r: HTMLElement) =>
      within(r)
        .queryByRole('img', { name: /^(Modified|Added)$/ })
        ?.getAttribute('aria-label') ?? null;
    expect(
      within(staged)
        .getAllByRole('treeitem')
        .map((r) => [r.getAttribute('aria-level'), treeLabel(r), status(r)]),
    ).toEqual([
      ['1', 'guides', null],
      ['2', 'Deploy to production', 'Modified'],
      ['2', 'deploy.assets', null],
      ['3', 'pipeline.png', 'Added'],
    ]);
    const deploy = within(staged).getAllByRole('treeitem')[1]!;
    expect(deploy.getAttribute('aria-current')).toBe('true');
    expect(within(deploy).getByRole('button', { name: 'Unstage guides/deploy.md' })).toBeTruthy();
    // Unstaged: the Architecture folder page with its two pages.
    const unstaged = within(group('Unstaged')).getByRole('tree', { name: 'Unstaged files' });
    expect(within(unstaged).getAllByRole('treeitem').map(treeLabel)).toEqual(['Architecture', 'Backend services', 'Data model']);

    await user.click(within(panel()).getByRole('button', { name: 'More change actions' }));
    expect((await screen.findByRole('menuitemradio', { name: 'Tree' })).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('menuitemradio', { name: 'File names' }));
    await waitFor(() => expect(services.settings.value.get().diff.changesLabels).toBe('filename'));
    expect(within(unstaged).getAllByRole('treeitem').map(treeLabel)).toEqual(['architecture', 'backend.md', 'data-model.md']);
    expect(within(unstaged).getByText('backend.md').getAttribute('title')).toBe('Backend services');

    // Back to the list: file names over their folder, the title as tooltip.
    await user.click(within(panel()).getByRole('button', { name: 'More change actions' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'List' }));
    await waitFor(() => expect(within(group('Staged')).queryByRole('tree')).toBeNull());
    const row = within(group('Staged')).getAllByRole('link')[0]!;
    expect(row.textContent).toContain('deploy.md');
    expect(row.textContent).toContain('guides/');
    expect(row.textContent).not.toContain('Deploy to production');
    expect(within(row).getByText('deploy.md').getAttribute('title')).toBe('Deploy to production');
  });

  it('tree view: selects a file, stages it from its row, and closes a folder with its chevron or the keyboard', async () => {
    const services = createMockServices({ startWithRepository: true });
    await services.settings.update({ diff: { ...services.settings.value.get().diff, changesFileView: 'tree' } });
    mount(services);
    const user = userEvent.setup();
    const unstaged = () => within(group('Unstaged')).getByRole('tree', { name: 'Unstaged files' });
    await waitFor(() => within(unstaged()).getByText('Backend services'));
    await user.click(within(unstaged()).getByText('Backend services'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'changes', group: 'unstaged', path: 'docs/architecture/backend.md' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Backend services', level: 2 })).toBeTruthy());

    await user.click(within(unstaged()).getByRole('button', { name: 'Stage architecture/backend.md' }));
    await waitFor(() => expect(within(panel()).getByText('Staged · 3')).toBeTruthy());
    expect(services.git.changes.get()!.groups.staged.some((e) => e.path === 'docs/architecture/backend.md')).toBe(true);

    // The plain folder only opens and closes: pressing it or ArrowLeft closes it, ArrowRight opens it.
    const staged = () => within(group('Staged')).getByRole('tree', { name: 'Staged files' });
    const guides = () => within(staged()).getByRole('treeitem', { name: /^guides/ });
    expect(guides().getAttribute('aria-expanded')).toBe('true');
    await user.click(guides());
    expect(guides().getAttribute('aria-expanded')).toBe('false');
    expect(within(staged()).queryByText('Deploy to production')).toBeNull();
    guides().focus();
    await user.keyboard('{ArrowRight}');
    expect(guides().getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{ArrowLeft}');
    expect(guides().getAttribute('aria-expanded')).toBe('false');
  });

  // Regression (NFR-11, WAI-ARIA tree pattern): Home, End and the moves to the parent and the first child did nothing.
  it('tree view keys: Home and End, ArrowLeft to the folder, ArrowRight into an open folder', async () => {
    const services = createMockServices({ startWithRepository: true });
    await services.settings.update({ diff: { ...services.settings.value.get().diff, changesFileView: 'tree' } });
    mount(services);
    const user = userEvent.setup();
    const staged = () => within(group('Staged')).getByRole('tree', { name: 'Staged files' });
    await waitFor(() => within(staged()).getByText('Deploy to production'));
    const focused = () => treeLabel(document.activeElement as HTMLElement);
    within(staged()).getAllByRole('treeitem')[0]!.focus();
    await user.keyboard('{End}');
    expect(focused()).toBe('pipeline.png');
    // On a file: to its folder, then to that one's folder.
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe('deploy.assets');
    // On an open folder ArrowLeft closes it first; on the closed one it goes to the parent.
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement?.getAttribute('aria-expanded')).toBe('false');
    expect(focused()).toBe('deploy.assets');
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe('guides');
    // The open top-level folder: ArrowLeft closes it, ArrowRight opens it again and then goes to its first row.
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe('guides');
    expect(document.activeElement?.getAttribute('aria-expanded')).toBe('false');
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe('guides');
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement?.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe('Deploy to production');
    await user.keyboard('{Home}');
    expect(focused()).toBe('guides');
  });

  // Regression (NFR-11): the tree keys took Alt+Arrow too, so one keypress went to the next change and moved the tree's
  // focus to another row, where the next Enter selected a file the user never chose.
  it('tree view: Alt+ArrowDown and Alt+ArrowUp on a row go to the next and previous change and leave the focus on the row', async () => {
    const services = createMockServices({ startWithRepository: true });
    await services.settings.update({ diff: { ...services.settings.value.get().diff, changesFileView: 'tree' } });
    mount(services);
    const user = userEvent.setup();
    const staged = () => within(group('Staged')).getByRole('tree', { name: 'Staged files' });
    await waitFor(() => within(staged()).getByText('Deploy to production'));
    const row = within(staged()).getByRole('treeitem', { name: /^Deploy to production/ });
    await waitFor(() => expect(row.getAttribute('aria-current')).toBe('true'));
    const counter = () => screen.queryByTestId('change-counter')?.textContent ?? null;
    await waitFor(() => expect(counter()).toMatch(/^1 of \d+$/));
    act(() => row.focus());
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(counter()).toMatch(/^2 of \d+$/);
    expect(document.activeElement).toBe(row);
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(counter()).toMatch(/^1 of \d+$/);
    expect(document.activeElement).toBe(row);
    // Without Alt the arrows still move in the tree.
    await user.keyboard('{ArrowDown}');
    expect(treeLabel(document.activeElement as HTMLElement)).toBe('deploy.assets');
  });

  it('a local folder in the web app: the form says that hooks and signing do not run (D-61)', async () => {
    mount(createMockServices({ startWithRepository: true, notRun: { hooks: true, signing: false } }));
    const form = screen.getByRole('form', { name: 'Commit' });
    await waitFor(() => expect(within(form).getByRole('note').textContent).toBe('This repository’s git hooks don’t run in the browser.'));
    expect(within(form).getByText('As Maria Keller')).toBeTruthy();
    expect(within(form).queryByText(/hook runs first/)).toBeNull();
  });

  it('a local folder whose hooks and signing both do not run: both sentences, no hook or signing in the line', async () => {
    const user = userEvent.setup();
    mount(createMockServices({ startWithRepository: true, notRun: { hooks: true, signing: true } }));
    const form = screen.getByRole('form', { name: 'Commit' });
    // One sentence per line (Changes board, notRun="both").
    await waitFor(() =>
      expect([...within(form).getByRole('note').querySelectorAll('.ge-chg-commit__not-run-lines > span')].map((l) => l.textContent)).toEqual([
        'This repository’s git hooks don’t run in the browser.',
        'Commits made here are not signed.',
      ]),
    );
    expect(within(form).getByText('As Maria Keller')).toBeTruthy();
    // No hook runs: the commit shows no hook step and no hook output.
    await waitFor(() => expect(commitButton().textContent).toBe('Commit 2 files'));
    await user.click(commitButton());
    await waitFor(() => expect(within(form).queryByText(/Committed|c0ffee1/)).toBeTruthy());
    expect(within(form).queryByText(/markdownlint/)).toBeNull();
    expect(within(form).queryByText(/pre-commit hook/)).toBeNull();
  });

  it('commits: template message, sign-off, identity and hook line, post-commit state', async () => {
    const services = mount();
    const user = userEvent.setup();
    const form = screen.getByRole('form', { name: 'Commit' });
    await waitFor(() => expect((within(form).getByLabelText('Commit message') as HTMLTextAreaElement).value).toBe('docs: explain the deploy pipeline'));
    expect(within(form).getByText('As Maria Keller · pre-commit hook runs first')).toBeTruthy();
    expect(within(form).getByRole('checkbox', { name: 'Add Signed-off-by' })).toBeTruthy();
    expect((within(form).getByRole('checkbox', { name: 'Add Signed-off-by' }) as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect(commitButton().textContent).toBe('Commit 2 files'));
    expect(within(form).getByRole('button', { name: 'Commit & push' })).toBeTruthy();
    await user.click(commitButton());
    const done = await screen.findByTestId('commit-done');
    expect(done.textContent).toContain('Committed c0ffee1');
    expect(done.textContent).toContain('2 files on docs/deploy-guide');
    await waitFor(() => expect(within(panel()).queryByText(/^Staged ·/)).toBeNull());
    expect(services.git.changes.get()!.groups.staged).toHaveLength(0);
  });

  it('disables Commit with an empty message and offers the template again', async () => {
    mount();
    const user = userEvent.setup();
    const form = screen.getByRole('form', { name: 'Commit' });
    const field = within(form).getByLabelText('Commit message') as HTMLTextAreaElement;
    await waitFor(() => expect(field.value).not.toBe(''));
    await user.clear(field);
    expect(commitButton().getAttribute('data-disabled') ?? commitButton().hasAttribute('disabled')).toBeTruthy();
    await user.click(within(form).getByRole('button', { name: 'Use template' }));
    expect(field.value).toBe('docs: explain the deploy pipeline');
  });

  it('shows a hook failure with the hook output, and the lock error (FR-GIT-12)', async () => {
    const mock = createMockServices({ startWithRepository: true });
    let fail: GitEditError | null = new GitEditError('HOOK_FAILED', 'The pre-commit hook stopped the commit.', {
      details: { hook: 'pre-commit', output: 'markdownlint: MD013 line too long' },
    });
    const services: AppServices = {
      ...mock,
      git: {
        ...mock.git,
        commit: (req) => {
          if (!fail) return mock.git.commit(req);
          const err = fail;
          return runTask<CommitOutcomeView>('Commit', async () => {
            throw err;
          });
        },
      },
    };
    mount(services);
    const user = userEvent.setup();
    await waitFor(() => expect(commitButton().textContent).toBe('Commit 2 files'));
    await user.click(commitButton());
    const err = await screen.findByTestId('commit-error');
    expect(err.textContent).toContain('The pre-commit hook stopped the commit');
    expect(err.textContent).toContain('markdownlint: MD013 line too long');
    expect(within(err).getByRole('button', { name: 'Copy output' })).toBeTruthy();
    fail = new GitEditError('LOCKED', 'Unable to create index.lock', { retryable: true });
    await user.click(within(err).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('commit-error').textContent).toContain('Another tool is using git'));
    fail = null;
    await user.click(within(screen.getByTestId('commit-error')).getByRole('button', { name: 'Retry' }));
    expect((await screen.findByTestId('commit-done')).textContent).toContain('Committed');
  });

  it('nothing to commit (mock NOTHING_TO_COMMIT) shows the warning without Retry', async () => {
    const mock = createMockServices({ startWithRepository: true }) as MockAppServices;
    mount(mock);
    const user = userEvent.setup();
    await waitFor(() => expect(commitButton().textContent).toBe('Commit 2 files'));
    mock.mock.failNext('git.commit', 'NOTHING_TO_COMMIT', 'There is nothing to commit.');
    await user.click(commitButton());
    const err = await screen.findByTestId('commit-error');
    expect(err.textContent).toContain('Nothing to commit');
    expect(within(err).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a commit that only marked overlapping files resolved says so, not "Committed" or "Nothing to commit" (FR-GIT-03)', async () => {
    const mock = createMockServices({ startWithRepository: true });
    const outcome: CommitOutcomeView = { sha: '', shortSha: '', branch: 'docs/deploy-guide', files: 0, pushed: false, hookOutput: [], markedResolved: 1 };
    const services: AppServices = { ...mock, git: { ...mock.git, commit: () => runTask('Commit', async () => outcome) } };
    mount(services);
    const user = userEvent.setup();
    await waitFor(() => expect(commitButton().textContent).toBe('Commit 2 files'));
    await user.click(commitButton());
    expect((await screen.findByTestId('commit-done')).textContent).toBe('Marked 1 file resolvedIt matches the last commit, so there was nothing to commit.');
    expect(screen.queryByTestId('commit-error')).toBeNull();
  });

  it('Commit & push that marked overlapping files resolved and pushed the waiting commits says so (FR-GIT-03)', async () => {
    const mock = createMockServices({ startWithRepository: true });
    const outcome: CommitOutcomeView = { sha: '', shortSha: '', branch: 'docs/deploy-guide', files: 0, pushed: true, hookOutput: [], markedResolved: 1 };
    const services: AppServices = { ...mock, git: { ...mock.git, commit: () => runTask('Commit and push', async () => outcome) } };
    mount(services);
    const user = userEvent.setup();
    await waitFor(() => expect(commitButton().textContent).toBe('Commit 2 files'));
    await user.click(screen.getByRole('button', { name: 'Commit & push' }));
    expect((await screen.findByTestId('commit-done')).textContent).toBe(
      'Marked 1 file resolved and pushedIt matches the last commit, so there was nothing to commit. Your earlier commits are on the remote now.',
    );
  });

  it('shows the empty state when everything is committed', async () => {
    const mock = createMockServices({ startWithRepository: true });
    await mock.git.discard(mock.git.changes.get()!.groups.unstaged.map((e) => e.path));
    await mock.git.commit({ message: 'x', signoff: false }).result;
    mount(mock);
    await waitFor(() => expect(screen.getByTestId('changes-empty').textContent).toContain('No changes'));
    expect(commitButton().textContent).toBe('Commit');
    await act(async () => {});
    expect(screen.getByTestId('diff-panel').textContent).toContain('Nothing to review');
  });

  it('names the branch a stopped pull is on, not the commit HEAD is detached at until it is finished (FR-GIT-14)', async () => {
    const mock = createMockServices({ startWithRepository: true });
    await mock.git.discard(mock.git.changes.get()!.groups.unstaged.map((e) => e.path));
    await mock.git.commit({ message: 'x', signoff: false }).result;
    const stopped = new ValueStore<GitStateView | null>({
      ...mock.git.state.get()!,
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
    mount({ ...mock, git: { ...mock.git, state: stopped } });
    await waitFor(() => expect(screen.getByTestId('changes-empty').textContent).toBe('No changes. Everything on docs/deploy-guide is committed.'));
    expect(panel().querySelector('.ge-chg-title__branch')?.textContent).toBe('docs/deploy-guide');
    expect(within(panel()).queryByText('0ddcc48')).toBeNull();
  });

  it('an edit that overlapped a pull, with no merge in progress, is marked resolved here and counts for Commit all (FR-GIT-03)', async () => {
    const mock = createMockServices({ startWithRepository: true });
    await mock.git.discard(mock.git.changes.get()!.groups.unstaged.map((e) => e.path));
    await mock.git.commit({ message: 'x', signoff: false }).result;
    const page: ChangeEntry = {
      path: 'docs/guides/deploy.md',
      displayPath: 'guides/deploy.md',
      title: 'Deploy to production',
      isAsset: false,
      pagePath: 'docs/guides/deploy.md',
      status: 'U',
    };
    const changes = new ValueStore({ groups: { unstaged: [], staged: [], conflicted: [page] }, summary: { changeCount: 1, pageCount: 1 } });
    const staged: string[][] = [];
    mount({ ...mock, git: { ...mock.git, changes, stage: async (paths) => void staged.push([...paths]) } });
    const user = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByText('Conflicted · 1')).toBeTruthy());
    expect(group('Conflicted').textContent).toContain('These files have both versions in them.');
    // Not "Resolve" (the merge screen has no merge to show): Mark resolved, for the group and the row.
    expect(within(group('Conflicted')).queryByRole('button', { name: 'Resolve' })).toBeNull();
    await user.click(within(group('Conflicted')).getByRole('button', { name: 'Mark guides/deploy.md resolved' }));
    await user.click(within(group('Conflicted')).getByRole('button', { name: 'Mark resolved' }));
    expect(staged).toEqual([['docs/guides/deploy.md'], ['docs/guides/deploy.md']]);
    expect(commitButton().textContent).toBe('Commit all 1 file');
  });

  it('reads the open diff again when its file changes while the list stays as it is (FR-REPO-09)', async () => {
    // Regression: the diff was read again only when the Changes list changed, which it does not when the line counts and
    // size stay (a word replaced by another, an image of the same size): the diff showed the file as it was.
    const mock = createMockServices({ startWithRepository: true });
    const invalidations = new Emitter<Invalidation>();
    const asked: string[] = [];
    mount({
      ...mock,
      invalidations,
      git: {
        ...mock.git,
        fileDiff: (r) => {
          asked.push(r.path);
          return mock.git.fileDiff(r);
        },
      },
    });
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getByTestId('rendered-diff')).toBeTruthy());
    const shown = asked.at(-1)!;
    const before = asked.length;
    act(() => invalidations.emit({ scope: 'page', path: 'docs/some/other.md' }));
    expect(asked.length).toBe(before);
    act(() => invalidations.emit({ scope: 'page', path: shown }));
    await waitFor(() => expect(asked.length).toBe(before + 1));
    expect(asked.at(-1)).toBe(shown);
  });
});

describe('Changes model', () => {
  const e = (path: string, extra: Partial<ChangeEntry> = {}): ChangeEntry => ({
    path,
    displayPath: path.replace(/^docs\//, ''),
    title: path,
    isAsset: false,
    pagePath: path,
    status: 'M',
    ...extra,
  });

  it('groups assets under their page', () => {
    const list = [e('docs/a.assets/x.png', { isAsset: true, pagePath: 'docs/a.md' }), e('docs/b.md'), e('docs/a.md')];
    expect(orderByPage(list).map((x) => x.path)).toEqual(['docs/a.md', 'docs/a.assets/x.png', 'docs/b.md']);
  });

  it('resolves the selection: requested, moved, first staged', () => {
    const changes = {
      groups: { unstaged: [e('docs/u.md')], staged: [e('docs/s.md')], conflicted: [] },
      summary: { changeCount: 2, pageCount: 2 },
    };
    expect(resolveSelection(changes, null)).toEqual({ group: 'staged', path: 'docs/s.md' });
    expect(resolveSelection(changes, { group: 'unstaged', path: 'docs/u.md' })).toEqual({ group: 'unstaged', path: 'docs/u.md' });
    expect(resolveSelection(changes, { group: 'staged', path: 'docs/u.md' })).toEqual({ group: 'unstaged', path: 'docs/u.md' });
    expect(resolveSelection(changes, { group: 'staged', path: 'docs/gone.md' })).toEqual({ group: 'staged', path: 'docs/s.md' });
    expect(resolveSelection(null, null)).toBeNull();
  });

  it('copy: row actions, meta line, discard confirmation', () => {
    expect(rowAction('staged', e('docs/guides/deploy.md'))?.label).toBe('Unstage guides/deploy.md');
    expect(rowAction('unstaged', e('docs/x.md'))?.label).toBe('Stage x.md');
    expect(rowAction('conflicted', e('docs/x.md'))).toBeNull();
    expect(rowAction('conflicted', e('docs/x.md'), { overlap: true })?.label).toBe('Mark x.md resolved');
    // Conflicted files outside an operation are committed by Commit all; during one the form waits.
    const view = (staged: number, unstaged: number, conflicted: number) => ({
      groups: {
        staged: Array.from({ length: staged }, (_, i) => e(`docs/s${i}.md`)),
        unstaged: Array.from({ length: unstaged }, (_, i) => e(`docs/u${i}.md`)),
        conflicted: Array.from({ length: conflicted }, (_, i) => e(`docs/c${i}.md`, { status: 'U' })),
      },
      summary: { changeCount: staged + unstaged + conflicted, pageCount: staged + unstaged + conflicted },
    });
    expect(commitScope(view(0, 0, 1), null)).toEqual({ staged: 0, unstaged: 1, all: true });
    expect(commitScope(view(1, 1, 1), null)).toEqual({ staged: 1, unstaged: 2, all: false });
    const merge = { kind: 'merge', id: 'm', oursLabel: 'a', theirsLabel: 'b', startedByGitEdit: true } as const;
    expect(commitScope(view(0, 0, 1), merge)).toEqual({ staged: 0, unstaged: 0, all: false });
    expect(commitMeta({ authorName: 'Maria Keller', hooks: ['pre-commit'], signing: { enabled: false, format: null } })).toBe(
      'As Maria Keller · pre-commit hook runs first',
    );
    expect(commitMeta({ authorName: 'A', hooks: ['pre-commit', 'commit-msg'], signing: { enabled: true, format: 'ssh' } })).toBe(
      'As A · pre-commit and commit-msg hooks run first · signed with SSH',
    );
    // A local folder in the web app (D-61): hooks and signing that do not run leave the line, the note says so.
    const notRun = { hooks: true, signing: true };
    expect(commitMeta({ authorName: 'A', hooks: ['pre-commit'], signing: { enabled: true, format: 'ssh' }, notRun })).toBe('As A');
    expect(notRunNotes({ notRun })).toEqual(['This repository’s git hooks don’t run in the browser.', 'Commits made here are not signed.']);
    expect(notRunNotes({ notRun: { hooks: false, signing: true } })).toEqual(['Commits made here are not signed.']);
    expect(notRunNotes({ notRun: null })).toEqual([]);
    // git refuses to commit without a name or without an email: the note shows for either.
    expect(identityNote({ authorName: 'Maria Keller', authorEmail: 'maria@example.com' })).toBeNull();
    expect(identityNote({ authorName: null, authorEmail: null })).toBe('Set your name and email (user.name, user.email) in git before you commit.');
    expect(identityNote({ authorName: 'Maria Keller', authorEmail: null })).toBe('Set your email (user.email) in git before you commit.');
    expect(identityNote({ authorName: null, authorEmail: 'maria@example.com' })).toBe('Set your name (user.name) in git before you commit.');
    // A linked repository (submodule) row says what changed in it instead of line counts.
    expect(linkedRepositoryNote({ newCommits: true, localEdits: true })).toBe('new commits, local edits');
    expect(linkedRepositoryNote({ newCommits: false, localEdits: true })).toBe('local edits');
    // A folder that is a repository of its own: no Stage or Revert on its row.
    const nested = { newCommits: false, localEdits: false, nested: true };
    expect(linkedRepositoryNote(nested)).toBe('separate repository');
    expect(rowAction('unstaged', e('docs/vendor-docs', { linkedRepository: nested }))).toBeNull();
    expect(discardCopy([e('docs/x.md', { status: 'A', title: 'X' })]).confirm).toBe('Remove file');
    expect(discardCopy([e('docs/x.md', { title: 'X' })], { includeStaged: true }).title).toBe('Revert X to the last commit?');
    expect(discardCopy([e('docs/x.md', { title: 'X' })], { alsoStaged: true }).body).toContain('goes back to its staged version');
    expect(commitLabel(0, 3)).toBe('Commit all 3 files');
    expect(commitLabel(0, 1)).toBe('Commit all 1 file');
    expect(commitLabel(2, 3)).toBe('Commit 2 files');
    expect(commitLabel(0, 0)).toBe('Commit');
    expect(discardCopy([e('docs/x.md'), e('docs/y.md')]).title).toBe('Discard 2 unstaged changes?');
    expect(discardCopy([e('docs/x.md'), e('docs/y.md')]).body).not.toMatch(/unsaved/i);
  });
});
