import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import type { EditSessionState, PageEditSession } from '../../services/types';
import { navigate, parseLocation, useLocation } from '../../router';
import { useUiStore } from '../../store';
import { CommandLayer } from '../../shell/CommandLayer';
import { StructureHost } from '../../dialogs/structure/StructureHost';
import type { EditorController } from '@gitedit/editor';
import type { PageModeView } from '../../shell/pageModes';
import { PAGE_MODE_VIEWS, PageScreen } from './PageScreen';
import { activePageEditor } from './edit/sharedEditor';

const DEPLOY = 'docs/guides/deploy.md';
const INCIDENT = 'docs/runbooks/incident-response.md';

/** The App's routing for the page screen, without the other screens (they belong to other owners). */
function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}

function mount(services: MockAppServices, hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`) {
  location.hash = hash;
  return render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <Routes />
    </ServicesProvider>,
  );
}

const key = (k: string, o: KeyboardEventInit = {}) => {
  const target = document.activeElement ?? document.body;
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o });
  act(() => void target.dispatchEvent(e));
  return e;
};
const route = () => parseLocation(location.hash).route;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('PageScreen · Read (Main board; FR-EDIT-01, FR-MD-03, FR-MD-10, FR-TREE-13, FR-GIT-08)', () => {
  beforeEach(() => useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null }));
  afterEach(() => cleanup());

  it('renders the header, properties row, article and the On this page panel', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
    expect(screen.getByTestId('screen-page-read')).toBeTruthy();

    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect([...crumbs.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Platform docs', '/', 'guides', '/', 'Deploy to production']);
    expect(within(crumbs).getByRole('link', { name: 'guides' }).getAttribute('href')).toBe('#/folder?path=docs%2Fguides');
    expect(crumbs.querySelector('[aria-current="page"]')!.textContent).toBe('Deploy to production');

    const modes = screen.getByRole('group', { name: 'View mode' });
    expect(within(modes).getByRole('button', { name: 'Read' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Page history' })).toBeTruthy();
    const more = screen.getByRole('button', { name: 'More page actions' });
    expect(more.getAttribute('aria-haspopup')).toBe('menu');
    expect(more.getAttribute('aria-expanded')).toBe('false');

    const props = document.querySelector('.ge-props__row')!;
    expect([...props.querySelectorAll('.ge-property-pill')].map((p) => p.textContent)).toEqual([
      'owner@platform-team',
      'statuspublished',
      'last_reviewed2026-09-12',
    ]);
    expect(props.textContent).toContain('+1 more');

    const aside = screen.getByRole('complementary', { name: 'On this page' });
    const outline = within(aside).getByRole('navigation', { name: 'Outline' });
    expect(
      within(outline)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Pipeline', 'Deploy steps', 'Environments', 'Staging', 'Production', 'Roll back']);
    await waitFor(() => expect(outline.querySelector('[aria-current="location"]')!.textContent).toBe('Pipeline'));
    expect(within(outline).getByRole('link', { name: 'Staging' }).className).toContain('is-nested');
    expect(aside.textContent).toContain('docs: link hotfix process from deploy guide');
    expect(aside.textContent).toContain('Jonas Brandt · Sep 24 · 5b20d4e');
    expect(useUiStore.getState().fileInfo).toMatchObject({ eolLabel: 'LF', encodingLabel: 'UTF-8' });
  });

  it('expands the properties panel with every property (FR-MD-03)', async () => {
    const user = userEvent.setup();
    mount(createMockServices({ startWithRepository: true }));
    const toggle = await screen.findByRole('button', { name: 'Properties' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByRole('region', { name: 'Properties' });
    expect([...panel.querySelectorAll('dt')].map((d) => d.textContent)).toEqual(['title', 'description', 'owner', 'status', 'last_reviewed', 'tags']);
    expect([...panel.querySelectorAll('.ge-props__chip')].map((c) => c.textContent)).toEqual(['deploy', 'operations']);
    expect(document.querySelector('.ge-props__row .ge-property-pill')).toBeNull();
  });

  it('scroll-spy follows outline clicks; history and links navigate (FR-MD-07, FR-GIT-08)', async () => {
    const user = userEvent.setup();
    mount(createMockServices({ startWithRepository: true }));
    const outline = await screen.findByRole('navigation', { name: 'Outline' });
    await user.click(within(outline).getByRole('link', { name: 'Deploy steps' }));
    expect(outline.querySelector('[aria-current="location"]')!.textContent).toBe('Deploy steps');
    expect(route()).toEqual({ screen: 'page', path: DEPLOY });

    fireEvent.click(screen.getByRole('link', { name: 'hotfix process' }));
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: 'docs/runbooks/incident-response.md' }));
    await screen.findByRole('heading', { level: 1, name: 'Incident response' });

    await user.click(screen.getByRole('button', { name: 'Page history' }));
    await waitFor(() => expect(route()).toEqual({ screen: 'history', path: 'docs/runbooks/incident-response.md' }));
  });

  it('toggles the page menu, makes modal overlays inert, and closes overlays with Escape', async () => {
    const user = userEvent.setup();
    mount(createMockServices({ startWithRepository: true }));
    const more = await screen.findByRole('button', { name: 'More page actions' });
    expect(more.getAttribute('data-overlay-anchor')).toBe('page-menu');
    await user.click(more);
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBe('page-menu'));
    expect(screen.getByRole('button', { name: 'More page actions' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('app-shell').hasAttribute('inert')).toBe(false);
    key('Escape');
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBeNull());

    key('p', { ctrlKey: true, code: 'KeyP' });
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBe('quick-open'));
    const shell = screen.getByTestId('app-shell');
    expect(shell.hasAttribute('inert')).toBe(true);
    expect(shell.getAttribute('aria-hidden')).toBe('true');
    key('Escape');
    await waitFor(() => expect(parseLocation(location.hash).overlay).toBeNull());
    expect(screen.getByTestId('app-shell').hasAttribute('inert')).toBe(false);
  });

  it('shows a not-found state for a missing page', async () => {
    mount(createMockServices({ startWithRepository: true }), '#/page?path=docs%2Fnope.md&mode=read');
    expect((await screen.findByRole('alert')).textContent).toContain('This page does not exist');
    expect(screen.getByRole('button', { name: 'Open the docs home' })).toBeTruthy();
  });

  it('reloads Read silently when the file changes on disk (FR-REPO-09)', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
    act(() => services.mock.simulateExternalChange(DEPLOY, '# Deploy from disk\n\nChanged by another app.\n'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Deploy from disk' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an AI edit made while reading from the file, and Edit marks the changed block as the AI’s (FR-AI-22, FR-AI-27, D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, writeDelayMs: 0, ai: { key: true, chat: 'edit' } });
    mount(services);
    await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
    await waitFor(() => expect(services.ai.availability.get().chat).toBe('ready'));
    // The page screen has told the AI what is on screen (the page chip).
    await waitFor(() => expect(services.ai.context.get().map((c) => c.id)).toContain('page'));
    act(() => services.ai.send('Add the smoke test command to step 3.'));
    await waitFor(() => expect(services.ai.chat.get().status === 'idle' && services.ai.chat.get().entries.length > 1).toBe(true), { timeout: 5000 });
    // The AI's edit is in the file: Read shows it, and nothing says "unsaved".
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toContain('make smoke ENV=staging'));
    await waitFor(() => expect(document.querySelector('.ge-read__article')?.textContent).toContain('make smoke ENV=staging'));
    expect(document.body.textContent).not.toMatch(/unsaved/i);
    // Edit opens at once, with the changed block marked as the AI's.
    act(() => navigate({ screen: 'page', path: DEPLOY, mode: 'edit' }));
    expect(await screen.findByTestId('page-edit-view')).toBeTruthy();
    expect(location.hash).not.toContain('overlay=recovery');
    await waitFor(() => expect(document.querySelectorAll('.ge-ed-changed.is-ai').length).toBeGreaterThan(0));
  });

  it('follows the page when an AI tool moves and renames it, as after the user’s own move (FR-AI-24)', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, writeDelayMs: 0, ai: { key: true, mcp: 'edit' } });
    location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    render(
      <ServicesProvider services={services}>
        <CommandLayer />
        <Routes />
        <StructureHost />
      </ServicesProvider>,
    );
    await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
    await waitFor(() => expect(services.ai.availability.get().mcp).toBe('ready'));
    // Another page moving leaves the screen where it is.
    const other = await act(() => services.mock.ai.callTool('Claude Code', 'move_page', { path: INCIDENT, to: 'docs/guides/incident-response.md' }));
    expect(other.kind === 'tool' && other.isError).toBe(false);
    expect(route()).toMatchObject({ screen: 'page', path: DEPLOY });
    // A move to another folder under another name (a move, then a rename).
    const moved = await act(() => services.mock.ai.callTool('Claude Code', 'move_page', { path: DEPLOY, to: 'docs/runbooks/deploy-to-production.md' }));
    expect(moved.kind === 'tool' && moved.isError).toBe(false);
    // Regression: the screen stayed on the old path and said "This page does not exist".
    await waitFor(() => expect(route()).toMatchObject({ screen: 'page', path: 'docs/runbooks/deploy-to-production.md' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Deploy to production' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('This page does not exist');
  });

  it('switches to Source with Mod+/ and back to the visual editor (FR-EDIT-01)', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
    key('/', { ctrlKey: true, code: 'Slash' });
    await waitFor(() => expect(route()).toMatchObject({ screen: 'page', mode: 'source' }));
    await screen.findByText('Markdown source');
    key('/', { ctrlKey: true, code: 'Slash' });
    await waitFor(() =>
      expect({ inUrl: location.hash.includes('mode='), pageMode: services.settings.value.get().pageMode }).toEqual({ inUrl: false, pageMode: 'edit' }),
    );
  });
});

describe('PageScreen · Edit and Source (mount points, FR-EDIT-01, FR-EDIT-15, FR-REPO-09)', { timeout: 20_000 }, () => {
  beforeEach(() => useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null }));
  afterEach(() => cleanup());

  /** The real editor (`edit/`); the DOM test environment cannot type, so the tests drive its controller. */
  async function startEditing(services: MockAppServices) {
    const user = userEvent.setup();
    mount(services);
    await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: DEPLOY }));
    expect(services.settings.value.get().pageMode).toBe('edit');
    await screen.findByRole('textbox', { name: 'Page editor' });
    let editor: EditorController | null = null;
    await waitFor(() => expect((editor = activePageEditor())).not.toBeNull());
    return { user, editor: editor! };
  }
  /** Types `text` at `offset` (default: the end of the H1 line). */
  function type(editor: EditorController, text: string, offset = editor.document.text.indexOf('\n', editor.document.text.indexOf('# Deploy'))) {
    act(() => {
      editor.setPosition({ selection: { anchor: offset, head: offset } });
      editor.exec({ type: 'insertText', text });
    });
  }

  it('opens one session for Edit and Source; every edit is written, Mod+S writes at once, and there is no Save (D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const open = vi.spyOn(services.pages, 'openEditor');
    const { editor } = await startEditing(services);
    expect(screen.getByTestId('screen-page-edit')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Page history' })).toBeTruthy();

    type(editor, ' now');
    expect(useUiStore.getState().cursor).toEqual({ line: 10, column: 27 });
    expect(document.body.textContent).not.toMatch(/unsaved/i);
    expect(useUiStore.getState().saveState).toBe('saved');
    // Mod+S writes what is pending now (the long write delay of this test would wait a minute).
    const e = key('s', { ctrlKey: true, code: 'KeyS' });
    expect(e.defaultPrevented).toBe(true);
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toContain('# Deploy to production now\n'));

    // Mod+/ goes to Source and back; the session is reused.
    key('/', { ctrlKey: true, code: 'Slash' });
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: DEPLOY, mode: 'source' }));
    expect(await screen.findByTestId('screen-page-source')).toBeTruthy();
    expect(screen.getAllByText('Markdown source').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Split/ }).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByRole('region', { name: 'Preview' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Markdown source' }).textContent).toContain('# Deploy to production now');
    fireEvent.click(screen.getByRole('button', { name: 'Close source, back to the visual editor' }));
    await waitFor(() =>
      expect({ inUrl: location.hash.includes('mode='), pageMode: services.settings.value.get().pageMode }).toEqual({ inUrl: false, pageMode: 'edit' }),
    );
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('writes the edits shortly after typing, without Mod+S (D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 20 });
    const { editor } = await startEditing(services);
    type(editor, ' today');
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toContain('# Deploy to production today\n'));
    expect(
      services.git.changes.get()?.groups.unstaged.some((e) => e.path === DEPLOY) || services.git.changes.get()?.groups.staged.some((e) => e.path === DEPLOY),
    ).toBe(true);
  });

  it('Read shows the edits after switching back, and the switch writes them (D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const { user, editor } = await startEditing(services);
    const at = editor.document.text.indexOf('# Deploy to production\n') + '# Deploy to '.length;
    act(() => {
      editor.setPosition({ selection: { anchor: at, head: at + 'production'.length } });
      editor.exec({ type: 'insertText', text: 'staging' });
    });
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Read' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Deploy to staging' })).toBeTruthy();
    expect(services.mock.pageText(DEPLOY)).toContain('# Deploy to staging\n');
  });

  it('Read shows the last edits at once while a slow write still runs, never the page without them (D-36)', async () => {
    // The write takes 5 s (a slow disk); nothing else writes.
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000, writeLatencyMs: 5_000 });
    const { user, editor } = await startEditing(services);
    const at = editor.document.text.indexOf('# Deploy to production\n') + '# Deploy to '.length;
    act(() => {
      editor.setPosition({ selection: { anchor: at, head: at + 'production'.length } });
      editor.exec({ type: 'insertText', text: 'staging' });
    });
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Read' }));
    expect(screen.queryByRole('heading', { level: 1, name: 'Deploy to production' })).toBeNull();
    expect(await screen.findByRole('heading', { level: 1, name: 'Deploy to staging' })).toBeTruthy();
    // Not waiting for the write: the file does not have the edit yet.
    expect(services.mock.pageText(DEPLOY)).toContain('# Deploy to production\n');
  });

  it('says "Saving…" while a slow disk keeps the last change off it, until it is written (D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 50, writeLatencyMs: 1_600 });
    const { editor } = await startEditing(services);
    type(editor, ' now');
    expect(useUiStore.getState().saveState).toBe('saved');
    await waitFor(() => expect(useUiStore.getState().saveState).toBe('saving'), { timeout: 1_500 });
    expect(screen.getByText('Saving…')).toBeTruthy();
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toContain('# Deploy to production now\n'), { timeout: 3_000 });
    await waitFor(() => expect(useUiStore.getState().saveState).toBe('saved'));
    expect(screen.getByText('Saved to working tree')).toBeTruthy();
  });

  it('says "Saving…" also while the user keeps typing and a slow disk falls behind (D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 50, writeLatencyMs: 3_000 });
    const { editor } = await startEditing(services);
    let saving = false;
    // A key every 100 ms for up to 4 s: the first write takes 3 s.
    for (let i = 0; i < 40 && !saving; i++) {
      type(editor, 'x');
      await act(() => sleep(100));
      saving = useUiStore.getState().saveState === 'saving';
    }
    expect(saving).toBe(true);
  });

  it('never says "Saving…" while the writes keep up with the typing (no flicker, D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 50, writeLatencyMs: 100 });
    const { editor } = await startEditing(services);
    const seen = new Set<string>();
    const off = useUiStore.subscribe((s) => void seen.add(s.saveState));
    for (let i = 0; i < 8; i++) {
      type(editor, 'x');
      await act(() => sleep(150));
    }
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toContain('productionxxxxxxxx'));
    await act(() => sleep(1_000));
    off();
    expect([...seen]).not.toContain('saving');
  });

  it('the page does not re-render for the write bookkeeping of each change (D-36)', async () => {
    const views = PAGE_MODE_VIEWS as { edit: PageModeView };
    const original = views.edit;
    let renders = 0;
    let session: PageEditSession | null = null;
    views.edit = (props) => {
      renders++;
      session = props.session;
      return <div data-testid="page-edit-view" />;
    };
    try {
      const services = createMockServices({ startWithRepository: true, writeDelayMs: 10 });
      mount(services, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`);
      await waitFor(() => expect(session).not.toBeNull());
      await act(() => sleep(100));
      const s = session!;
      const before = renders;
      let text = s.initial.text;
      for (let i = 0; i < 5; i++) {
        text = `x${text}`;
        act(() => s.update({ edits: [{ from: 0, to: 0, insert: 'x' }], text }));
        await waitFor(() => expect(services.mock.pageText(DEPLOY)).toBe(text));
        await waitFor(() => expect(s.state.get().writing).toBe(false));
      }
      // Before, every change re-rendered the page (and the editor view) twice: writing, written.
      expect(renders).toBe(before);
    } finally {
      views.edit = original;
    }
  });

  it('takes a change made on disk at once, marks it, and asks when it meets edits not written yet at the same words (FR-REPO-09, D-37)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const { editor } = await startEditing(services);
    // Not overlapping: both are kept, and the other app's change is marked.
    type(editor, ' Mine.');
    const disk = services.mock.pageText(DEPLOY)!;
    act(() => services.mock.simulateExternalChange(DEPLOY, `${disk}\nTheirs.\n`));
    await waitFor(() => expect(editor.document.text).toContain('Theirs.'));
    expect(editor.document.text).toContain('Mine.');
    await waitFor(() => expect(document.querySelectorAll('.ge-ed-changed.is-external').length).toBeGreaterThan(0));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Changed outside GitEdit.md while you were typing.')).toBeNull();

    // At the same words: the editor keeps the user's text and the Two versions window asks; the version on disk is
    // taken only when chosen, as one undoable change.
    type(editor, ' Again.');
    act(() => services.mock.simulateExternalChange(DEPLOY, 'Theirs only.\n'));
    const dialog = await screen.findByRole('dialog', { name: 'This page changed on disk while you were typing' });
    expect(editor.document.text).toContain('Again.');
    for (const box of within(dialog).getAllByRole('checkbox', { name: 'Use disk version' })) await user.click(box);
    await user.click(within(dialog).getByRole('button', { name: 'Save result' }));
    await waitFor(() => expect(editor.document.text).toBe('Theirs only.\n'));
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toContain('Again.');
  });

  it('says "Not saved" in the status bar while the page is deleted on disk (nothing is written until it is put back, D-36)', async () => {
    const services = createMockServices({ startWithRepository: true });
    const pages = services.pages as { openEditor: MockAppServices['pages']['openEditor'] };
    const openEditor = pages.openEditor;
    let state: ValueStore<EditSessionState> | null = null;
    pages.openEditor = async (path) => {
      const session = await openEditor(path);
      state = new ValueStore(session.state.get());
      return { ...session, state };
    };
    await startEditing(services);
    expect(useUiStore.getState().saveState).toBe('saved');
    act(() => state!.update((s) => ({ ...s, deleted: true })));
    expect(await screen.findByText('This page was deleted on disk.')).toBeTruthy();
    expect(useUiStore.getState().saveState).toBe('failed');
  });

  /** The sessions the page screen opens, each with a state the test controls. */
  function controlledSessions(services: MockAppServices) {
    const pages = services.pages as { openEditor: MockAppServices['pages']['openEditor'] };
    const openEditor = pages.openEditor;
    const opened: { path: string; state: ValueStore<EditSessionState> }[] = [];
    pages.openEditor = async (path) => {
      const session = await openEditor(path);
      const state = new ValueStore(session.state.get());
      opened.push({ path, state });
      return { ...session, state };
    };
    return opened;
  }

  it('follows the page’s file when it moves while open (the AI’s move, the Undo of one) and edits it there (D-36)', async () => {
    // Regression: only the tree's own rename navigated. After the AI's move the page kept the ended session, and what
    // was typed was dropped while the status said saved.
    const services = createMockServices({ startWithRepository: true });
    const opened = controlledSessions(services);
    await startEditing(services);
    expect(opened.map((o) => o.path)).toEqual([DEPLOY]);
    act(() => opened[0]!.state.update((s) => ({ ...s, movedTo: INCIDENT })));
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: INCIDENT }));
    await waitFor(() => expect(opened.map((o) => o.path)).toEqual([DEPLOY, INCIDENT]));
    expect(await screen.findByRole('textbox', { name: 'Page editor' })).toBeTruthy();
    await waitFor(() => expect(activePageEditor()?.document.text).toContain('# Incident response'));
  });

  it('opens a new session when the file moved to the address the page shows (another spelling of its path, D-36)', async () => {
    const services = createMockServices({ startWithRepository: true });
    const opened = controlledSessions(services);
    await startEditing(services);
    act(() => opened[0]!.state.update((s) => ({ ...s, movedTo: DEPLOY })));
    await waitFor(() => expect(opened.map((o) => o.path)).toEqual([DEPLOY, DEPLOY]));
    expect(route()).toEqual({ screen: 'page', path: DEPLOY });
    expect(await screen.findByRole('textbox', { name: 'Page editor' })).toBeTruthy();
  });

  it('honours an anchor target in Edit (quick-open heading → caret at the heading)', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit&anchor=deploy-steps`);
    let editor: EditorController | null = null;
    await waitFor(() => expect((editor = activePageEditor())).not.toBeNull());
    const text = services.mock.pageText(DEPLOY)!;
    // WYSIWYG puts the caret at the start of the heading text (after "## ").
    await waitFor(() => expect(editor!.document.selection.head).toBe(text.indexOf('## Deploy steps') + 3));
  });

  it('keeps Edit from page to page until Read is chosen: the mode is app-wide (FR-EDIT-01)', async () => {
    const services = createMockServices({ startWithRepository: true });
    const { user } = await startEditing(services);
    // Another page (tree, link, quick open: none of them asks for a mode) opens in Edit too.
    act(() => navigate({ screen: 'page', path: INCIDENT }));
    expect(await screen.findByTestId('screen-page-edit')).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Page editor' })).toBeTruthy();
    const modes = screen.getByRole('group', { name: 'View mode' });
    expect(within(modes).getByRole('button', { name: 'Edit' }).getAttribute('aria-pressed')).toBe('true');

    // Read switches the whole app: the next page opens in Read.
    await user.click(within(modes).getByRole('button', { name: 'Read' }));
    expect(await screen.findByTestId('screen-page-read')).toBeTruthy();
    expect(services.settings.value.get().pageMode).toBe('read');
    act(() => navigate({ screen: 'page', path: DEPLOY }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Deploy to production' })).toBeTruthy();
    expect(screen.getByTestId('screen-page-read')).toBeTruthy();
  });

  it('takes a Read or Edit asked for in the URL as the app-wide mode and drops it from the URL', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`);
    await screen.findByRole('textbox', { name: 'Page editor' });
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: DEPLOY }));
    expect(services.settings.value.get().pageMode).toBe('edit');
    // Source is this page's view inside Edit: it stays in the URL.
    key('/', { ctrlKey: true, code: 'Slash' });
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: DEPLOY, mode: 'source' }));
    act(() => navigate({ screen: 'page', path: INCIDENT }));
    expect(await screen.findByTestId('screen-page-edit')).toBeTruthy();
  });
});

describe('PageScreen · Edit with git’s conflict markers (FR-GIT-03, FR-GIT-07)', () => {
  afterEach(() => cleanup());

  // The page screen wraps the service's session (trackSession); the wrapper passes git's conflict facts on, so Edit shows
  // a region as Read does instead of turning `=======` into a heading underline.
  it('shows a conflict region as one block that is not editable', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, writeDelayMs: 0 });
    services.mock.simulateExternalChange(
      DEPLOY,
      '# Deploy to production\n\n<<<<<<< Updated upstream\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n\nAfter.\n',
    );
    mount(services, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`);
    const view = await screen.findByTestId('page-edit-view');
    await waitFor(() => expect(view.querySelector('.ge-conflict')).toBeTruthy());
    expect(view.querySelector('.ge-conflict')!.closest('[contenteditable="false"]')).toBeTruthy();
    expect([...view.querySelectorAll('h1, h2')].map((h) => h.textContent)).toEqual(['Deploy to production']);
  });

  // Regression: Edit kept the facts it opened with, so a page git came to report as conflicted while it was open showed
  // its lone marker lines as Markdown (`=======` underlining a heading) until it was opened again.
  it('follows git when the open page becomes conflicted', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, writeDelayMs: 0 });
    const leftover = '# Deploy to production\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n';
    services.mock.simulateExternalChange(DEPLOY, leftover);
    mount(services, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`);
    const view = await screen.findByTestId('page-edit-view');
    const headings = () => [...view.querySelectorAll('h1, h2')].map((h) => h.textContent);
    await waitFor(() => expect(headings()).toEqual(['Deploy to production', 'From Priya.']));
    services.mock.overlapNextPull([DEPLOY]);
    await act(async () => {
      await services.git.sync().result;
      services.mock.simulateExternalChange(DEPLOY, leftover);
    });
    await waitFor(() => expect(headings()).toEqual(['Deploy to production']));
    expect(view.querySelector('.ge-conflict')).toBeTruthy();
  });
});

describe('PageScreen · a page too complex for the Markdown parser (R3-15, #186)', { timeout: 20_000 }, () => {
  afterEach(() => cleanup());
  /** The mock's page of 130 quotes inside each other: deeper than the parser's nesting limit. */
  const NESTED = 'docs/runbooks/nested-quotes.md';

  it('Read shows its text as it is written, under a notice that says why', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, seedTooComplex: true });
    mount(services, `#/page?path=${encodeURIComponent(NESTED)}&mode=read`);
    expect(await screen.findByText('This page is shown as plain Markdown.')).toBeTruthy();
    expect(screen.getByText(/Its Markdown is nested more than 128 levels deep\. Its text is shown as it is written\./)).toBeTruthy();
    const plain = document.querySelector('.ge-plain-source');
    expect(plain?.textContent).toBe(services.mock.pageText(NESTED));
    expect(document.querySelector('blockquote')).toBeNull();
  });

  it('Edit shows its Markdown source only: no visual editor, no preview and no way back to them', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, seedTooComplex: true });
    mount(services, `#/page?path=${encodeURIComponent(NESTED)}&mode=edit`);
    expect(await screen.findByTestId('screen-page-source')).toBeTruthy();
    const source = await screen.findByRole('textbox', { name: 'Markdown source' });
    expect(source.textContent).toContain('# Nested quotes');
    expect(screen.getByText(/You can still edit its Markdown here\./)).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Page editor' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Split/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Preview' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close source, back to the visual editor' })).toBeNull();
    // Mod+/ does not open the visual editor either.
    key('/', { ctrlKey: true, code: 'Slash' });
    await sleep(50);
    expect(screen.getByTestId('screen-page-source')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Page editor' })).toBeNull();
  });

  it('opens a page that is not too complex as before', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, seedTooComplex: true });
    mount(services, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`);
    expect(await screen.findByRole('textbox', { name: 'Page editor' })).toBeTruthy();
    expect(screen.queryByText('This page is shown as plain Markdown.')).toBeNull();
  });
});
