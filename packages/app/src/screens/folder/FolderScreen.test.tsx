import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { createMockServices } from '../../services/mock/index';
import { parseLocation } from '../../router';
import { StructureHost } from '../../dialogs/structure/StructureHost';
import { useStructureStore } from '../../dialogs/structure/store';
import { structureToasts } from '../../dialogs/structure/flow';
import type { FolderIndexView } from '../../services/types';
import { FolderScreen } from './FolderScreen';

function mount(path = 'docs/guides') {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
  location.hash = `#/folder?path=${encodeURIComponent(path)}`;
  render(
    <ServicesProvider services={services}>
      <FolderScreen path={path} />
      <StructureHost />
    </ServicesProvider>,
  );
  return services;
}
const content = () => screen.findByTestId('screen-folder');

describe('Plain folder index (Folder.md; FR-TREE-02, FR-TREE-04, FR-TREE-06, FR-TREE-11)', () => {
  beforeEach(() => {
    useStructureStore.setState({ dialog: null });
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
  });
  afterEach(() => cleanup());

  it('shows the board content: kind line, title, call to action, pages with status and dates, hidden assets', async () => {
    mount();
    const el = await content();
    await waitFor(() => expect(within(el).getByRole('heading', { level: 1 }).textContent).toBe('guides'));
    expect(el.textContent).toMatch(/Plain folder\s*docs\/guides\//);
    expect(el.textContent).toContain('This folder has no README.md, so GitEdit.md lists its pages here.');
    expect(within(el).getByRole('heading', { name: 'Make guides a folder page' })).toBeTruthy();
    expect(el.textContent).toContain('Creates guides/README.md. The folder gets its own content and the pages below become its child pages. No links change.');
    expect(within(el).getByRole('heading', { name: '3 pages' })).toBeTruthy();
    const rows = within(el)
      .getAllByRole('link')
      .filter((a) => a.className.includes('ge-folder-index__row'));
    expect(rows.map((r) => r.textContent)).toEqual([
      'Deploy to productionShip a release from main to production.deploy.mdMEdited today',
      'Local developmentRun the platform on your machine with Docker.local-development.mdSep 24',
      'TestingUnit, contract and end-to-end tests, and when to run them.testing.mdAug 19',
    ]);
    expect(el.textContent).toContain('1 asset folder is hidden (deploy.assets).');
    expect(within(el).getByRole('navigation', { name: 'Breadcrumb' }).textContent).toContain('Platform docs');
  });

  it('opens a page from the list', async () => {
    const user = userEvent.setup();
    mount();
    const el = await content();
    await user.click(await within(el).findByText('Testing'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/testing.md' }));
  });

  it('"Create README for this folder" turns the folder into a folder page and shows its README', async () => {
    const user = userEvent.setup();
    const services = mount();
    const plan = vi.spyOn(services.workspace, 'plan');
    const el = await content();
    await user.click(await within(el).findByRole('button', { name: 'Create README for this folder' }));
    await waitFor(() => expect(plan).toHaveBeenCalledWith({ kind: 'createFolderReadme', folder: 'docs/guides' }));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/README.md' }));
  });

  it('"Show assets" turns on the tree assets toggle', async () => {
    const user = userEvent.setup();
    const services = mount();
    const el = await content();
    await user.click(await within(el).findByRole('button', { name: 'Show assets' }));
    await waitFor(() => expect(services.workspace.treeState.get().showAssets).toBe(true));
  });

  it('"New page" opens the new-page dialog for this folder', async () => {
    const user = userEvent.setup();
    mount();
    const el = await content();
    const header = await within(el).findAllByRole('button', { name: 'New page' });
    await user.click(header[0]!);
    expect(await screen.findByRole('dialog', { name: 'New page in guides/' })).toBeTruthy();
  });

  it('the folder menu offers the folder actions', async () => {
    const user = userEvent.setup();
    mount();
    const el = await content();
    const more = await within(el).findByRole('button', { name: 'More folder actions' });
    expect(more.getAttribute('aria-haspopup')).toBe('true');
    await user.click(more);
    const menu = await waitFor(() => document.querySelector<HTMLElement>('[role="menu"][aria-label="Folder actions for guides"]')!);
    expect(menu).toBeTruthy();
    const items = within(menu)
      .getAllByRole('menuitem', { hidden: true })
      .map((i) => i.textContent);
    expect(items[0]).toMatch(/^New page/);
    expect(items).toContain('Create README for this folder');
    expect(items).toContain('Rename folder…');
    expect(items).toContain('Move folder to…');
    expect(items).toContain('Delete folder…');
  });

  it('changing the sort plans setOrderMode (FR-TREE-04)', async () => {
    const user = userEvent.setup();
    const services = mount();
    const plan = vi.spyOn(services.workspace, 'plan');
    const el = await content();
    await user.click(await within(el).findByRole('button', { name: /Sort pages/ }));
    await user.click(await screen.findByRole('option', { name: 'Order file' }));
    await waitFor(() => expect(plan).toHaveBeenCalledWith({ kind: 'setOrderMode', folder: 'docs/guides', mode: 'orderFile' }));
  });

  it('lists the folders without README.md too; a folder opens its own index (FR-TREE-02)', async () => {
    // Regression: a folder whose pages are all in subfolders (reference/v1, reference/v2) said "There are no pages in
    // this folder yet." while the tree showed its folders.
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const view: FolderIndexView = {
      folder: { name: 'reference', path: 'docs/reference', displayPath: 'reference/', readmePath: 'reference/README.md' },
      breadcrumbs: [],
      sort: 'alphabetical',
      pages: [
        {
          kind: 'folder',
          id: 'docs/reference/v1/',
          title: 'v1',
          description: null,
          fileName: 'v1/',
          path: 'docs/reference/v1',
          status: null,
          lastChange: null,
          pageCount: 1,
        },
        {
          kind: 'folder',
          id: 'docs/reference/v2/',
          title: 'v2',
          description: null,
          fileName: 'v2/',
          path: 'docs/reference/v2',
          status: null,
          lastChange: null,
          pageCount: 2,
        },
      ],
      hiddenAssetFolders: [],
    };
    vi.spyOn(services.workspace, 'folderIndex').mockResolvedValue(view);
    location.hash = '#/folder?path=docs%2Freference';
    render(
      <ServicesProvider services={services}>
        <FolderScreen path="docs/reference" />
      </ServicesProvider>,
    );
    const el = await content();
    expect(await within(el).findByRole('heading', { name: '2 folders' })).toBeTruthy();
    expect(el.textContent).not.toContain('There are no pages in this folder yet.');
    const rows = within(el)
      .getAllByRole('link')
      .filter((a) => a.className.includes('ge-folder-index__row'));
    expect(rows.map((r) => r.textContent)).toEqual(['v11 pagev1/', 'v22 pagesv2/']);
    await user.click(within(el).getByText('v2'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'folder', path: 'docs/reference/v2' }));
  });

  it('counts pages and folders together', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const real = services.workspace.folderIndex.bind(services.workspace);
    vi.spyOn(services.workspace, 'folderIndex').mockImplementation(async (p) => {
      const v = await real(p);
      const folder = {
        kind: 'folder',
        id: 'docs/guides/old/',
        title: 'old',
        description: null,
        fileName: 'old/',
        path: 'docs/guides/old',
        status: null,
        lastChange: null,
        pageCount: 4,
      } as const;
      return { ...v, pages: [...v.pages, folder] };
    });
    location.hash = '#/folder?path=docs%2Fguides';
    render(
      <ServicesProvider services={services}>
        <FolderScreen path="docs/guides" />
      </ServicesProvider>,
    );
    const el = await content();
    expect(await within(el).findByRole('heading', { name: '3 pages, 1 folder' })).toBeTruthy();
  });

  it('shows an error when the folder cannot be read', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    services.mock.failNext('workspace.folderIndex', 'NOT_FOUND', 'This folder does not exist.');
    location.hash = '#/folder?path=docs%2Fnope';
    render(
      <ServicesProvider services={services}>
        <FolderScreen path="docs/nope" />
      </ServicesProvider>,
    );
    const el = await content();
    await waitFor(() => expect(within(el).getByRole('heading', { level: 1 }).textContent).toBe('Folder not found'));
  });
});
