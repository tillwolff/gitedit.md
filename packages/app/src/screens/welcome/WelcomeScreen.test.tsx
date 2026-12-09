import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GitEditError, ValueStore } from '@gitedit/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { createMockServices, MOCK_NOT_A_REPO, MOCK_REPO, MOCK_UNCONFIGURED_FOLDER, type MockAppServices } from '../../services/mock/index';
import type { AppServices, RecentRepository, UpdateView } from '../../services/types';
import { parseLocation } from '../../router';
import { requestOpenRepository } from '../../openRequest';
import { useUiStore } from '../../store';
import { WelcomeScreen } from './WelcomeScreen';

function renderWelcome(services: AppServices = createMockServices()) {
  render(
    <ServicesProvider services={services}>
      <WelcomeScreen />
    </ServicesProvider>,
  );
  return services;
}

function withRepositories(mock: MockAppServices, patch: Partial<AppServices['repositories']>): AppServices {
  return { ...mock, repositories: { ...mock.repositories, ...patch } };
}

const route = () => parseLocation(location.hash).route;
// The rows themselves (each row also has a "Remove … from recent repositories" button).
const recentButtons = () =>
  within(screen.getByRole('list'))
    .queryAllByRole('button')
    .filter((b) => b.classList.contains('ge-start__repo'));

beforeEach(() => history.replaceState(null, '', '#/welcome'));
afterEach(() => cleanup());

describe('Welcome: layout and copy (Welcome.md §6, §8)', () => {
  it('shows the logo, the welcome copy, the three actions and the privacy note', () => {
    renderWelcome();
    expect(screen.getByRole('img', { name: 'GitEdit.md' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Docs that live in git.' })).toBeTruthy();
    expect(screen.getByText('Edit Markdown like a wiki. Every page stays a plain file in your repository, reviewed like code.')).toBeTruthy();
    const open = screen.getByRole('button', { name: /Open folder…/ });
    expect(open.className).toContain('ge-button--primary');
    expect(open.className).toContain('ge-button--h48');
    const kbd = open.querySelector('kbd')!;
    expect(kbd.className).toContain('ge-kbd--onDark');
    expect(kbd.textContent).toMatch(/^(Ctrl|⌘) O$/);
    expect(screen.getByRole('button', { name: /Clone repository…/ }).textContent).toContain('HTTPS or SSH');
    expect(screen.getByRole('button', { name: /Sign in to GitHub/ }).textContent).toContain('for push and PRs');
    expect(screen.getByText('Local-first. Pages leave this computer only when you push or use AI.')).toBeTruthy();
    expect(screen.getByText('Drop a folder here to open it')).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Filter repositories' }).getAttribute('placeholder')).toBe('Filter');
  });

  it('labels the shortcut ⌘ O on macOS', () => {
    const mock = createMockServices();
    renderWelcome({ ...mock, app: { ...mock.app, info: { ...mock.app.info, os: 'mac' } } });
    expect(screen.getByRole('button', { name: /Open folder…/ }).querySelector('kbd')!.textContent).toBe('⌘ O');
  });

  it('lists the recent repositories with docs-root and branch chips and relative times (FR-REPO-04)', () => {
    renderWelcome();
    const rows = recentButtons();
    expect(rows.map((r) => r.getAttribute('aria-label'))).toEqual([
      'acme/platform, ~/src/platform, docs root docs/, branch docs/deploy-guide, opened 2 hours ago',
      'acme/design-system, ~/src/design-system, docs root docs/, branch main, opened Yesterday',
      'acme/handbook, ~/notes/handbook, docs root repo root, branch main, opened Sep 21',
      'acme/mobile, ~/src/mobile, docs root docs/adr/, branch release/3.2, opened Sep 14',
    ]);
    expect(Array.from(rows[0]!.querySelectorAll('.ge-chip')).map((c) => c.textContent)).toEqual(['docs/', 'docs/deploy-guide']);
    expect(rows[0]!.querySelector('time')!.getAttribute('dateTime')).toBe('2026-09-28T08:00:00Z');
  });

  it('fills the tile of the most recent row, then of the row under the pointer or focus', async () => {
    const user = userEvent.setup();
    renderWelcome();
    const filled = () => recentButtons().findIndex((r) => r.querySelector('.ge-start__tile')!.classList.contains('is-filled'));
    expect(filled()).toBe(0);
    await user.hover(recentButtons()[2]!);
    expect(filled()).toBe(2);
    fireEvent.focus(recentButtons()[1]!);
    expect(filled()).toBe(1);
  });

  it('filters by name and path, and says when nothing matches', async () => {
    const user = userEvent.setup();
    renderWelcome();
    const filter = screen.getByRole('searchbox', { name: 'Filter repositories' });
    await user.type(filter, 'notes');
    expect(recentButtons().map((r) => r.querySelector('.ge-start__repo-name')!.textContent)).toEqual(['acme/handbook']);
    await user.clear(filter);
    await user.type(filter, 'MOB');
    expect(recentButtons().map((r) => r.querySelector('.ge-start__repo-name')!.textContent)).toEqual(['acme/mobile']);
    await user.clear(filter);
    await user.type(filter, 'zzz');
    expect(recentButtons()).toHaveLength(0);
    expect(screen.getByText('No repository matches “zzz”.')).toBeTruthy();
  });

  it('hides the list and the filter on first run and keeps the drop zone', () => {
    const mock = createMockServices();
    renderWelcome({ ...mock, repositories: { ...mock.repositories, recent: new ValueStore<readonly RecentRepository[]>([]) } });
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByText('Drop a folder here to open it')).toBeTruthy();
  });

  it('has "Press to …" hints on the ghost buttons and opens settings', async () => {
    const user = userEvent.setup();
    renderWelcome();
    const settings = screen.getByRole('button', { name: 'Settings' });
    await user.tab();
    settings.focus();
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toContain('Press to open settings'));
    await user.click(settings);
    expect(route()).toEqual({ screen: 'settings' });
  });
});

describe('Welcome: opening repositories (FR-REPO-01, FR-REPO-04, FR-REPO-05)', () => {
  it('Open folder… opens a configured repository at its landing page', async () => {
    const user = userEvent.setup();
    const services = renderWelcome();
    const pick = vi.spyOn(services.repositories, 'pickFolder');
    await user.click(screen.getByRole('button', { name: /Open folder…/ }));
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: 'docs/guides/deploy.md' }));
    expect(pick).toHaveBeenCalled();
  });

  it('Ctrl/⌘ O opens the folder dialog', async () => {
    const mock = createMockServices();
    const services = renderWelcome(mock);
    const pick = vi.spyOn(services.repositories, 'pickFolder');
    fireEvent.keyDown(window, mock.app.info.os === 'mac' ? { key: 'o', metaKey: true } : { key: 'o', ctrlKey: true });
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(route().screen).toBe('page'));
  });

  it('a cancelled folder dialog changes nothing', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    renderWelcome(withRepositories(mock, { pickFolder: async () => null }));
    await user.click(screen.getByRole('button', { name: /Open folder…/ }));
    await waitFor(() => expect(screen.getByTestId('screen-welcome').getAttribute('aria-busy')).toBe('false'));
    expect(route()).toEqual({ screen: 'welcome' });
  });

  it('a folder without a docs root continues to Setup (Step 2 of 2)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    renderWelcome(withRepositories(mock, { pickFolder: async () => MOCK_UNCONFIGURED_FOLDER }));
    await user.click(screen.getByRole('button', { name: /Open folder…/ }));
    await waitFor(() => expect(route()).toEqual({ screen: 'setup', absPath: MOCK_UNCONFIGURED_FOLDER }));
  });

  it('a folder that is not a repository offers git init, then continues to Setup', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    const services = renderWelcome(withRepositories(mock, { pickFolder: async () => MOCK_NOT_A_REPO }));
    const init = vi.spyOn(services.repositories, 'init');
    await user.click(screen.getByRole('button', { name: /Open folder…/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Not a git repository' });
    expect(dialog.textContent).toContain('~/Downloads/notes is not a git repository yet.');
    await user.click(within(dialog).getByRole('button', { name: 'Initialize repository' }));
    await waitFor(() => expect(route()).toEqual({ screen: 'setup', absPath: MOCK_NOT_A_REPO }));
    expect(init).toHaveBeenCalledWith(MOCK_NOT_A_REPO);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('cancelling the git init prompt leaves the folder alone', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    const services = renderWelcome(withRepositories(mock, { pickFolder: async () => MOCK_NOT_A_REPO }));
    const init = vi.spyOn(services.repositories, 'init');
    await user.click(screen.getByRole('button', { name: /Open folder…/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Not a git repository' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(init).not.toHaveBeenCalled();
    expect(route()).toEqual({ screen: 'welcome' });
  });

  it('a recent row opens the repository at its stored docs root and branch', async () => {
    const user = userEvent.setup();
    const services = renderWelcome();
    const openRecent = vi.spyOn(services.repositories, 'openRecent');
    await user.click(recentButtons()[0]!);
    await waitFor(() => expect(route().screen).toBe('page'));
    expect(openRecent).toHaveBeenCalledWith(MOCK_REPO.id);
  });

  it('a vanished recent repository can be removed from the list', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    renderWelcome(withRepositories(mock, { openRecent: async () => Promise.reject(new GitEditError('NOT_FOUND', 'This repository is no longer there.')) }));
    await user.click(recentButtons()[3]!);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Folder not found');
    expect(alert.textContent).toContain('This repository is no longer there.');
    await user.click(within(alert).getByRole('button', { name: 'Remove from list' }));
    await waitFor(() => expect(recentButtons()).toHaveLength(3));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('removes a repository from the list with its x (hinted), without opening it', async () => {
    const user = userEvent.setup();
    const services = renderWelcome();
    const remove = vi.spyOn(services.repositories, 'removeRecent');
    const openRecent = vi.spyOn(services.repositories, 'openRecent');
    const handbook = services.repositories.recent.get().find((r) => r.displayName === 'acme/handbook')!.id;
    const x = screen.getByRole('button', { name: 'Remove acme/handbook from recent repositories' });
    await user.hover(x);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Press to remove from recent repositories');
    await user.click(x);
    await waitFor(() => expect(recentButtons()).toHaveLength(3));
    expect(remove).toHaveBeenCalledWith(handbook);
    expect(openRecent).not.toHaveBeenCalled();
    expect(recentButtons().map((b) => b.getAttribute('aria-label')?.split(',')[0])).toEqual(['acme/platform', 'acme/design-system', 'acme/mobile']);
    expect(screen.getByRole('status').textContent).toContain('Removed acme/handbook from recent repositories. Its folder was not changed.');
  });

  it('Delete on a focused row removes it and moves the focus to the next row', async () => {
    const user = userEvent.setup();
    renderWelcome();
    recentButtons()[1]!.focus();
    await user.keyboard('{Delete}');
    await waitFor(() => expect(recentButtons()).toHaveLength(3));
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^acme\/handbook,/));
  });

  it('guides when git is missing (GIT_NOT_FOUND → Open settings at the Git section)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    mock.mock.failNext('repositories.open', 'GIT_NOT_FOUND', 'git was not found.');
    renderWelcome(mock);
    await user.click(screen.getByRole('button', { name: /Open folder…/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('git is not installed');
    expect(alert.textContent).toContain('Install git or set its path in settings.');
    await user.click(within(alert).getByRole('button', { name: 'Open settings' }));
    expect(route()).toEqual({ screen: 'settings', section: 'git' });
  });

  it('guides when git is too old (GIT_TOO_OLD → Open settings at the Git section)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    mock.mock.failNext('repositories.openRecent', 'GIT_TOO_OLD', 'git 2.30.0 is too old.');
    renderWelcome(mock);
    await user.click(recentButtons()[0]!);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('git is too old');
    await user.click(within(alert).getByRole('button', { name: 'Open settings' }));
    expect(route()).toEqual({ screen: 'settings', section: 'git' });
  });

  it('tells about another window (one window per repository)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    renderWelcome(withRepositories(mock, { openRecent: async () => ({ kind: 'opened-elsewhere', where: 'existing-window' }) }));
    await user.click(recentButtons()[0]!);
    expect((await screen.findByRole('status')).textContent).toContain('This repository is already open in another window.');
  });
});

describe('Welcome: drop a folder (FR-REPO-01)', () => {
  const folder = () => new File([], 'platform');
  const dropOn = (target: Element, file: File, isFile = false) => {
    const dataTransfer = { types: ['Files'], files: [file], items: [{ webkitGetAsEntry: () => ({ isFile, isDirectory: !isFile }) }], dropEffect: 'none' };
    fireEvent.dragEnter(target, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    return dataTransfer;
  };

  it('highlights the drop zone while a folder is dragged over and opens the dropped folder', async () => {
    const mock = createMockServices();
    const services = withRepositories(mock, { pathForDroppedFile: () => MOCK_UNCONFIGURED_FOLDER });
    renderWelcome(services);
    const zone = screen.getByText('Drop a folder here to open it');
    const dt = dropOn(zone, folder());
    expect(zone.classList.contains('is-over')).toBe(true);
    fireEvent.drop(zone, { dataTransfer: dt });
    expect(zone.classList.contains('is-over')).toBe(false);
    await waitFor(() => expect(route()).toEqual({ screen: 'setup', absPath: MOCK_UNCONFIGURED_FOLDER }));
  });

  it('explains when dropped folders have no host path (dev:web)', async () => {
    renderWelcome();
    const zone = screen.getByText('Drop a folder here to open it');
    fireEvent.drop(zone, { dataTransfer: dropOn(zone, folder()) });
    expect((await screen.findByRole('status')).textContent).toContain('Dropping a folder works in the desktop app. Use Open folder… instead.');
  });

  it('asks for a folder when a file is dropped', async () => {
    const mock = createMockServices();
    const pathForDroppedFile = vi.fn(() => '/home/maria/notes.md');
    renderWelcome(withRepositories(mock, { pathForDroppedFile }));
    const zone = screen.getByText('Drop a folder here to open it');
    fireEvent.drop(zone, { dataTransfer: dropOn(zone, new File(['x'], 'notes.md'), true) });
    expect((await screen.findByRole('status')).textContent).toContain('Drop a folder, not a file.');
    expect(pathForDroppedFile).not.toHaveBeenCalled();
  });
});

describe('Welcome: dialogs', () => {
  it('Clone repository… clones and continues to Setup (FR-REPO-02)', async () => {
    const user = userEvent.setup();
    renderWelcome();
    await user.click(screen.getByRole('button', { name: /Clone repository…/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Clone repository' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Repository URL' }), 'https://github.com/acme/platform.git');
    await waitFor(() => expect((within(dialog).getByRole('textbox', { name: 'Clone into' }) as HTMLInputElement).value).toBe('/home/maria/src/platform'));
    await user.click(within(dialog).getByRole('button', { name: 'Clone' }));
    await waitFor(() => expect(route()).toEqual({ screen: 'setup', absPath: '/home/maria/src/platform' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Sign in to GitHub shows the browser code, takes a token instead, and then shows the login (FR-REPO-03, F3)', async () => {
    const user = userEvent.setup();
    renderWelcome();
    await user.click(screen.getByRole('button', { name: /Sign in to GitHub/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Sign in to GitHub' });
    expect(await within(dialog).findByLabelText('Code WDJB-MJHT')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Use a token' }));
    const token = await within(dialog).findByLabelText('Personal access token');
    await user.type(token, 'github_pat_test');
    await user.click(within(dialog).getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const button = screen.getByRole('button', { name: /maria-keller/ });
    expect(button.textContent).toContain('Signed in to GitHub');
  });

  it('Help opens About with versions, the git in use and the credits', async () => {
    const user = userEvent.setup();
    renderWelcome();
    await user.click(screen.getByRole('button', { name: 'Help' }));
    const dialog = await screen.findByRole('dialog', { name: 'About GitEdit.md' });
    await within(dialog).findByText('git 2.47.1 (system)');
    expect(dialog.textContent).toContain('0.1.0-mock');
    expect(dialog.textContent).toContain('The GitHub Copilot icon is the copilot icon of Primer Octicons');
  });
});

describe('Welcome: a ready update (D-35; no status bar here)', () => {
  it('offers "Update to …" before Settings, asks before restarting, and shows the install', async () => {
    const user = userEvent.setup();
    renderWelcome(createMockServices({ updates: 'ready' }));
    const entry = screen.getByRole('button', { name: 'Update to 0.9.0' });
    expect(entry.nextElementSibling?.textContent).toBe('Settings');
    await user.click(entry);
    const dialog = await screen.findByRole('alertdialog', { name: 'Restart to update?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restart and update' }));
    await waitFor(() => expect(screen.getByTestId('welcome-update').textContent).toBe('Installing 0.9.0…'));
  });

  it('sends a failed install to Settings > Updates, and shows nothing while up to date or downloading', async () => {
    const user = userEvent.setup();
    const services = renderWelcome(createMockServices({ updates: 'ready' }));
    act(() => (services.app.updates!.state as ValueStore<UpdateView | null>).update((v) => v && { ...v, error: { code: 'IO_ERROR', message: 'Disk full.' } }));
    const entry = screen.getByRole('button', { name: 'Update to 0.9.0' });
    expect(entry.className).toContain('ge-start__update--failed');
    await user.click(entry);
    expect(parseLocation(location.hash).route).toEqual({ screen: 'settings', section: 'updates' });
    cleanup();

    for (const updates of ['up-to-date', 'downloading', 'error', 'not-installed'] as const) {
      renderWelcome(createMockServices({ updates }));
      expect(screen.queryByTestId('welcome-update')).toBeNull();
      cleanup();
    }
  });
});

describe('Welcome: a folder the shell asks to open (command line, second launch)', () => {
  afterEach(() => useUiStore.getState().setPendingOpen(null));

  it('opens a repository like Open folder…', async () => {
    const services = renderWelcome();
    const open = vi.spyOn(services.repositories, 'open');
    act(() => requestOpenRepository(MOCK_REPO.absPath));
    await waitFor(() => expect(route().screen).toBe('page'));
    expect(open).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().pendingOpen).toBeNull();
  });

  it('offers git init for a folder that is not a repository', async () => {
    renderWelcome();
    act(() => requestOpenRepository(MOCK_NOT_A_REPO));
    expect(await screen.findByRole('alertdialog', { name: 'Not a git repository' })).toBeTruthy();
  });

  it('shows why it could not open (it used to reach only the console)', async () => {
    const mock = createMockServices();
    renderWelcome(withRepositories(mock, { open: async () => Promise.reject(new GitEditError('UNSUPPORTED', 'File watching is not available.')) }));
    act(() => requestOpenRepository('/somewhere'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('File watching is not available.');
    expect(route()).toEqual({ screen: 'welcome' });
  });
});

describe('Welcome: git is not installed (Microsoft Store policy 10.4.1, D-53)', () => {
  it('says so at start and offers the download page and Settings › Git', async () => {
    const services = renderWelcome(createMockServices({ latencyMs: 0, gitProgram: 'missing' }));
    const open = vi.spyOn(services.system, 'openExternal').mockResolvedValue();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('GitEdit.md needs Git for Windows, installed separately. Install it, then open a folder.')).toBeTruthy();
    await userEvent.click(within(alert).getByRole('button', { name: 'Download Git for Windows' }));
    expect(open).toHaveBeenCalledWith('https://git-scm.com/download/win');
    await userEvent.click(within(alert).getByRole('button', { name: 'Choose git…' }));
    expect(route()).toEqual({ screen: 'settings', section: 'git' });
  });

  it('shows nothing about git when it is found', async () => {
    const services = renderWelcome(createMockServices({ latencyMs: 0 }));
    await services.app.gitProgram!.refresh();
    expect(screen.queryByText(/is not installed/)).toBeNull();
  });
});
