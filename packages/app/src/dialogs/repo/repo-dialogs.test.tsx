import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GitEditError, ValueStore, runTask } from '@gitedit/platform';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { ServicesProvider } from '../../services/context';
import { createMockServices, MOCK_NOT_A_REPO, type MockAppServices } from '../../services/mock/index';
import type { AppServices, GitHubAccountState, OpenResult } from '../../services/types';
import { AboutDialog, sourceUrl } from './AboutDialog';
import { CloneDialog } from './CloneDialog';
import { GitHubSignInDialog } from './GitHubSignInDialog';
import { InitRepositoryDialog } from './InitRepositoryDialog';
import { noticeFromError } from './RepoNotice';
import { hostBasename, indicesToRanges, joinHostPath, markdownFileCount, repoNameFromUrl } from './helpers';

afterEach(() => cleanup());

function renderWith(services: AppServices, ui: ReactNode) {
  render(<ServicesProvider services={services}>{ui}</ServicesProvider>);
  return services;
}

function withRepositories(mock: MockAppServices, patch: Partial<AppServices['repositories']>): AppServices {
  return { ...mock, repositories: { ...mock.repositories, ...patch } };
}

describe('helpers', () => {
  it('derives the repository name from HTTPS, SSH and scp-like URLs', () => {
    expect(repoNameFromUrl('https://github.com/acme/platform.git')).toBe('platform');
    expect(repoNameFromUrl('https://github.com/acme/platform/')).toBe('platform');
    expect(repoNameFromUrl('git@github.com:acme/platform.git')).toBe('platform');
    expect(repoNameFromUrl('ssh://git@example.com:2222/acme/handbook')).toBe('handbook');
    expect(repoNameFromUrl('  ')).toBeNull();
  });

  it('joins host paths with the separator the folder uses', () => {
    expect(joinHostPath('/home/maria/src', 'platform')).toBe('/home/maria/src/platform');
    expect(joinHostPath('/home/maria/src/', 'platform')).toBe('/home/maria/src/platform');
    expect(joinHostPath('C:\\Users\\maria\\src', 'platform')).toBe('C:\\Users\\maria\\src\\platform');
    expect(hostBasename('C:\\Users\\maria\\src\\platform\\')).toBe('platform');
    expect(hostBasename('/home/maria/src/platform')).toBe('platform');
  });

  it('formats counts and highlight ranges', () => {
    expect(markdownFileCount(1)).toBe('1 Markdown file');
    expect(markdownFileCount(15)).toBe('15 Markdown files');
    expect(indicesToRanges([7, 0, 1, 2, 2])).toEqual([
      [0, 3],
      [7, 8],
    ]);
    expect(indicesToRanges([])).toEqual([]);
  });
});

describe('noticeFromError (guided actions, services/errors.ts)', () => {
  it('"Open settings" passes the Settings route of the error: the Git section for a missing or too old git', () => {
    for (const code of ['GIT_NOT_FOUND', 'GIT_TOO_OLD'] as const) {
      const openSettings = vi.fn();
      const notice = noticeFromError(new GitEditError(code, 'git?'), { openSettings });
      expect(notice.tone).toBe('error');
      expect(notice.actions?.map((a) => a.label)).toEqual(['Open settings']);
      notice.actions![0]!.run();
      expect(openSettings).toHaveBeenCalledExactlyOnceWith({ screen: 'settings', section: 'git' });
    }
  });

  it('offers only the actions that have a handler, after the extra ones', () => {
    expect(noticeFromError(new GitEditError('GIT_NOT_FOUND', 'git?'), {}).actions).toEqual([]);
    const retry = vi.fn();
    const extra = { label: 'Remove from list', run: vi.fn() };
    const notice = noticeFromError(new GitEditError('NETWORK', 'offline'), { retry, openSettings: vi.fn() }, [extra]);
    expect(notice.actions?.map((a) => a.label)).toEqual(['Remove from list', 'Retry']);
    notice.actions![1]!.run();
    expect(retry).toHaveBeenCalledOnce();
  });
});

describe('CloneDialog (FR-REPO-02)', () => {
  it('checks the URL, follows it with the destination and clones', async () => {
    const user = userEvent.setup();
    const onCloned = vi.fn();
    const services = renderWith(createMockServices(), <CloneDialog onClose={vi.fn()} onCloned={onCloned} />);
    const clone = vi.spyOn(services.repositories, 'clone');
    const dialog = screen.getByRole('dialog', { name: 'Clone repository' });
    const url = within(dialog).getByRole('textbox', { name: 'Repository URL' });
    expect(document.activeElement).toBe(url);
    const cloneButton = within(dialog).getByRole('button', { name: 'Clone' }) as HTMLButtonElement;
    expect(cloneButton.disabled).toBe(true);
    await user.type(url, 'git@github.com:acme/platform.git');
    await within(dialog).findByText('SSH · acme/platform');
    const dest = within(dialog).getByRole('textbox', { name: 'Clone into' }) as HTMLInputElement;
    await waitFor(() => expect(dest.value).toBe('/home/maria/src/platform'));
    await user.click(cloneButton);
    await waitFor(() => expect(onCloned).toHaveBeenCalled());
    expect(clone).toHaveBeenCalledWith({ url: 'git@github.com:acme/platform.git', destination: '/home/maria/src/platform' });
    expect((onCloned.mock.calls[0]![0] as OpenResult).kind).toBe('needs-docs-root');
  });

  it('rejects URLs that are neither HTTPS nor SSH', async () => {
    const user = userEvent.setup();
    renderWith(createMockServices(), <CloneDialog onClose={vi.fn()} onCloned={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'Clone repository' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Repository URL' }), 'ftp://example.com/repo');
    expect(await within(dialog).findByText('Use an HTTPS or SSH URL.')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Clone' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('picks the parent folder with Choose… and stops following the URL', async () => {
    const user = userEvent.setup();
    renderWith(createMockServices(), <CloneDialog onClose={vi.fn()} onCloned={vi.fn()} initialUrl="https://github.com/acme/handbook.git" />);
    const dialog = screen.getByRole('dialog', { name: 'Clone repository' });
    const dest = within(dialog).getByRole('textbox', { name: 'Clone into' }) as HTMLInputElement;
    await waitFor(() => expect(dest.value).toBe('/home/maria/src/handbook'));
    await user.click(within(dialog).getByRole('button', { name: 'Choose…' }));
    await waitFor(() => expect(dest.value).toBe('/home/maria/src/handbook'));
    await user.clear(dest);
    await user.type(dest, '/tmp/elsewhere');
    const url = within(dialog).getByRole('textbox', { name: 'Repository URL' });
    await user.clear(url);
    await user.type(url, 'https://github.com/acme/mobile.git');
    await within(dialog).findByText('HTTPS · acme/mobile');
    expect(dest.value).toBe('/tmp/elsewhere');
  });

  it('shows progress, blocks Escape while cloning and cancels with “Cancel clone”', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onCloned = vi.fn();
    const mock = createMockServices();
    const services = withRepositories(mock, {
      clone: () =>
        runTask<OpenResult>('Cloning acme/platform', async (ctx) => {
          ctx.report({ phase: 'receiving', message: 'Receiving objects', completed: 42, total: 100, fraction: 0.42 });
          return new Promise<OpenResult>((_resolve, reject) => ctx.signal.addEventListener('abort', () => reject(new GitEditError('CANCELLED', 'Cancelled.'))));
        }),
    });
    renderWith(services, <CloneDialog onClose={onClose} onCloned={onCloned} initialUrl="https://github.com/acme/platform.git" />);
    const dialog = screen.getByRole('dialog', { name: 'Clone repository' });
    const cloneButton = within(dialog).getByRole('button', { name: 'Clone' }) as HTMLButtonElement;
    await waitFor(() => expect(cloneButton.disabled).toBe(false));
    await user.click(cloneButton);
    const bar = await within(dialog).findByRole('progressbar', { name: 'Cloning acme/platform' });
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(dialog.textContent).toContain('Receiving objects 42 of 100 · 42%');
    expect(within(dialog).getByRole('button', { name: 'Cloning…' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel clone' }));
    expect(await within(dialog).findByText('Clone cancelled. Nothing was opened.')).toBeTruthy();
    expect(onCloned).not.toHaveBeenCalled();
    expect(within(dialog).queryByRole('progressbar')).toBeNull();
    expect((within(dialog).getByRole('button', { name: 'Clone' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('guides through authentication errors (AUTH_REQUIRED → Sign in)', async () => {
    const user = userEvent.setup();
    const onSignIn = vi.fn();
    const mock = createMockServices();
    mock.mock.failNext('repositories.clone', 'AUTH_REQUIRED', 'Authentication required.');
    renderWith(mock, <CloneDialog onClose={vi.fn()} onCloned={vi.fn()} onSignIn={onSignIn} initialUrl="https://github.com/acme/private.git" />);
    const dialog = screen.getByRole('dialog', { name: 'Clone repository' });
    const cloneButton = within(dialog).getByRole('button', { name: 'Clone' }) as HTMLButtonElement;
    await waitFor(() => expect(cloneButton.disabled).toBe(false));
    await user.click(cloneButton);
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Sign-in needed');
    await user.click(within(alert).getByRole('button', { name: 'Sign in' }));
    expect(onSignIn).toHaveBeenCalled();
  });

  it('closes with Cancel and Escape while idle', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWith(createMockServices(), <CloneDialog onClose={onClose} onCloned={vi.fn()} />);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('InitRepositoryDialog (FR-REPO-01)', () => {
  it('initializes and hands over the result', async () => {
    const user = userEvent.setup();
    const onInitialized = vi.fn();
    renderWith(
      createMockServices(),
      <InitRepositoryDialog absPath={MOCK_NOT_A_REPO} displayPath="~/Downloads/notes" onClose={vi.fn()} onInitialized={onInitialized} />,
    );
    const dialog = screen.getByRole('alertdialog', { name: 'Not a git repository' });
    expect(dialog.textContent).toContain('Runs git init, which adds a .git folder. Your files are not changed or committed.');
    await user.click(within(dialog).getByRole('button', { name: 'Initialize repository' }));
    await waitFor(() => expect(onInitialized).toHaveBeenCalledWith(expect.objectContaining({ kind: 'needs-docs-root' })));
  });

  it('shows a failure with Retry', async () => {
    const user = userEvent.setup();
    const onInitialized = vi.fn();
    const mock = createMockServices();
    mock.mock.failNext('repositories.init', 'PERMISSION_DENIED', 'The folder is read-only.');
    renderWith(mock, <InitRepositoryDialog absPath={MOCK_NOT_A_REPO} displayPath="~/Downloads/notes" onClose={vi.fn()} onInitialized={onInitialized} />);
    await user.click(screen.getByRole('button', { name: 'Initialize repository' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The folder is read-only.');
    await user.click(within(alert).getByRole('button', { name: 'Copy details' }));
    expect(onInitialized).not.toHaveBeenCalled();
  });
});

describe('GitHubSignInDialog (FR-REPO-03)', () => {
  it('shows the device code while the browser flow runs', async () => {
    const mock = createMockServices();
    const github = new ValueStore<GitHubAccountState>({ status: 'signed-out' });
    const services: AppServices = {
      ...mock,
      accounts: {
        ...mock.accounts,
        github,
        signIn: () =>
          runTask<GitHubAccountState>('Sign in to GitHub', async (ctx) => {
            github.set({ status: 'signing-in', userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device' });
            return new Promise((_r, reject) => ctx.signal.addEventListener('abort', () => reject(new GitEditError('CANCELLED', 'Cancelled.'))));
          }),
      },
    };
    const openExternal = vi.spyOn(services.system, 'openExternal').mockResolvedValue();
    const copyText = vi.spyOn(services.system, 'copyText').mockResolvedValue();
    const user = userEvent.setup();
    renderWith(services, <GitHubSignInDialog onClose={vi.fn()} />);
    expect(await screen.findByLabelText('Code WDJB-MJHT')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Copy code and open GitHub' }));
    // F3: the code goes on the clipboard, so the user only pastes it on GitHub.
    expect(copyText).toHaveBeenCalledWith('WDJB-MJHT');
    expect(openExternal).toHaveBeenCalledWith('https://github.com/login/device');
    expect(screen.getByRole('button', { name: 'Open GitHub again' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Use a token' }));
    expect(await screen.findByLabelText('Personal access token')).toBeTruthy();
    // Chosen, not forced: the browser sign-in is one press away.
    expect(screen.getByRole('button', { name: 'Use the browser' })).toBeTruthy();
  });

  it('closes once the browser sign-in finished, and then shows where to choose repositories (F3)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onClose = vi.fn();
      const mock = createMockServices();
      renderWith(mock, <GitHubSignInDialog onClose={onClose} />);
      expect(await screen.findByLabelText('Code WDJB-MJHT')).toBeTruthy();
      await vi.advanceTimersByTimeAsync(5000);
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(mock.accounts.github.get()).toMatchObject({ status: 'signed-in', method: 'browser' });
    } finally {
      vi.useRealTimers();
    }
    cleanup();
    const mock = createMockServices();
    (mock.accounts.github as ValueStore<GitHubAccountState>).set({
      status: 'signed-in',
      login: 'maria-keller',
      method: 'browser',
      accessUrl: 'https://github.com/apps/gitedit-md/installations/new',
    });
    const openExternal = vi.spyOn(mock.system, 'openExternal').mockResolvedValue();
    const user = userEvent.setup();
    renderWith(mock, <GitHubSignInDialog onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Choose repositories' }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/apps/gitedit-md/installations/new');
  });

  it('says why the browser sign-in failed and starts again with a new code (F3)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    mock.mock.failNext('accounts.signIn', 'AUTH_FAILED', 'The sign-in was declined on GitHub.');
    const signIn = vi.spyOn(mock.accounts, 'signIn');
    renderWith(mock, <GitHubSignInDialog onClose={vi.fn()} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The sign-in was declined on GitHub.');
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Code WDJB-MJHT')).toBeTruthy();
    expect(signIn).toHaveBeenCalledTimes(2);
  });

  it('offers to start again when the sign-in was stopped elsewhere, not when the user switched to a token (F3)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    const github = new ValueStore<GitHubAccountState>({ status: 'signed-out' });
    let stopFirst: (() => void) | null = null;
    let starts = 0;
    const services: AppServices = {
      ...mock,
      accounts: {
        ...mock.accounts,
        github,
        signIn: () =>
          runTask<GitHubAccountState>('Sign in to GitHub', async (ctx) => {
            starts++;
            github.set({ status: 'signing-in', userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device' });
            return new Promise((_r, reject) => {
              const stop = () => reject(new GitEditError('CANCELLED', 'Cancelled.'));
              if (starts === 1) stopFirst = stop;
              ctx.signal.addEventListener('abort', stop);
            });
          }),
      },
    };
    renderWith(services, <GitHubSignInDialog onClose={vi.fn()} />);
    expect(await screen.findByLabelText('Code WDJB-MJHT')).toBeTruthy();
    // Another window started its own sign-in: this one ended without the user doing anything here.
    act(() => stopFirst!());
    expect(await screen.findByText(/This sign-in was stopped/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Code WDJB-MJHT')).toBeTruthy();
    expect(starts).toBe(2);
    await user.click(screen.getByRole('button', { name: 'Use a token' }));
    expect(await screen.findByLabelText('Personal access token')).toBeTruthy();
    expect(screen.queryByText(/This sign-in was stopped/)).toBeNull();
  });

  it('asks for a token when the shell has no browser sign-in (F3)', async () => {
    const mock = createMockServices();
    mock.mock.failNext('accounts.signIn', 'UNSUPPORTED', 'Not here.');
    renderWith(mock, <GitHubSignInDialog onClose={vi.fn()} />);
    expect(await screen.findByLabelText('Personal access token')).toBeTruthy();
    expect(screen.getByText(/Browser sign-in is not available here/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use the browser' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reports a rejected token and clears the field', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    mock.mock.failNext('accounts.signInWithToken', 'AUTH_FAILED', 'GitHub rejected this token.');
    renderWith(mock, <GitHubSignInDialog onClose={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'Use a token' }));
    const token = (await screen.findByLabelText('Personal access token')) as HTMLInputElement;
    expect(token.type).toBe('password');
    await waitFor(() => expect(document.activeElement).toBe(token));
    await user.type(token, 'bad');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Sign-in failed');
    expect(token.value).toBe('');
  });

  it('shows the account and signs out', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const mock = createMockServices();
    await mock.accounts.signInWithToken('github_pat_test');
    renderWith(mock, <GitHubSignInDialog onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: 'GitHub account' });
    expect(dialog.textContent).toContain('Signed in as maria-keller.');
    await user.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mock.accounts.github.get().status).toBe('signed-out');
  });
});

describe('AboutDialog (credits)', () => {
  it('lists versions, the git in use and the credits, and copies the details', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    const copy = vi.spyOn(mock.system, 'copyText');
    renderWith(mock, <AboutDialog onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'About GitEdit.md' });
    // The mock's git found automatically (Settings board: git 2.47.1).
    await within(dialog).findByText('git 2.47.1 (system)');
    const facts = Array.from(dialog.querySelectorAll('.ge-about__fact')).map((f) => [f.querySelector('dt')!.textContent, f.querySelector('dd')!.textContent]);
    expect(facts.map((f) => f[0])).toEqual(['Version', 'Electron', 'Chromium', 'Node', 'Git', 'Git path', 'System']);
    expect(facts[0]![1]).toBe('0.1.0-mock');
    await within(dialog).findByText(/The GitHub Copilot icon is the copilot icon of Primer Octicons/);
    // The mark is GitEdit.md's own since logo proposal 18 (D-44): no Git logo credit any more.
    expect(dialog.textContent).not.toContain('Jason Long');
    expect(within(dialog).getByRole('img', { name: 'GitEdit.md' }).textContent).toBe('GitEdit.md');
    // The bundled English (US) dictionary is credited like in the desktop app (services/attributions.ts).
    expect(within(dialog).getByText(/English \(US\) dictionary \(dictionary-en /)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'MIT AND BSD' })).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Copy details' }));
    expect(copy.mock.calls[0]![0]).toContain('GitEdit.md 0.1.0-mock\nElectron: 44.5.1');
    expect(await within(dialog).findByText('Copied to the clipboard.')).toBeTruthy();
  });

  it('says where the license texts are and links the privacy policy', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    const open = vi.spyOn(mock.system, 'openExternal').mockResolvedValue();
    renderWith(mock, <AboutDialog onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'About GitEdit.md' });
    expect(within(dialog).getByText(/license texts of the open source software/).textContent).toContain('resources/licenses');
    // Not "nothing leaves this computer": AI providers get what the user sends them (privacy policy).
    expect(dialog.textContent).toContain('Pages leave this computer only when you push or use AI.');
    await user.click(within(dialog).getByRole('link', { name: 'Privacy policy' }));
    expect(open).toHaveBeenCalledWith('https://gitedit.md/privacy');
  });

  it('shows the license (AGPL-3.0 section 5(d), D-46) and links the source code and the license text', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    const open = vi.spyOn(mock.system, 'openExternal').mockResolvedValue();
    renderWith(mock, <AboutDialog onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'About GitEdit.md' });
    const license = within(dialog).getByRole('region', { name: 'License' });
    expect(license.textContent).toContain('Copyright © 2026 Till Wolff and GitEdit.md contributors.');
    expect(license.textContent).toContain('GNU Affero General Public License, version 3 only');
    expect(license.textContent).toContain('no warranty');
    expect(license.textContent).toContain('resources/licenses/LICENSE.txt');
    await user.click(within(license).getByRole('link', { name: 'Source code' }));
    expect(open).toHaveBeenLastCalledWith('https://github.com/tillwolff/gitedit.md');
    await user.click(within(license).getByRole('link', { name: 'AGPL-3.0-only' }));
    expect(open).toHaveBeenLastCalledWith('https://www.gnu.org/licenses/agpl-3.0.html');
  });

  it('on the web, names and links the source of exactly the running version (AGPL-3.0 section 13, F58)', async () => {
    const user = userEvent.setup();
    const commit = '0123456789abcdef0123456789abcdef01234567';
    const web = {
      demo: false,
      startOverDemo: vi.fn(),
      leaveDemo: vi.fn(),
      openDemo: vi.fn(),
      updateReady: new ValueStore(false),
      reloadToUpdate: vi.fn(),
      sourceCommit: commit,
    };
    const mock = createMockServices({ web });
    const open = vi.spyOn(mock.system, 'openExternal').mockResolvedValue();
    renderWith(mock, <AboutDialog onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'About GitEdit.md' });
    expect(within(dialog).getByText('0123456789ab')).toBeTruthy();
    const license = within(dialog).getByRole('region', { name: 'License' });
    expect(license.textContent).toContain('the code of exactly this version');
    // The desktop's files are not there in a browser.
    expect(dialog.textContent).not.toContain('resources/licenses');
    await user.click(within(license).getByRole('link', { name: 'Source code' }));
    expect(open).toHaveBeenLastCalledWith(`https://github.com/tillwolff/gitedit.md/tree/${commit}`);
    // The licence texts of what it includes, served by the web app itself (F58).
    const notices = within(dialog).getByRole('link', { name: 'third-party notices' });
    expect(notices.getAttribute('href')).toBe('/licenses/THIRD-PARTY-NOTICES.txt');
    expect(notices.getAttribute('target')).toBe('_blank');
    expect(notices.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('on the web, names the in-browser git and never asks to install git', async () => {
    const web = { demo: false, startOverDemo: vi.fn(), leaveDemo: vi.fn(), openDemo: vi.fn(), updateReady: new ValueStore(false), reloadToUpdate: vi.fn() };
    const mock = createMockServices({ web });
    const app = {
      ...mock.app,
      about: async () => ({
        versions: [
          { name: 'Browser', version: 'Mozilla/5.0' },
          { name: 'Git', version: 'isomorphic-git 1.45.10' },
        ],
        git: null,
      }),
    };
    renderWith({ ...mock, app }, <AboutDialog onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'About GitEdit.md' });
    expect(await within(dialog).findByText('isomorphic-git 1.45.10')).toBeTruthy();
    expect(within(dialog).getAllByText('Git')).toHaveLength(1);
    expect(dialog.textContent).not.toContain('Not found');
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('links the repository when the build knows no commit, or a malformed one', () => {
    expect(sourceUrl(undefined)).toBe('https://github.com/tillwolff/gitedit.md');
    expect(sourceUrl('main')).toBe('https://github.com/tillwolff/gitedit.md');
    expect(sourceUrl('0123456789abcdef0123456789abcdef01234567')).toBe('https://github.com/tillwolff/gitedit.md/tree/0123456789abcdef0123456789abcdef01234567');
  });

  it('falls back without about(): the git version comes from the open repository', async () => {
    const mock = createMockServices();
    const { about: _about, ...app } = mock.app;
    renderWith({ ...mock, app }, <AboutDialog onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'About GitEdit.md' });
    expect(await within(dialog).findByText('Detected when a repository opens')).toBeTruthy();
  });

  it('warns when no git was found', async () => {
    const mock = createMockServices();
    renderWith({ ...mock, app: { ...mock.app, about: async () => ({ versions: [], git: null }) } }, <AboutDialog onClose={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Install git or set its path in Settings.');
    expect(screen.getByText('Not found')).toBeTruthy();
  });

  it('warns when the git in use is too old', async () => {
    renderWith(createMockServices({ gitProgram: 'too-old' }), <AboutDialog onClose={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('GitEdit.md needs git 2.39 or newer.');
    expect(screen.getByText('git 2.30.2 (system)')).toBeTruthy();
  });
});
