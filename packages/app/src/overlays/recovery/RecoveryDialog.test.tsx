import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import type { EditorController } from '@gitedit/editor';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import { parseLocation, setOverlay, useLocation } from '../../router';
import { CommandLayer } from '../../shell/CommandLayer';
import { PageScreen } from '../../screens/page/PageScreen';
import { activePageEditor } from '../../screens/page/edit/sharedEditor';
import { ComparePanes } from '../../components/compare/CompareDialog';
import { OverlayHost } from '../OverlayHost';
import { RecoveryPrompt } from './RecoveryPrompt';
import { registerRecoverySource, type RecoveryItem } from './items';

/**
 * "Recover unsaved changes" (NFR-05, D-28, D-36): opens by itself after a repository opened with drafts an earlier
 * version kept (nothing writes drafts any more), compares each with the disk before anything is decided, restores into
 * the file (and opens Edit), discards after a confirmation, and takes other kinds of items through
 * `registerRecoverySource`.
 */
const TESTING = 'docs/guides/testing.md';
const LOCAL = 'docs/guides/local-development.md';
const DEPLOY = 'docs/guides/deploy.md';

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
      <OverlayHost />
      <RecoveryPrompt />
    </ServicesProvider>,
  );
}

const loc = () => parseLocation(location.hash);
const dialog = () => screen.findByTestId('recovery-dialog', {}, { timeout: 5000 });
const options = (d: HTMLElement) => within(d).getAllByRole('option');

describe('Recover unsaved changes (NFR-05, D-28, D-36)', { timeout: 20_000 }, () => {
  afterEach(() => cleanup());

  it('opens by itself after the repository opened with drafts, lists all of them and compares the selected one with the disk', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedDrafts: true });
    mount(services);
    const d = await dialog();
    expect(loc().overlay).toBe('recovery');
    expect(within(d).getByRole('heading', { name: 'Recover unsaved changes' })).toBeTruthy();
    // Newest first: testing.md (09:41), then local-development.md (09:12).
    expect(options(d).map((o) => o.textContent)).toEqual([expect.stringContaining('Testing'), expect.stringContaining('Local development')]);
    expect(options(d)[0]!.getAttribute('aria-selected')).toBe('true');
    expect(options(d)[0]!.textContent).toContain('guides/testing.md');

    const notice = await within(d).findByTestId('recovery-notice');
    expect(notice.dataset['disk']).toBe('unchanged');
    const columns = await within(d).findByTestId('diff-columns');
    expect(columns.textContent).toContain('On disk');
    expect(columns.textContent).toContain('Your draft');
    // Rendered and Source views of the same comparison.
    await user.click(within(within(d).getByRole('group', { name: 'Diff view' })).getByRole('button', { name: 'Source' }));
    await waitFor(() => expect(d.textContent).toContain('Run the contract tests before every release.'));

    // The other draft's file changed on disk since: the 3-way-aware note says so.
    await user.click(options(d)[1]!);
    await waitFor(() => expect(within(d).getByTestId('recovery-notice').dataset['disk']).toBe('conflict'));
    expect(within(d).getByTestId('recovery-notice').textContent).toContain('The file changed on disk after that');

    // Decide later keeps everything; the status bar leads back.
    await user.click(within(d).getByRole('button', { name: 'Decide later' }));
    await waitFor(() => expect(screen.queryByTestId('recovery-dialog')).toBeNull());
    expect(services.mock.draftOf(TESTING)).toBeDefined();
    expect(services.mock.draftOf(LOCAL)).toBeDefined();
    expect(loc().overlay).toBeNull();
  });

  it('Restore writes the draft into the file and opens the page in Edit', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedDrafts: true });
    mount(services);
    const d = await dialog();
    await within(d).findByTestId('recovery-notice');
    await user.click(within(d).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(loc().route).toEqual({ screen: 'page', path: TESTING }));
    expect(services.settings.value.get().pageMode).toBe('edit');
    let editor: EditorController | null = null;
    await waitFor(() => expect((editor = activePageEditor())).not.toBeNull());
    expect(editor!.document.text).toContain('Run the contract tests before every release.');
    expect(services.mock.pageText(TESTING)).toContain('Run the contract tests before every release.');
    expect(screen.queryByTestId('recovery-dialog')).toBeNull();
    expect(document.body.textContent).not.toContain('Unsaved changes');
    expect(services.pages.drafts.get().map((x) => x.path)).toEqual([LOCAL]);
  });

  it('Discard asks first, then drops the draft and keeps the file; the last one closes the dialog', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedDrafts: true });
    const original = services.mock.pageText(TESTING)!;
    mount(services);
    const d = await dialog();
    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm.textContent).toContain('Discard the unsaved changes to “Testing”?');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(services.mock.draftOf(TESTING)).toBeDefined();

    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(services.mock.draftOf(TESTING)).toBeUndefined());
    expect(services.mock.pageText(TESTING)).toBe(original);
    await waitFor(() => expect(options(d)).toHaveLength(1));
    expect(options(d)[0]!.getAttribute('aria-selected')).toBe('true');

    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByTestId('recovery-dialog')).toBeNull());
    expect(services.pages.drafts.get()).toEqual([]);
  });

  it('Discard all drops every draft after one confirmation', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedDrafts: true });
    mount(services);
    const d = await dialog();
    await user.click(within(d).getByRole('button', { name: 'Discard all…' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm.textContent).toContain('Discard all 2 drafts?');
    await user.click(within(confirm).getByRole('button', { name: 'Discard all' }));
    await waitFor(() => expect(services.pages.drafts.get()).toEqual([]));
    await waitFor(() => expect(screen.queryByTestId('recovery-dialog')).toBeNull());
  });

  it('Edit on a page with a draft of an earlier version opens the file as it is; the draft stays in the dialog (D-36)', async () => {
    const services = createMockServices({ startWithRepository: true, seedDrafts: true });
    const original = services.mock.pageText(LOCAL)!;
    mount(services, `#/page?path=${encodeURIComponent(LOCAL)}&mode=edit`);
    // The dialog opens once for the repository (the prompt); closing it leaves the page in Edit with the file's text.
    await dialog();
    act(() => setOverlay(null));
    let editor: EditorController | null = null;
    await waitFor(() => expect((editor = activePageEditor())).not.toBeNull());
    expect(editor!.document.text).toBe(original);
    expect(screen.getByTestId('screen-page-edit')).toBeTruthy();
    expect(services.pages.drafts.get().map((x) => x.path)).toContain(LOCAL);
    expect(screen.queryByText('Unsaved edits kept.')).toBeNull();
  });

  it('shows the empty state without drafts and does not open by itself', async () => {
    const services = createMockServices({ startWithRepository: true });
    mount(services);
    await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
    await new Promise((r) => setTimeout(r, 50));
    expect(loc().overlay).toBeNull();
    act(() => setOverlay('recovery'));
    const d = await dialog();
    expect(within(d).getByTestId('recovery-empty').textContent).toContain('Nothing to recover');
  });

  it('takes items of other kinds from a registered source (the diagram side plugs in here)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true });
    const restored: string[] = [];
    const items = new ValueStore<readonly RecoveryItem[]>([]);
    const item: RecoveryItem = {
      kind: 'diagram',
      key: 'diagram:docs/architecture/diagrams/overview.drawio.svg',
      path: 'docs/architecture/diagrams/overview.drawio.svg',
      title: 'overview.drawio.svg',
      description: 'architecture/diagrams/overview.drawio.svg',
      savedAt: '2026-09-28T09:55:00Z',
      icon: 'shapes',
      noun: 'diagram',
      renderCompare: () => (
        <ComparePanes
          left={{ label: 'On disk', content: <img alt="Diagram on disk" /> }}
          right={{ label: 'Your draft', content: <img alt="Diagram draft" /> }}
        />
      ),
      restore: async () => void restored.push(item.path),
      discard: async () => items.set([]),
    };
    items.set([item]);
    const off = registerRecoverySource({ kind: 'diagram', items: () => items, pending: async () => items.get().length });
    try {
      mount(services);
      const d = await dialog();
      expect(options(d)).toHaveLength(1);
      expect(within(d).getByRole('region', { name: 'On disk' })).toBeTruthy();
      expect(within(d).getByRole('img', { name: 'Diagram draft' })).toBeTruthy();
      await user.click(within(d).getByRole('button', { name: 'Restore' }));
      await waitFor(() => expect(restored).toEqual(['docs/architecture/diagrams/overview.drawio.svg']));
      await waitFor(() => expect(screen.queryByTestId('recovery-dialog')).toBeNull());
    } finally {
      off();
    }
  });
});
