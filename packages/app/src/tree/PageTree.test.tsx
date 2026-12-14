import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { buildTreeSnapshotFromSpec, type TreeSpecNode } from '@gitedit/workspace';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { AppServices } from '../services/types';
import { parseLocation } from '../router';
import { useUiStore } from '../store';
import { PageTreePanel } from '../shell/PageTreePanel';
import { StructureHost } from '../dialogs/structure/StructureHost';
import { useStructureStore } from '../dialogs/structure/store';
import { structureToasts } from '../dialogs/structure/flow';

const BOARD_ROWS = [
  'Platform docs',
  'adr',
  'Architecture',
  'Backend services',
  'Data model',
  'Web client',
  'Getting started',
  'Glossary',
  'guides',
  'Deploy to production',
  'Local development',
  'Testing',
  'Runbooks',
];

const tree = () => screen.getByRole('tree', { name: 'Pages' });
const rows = () => within(tree()).queryAllByRole('treeitem');
const rowLabels = () => rows().map((r) => r.getAttribute('aria-label'));
const row = (name: string) => within(tree()).getByRole('treeitem', { name });

function mount(services: AppServices = createMockServices({ startWithRepository: true, latencyMs: 0 })) {
  render(
    <ServicesProvider services={services}>
      <PageTreePanel />
      <StructureHost />
    </ServicesProvider>,
  );
  return services;
}

// happy-dom has no layout: give the tree's scroll viewport the board's size (263 × 783) so the virtualizer renders rows.
const sized = (el: HTMLElement, value: number) => (el.classList?.contains('ge-page-tree__scroll') ? value : 0);
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, 783);
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, 263);
  },
});

describe('PageTree (PageTree.md; FR-TREE-01..15, NFR-11)', () => {
  beforeEach(() => {
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
    useUiStore.setState({ treeFilter: '', treeMenu: null });
    useStructureStore.setState({ dialog: null });
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
  });
  afterEach(() => cleanup());

  it('renders the board rows as an ARIA tree with level, set size, position and expansion', async () => {
    mount();
    await waitFor(() => expect(rowLabels()).toEqual(BOARD_ROWS));
    const arch = row('Architecture');
    expect(arch.getAttribute('aria-level')).toBe('1');
    expect(arch.getAttribute('aria-expanded')).toBe('true');
    expect(row('adr').getAttribute('aria-expanded')).toBe('false');
    const backend = row('Backend services');
    expect(backend.getAttribute('aria-level')).toBe('2');
    expect(backend.getAttribute('aria-posinset')).toBe('1');
    expect(backend.getAttribute('aria-setsize')).toBe('3');
    expect(backend.getAttribute('aria-description')).toContain('Modified');
    expect(row('Platform docs').getAttribute('aria-posinset')).toBe('1');
    expect(row('Platform docs').getAttribute('aria-setsize')).toBe('7');
    // Selected page = the page on screen (FR-TREE-13), the roving tab stop.
    const deploy = row('Deploy to production');
    expect(deploy.getAttribute('aria-current')).toBe('page');
    expect(deploy.getAttribute('aria-selected')).toBe('true');
    expect(deploy.getAttribute('tabindex')).toBe('0');
    // Folder aggregation (FR-TREE-10).
    expect(row('guides').getAttribute('aria-description')).toContain('Contains changes');
    expect(within(row('guides')).getByTitle('Contains changes')).toBeTruthy();
    // Tooltip shows the other value (FR-TREE-03).
    expect(within(deploy).getByTitle('docs/guides/deploy.md')).toBeTruthy();
  });

  it('switches labels to file names with the title as tooltip (FR-TREE-03)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await waitFor(() => expect(rows().length).toBe(13));
    await user.click(screen.getByRole('button', { name: 'Show page file names' }));
    await waitFor(() => expect(rowLabels()).toContain('deploy.md'));
    expect(services.workspace.treeState.get().labels).toBe('filename');
    expect(rowLabels()[0]).toBe('README.md');
    expect(within(row('deploy.md')).getByTitle('Deploy to production')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show page titles' }).textContent).toBe('.md');
  });

  it('filters by title and path, force-expands parents and shows the empty state (FR-TREE-12)', async () => {
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    act(() => useUiStore.getState().setTreeFilter('incident'));
    await waitFor(() => expect(rowLabels()).toEqual(['Runbooks', 'Incident response']));
    act(() => useUiStore.getState().setTreeFilter('deploy'));
    await waitFor(() => expect(rowLabels()).toEqual(['guides', 'Deploy to production']));
    act(() => useUiStore.getState().setTreeFilter('xyz'));
    await waitFor(() => expect(screen.getByText('No pages match this filter.')).toBeTruthy());
    expect(rows()).toHaveLength(0);
  });

  it('shows assets on demand (FR-TREE-11)', async () => {
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    const toggle = screen.getByRole('button', { name: 'Show images and diagrams' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await user.click(toggle);
    await waitFor(() => expect(rows().length).toBe(17));
    expect(rowLabels()).toContain('pipeline.png');
    expect(screen.getByRole('button', { name: 'Show images and diagrams' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('collapses and expands with the disclosure and persists the state per repository (FR-TREE-13)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await waitFor(() => expect(rows().length).toBe(13));
    // The chevron is pointer-only (inside a treeitem); keyboard users use ArrowLeft / ArrowRight.
    await user.click(row('Architecture').querySelector<HTMLElement>('.ge-tree-row__chevron')!);
    await waitFor(() => expect(rowLabels()).not.toContain('Backend services'));
    await waitFor(() => expect(services.workspace.treeState.get().collapsed['docs/architecture/']).toBe(true));
    act(() => row('Runbooks').focus());
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(rowLabels()).toContain('Incident response'));
    await waitFor(() => expect(services.workspace.treeState.get().collapsed['docs/runbooks/']).toBe(false));
  });

  it('collapses an open row on click only when it is the current page (FR-TREE-13)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await waitFor(() => expect(rows().length).toBe(13));
    // Another page is on screen: the first click opens the folder page and keeps it expanded.
    await user.click(row('Architecture'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/architecture/README.md' }));
    expect(rowLabels()).toContain('Backend services');
    // Now it is the current page: the click collapses it and stays on the page.
    await user.click(row('Architecture'));
    await waitFor(() => expect(rowLabels()).not.toContain('Backend services'));
    await waitFor(() => expect(services.workspace.treeState.get().collapsed['docs/architecture/']).toBe(true));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/architecture/README.md' });
    // And the next click expands it again.
    await user.click(row('Architecture'));
    await waitFor(() => expect(rowLabels()).toContain('Backend services'));
  });

  it('collapses the current plain folder on click (FR-TREE-13)', async () => {
    location.hash = '#/folder?path=docs%2Fguides';
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(row('guides').getAttribute('aria-current')).toBe('page'));
    expect(rowLabels()).toContain('Deploy to production');
    await user.click(row('guides'));
    await waitFor(() => expect(rowLabels()).not.toContain('Deploy to production'));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'folder', path: 'docs/guides' });
  });

  it('reveals the current page inside a collapsed folder (FR-TREE-13)', async () => {
    location.hash = '#/page?path=docs%2Frunbooks%2Fincident-response.md&mode=read';
    const services = mount();
    await waitFor(() => expect(row('Incident response').getAttribute('aria-current')).toBe('page'));
    expect(row('Runbooks').getAttribute('aria-expanded')).toBe('true');
    expect(services.workspace.treeState.get().collapsed['docs/runbooks/']).toBeFalsy();
  });

  it('navigates with the keyboard, opens with Enter and supports typeahead (NFR-11)', async () => {
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    act(() => row('Deploy to production').focus());
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Local development'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/local-development.md' }));
    await user.keyboard('g');
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Getting started'));
    await user.keyboard('g');
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Glossary'));
    await user.keyboard('{Home}');
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Platform docs'));
  });

  it('opens a plain folder as its index and a folder page as its README (FR-TREE-02)', async () => {
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    await user.click(row('guides'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'folder', path: 'docs/guides' }));
    await user.click(row('Architecture'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/architecture/README.md' }));
  });

  it('opens the row context menu with the Folder board items and the FR-TREE-07 explanation', async () => {
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    fireEvent.contextMenu(row('Testing'), { clientX: 150, clientY: 496 });
    const menu = await screen.findByRole('menu', { name: 'Page actions for Testing' });
    const items = within(menu)
      .getAllByRole('menuitem')
      .map((i) => i.textContent);
    expect(items.map((t) => t?.replace(/(Ctrl|⌘)\s?\w$|F2$|Del$/, '').trim())).toEqual([
      'New page',
      'New child pageMoves testing.md to testing/README.md and updates links',
      'Rename',
      'Duplicate',
      'Move to…',
      'Copy relative link',
      'Copy page as Markdown',
      'Page history',
      'Reveal in file manager',
      'Export as PDF…',
      'Export as HTML…',
      'Delete…',
    ]);
    expect(row('Testing').className).toContain('context');
  });

  it('folders, folder pages and home offer "Find unused files" for what is below them (FR-ASSET-09)', async () => {
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    fireEvent.contextMenu(row('guides'), { clientX: 150, clientY: 200 });
    let menu = await screen.findByRole('menu', { name: 'Page actions for guides' });
    await user.click(within(menu).getByRole('menuitem', { name: 'Find unused files' }));
    expect(parseLocation(location.hash).overlay).toBe('unused-files');
    expect(parseLocation(location.hash).overlayParams).toEqual({ folder: 'docs/guides' });
    fireEvent.contextMenu(row('Architecture'), { clientX: 150, clientY: 200 });
    menu = await screen.findByRole('menu', { name: 'Page actions for Architecture' });
    await user.click(within(menu).getByRole('menuitem', { name: 'Find unused files' }));
    expect(parseLocation(location.hash).overlayParams).toEqual({ folder: 'docs/architecture' });
    // A page row has none.
    fireEvent.contextMenu(row('Testing'), { clientX: 150, clientY: 200 });
    menu = await screen.findByRole('menu', { name: 'Page actions for Testing' });
    expect(within(menu).queryByRole('menuitem', { name: 'Find unused files' })).toBeNull();
  });

  it('offers only what reads in a read-only repository (the web app, D-60): no write items, no "+", no rename, no keys that write', async () => {
    const user = userEvent.setup();
    const services = mount(createMockServices({ startWithRepository: true, latencyMs: 0, readOnly: true }));
    const plan = vi.spyOn(services.workspace, 'plan');
    await waitFor(() => expect(rows().length).toBe(13));
    fireEvent.contextMenu(row('Testing'), { clientX: 150, clientY: 496 });
    let menu = await screen.findByRole('menu', { name: 'Page actions for Testing' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Copy relative link', 'Copy page as Markdown', 'Page history', 'Reveal in file manager', 'Export as PDF…', 'Export as HTML…']);
    await user.keyboard('{Escape}');
    // A folder: no New page, README, Rename, Move, Delete, nor "Find unused files" (it is for deleting).
    fireEvent.contextMenu(row('guides'), { clientX: 150, clientY: 200 });
    menu = await screen.findByRole('menu', { name: 'Page actions for guides' });
    const folderItems = within(menu)
      .getAllByRole('menuitem')
      .map((i) => i.textContent ?? '');
    expect(folderItems.filter((t) => /New|README|Rename|Move|Delete|unused/.test(t))).toEqual([]);
    await user.keyboard('{Escape}');
    // No "+" on the rows; F2, Delete, Ctrl N and Ctrl D on a row do nothing.
    expect(within(tree()).queryAllByRole('button', { name: /^Add a page/ })).toEqual([]);
    row('Testing').focus();
    await user.keyboard('{F2}');
    expect(within(tree()).queryByRole('textbox')).toBeNull();
    await user.keyboard('{Delete}');
    expect(useStructureStore.getState().dialog).toBeNull();
    await user.keyboard('{Control>}n{/Control}');
    expect(useStructureStore.getState().dialog).toBeNull();
    // Duplicate plans at once, without a dialog: nothing is planned.
    act(() => row('Testing').focus());
    await user.keyboard('{Control>}d{/Control}');
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(plan).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(13);
    // Keyboard drag and drop (a move) does not start.
    await user.keyboard('{Control>}{Shift>}D{/Shift}{/Control}');
    expect(document.getElementById('ge-page-tree-dnd-help')?.textContent ?? '').not.toMatch(/^Moving/);
  });

  it('exports a folder with every page in it, in tree order, as one document (FR-MD-13)', async () => {
    const user = userEvent.setup();
    const services = mount() as ReturnType<typeof createMockServices>;
    await waitFor(() => expect(rows().length).toBe(13));
    fireEvent.contextMenu(row('guides'), { clientX: 150, clientY: 400 });
    const menu = await screen.findByRole('menu', { name: 'Page actions for guides' });
    const exportHtml = within(menu).getByRole('menuitem', { name: /Export as HTML/ });
    expect(exportHtml.textContent).toBe('Export as HTML…The 3 pages in this folder');
    await user.click(exportHtml);
    await waitFor(() => expect(services.mock.documents()).toHaveLength(1));
    const saved = services.mock.documents()[0]!;
    if (saved.kind !== 'saved') throw new Error('not saved');
    expect(saved.name).toBe('guides.html');
    const doc = new DOMParser().parseFromString(saved.document.html, 'text/html');
    expect(Array.from(doc.querySelectorAll('.ge-export-toc a')).map((a) => a.textContent)).toEqual(['Deploy to production', 'Local development', 'Testing']);
    expect(doc.querySelectorAll('section.ge-export-page')).toHaveLength(3);
  });

  it('says how many pages below a folder page come along in its export', async () => {
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    fireEvent.contextMenu(row('Architecture'), { clientX: 150, clientY: 120 });
    const menu = await screen.findByRole('menu', { name: 'Page actions for Architecture' });
    expect(within(menu).getByRole('menuitem', { name: /Export as PDF/ }).textContent).toBe('Export as PDF…This page and the 3 pages below it');
  });

  it('copies a folder with every page in it as one block for an AI tool, with their paths (FR-AI-04, F14)', async () => {
    const user = userEvent.setup();
    const services = mount() as ReturnType<typeof createMockServices>;
    await waitFor(() => expect(rows().length).toBe(13));
    const copy = vi.spyOn(services.system, 'copyText');
    fireEvent.contextMenu(row('guides'), { clientX: 150, clientY: 400 });
    const menu = await screen.findByRole('menu', { name: 'Page actions for guides' });
    const item = within(menu).getByRole('menuitem', { name: /Copy pages as Markdown/ });
    expect(item.textContent).toBe('Copy pages as MarkdownThe 3 pages in this folder, with their paths, for AI tools');
    await user.click(item);
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    const text = copy.mock.calls[0]![0];
    const paths = ['docs/guides/deploy.md', 'docs/guides/local-development.md', 'docs/guides/testing.md'];
    expect([...text.matchAll(/<page path="([^"]+)" title="([^"]+)">/g)].map((m) => [m[1], m[2]])).toEqual([
      [paths[0], 'Deploy to production'],
      [paths[1], 'Local development'],
      [paths[2], 'Testing'],
    ]);
    for (const p of paths) expect(text).toContain(`">\n${await services.pages.markdown(p)}`);
    expect(text.startsWith('Markdown pages from the repository acme/platform: the 3 pages in “guides”.')).toBe(true);
    expect(await screen.findByText('Copied 3 pages as Markdown')).toBeTruthy();
  });

  it('copies a folder page with the pages below it, and a page alone as it is (FR-AI-04)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await waitFor(() => expect(rows().length).toBe(13));
    const copy = vi.spyOn(services.system, 'copyText');
    fireEvent.contextMenu(row('Architecture'), { clientX: 150, clientY: 120 });
    let menu = await screen.findByRole('menu', { name: 'Page actions for Architecture' });
    const item = within(menu).getByRole('menuitem', { name: /Copy pages as Markdown/ });
    expect(item.textContent).toBe('Copy pages as MarkdownThis page and the 3 pages below it, with their paths, for AI tools');
    await user.click(item);
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    expect(copy.mock.calls[0]![0]).toContain('“Architecture” and the 3 pages below it');
    expect(copy.mock.calls[0]![0].match(/<page /g)).toHaveLength(4);
    fireEvent.contextMenu(row('Testing'), { clientX: 150, clientY: 496 });
    menu = await screen.findByRole('menu', { name: 'Page actions for Testing' });
    expect(within(menu).queryByRole('menuitem', { name: /Copy pages as Markdown/ })).toBeNull();
    await user.click(within(menu).getByRole('menuitem', { name: 'Copy page as Markdown' }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(2));
    expect(copy.mock.calls[1]![0]).toBe(await services.pages.markdown('docs/guides/testing.md'));
  });

  it('opens the row menu with Shift+F10 and starts an inline rename with F2 (FR-TREE-06)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await waitFor(() => expect(rows().length).toBe(13));
    act(() => row('Testing').focus());
    fireEvent.keyDown(row('Testing'), { key: 'Shift', code: 'ShiftLeft', shiftKey: true });
    fireEvent.keyDown(row('Testing'), { key: 'F10', code: 'F10', shiftKey: true });
    fireEvent.keyUp(document, { key: 'F10', code: 'F10', shiftKey: true });
    fireEvent.keyUp(document, { key: 'Shift', code: 'ShiftLeft' });
    expect(await screen.findByRole('menu', { name: 'Page actions for Testing' })).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    act(() => row('Testing').focus());
    fireEvent.keyDown(row('Testing'), { key: 'F2', code: 'F2' });
    fireEvent.keyUp(document, { key: 'F2', code: 'F2' });
    const input = await screen.findByRole('textbox', { name: 'New title for Testing' });
    await user.clear(input);
    await user.type(input, 'Testing guide{Enter}');
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.get('docs/guides/testing.md')?.title).toBe('Testing guide'));
  });

  it('moves a page with keyboard drag and drop through the WorkspaceEdit flow (FR-TREE-05)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await waitFor(() => expect(rows().length).toBe(13));
    act(() => row('Glossary').focus());
    await user.keyboard('{Control>}{Shift>}D{/Shift}{/Control}');
    const live = () => document.getElementById('ge-page-tree-dnd-help')?.textContent ?? '';
    await waitFor(() => expect(live()).toMatch(/^Moving Glossary/));
    // Down until the target is "inside guides", then drop.
    for (let i = 0; i < 6 && !/inside guides/.test(live()); i++) await user.keyboard('{ArrowDown}');
    expect(live()).toBe('Glossary, inside guides');
    await user.keyboard('{Enter}');
    // The move rewrites links: the preview lists the files before anything changes.
    const preview = await screen.findByRole('dialog');
    expect(preview.textContent).toContain('What will change');
    expect(preview.textContent).toContain('guides/glossary.md');
    await user.click(within(preview).getByRole('button', { name: 'Move' }));
    await waitFor(() => {
      const t = services.workspace.tree.get()!;
      expect([...t.nodes.values()].some((n) => n.pagePath?.startsWith('docs/guides/') && n.title === 'Glossary')).toBe(true);
    });
  });

  it('announces keyboard drop positions that exist (NFR-11)', async () => {
    // Regression: the start position was announced one too high ("position 4 of 3" for the last of three pages).
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(rows().length).toBe(13));
    act(() => row('Testing').focus());
    await user.keyboard('{Control>}{Shift>}D{/Shift}{/Control}');
    const live = () => document.getElementById('ge-page-tree-dnd-help')?.textContent ?? '';
    await waitFor(() => expect(live()).toMatch(/^Moving Testing\. Current position: position 3 of 3 in guides\./));
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      await user.keyboard('{ArrowUp}');
      seen.push(live());
    }
    const impossible = seen.filter((s) => {
      const m = /position (\d+) of (\d+) in guides/.exec(s);
      return m !== null && Number(m[1]) > Number(m[2]);
    });
    expect(impossible).toEqual([]);
    expect(seen).toContain('Testing, position 2 of 3 in guides');
    await user.keyboard('{Escape}');
  });

  it('adds a child page from the row add button: a leaf page becomes a folder page (FR-TREE-06/07)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await waitFor(() => expect(rows().length).toBe(13));
    await user.click(within(row('Testing')).getByRole('button', { name: /add a page inside Testing/i }));
    const dialog = await screen.findByRole('dialog', { name: 'New page inside Testing' });
    expect(dialog.textContent).toContain('testing/README.md');
    await user.type(within(dialog).getByRole('textbox', { name: 'Title' }), 'Contract tests');
    expect((within(dialog).getByRole('textbox', { name: 'File name' }) as HTMLInputElement).value).toBe('contract-tests.md');
    await user.click(within(dialog).getByRole('button', { name: 'Create page' }));
    // The conversion needs confirmation: the preview lists the moved file.
    const preview = await screen.findByRole('dialog', { name: /./ });
    expect(preview.textContent).toMatch(/What will change/);
    expect(preview.textContent).toContain('testing/README.md');
    await user.click(within(preview).getByRole('button', { name: /Create page|Apply/ }));
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.get('docs/guides/testing/')?.kind).toBe('folderPage'));
    await waitFor(() =>
      expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: 'docs/guides/testing/contract-tests.md', mode: 'edit' }),
    );
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  it('shows the changes card and hides it without changes (FR-GIT-01)', async () => {
    mount();
    const card = await screen.findByRole('link', { name: 'Review 4 changes in 3 pages, not committed' });
    expect(card.getAttribute('href')).toBe('#/changes');
    expect(card.textContent).toContain('4 changes');
    expect(card.textContent).toContain('in 3 pages, not committed');
  });

  it('shows structural warnings and draft badges (FR-TREE-14, FR-TREE-15)', async () => {
    const spec: TreeSpecNode[] = [
      { kind: 'page', name: 'plan.md', title: 'Plan', draft: true },
      { kind: 'folderPage', name: 'both', title: 'Both', children: [{ kind: 'page', name: 'x.md', title: 'X' }] },
    ];
    const snap = buildTreeSnapshotFromSpec({ docsRoot: 'docs', title: 'Docs', children: spec });
    const both = snap.nodes.get('docs/both/')!;
    const warned = { ...both, warnings: [{ code: 'README_AND_INDEX', message: 'Both README.md and index.md exist; README.md is used.' }] };
    const nodes = new Map(snap.nodes);
    nodes.set(warned.id, warned as typeof both);
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const custom = { ...services, workspace: { ...services.workspace, tree: new ValueStore({ ...snap, nodes }) } } as AppServices;
    mount(custom);
    await waitFor(() => expect(rowLabels()).toContain('Plan'));
    expect(row('Plan').getAttribute('aria-description')).toContain('Draft');
    expect(within(row('Plan')).getByText('Draft')).toBeTruthy();
    expect(row('Both').getAttribute('aria-description')).toContain('Warning: Both README.md and index.md exist');
  });

  it('marks pages an AI changed with a purple dot until the change is committed (FR-AI-27, D-36)', async () => {
    const services = mount(createMockServices({ startWithRepository: true, latencyMs: 0, writeDelayMs: 0 }));
    await waitFor(() => expect(rowLabels()).toContain('Testing'));
    expect(row('Testing').getAttribute('aria-description') ?? '').not.toContain('Changed by');
    const session = await act(() => services.pages.openEditor('docs/guides/testing.md'));
    await act(async () => {
      session.applyAiEdit!([{ from: 0, to: 0, insert: 'AI. ' }], { by: 'Claude Code' });
      await session.close();
    });
    await waitFor(() => expect(row('Testing').getAttribute('aria-description')).toContain('Changed by Claude Code, not committed yet'));
    expect(within(row('Testing')).getByLabelText('Changed by Claude Code, not committed yet').className).toContain('is-ai');
    // The user's own edits get no dot.
    const local = await act(() => services.pages.openEditor('docs/guides/local-development.md'));
    await act(async () => {
      local.update({ edits: [{ from: 0, to: 0, insert: 'Mine. ' }], text: `Mine. ${local.initial.text}` });
      await local.close();
    });
    expect(row('Local development').getAttribute('aria-description') ?? '').not.toContain('Changed by');
    await act(() => services.git.commit({ message: 'Docs', signoff: false, all: true }).result);
    await waitFor(() => expect(row('Testing').getAttribute('aria-description') ?? '').not.toContain('Changed by'));
  });

  it('virtualizes large trees: 5,000 pages render only the visible rows (NFR-02)', async () => {
    const children: TreeSpecNode[] = Array.from({ length: 50 }, (_, f) => ({
      kind: 'plainFolder' as const,
      name: `f${String(f).padStart(2, '0')}`,
      children: Array.from({ length: 100 }, (_unused, p) => ({ kind: 'page' as const, name: `p${String(p).padStart(3, '0')}.md`, title: `Page ${f}-${p}` })),
    }));
    const snap = buildTreeSnapshotFromSpec({ docsRoot: 'docs', title: 'Docs', children });
    expect(snap.nodes.size).toBeGreaterThan(5000);
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const custom = { ...services, workspace: { ...services.workspace, tree: new ValueStore(snap) } } as AppServices;
    location.hash = '#/folder?path=docs';
    const t0 = performance.now();
    mount(custom);
    await waitFor(() => expect(rows().length).toBeGreaterThan(10));
    expect(rows().length).toBeLessThan(80);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(row('Docs').getAttribute('aria-setsize')).toBe('51');
  });
});
