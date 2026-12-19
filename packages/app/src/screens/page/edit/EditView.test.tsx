import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EditorController } from '@gitedit/editor';
import { ServicesProvider } from '../../../services/context';
import { createMockServices, type MockAppServices } from '../../../services/mock/index';
import { parseLocation, useLocation } from '../../../router';
import { useUiStore } from '../../../store';
import { CommandLayer } from '../../../shell/CommandLayer';
import { focusEditorOnOpen, takeFocusOnOpen } from '../../../shell/pageModes';
import { OverlayHost } from '../../../overlays/OverlayHost';
import { PageScreen } from '../PageScreen';
import { activePageEditor } from './sharedEditor';
import { createPageEditorHost } from './editorHost';

const DEPLOY = 'docs/guides/deploy.md';

function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}

function mount(services: MockAppServices, mode: 'read' | 'edit' | 'source' = 'edit', extra = '', path = DEPLOY) {
  location.hash = `#/page?path=${encodeURIComponent(path)}&mode=${mode}${extra}`;
  return render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <Routes />
      <OverlayHost />
    </ServicesProvider>,
  );
}

const route = () => parseLocation(location.hash).route;
const key = (k: string, o: KeyboardEventInit = {}) => {
  const target = document.activeElement ?? document.body;
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o });
  act(() => void target.dispatchEvent(e));
  return e;
};

/** The mounted editor once it is there (the DOM test environment cannot type, so tests drive the controller). */
async function editorReady(): Promise<EditorController> {
  let ctl: EditorController | null = null;
  await waitFor(() => {
    ctl = activePageEditor();
    expect(ctl).not.toBeNull();
  });
  return ctl!;
}

/** Puts the caret at the end of the first line containing `snippet` and types `text` (WYSIWYG: printed through md-bridge). */
function typeAfter(ctl: EditorController, snippet: string, text: string): void {
  const at = ctl.document.text.indexOf(snippet);
  expect(at).toBeGreaterThanOrEqual(0);
  act(() => {
    ctl.setPosition({ selection: { anchor: at + snippet.length, head: at + snippet.length } });
    ctl.exec({ type: 'insertText', text });
  });
}

describe('Edit view (Edit board; FR-EDIT-01, FR-EDIT-15, D-36)', { timeout: 20_000 }, () => {
  beforeEach(() => useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null }));
  afterEach(() => cleanup());

  it('mounts the WYSIWYG editor with the edit header and the outline panel, edits, and writes the bytes (Mod+S at once)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const original = services.mock.pageText(DEPLOY)!;
    mount(services);
    const ctl = await editorReady();
    expect(ctl.mode).toBe('wysiwyg');
    expect(screen.getByTestId('page-edit-view')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Page editor' })).toBeTruthy();
    // The Edit board's header: Page history (as in Read); there is no Save (D-36).
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Page history' })).toBeTruthy();

    // Edit.md §2.4: the outline without the Last change box.
    const aside = screen.getByRole('complementary', { name: 'On this page' });
    expect(
      within(aside)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Pipeline', 'Deploy steps', 'Environments', 'Staging', 'Production', 'Roll back']);
    expect(within(aside).queryByText('Last change')).toBeNull();

    typeAfter(ctl, 'Run the smoke tests against staging.', ' Twice.');
    expect(useUiStore.getState().cursor?.line).toBe(ctl.document.text.slice(0, ctl.document.text.indexOf(' Twice.')).split('\n').length);
    expect(useUiStore.getState().saveState).toBe('saved');

    key('s', { ctrlKey: true, code: 'KeyS' });
    await waitFor(() =>
      expect(services.mock.pageText(DEPLOY)).toBe(original.replace('Run the smoke tests against staging.', 'Run the smoke tests against staging. Twice.')),
    );
    expect(useUiStore.getState().saveState).toBe('saved');
  });

  it('takes the keyboard focus with the caret at the end only when asked to (a page just created, FR-TREE-06)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const first = mount(services);
    await editorReady();
    expect(screen.getByRole('textbox', { name: 'Page editor' }).contains(document.activeElement)).toBe(false);
    first.unmount();

    const plan = await services.workspace.plan({ kind: 'createPage', folder: 'docs/guides', title: 'Rollback plan' });
    const path = (await services.workspace.apply(plan.id)).resultPath ?? plan.resultPath!;
    focusEditorOnOpen(path);
    mount(services, 'edit', '', path);
    const ctl = await editorReady();
    expect(screen.getByRole('textbox', { name: 'Page editor' }).contains(document.activeElement)).toBe(true);
    // After the title, ready to go on typing.
    expect(ctl.document.text).toBe('# Rollback plan\n');
    expect(ctl.document.selection.head).toBe('# Rollback plan'.length);
    // Asked once: the next editor of the page leaves the focus alone.
    expect(takeFocusOnOpen(path)).toBe(false);
  });

  it('keeps one editor and one undo history across Edit and Source (Mod+/), and undo writes the original bytes back', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 0 });
    const original = services.mock.pageText(DEPLOY)!;
    mount(services);
    const ctl = await editorReady();
    typeAfter(ctl, '# Deploy to production', ' now');
    key('/', { ctrlKey: true, code: 'Slash' });
    await waitFor(() => expect(route()).toMatchObject({ screen: 'page', mode: 'source' }));
    await screen.findByTestId('page-source-view');
    const same = await editorReady();
    expect(same).toBe(ctl);
    expect(same.mode).toBe('source');
    expect(same.document.text).toContain('# Deploy to production now');

    act(() => void same.exec({ type: 'undo' }));
    expect(same.document.text).toBe(original);
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toBe(original));
    act(() => void same.exec({ type: 'redo' }));
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toContain('# Deploy to production now'));

    key('/', { ctrlKey: true, code: 'Slash' });
    await waitFor(() =>
      expect({ inUrl: location.hash.includes('mode='), pageMode: services.settings.value.get().pageMode }).toEqual({ inUrl: false, pageMode: 'edit' }),
    );
    const back = await editorReady();
    expect(back).toBe(ctl);
    expect(back.mode).toBe('wysiwyg');
    act(() => void back.exec({ type: 'undo' }));
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toBe(original));
  });

  it('keeps the undo history through Read (Edit → Read → Edit), and Read shows the edits', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true });
    const original = services.mock.pageText(DEPLOY)!;
    mount(services);
    const ctl = await editorReady();
    typeAfter(ctl, '# Deploy to production', ' today');
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Read' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Deploy to production today' })).toBeTruthy();
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Edit' }));
    const again = await editorReady();
    expect(again.document.text).toContain('# Deploy to production today');
    act(() => void again.exec({ type: 'undo' }));
    expect(again.document.text).toBe(original);
  });

  it('takes a change made on disk at once and marks the changed block "changed outside GitEdit.md" (FR-REPO-09, D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 0 });
    mount(services);
    const ctl = await editorReady();
    const disk = services.mock.pageText(DEPLOY)!;
    act(() =>
      services.mock.simulateExternalChange(DEPLOY, disk.replace('Run the smoke tests against staging.', 'Run the smoke tests against staging and production.')),
    );
    await waitFor(() => expect(ctl.document.text).toContain('against staging and production.'));
    await waitFor(() => expect(document.querySelectorAll('.ge-ed-changed.is-external')).toHaveLength(1));
    expect(document.querySelector('.ge-ed-changed.is-external')?.textContent).toContain('against staging and production.');
    expect(screen.queryByRole('alert')).toBeNull();
    // Not an undo step of the user's: Undo does not take the other app's change back.
    expect(ctl.document.canUndo).toBe(false);
  });

  it('honours a quick-open heading target (caret at the heading)', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services, 'edit', '&anchor=deploy-steps');
    const ctl = await editorReady();
    const text = services.mock.pageText(DEPLOY)!;
    // WYSIWYG snaps a caret inside markup to the text: right after "## ".
    await waitFor(() => expect(ctl.document.selection.head).toBe(text.indexOf('## Deploy steps') + 3));
  });
});

describe('Editor host (FR-EDIT-07, FR-EDIT-10, FR-EDIT-12)', () => {
  it('suggests pages and headings with links relative to the page', async () => {
    const services = createMockServices({ startWithRepository: true });
    const host = createPageEditorHost(services, DEPLOY);
    const pages = await host.suggestLinks('incident');
    expect(pages[0]).toMatchObject({ label: 'Incident response', href: '../runbooks/incident-response.md' });
    const headings = await host.suggestLinks('#deploy');
    expect(headings.find((h) => h.href === '#deploy-steps')).toMatchObject({ label: 'Deploy steps', detail: 'Heading on this page' });
  });

  it('stores a pasted image through the workspace asset planner and returns the Markdown to insert', async () => {
    const services = createMockServices({ startWithRepository: true });
    const host = createPageEditorHost(services, DEPLOY);
    const r = await host.insertAsset({ name: 'shot.png', bytes: new Uint8Array([1, 2, 3]), mime: 'image/png', pasted: true });
    expect(r.markdown).toBe('![](deploy.assets/shot.png)');
    const changes = services.git.changes.get();
    expect(changes?.groups.unstaged.some((e) => e.path === 'docs/guides/deploy.assets/shot.png')).toBe(true);
  });

  it('tells the editor the format new diagrams get (the slash menu names it, FR-DIO-03/04)', () => {
    // Regression: the slash menu said ".drawio.png" while the repository created `.drawio.svg` diagrams.
    const svg = createPageEditorHost(createMockServices({ startWithRepository: true, drawioBase: 'mock:', diagramFormat: 'drawio.svg' }), DEPLOY);
    expect(svg.createDiagram).toBeDefined();
    expect(svg.diagramFormat?.()).toBe('drawio.svg');
    expect(createPageEditorHost(createMockServices({ startWithRepository: true, drawioBase: 'mock:' }), DEPLOY).diagramFormat?.()).toBe('drawio.png');
    // Without draw.io there is no diagram item at all.
    const none = createPageEditorHost(createMockServices({ startWithRepository: true }), DEPLOY);
    expect([none.createDiagram, none.diagramFormat]).toEqual([undefined, undefined]);
  });

  it('renders Mermaid previews through pages.renderMermaid', async () => {
    const services = createMockServices({ startWithRepository: true });
    const host = createPageEditorHost(services, DEPLOY);
    const r = await host.renderMermaidPreview!('flowchart LR\n  a --> b\n', { signal: new AbortController().signal });
    expect(r.svg ?? r.error).toBeTruthy();
  });
});
