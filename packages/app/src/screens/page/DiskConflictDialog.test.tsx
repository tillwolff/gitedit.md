import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EditorController } from '@gitedit/editor';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import { useLocation } from '../../router';
import { useUiStore } from '../../store';
import { CommandLayer } from '../../shell/CommandLayer';
import { OverlayHost } from '../../overlays/OverlayHost';
import { PageScreen } from './PageScreen';
import { activePageEditor } from './edit/sharedEditor';

const DEPLOY = 'docs/guides/deploy.md';
const STEP = 'Run the smoke tests against staging.';

function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}

function mount(services: MockAppServices) {
  location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`;
  return render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <Routes />
      <OverlayHost />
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

/** The user replaces "smoke" in step 3 while another program replaces the same word and changes step 2. */
function overlap(services: MockAppServices, ctl: EditorController, theirsWord = 'load') {
  const disk = services.mock.pageText(DEPLOY)!;
  const at = ctl.document.text.indexOf(STEP) + 'Run the '.length;
  act(() => {
    ctl.setPosition({ selection: { anchor: at, head: at + 'smoke'.length } });
    ctl.exec({ type: 'insertText', text: 'end-to-end' });
  });
  act(() =>
    services.mock.simulateExternalChange(DEPLOY, disk.replace('the smoke tests', `the ${theirsWord} tests`).replace('in CI.', 'in the release dashboard.')),
  );
  return disk;
}

describe('Two versions window (FR-REPO-09, D-37)', { timeout: 20_000 }, () => {
  beforeEach(() => useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null }));
  afterEach(() => cleanup());

  it('asks which version to keep where both changed the same words, in words about the file, not a git merge', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    mount(services);
    const ctl = await editorReady();
    const disk = overlap(services, ctl);

    const dialog = await screen.findByRole('dialog', { name: 'This page changed on disk while you were typing' });
    // Focus is on the window, not on a choice: keys typed on change nothing.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(document.activeElement?.getAttribute('role')).not.toBe('checkbox');
    expect(within(dialog).getByText(/no branch or commit is involved/)).toBeTruthy();
    expect(within(dialog).queryByText(/Mine|Theirs|conflict/)).toBeNull();
    expect(within(dialog).getByRole('region', { name: 'Yours' })).toBeTruthy();
    expect(within(dialog).getByRole('region', { name: 'On disk' })).toBeTruthy();
    expect(within(dialog).getByText('1 of 1 overlap left')).toBeTruthy();
    // Nothing written meanwhile: the file has the other program's version, the status bar says so.
    expect(services.mock.pageText(DEPLOY)).toContain('Run the load tests');
    expect(useUiStore.getState().saveState).toBe('failed');

    // Not dismissable: Escape leaves it open.
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'This page changed on disk while you were typing' })).toBeTruthy();
    const save = within(dialog).getByRole('button', { name: 'Save result' });
    expect(save.hasAttribute('disabled') || save.getAttribute('aria-disabled') === 'true' || save.hasAttribute('data-disabled')).toBe(true);
    expect(within(dialog).getByText('Decide 1 more overlap to save.')).toBeTruthy();

    await user.click(within(dialog).getByRole('checkbox', { name: 'Use yours' }));
    expect(within(dialog).getByText('Overlap 1 decided · kept yours')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Save result' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // The user's word and the other program's change elsewhere, in the editor and on disk.
    const result = disk.replace('the smoke tests', 'the end-to-end tests').replace('in CI.', 'in the release dashboard.');
    expect(ctl.document.text).toBe(result);
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toBe(result));
    expect(useUiStore.getState().saveState).toBe('saved');
    // One undoable change: Undo brings the user's own version back.
    act(() => void ctl.exec({ type: 'undo' }));
    expect(ctl.document.text).toBe(disk.replace('the smoke tests', 'the end-to-end tests'));
  });

  it('notes a change on disk while the user chooses, and asks again when it touches the version they chose (a follow-up)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    mount(services);
    const ctl = await editorReady();
    overlap(services, ctl);
    const dialog = await screen.findByRole('dialog', { name: 'This page changed on disk while you were typing' });
    act(() => services.mock.simulateExternalChange(DEPLOY, services.mock.pageText(DEPLOY)!.replace('the load tests', 'the performance tests')));
    expect(await within(dialog).findByText(/The file changed on disk again meanwhile/)).toBeTruthy();

    await user.click(within(dialog).getByRole('checkbox', { name: 'Use yours' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save result' }));
    const followUp = await screen.findByRole('dialog', { name: 'This page changed on disk again' });
    expect(within(followUp).getByText('The version you chose')).toBeTruthy();
    expect(within(followUp).getByText('Changed again meanwhile')).toBeTruthy();
    expect(within(within(followUp).getByRole('region', { name: 'On disk' })).getByText('performance')).toBeTruthy();

    // Both this time, the user's first.
    await user.click(within(followUp).getByRole('checkbox', { name: 'Use yours' }));
    await user.click(within(followUp).getByRole('checkbox', { name: 'Use disk version' }));
    await user.click(within(followUp).getByRole('button', { name: 'Save result' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(services.mock.pageText(DEPLOY)).toContain('3. Run the end-to-end tests against staging.\n4. Run the performance tests against staging.'),
    );
    expect(ctl.document.text).toBe(services.mock.pageText(DEPLOY));
  });
});
