import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { createMockServices } from '../../services/mock/index';
import { COMPARE_TREE } from '../../services/mock/data/diffs';
import type { AppServices, ChangedFile, ChangedTreeNode } from '../../services/types';
import { parseLocation } from '../../router';
import { CompareScreen } from './CompareScreen';
import { changedTreeRows, compareSummary } from './model';
import { formatRevisionParam, parseRevisionParam, resolveSides, revisionCardLabel, swappedParams } from './revisions';

function mount(services: AppServices = createMockServices({ startWithRepository: true })) {
  const route = parseLocation(location.hash).route;
  const r = route.screen === 'compare' ? route : null;
  render(
    <ServicesProvider services={services}>
      <CompareScreen {...(r?.base ? { base: r.base } : {})} {...(r?.compare ? { compare: r.compare } : {})} {...(r?.scope ? { scope: r.scope } : {})} />
    </ServicesProvider>,
  );
  return services;
}
const panel = () => screen.getByRole('region', { name: 'Compare' });

/**
 * A folder page whose README changed but none of its pages, as the real compare service builds it: `changed` for its own
 * change, with all its pages (unchanged ones too) as children.
 */
const RUNBOOKS: ChangedTreeNode = {
  title: 'Runbooks',
  path: 'docs/runbooks/README.md',
  tooltip: 'docs/runbooks/README.md',
  kind: 'folderpage',
  status: 'M',
  additions: 1,
  changed: true,
  children: [
    { title: 'Database failover', path: 'docs/runbooks/database-failover.md', tooltip: 'docs/runbooks/database-failover.md', kind: 'page', changed: false },
    { title: 'Incident response', path: 'docs/runbooks/incident-response.md', tooltip: 'docs/runbooks/incident-response.md', kind: 'page', changed: false },
  ],
};
const GLOSSARY: ChangedTreeNode = {
  title: 'Glossary',
  path: 'docs/glossary.md',
  tooltip: 'docs/glossary.md',
  kind: 'page',
  status: 'M',
  additions: 2,
  changed: true,
};
const README_ONLY_FILES: readonly ChangedFile[] = [
  { path: 'docs/runbooks/README.md', displayPath: 'runbooks/README.md', kind: 'page', title: 'Runbooks', status: 'M', additions: 1 },
  { path: 'docs/glossary.md', displayPath: 'glossary.md', kind: 'page', title: 'Glossary', status: 'M', additions: 2 },
];

describe('CompareScreen (Compare.md; FR-DIFF-01..05, FR-DIFF-12)', () => {
  beforeEach(() => {
    location.hash = '#/compare?base=main&compare=docs%2Fdeploy-guide';
  });
  afterEach(() => cleanup());

  it('shows the revision cards, the summary and the changed files list', async () => {
    mount();
    const base = await screen.findByTestId('revision-card-base');
    expect(base.getAttribute('aria-haspopup')).toBe('dialog');
    expect(base.getAttribute('title')).toBe('Press to choose a branch and commit');
    expect(base.getAttribute('aria-label')).toMatch(/^Base commit: main, commit [0-9a-f]{7}, .+\. Press to choose another branch and commit$/);
    expect(screen.getByTestId('revision-card-compare').getAttribute('aria-label')).toBe(
      'Compare with: docs/deploy-guide, commit 5b20d4e, docs: link hotfix process from deploy guide. Press to choose another branch and commit',
    );
    expect(screen.getByTestId('revision-card-compare').textContent).toContain('Jonas Brandt · Sep 24');
    expect(screen.getByTestId('compare-summary').textContent).toBe('6 files changed across 3 commits');
    expect(within(panel()).getByText('Pages · 5')).toBeTruthy();
    expect(within(panel()).getByText('Assets · 1')).toBeTruthy();
    // Rename (FR-DIFF-12) and status letters (FR-TREE-10).
    expect(within(panel()).getByText('guides/setup.md → guides/local-development.md')).toBeTruthy();
    expect(within(panel()).getAllByRole('img', { name: 'Renamed' })).toHaveLength(1);
    expect(within(panel()).getAllByRole('img', { name: 'Added' })).toHaveLength(1);
    // Backend services is preselected and its diff shows.
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Backend services', level: 2 })).toBeTruthy());
    expect(screen.getByTestId('change-counter').textContent).toMatch(/^1 of \d+$/);
  });

  it('selects another file and keeps it in the route (deep link, FR-DIFF-13)', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(await within(panel()).findByText('Glossary'));
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'compare', path: 'docs/glossary.md' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Glossary', level: 2 })).toBeTruthy());
  });

  it('shows the changed files in the page tree, with "Show unchanged pages"', async () => {
    const services = mount();
    const user = userEvent.setup();
    await screen.findByTestId('compare-summary');
    await user.click(screen.getByRole('button', { name: 'Page tree' }));
    await waitFor(() => expect(services.settings.value.get().diff.compareFileView).toBe('tree'));
    const tree = await screen.findByRole('tree', { name: 'Changed pages' });
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(10);
    expect(within(tree).getByRole('treeitem', { selected: true }).textContent).toContain('Backend services');
    await user.click(screen.getByRole('checkbox', { name: 'Show unchanged pages' }));
    await waitFor(() => expect(within(tree).getAllByRole('treeitem').length).toBeGreaterThan(10));
    expect(within(tree).getByText('Getting started')).toBeTruthy();
  });

  // Regression (NFR-11): with the selected page's folder closed no row was a tab stop, so Tab never reached the tree
  // again; with nothing selected every top-level row was one.
  it('the page tree keeps exactly one tab stop when the folder of the selected page is closed', async () => {
    mount();
    const user = userEvent.setup();
    await screen.findByTestId('compare-summary');
    await user.click(screen.getByRole('button', { name: 'Page tree' }));
    const tree = await screen.findByRole('tree', { name: 'Changed pages' });
    const stops = () =>
      within(tree)
        .getAllByRole('treeitem')
        .filter((x) => x.getAttribute('tabindex') === '0');
    const sel = within(tree).getByRole('treeitem', { selected: true });
    expect(stops()).toEqual([sel]);
    const items = within(tree).getAllByRole('treeitem');
    const level = Number(sel.getAttribute('aria-level'));
    const parent = items.slice(0, items.indexOf(sel)).findLast((x) => Number(x.getAttribute('aria-level')) < level && x.hasAttribute('aria-expanded'))!;
    parent.focus();
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(parent.getAttribute('aria-expanded')).toBe('false'));
    expect(stops()).toEqual([within(tree).getAllByRole('treeitem')[0]]);
    // Tab away and Shift+Tab back lands in the tree.
    stops()[0]!.focus();
    await user.tab();
    await user.tab({ shift: true });
    expect(document.activeElement?.getAttribute('role')).toBe('treeitem');
  });

  // Regression (NFR-11, WAI-ARIA tree pattern): Home, End and the moves to the parent and the first child did nothing.
  it('page tree keys: Home and End, ArrowLeft to the folder, ArrowRight into an open folder', async () => {
    mount();
    const user = userEvent.setup();
    await screen.findByTestId('compare-summary');
    await user.click(screen.getByRole('button', { name: 'Page tree' }));
    const tree = await screen.findByRole('tree', { name: 'Changed pages' });
    const items = () => within(tree).getAllByRole('treeitem');
    const sel = within(tree).getByRole('treeitem', { selected: true });
    const level = Number(sel.getAttribute('aria-level'));
    const parent = items()
      .slice(0, items().indexOf(sel))
      .findLast((x) => Number(x.getAttribute('aria-level')) < level)!;
    sel.focus();
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(parent);
    expect(parent.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(items()[items().indexOf(parent) + 1]);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(items()[items().length - 1]);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(items()[0]);
  });

  // Regression (NFR-11): the tree keys took Alt+Arrow too, so one keypress went to the next change and moved the tree's
  // focus to another row.
  it('page tree: Alt+ArrowDown and Alt+ArrowUp on a row go to the next and previous change and leave the focus on the row', async () => {
    mount();
    const user = userEvent.setup();
    await screen.findByTestId('compare-summary');
    await user.click(screen.getByRole('button', { name: 'Page tree' }));
    const tree = await screen.findByRole('tree', { name: 'Changed pages' });
    const sel = await within(tree).findByRole('treeitem', { selected: true });
    const counter = () => screen.queryByTestId('change-counter')?.textContent ?? null;
    await waitFor(() => expect(counter()).toMatch(/^1 of \d+$/));
    act(() => sel.focus());
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(counter()).toMatch(/^2 of \d+$/);
    expect(document.activeElement).toBe(sel);
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(counter()).toMatch(/^1 of \d+$/);
    expect(document.activeElement).toBe(sel);
  });

  // Regression (NFR-11): a folder page whose README changed but none of its pages was announced and drawn as an open
  // folder with nothing under it, and ArrowLeft / ArrowRight closed and opened nothing.
  it('page tree: a folder page with only its own change is a plain row until "Show unchanged pages" shows its pages', async () => {
    const mock = createMockServices({ startWithRepository: true });
    await mock.settings.update({ diff: { ...mock.settings.value.get().diff, compareFileView: 'tree' } });
    const services: AppServices = {
      ...mock,
      compare: {
        ...mock.compare,
        open: async (r) => ({ ...(await mock.compare.open(r)), files: README_ONLY_FILES, tree: [RUNBOOKS, GLOSSARY], initialPath: 'docs/glossary.md' }),
      },
    };
    mount(services);
    const user = userEvent.setup();
    const tree = await screen.findByRole('tree', { name: 'Changed pages' });
    const rows = () =>
      within(tree)
        .getAllByRole('treeitem')
        .map((x) => [x.getAttribute('aria-level'), x.querySelector('.ge-tree-row__label')?.textContent, x.getAttribute('aria-expanded')]);
    await waitFor(() =>
      expect(rows()).toEqual([
        ['1', 'Runbooks', null],
        ['1', 'Glossary', null],
      ]),
    );
    const runbooks = within(tree).getAllByRole('treeitem')[0]!;
    expect(runbooks.querySelector('.ge-tree-row__chevron')).toBeNull();
    act(() => runbooks.focus());
    await user.keyboard('{ArrowLeft}');
    await user.keyboard('{ArrowRight}');
    expect(rows()).toEqual([
      ['1', 'Runbooks', null],
      ['1', 'Glossary', null],
    ]);
    expect(document.activeElement).toBe(runbooks);
    // With the unchanged pages shown it is the open folder of its two pages.
    await user.click(screen.getByRole('checkbox', { name: 'Show unchanged pages' }));
    await waitFor(() =>
      expect(rows()).toEqual([
        ['1', 'Runbooks', 'true'],
        ['2', 'Database failover', null],
        ['2', 'Incident response', null],
        ['1', 'Glossary', null],
      ]),
    );
  });

  it('opens the commit picker for each side and swaps the revisions', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('revision-card-compare'));
    expect(parseLocation(location.hash)).toMatchObject({ overlay: 'commit-picker', overlayParams: { side: 'compare' } });
    location.hash = '#/compare?base=main&compare=docs%2Fdeploy-guide';
    await user.click(await screen.findByRole('button', { name: 'Swap base and compare commits' }));
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'compare', base: 'docs/deploy-guide', compare: 'main' }));
  });

  it('shows the empty result for identical revisions', async () => {
    const mock = createMockServices({ startWithRepository: true });
    const services: AppServices = {
      ...mock,
      compare: { ...mock.compare, open: async (r) => ({ ...(await mock.compare.open(r)), files: [], tree: [], commitCount: 0, initialPath: null }) },
    };
    mount(services);
    expect((await screen.findByTestId('compare-identical')).textContent).toContain('No differences');
    expect(screen.getByTestId('compare-no-files').textContent).toContain('No files changed');
    expect(screen.getByTestId('compare-summary').textContent).toBe('0 files changed');
  });

  it('page scope ("Compare with previous version") compares the previous version with the working tree', async () => {
    location.hash = '#/compare?scope=docs%2Fguides%2Fdeploy.md';
    mount();
    expect((await screen.findByTestId('revision-card-compare')).textContent).toContain('Working tree');
    expect(screen.getByTestId('compare-summary').textContent).toBe('1 file changed across 1 commit');
  });
});

describe('Compare model', () => {
  it('tree rows follow the board walk (10 rows without unchanged pages)', () => {
    const rows = changedTreeRows(COMPARE_TREE, { showUnchanged: false });
    expect(rows.map((r) => [r.node.title, r.depth])).toEqual([
      ['Architecture', 0],
      ['Backend services', 1],
      ['diagrams', 1],
      ['overview.drawio.svg', 2],
      ['Glossary', 0],
      ['guides', 0],
      ['Deploy to production', 1],
      ['Local development', 1],
      ['Runbooks', 0],
      ['Database failover', 1],
    ]);
    const all = changedTreeRows(COMPARE_TREE, { showUnchanged: true });
    const adr = all.find((r) => r.node.title === 'adr')!;
    expect(adr.open).toBe(false);
    expect(all.some((r) => r.node.title === 'Record architecture decisions')).toBe(false);
    const toggled = changedTreeRows(COMPARE_TREE, { showUnchanged: true, toggled: new Set(['docs/adr/']) });
    expect(toggled.some((r) => r.node.title === 'Record architecture decisions')).toBe(true);
  });

  // Regression (NFR-11): the folder page counted its unchanged pages as children while they were not shown.
  it('a folder page with only its own change has no children to show without the unchanged pages', () => {
    const rows = changedTreeRows([RUNBOOKS, GLOSSARY], { showUnchanged: false });
    expect(rows.map((r) => [r.node.title, r.depth, r.hasChildren, r.open])).toEqual([
      ['Runbooks', 0, false, false],
      ['Glossary', 0, false, false],
    ]);
    // A toggle left from before has nothing to open either.
    expect(changedTreeRows([RUNBOOKS, GLOSSARY], { showUnchanged: false, toggled: new Set([RUNBOOKS.path]) })).toEqual(rows);
    const all = changedTreeRows([RUNBOOKS, GLOSSARY], { showUnchanged: true });
    expect(all.map((r) => [r.node.title, r.depth, r.hasChildren, r.open])).toEqual([
      ['Runbooks', 0, true, true],
      ['Database failover', 1, false, false],
      ['Incident response', 1, false, false],
      ['Glossary', 0, false, false],
    ]);
  });

  it('summary copy', () => {
    expect(compareSummary(6, 3)).toBe('6 files changed across 3 commits');
    expect(compareSummary(1, 1)).toBe('1 file changed across 1 commit');
    expect(compareSummary(2, 0)).toBe('2 files changed');
  });

  it('revision params round-trip and resolve the defaults', () => {
    for (const p of ['main', 'docs/deploy-guide', 'commit:2e9c0aa', 'commit:2e9c0aa:main', 'tag:v1.0', 'working-tree', 'staged', 'parent:abc', 'branch:staged'])
      expect(formatRevisionParam(parseRevisionParam(p))).toBe(p);
    expect(parseRevisionParam('disk')).toEqual({ kind: 'workingTree' });
    const git = { defaultBranch: 'main', branch: 'docs/deploy-guide', headSha: 'abc' };
    expect(resolveSides({}, git)).toEqual({ base: { kind: 'branch', name: 'main' }, compare: { kind: 'branch', name: 'docs/deploy-guide' } });
    expect(resolveSides({ scope: 'docs/a.md' }, git)).toEqual({ base: { kind: 'previous', path: 'docs/a.md' }, compare: { kind: 'workingTree' } });
    expect(resolveSides({ scope: 'docs/a.md', base: 'disk', compare: 'staged' }, git)).toEqual({
      base: { kind: 'workingTree' },
      compare: { kind: 'staged' },
    });
  });

  it('swap pins a "previous" side to its commit; card labels follow the board template', () => {
    const r = (spec: Parameters<typeof formatRevisionParam>[0], sha: string | null) => ({
      spec,
      label: 'x',
      branch: spec.kind === 'branch' ? spec.name : null,
      sha,
      shortSha: sha?.slice(0, 7) ?? null,
      subject: 'docs: move deploy guide into guides/',
      authorName: null,
      date: null,
    });
    expect(swappedParams(r({ kind: 'previous', path: 'docs/a.md' }, 'abcdef0123'), r({ kind: 'workingTree' }, null))).toEqual({
      base: 'working-tree',
      compare: 'commit:abcdef0123',
    });
    expect(revisionCardLabel('base', r({ kind: 'branch', name: 'main' }, '2e9c0aa0000'))).toBe(
      'Base commit: main, commit 2e9c0aa, docs: move deploy guide into guides/. Press to choose another branch and commit',
    );
  });
});
