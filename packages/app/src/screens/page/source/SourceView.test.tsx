import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EditorController } from '@gitedit/editor';
import { ServicesProvider } from '../../../services/context';
import { createMockServices, type MockAppServices } from '../../../services/mock/index';
import { useLocation } from '../../../router';
import { useUiStore } from '../../../store';
import { CommandLayer } from '../../../shell/CommandLayer';
import { PageScreen } from '../PageScreen';
import { activePageEditor } from '../edit/sharedEditor';

const DEPLOY = 'docs/guides/deploy.md';

function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}

function mount(services: MockAppServices) {
  location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=source`;
  return render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <Routes />
    </ServicesProvider>,
  );
}

async function editorReady(): Promise<EditorController> {
  let ctl: EditorController | null = null;
  await waitFor(() => {
    ctl = activePageEditor();
    expect(ctl).not.toBeNull();
  });
  return ctl!;
}

describe('Source view (Source board; FR-EDIT-01, FR-EDIT-02, FR-EDIT-03)', { timeout: 20_000 }, () => {
  beforeEach(() => useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null }));
  afterEach(() => cleanup());

  it('shows the source variant of the header, the file bar and the split preview', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    const ctl = await editorReady();
    expect(ctl.mode).toBe('source');
    expect(screen.getByTestId('screen-page-source')).toBeTruthy();
    // Source.md §2.2: pill, Edit segment current, Split pressed, no Save button.
    expect(screen.getByRole('button', { name: 'Close source, back to the visual editor' }).closest('header')?.textContent).toContain('Markdown source');
    const modes = screen.getByRole('group', { name: 'View mode' });
    expect(within(modes).getByRole('button', { name: 'Edit' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /Split/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();

    const source = screen.getAllByRole('region', { name: 'Markdown source' })[0]!;
    expect(source.textContent).toContain('guides/deploy.md');
    expect(source.textContent).toContain('Line wrap: preserve');
    expect(screen.getByRole('textbox', { name: 'Markdown source' })).toBeTruthy();

    const preview = screen.getByRole('region', { name: 'Preview' });
    expect(preview.textContent).toContain('Scroll synced');
    expect(await within(preview).findByRole('heading', { level: 1, name: 'Deploy to production' })).toBeTruthy();
  });

  // FR-GIT-03, FR-GIT-07: the preview rendered git's markers as Markdown (`=======` made the line above it a heading).
  it("shows the lines between git's markers in the preview as the source has them, the rest as Markdown", async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    const ctl = await editorReady();
    const at = ctl.document.text.indexOf('# Deploy to production') + '# Deploy to production'.length;
    act(() => {
      ctl.setPosition({ selection: { anchor: at, head: at } });
      ctl.exec({ type: 'insertText', text: '\n\n<<<<<<< HEAD\nOur line.\n=======\nTheir line.\n>>>>>>> main' });
    });
    const preview = screen.getByRole('region', { name: 'Preview' });
    const region = await within(preview).findByRole('group', { name: "Both versions, between git's marker lines" });
    expect([...region.querySelectorAll('.ge-conflict__marker, .ge-conflict__line')].map((l) => l.textContent)).toEqual([
      '<<<<<<< HEAD',
      'Our line.',
      '=======',
      'Their line.',
      '>>>>>>> main',
    ]);
    expect(within(region).getByRole('group', { name: 'Second version' }).textContent).toBe('Their line.');
    expect(within(preview).queryByRole('heading', { name: /Our line/ })).toBeNull();
    expect(within(preview).getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeTruthy();
  });

  it('re-renders the preview while typing and hides it with Split off', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    const ctl = await editorReady();
    const at = ctl.document.text.indexOf('# Deploy to production') + '# Deploy to production'.length;
    act(() => {
      ctl.setPosition({ selection: { anchor: at, head: at } });
      ctl.exec({ type: 'insertText', text: ' (preview)' });
    });
    expect(ctl.document.text).toContain('# Deploy to production (preview)');
    const preview = screen.getByRole('region', { name: 'Preview' });
    expect(await within(preview).findByRole('heading', { level: 1, name: 'Deploy to production (preview)' })).toBeTruthy();
    expect(useUiStore.getState().cursor).toEqual({ line: 10, column: 33 });

    fireEvent.click(screen.getByRole('button', { name: /Split/ }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Preview' })).toBeNull());
    expect(services.settings.value.get().sourceSplit).toBe(false);
    expect(document.querySelector('.ge-pagesource.is-split')).toBeNull();
    // The editor stayed the same through the layout change.
    expect(activePageEditor()).toBe(ctl);
  });

  it('closes Source with the pill and lands in the visual editor with the same caret', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    const ctl = await editorReady();
    const at = ctl.document.text.indexOf('It takes about 8 minutes.');
    act(() => ctl.setPosition({ selection: { anchor: at, head: at } }));
    fireEvent.click(screen.getByRole('button', { name: 'Close source, back to the visual editor' }));
    await waitFor(() =>
      expect({ inUrl: location.hash.includes('mode='), pageMode: services.settings.value.get().pageMode }).toEqual({ inUrl: false, pageMode: 'edit' }),
    );
    const back = await editorReady();
    expect(back).toBe(ctl);
    expect(back.mode).toBe('wysiwyg');
    expect(back.document.selection.head).toBe(at);
  });
});
