import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { parseLocation, useLocation } from '../router';
import { StructureHost } from '../dialogs/structure/StructureHost';
import { useStructureStore } from '../dialogs/structure/store';
import { structureToasts } from '../dialogs/structure/flow';
import { commands } from '../shell/commands';
import { PageMenu } from './PageMenu';

const DEPLOY = 'docs/guides/deploy.md';

/** Like the OverlayHost: the menu exists while the URL says `overlay=page-menu`. */
function Host({ path }: { readonly path: string }) {
  const { overlay } = useLocation();
  return overlay === 'page-menu' ? <PageMenu path={path} /> : null;
}

function mount(path = DEPLOY, o: { readonly readOnly?: boolean } = {}) {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0, ...o });
  location.hash = `#/page?path=${encodeURIComponent(path)}&mode=read&overlay=page-menu`;
  render(
    <ServicesProvider services={services}>
      <Host path={path} />
      <StructureHost />
    </ServicesProvider>,
  );
  return services;
}

const menu = () => screen.findByRole('menu', { name: 'Page actions' });
const item = async (name: RegExp | string) => within(await menu()).getByRole('menuitem', { name });

describe('PageMenu (PageMenu.md; FR-EDIT-01, FR-GIT-08, FR-DIFF-02, FR-CHECK-01, FR-LINK-02, FR-AI-04, FR-TREE-05/06/08/09)', () => {
  beforeEach(() => {
    useStructureStore.setState({ dialog: null });
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
  });
  afterEach(() => cleanup());

  it('lists every item in the board order with the shortcuts, Delete in the destructive style', async () => {
    mount();
    const m = await menu();
    const names = within(m)
      .getAllByRole('menuitem')
      .map((i) => i.textContent);
    expect(names).toEqual([
      'Edit Markdown sourceCtrl /',
      'Page history',
      'Compare with previous version',
      'Check this page',
      'Copy relative link',
      'Copy page as Markdown',
      'Reveal in file manager',
      'Print…',
      'Export as PDF…',
      'Export as HTML…',
      'Rename…F2',
      'DuplicateCtrl D',
      'Move to…',
      'Delete page…Del',
    ]);
    expect(within(m).getAllByRole('separator')).toHaveLength(3);
    expect((await item(/Delete page/)).className).toMatch(/destructive/);
  });

  it('leaves out Rename, Duplicate, Move and Delete in a read-only repository (the web app, D-60), and F2, Del and Ctrl D do nothing', async () => {
    const user = userEvent.setup();
    mount(DEPLOY, { readOnly: true });
    const m = await menu();
    const names = within(m)
      .getAllByRole('menuitem')
      .map((i) => i.textContent);
    expect(names).toEqual([
      'Edit Markdown sourceCtrl /',
      'Page history',
      'Compare with previous version',
      'Check this page',
      'Copy relative link',
      'Copy page as Markdown',
      'Reveal in file manager',
      'Print…',
      'Export as PDF…',
      'Export as HTML…',
    ]);
    expect(within(m).getAllByRole('separator')).toHaveLength(2);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    // The page's shortcuts (F2, Del, Ctrl/⌘ D) are off too.
    expect(['page.rename', 'page.delete', 'page.duplicate'].map((id) => commands.execute(id))).toEqual([false, false, false]);
    expect(useStructureStore.getState().dialog).toBeNull();
  });

  it('Edit Markdown source opens Source mode, Page history and Compare open their screens', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(await item(/Edit Markdown source/));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: DEPLOY, mode: 'source' }));
    cleanup();
    mount();
    await user.click(await item('Page history'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'history', path: DEPLOY }));
    cleanup();
    mount();
    await waitFor(async () => expect((await item('Compare with previous version')).getAttribute('aria-disabled')).not.toBe('true'));
    await user.click(await item('Compare with previous version'));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'compare', scope: DEPLOY }));
  });

  it('Check this page runs the checks of this page and closes the menu (FR-CHECK-01)', async () => {
    const user = userEvent.setup();
    const services = mount();
    const run = vi.spyOn(services.checks, 'run');
    const check = await item('Check this page');
    expect(check.querySelector('[data-icon="list-checks"]')).not.toBeNull();
    await user.click(check);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ kind: 'page', path: DEPLOY });
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBeNull());
    await waitFor(() =>
      expect(services.checks.state.get()).toMatchObject({ status: 'done', lastRun: { scope: { kind: 'page', path: DEPLOY }, pageCount: 1 } }),
    );
    expect(services.checks.state.get().problems.every((p) => p.page === DEPLOY)).toBe(true);
  });

  it('copies the page as Markdown (FR-AI-04) and closes the menu', async () => {
    const user = userEvent.setup();
    const services = mount();
    const copy = vi.spyOn(services.system, 'copyText');
    await user.click(await item('Copy page as Markdown'));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    expect(copy.mock.calls[0]![0]).toBe(await services.pages.markdown(DEPLOY));
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBeNull());
    expect(await screen.findByText('Copied “Deploy to production” as Markdown')).toBeTruthy();
  });

  it('copies a relative link (FR-LINK-02)', async () => {
    const user = userEvent.setup();
    const services = mount();
    const copy = vi.spyOn(services.system, 'copyText');
    await user.click(await item('Copy relative link'));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    expect(copy.mock.calls[0]![0]).toMatch(/deploy\.md$/);
  });

  it('Rename… opens the rename dialog; renaming the file follows the page (FR-TREE-06, FR-TREE-09)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await user.click(await item(/Rename/));
    const dialog = await screen.findByRole('dialog', { name: 'Rename “Deploy to production”' });
    await user.click(within(dialog).getByRole('checkbox', { name: 'Also rename the file' }));
    const name = within(dialog).getByRole('textbox', { name: 'File name' }) as HTMLInputElement;
    await user.clear(name);
    await user.type(name, 'release.md');
    await user.click(within(dialog).getByRole('button', { name: 'Rename' }));
    // A rename that rewrites links in other files needs the preview; the mock's rename touches one file and applies.
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.has('docs/guides/release.md')).toBe(true));
    expect(screen.queryByRole('dialog')).toBeNull();
    // The page on screen was renamed: the route follows it.
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: 'docs/guides/release.md' }));
  });

  it('Delete page… asks for confirmation, lists the files and offers Undo (FR-TREE-06, NFR-05)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await user.click(await item(/Delete page/));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete “Deploy to production”?' });
    await waitFor(() => expect(within(dialog).getByRole('list', { name: 'Files that will change' }).textContent).toContain('guides/deploy.md'));
    await user.click(within(dialog).getByRole('button', { name: 'Delete page' }));
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.has(DEPLOY)).toBe(false));
    // The page on screen is gone: the app goes to its parent (the guides index).
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'folder', path: 'docs/guides' }));
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.has(DEPLOY)).toBe(true));
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: DEPLOY }));
  });

  it('Move to… picks a folder and applies through the preview (FR-TREE-05)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await user.click(await item('Move to…'));
    const dialog = await screen.findByRole('dialog', { name: 'Move “Deploy to production”' });
    const list = within(dialog).getByRole('listbox', { name: 'Destination folder' });
    expect(
      within(list)
        .getByRole('option', { name: /guides/ })
        .getAttribute('aria-disabled'),
    ).toBe('true');
    await user.click(within(list).getByRole('option', { name: /Runbooks/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Move here' }));
    const preview = await screen.findByRole('dialog');
    await waitFor(() => expect(preview.textContent).toContain('runbooks/deploy.md'));
    await user.click(within(preview).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.has('docs/runbooks/deploy.md')).toBe(true));
    // The page on screen moved: the route follows it.
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: 'docs/runbooks/deploy.md' }));
  });

  it('the docs-root page cannot be moved, duplicated or deleted', async () => {
    mount('docs/README.md');
    const m = await menu();
    const names = within(m)
      .getAllByRole('menuitem')
      .map((i) => i.textContent ?? '');
    expect(names.some((n) => n.startsWith('Delete'))).toBe(false);
    expect(names.some((n) => n.startsWith('Move'))).toBe(false);
    expect(names.some((n) => n.startsWith('Duplicate'))).toBe(false);
  });

  it('Export as PDF… asks where to save, writes this page as one self-contained document and says so (FR-MD-13)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await user.click(await item('Export as PDF…'));
    await waitFor(() => expect(services.mock.documents()).toHaveLength(1));
    const saved = services.mock.documents()[0]!;
    expect(saved.kind).toBe('saved');
    if (saved.kind !== 'saved') return;
    expect(saved.format).toBe('pdf');
    expect(saved.name).toMatch(/\.pdf$/);
    expect(saved.document.html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(saved.document.html).not.toMatch(/<script/i);
    expect(saved.document.html).toContain('<section class="ge-export-page ge-markdown"');
    // One page: no table of contents.
    expect(saved.document.html).not.toContain('ge-export-toc');
    await waitFor(() => expect(structureToasts.visibleToasts.map((t) => t.content.title)).toContain(`Exported “${saved.document.title}” as PDF`));
  });

  it('Export as HTML… writes nothing when the Save dialog is cancelled', async () => {
    const user = userEvent.setup();
    const services = mount();
    services.mock.nextExportFile(null);
    await user.click(await item('Export as HTML…'));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    expect(services.mock.documents()).toEqual([]);
    expect(structureToasts.visibleToasts).toHaveLength(0);
  });

  it('Print… hands this page to the print dialog (FR-MD-13)', async () => {
    const user = userEvent.setup();
    const services = mount();
    await user.click(await item('Print…'));
    await waitFor(() => expect(services.mock.documents().map((d) => d.kind)).toEqual(['printed']));
  });

  it('leaves Print and Export out where the shell cannot save or print documents', async () => {
    const base = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const { documents: _, ...system } = base.system;
    const services = { ...base, system };
    location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read&overlay=page-menu`;
    render(
      <ServicesProvider services={services}>
        <Host path={DEPLOY} />
      </ServicesProvider>,
    );
    const names = within(await menu())
      .getAllByRole('menuitem')
      .map((i) => i.textContent ?? '');
    expect(names.some((n) => /Print|Export/.test(n))).toBe(false);
  });
});
