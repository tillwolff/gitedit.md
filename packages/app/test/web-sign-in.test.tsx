import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, ValueStore, runTask } from '@gitedit/platform';
import { ServicesProvider } from '../src/services/context';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import type { GitHubAccountState, OpenResult, WebShellService } from '../src/services/types';
import { WebStart } from '../src/web/WebStart';
import { RELAY_DOCS_URL, WebSignInDialog } from '../src/web/WebSignInDialog';
import { gitHubAppAccessNotice, signInHostOf, WebOpenRepoDialog } from '../src/web/WebOpenRepoDialog';

/**
 * Sign in to your git host on the web (WebSignIn board, F56, D-60), on the mock services as the web app: GitHub by
 * code with "Stay signed in on this browser", tokens for the other hosts, Other server, and Open repository asking
 * for a sign-in when a repository is private.
 */
let services: MockAppServices | null = null;
afterEach(() => {
  cleanup();
  history.replaceState(null, '', '#/');
  services?.dispose();
  services = null;
});

function webShell(): WebShellService {
  return { demo: false, startOverDemo: vi.fn(), leaveDemo: vi.fn(), openDemo: vi.fn(), updateReady: new ValueStore(false), reloadToUpdate: vi.fn() };
}

function mount(node: React.ReactNode): MockAppServices {
  services = createMockServices({ latencyMs: 0, web: webShell() });
  render(<ServicesProvider services={services}>{node}</ServicesProvider>);
  return services;
}

describe('Sign in to your git host (WebSignIn board)', () => {
  it('opens from the start page and signs in to GitHub by code, staying signed in when asked', async () => {
    const s = mount(<WebStart />);
    await userEvent.click(screen.getByRole('button', { name: /Sign in to GitHub/ }));
    expect(location.hash).toBe('#/welcome?dialog=sign-in');
    const dialog = await screen.findByRole('dialog', { name: 'Sign in to your git host' });
    const hosts = within(dialog).getByRole('radiogroup', { name: 'Git host' });
    expect(
      within(hosts)
        .getAllByRole('radio')
        .map((r) => r.textContent),
    ).toEqual(['GitHub', 'GitLab.com', 'Bitbucket', 'Azure DevOps', 'Codeberg', 'Other server']);
    expect(within(hosts).getByRole('radio', { name: 'GitHub' }).getAttribute('aria-checked')).toBe('true');
    expect(await within(dialog).findByLabelText('Code WDJB-MJHT')).toBeTruthy();
    expect(within(dialog).getByText(/Never enter a code that someone sent you/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Copy code and open GitHub' })).toBeTruthy();
    const stay = within(dialog).getByRole('checkbox', { name: /Stay signed in on this browser/ });
    expect((stay as HTMLInputElement).checked).toBe(false);
    await userEvent.click(stay);
    await waitFor(() => expect(s.accounts.github.get()).toMatchObject({ status: 'signing-in', staySignedIn: true }));
    // The mock's "GitHub" confirms the code after a few seconds; the dialog closes and the button names the account.
    await waitFor(() => expect(s.accounts.github.get()).toMatchObject({ status: 'signed-in', staySignedIn: true }), { timeout: 6000 });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: /Signed in as maria-keller/ })).toBeTruthy();
  }, 10_000);

  it('signs in to GitLab.com with a token, says why one was refused, and keeps the host in the address', async () => {
    const s = mount(<WebSignInDialog onClose={() => {}} onHostChange={(h) => history.replaceState(null, '', `#/welcome?dialog=sign-in&host=${h}`)} />);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('radio', { name: 'GitLab.com' }));
    expect(location.hash).toBe('#/welcome?dialog=sign-in&host=gitlab');
    expect(within(dialog).getByText('Sign in to GitLab.com with a personal access token. Git uses it to pull and push.')).toBeTruthy();
    expect(within(dialog).getByText(/read_repository, write_repository and read_user/)).toBeTruthy();
    expect(within(dialog).getByText('The token is encrypted and kept only in this browser.')).toBeTruthy();
    const field = within(dialog).getByLabelText('Personal access token');
    expect(field.getAttribute('type')).toBe('password');
    await userEvent.type(field, 'bad-token');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign in' }));
    expect(await within(dialog).findByText(/did not accept this token/)).toBeTruthy();
    // The refused token is not kept in the field.
    expect((within(dialog).getByLabelText('Personal access token') as HTMLInputElement).value).toBe('');
    expect(s.accounts.hosts!.get().gitlab).toEqual({ status: 'signed-out' });
    await userEvent.type(within(dialog).getByLabelText('Personal access token'), 'glpat-good');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(s.accounts.hosts!.get().gitlab).toEqual({ status: 'signed-in', login: 'maria-keller' }));
  });

  it('shows a host signed in with Sign out, and GitHub by token when the user picks it', async () => {
    const s = mount(<WebSignInDialog onClose={() => {}} host="codeberg" />);
    await s.accounts.signInToHost!('codeberg', 'cb-token');
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/Signed in to Codeberg as/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(s.accounts.hosts!.get().codeberg).toEqual({ status: 'signed-out' }));
  });

  it('GitHub: "Use a token" leaves the code, and "Use a code" goes back', async () => {
    const s = mount(<WebSignInDialog onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByLabelText('Code WDJB-MJHT');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use a token' }));
    await waitFor(() => expect(s.accounts.github.get()).toEqual({ status: 'signed-out' }));
    expect(within(dialog).getByText(/fine-grained token/)).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText('Personal access token'), 'github_pat_x');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(s.accounts.github.get()).toMatchObject({ status: 'signed-in', method: 'token' }));
  });

  it('Other server: needs the company’s own relay, so Continue stays off', async () => {
    const s = mount(<WebSignInDialog onClose={() => {}} host="other" />);
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Server address')).toBeTruthy();
    expect(within(dialog).getByText(/Our relay connects only to public git hosts/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Continue' }).hasAttribute('disabled')).toBe(true);
    await userEvent.click(within(dialog).getByRole('link', { name: 'How to run it' }));
    expect(open).toHaveBeenCalledWith(RELAY_DOCS_URL);
  });
});

describe('Open repository asks for a sign-in for a private repository', () => {
  it('maps the address to its host', () => {
    expect(signInHostOf('https://github.com/acme/docs')).toBe('github');
    expect(signInHostOf('https://gitlab.com/acme/docs.git')).toBe('gitlab');
    expect(signInHostOf('https://dev.azure.com/acme/docs/_git/docs')).toBe('azure');
    expect(signInHostOf('https://git.example.com/acme/docs')).toBe('other');
  });

  it('offers Sign in for the repository’s host when the host asks for one', async () => {
    const s = mount(<div />);
    cleanup();
    const failing = (err: GitEditError) => runTask<OpenResult>('Clone', async () => Promise.reject(err));
    const clone = vi.spyOn(s.repositories, 'clone').mockImplementation(() => failing(new GitEditError('AUTH_REQUIRED', 'This repository needs a sign-in.')));
    const onSignIn = vi.fn();
    render(
      <ServicesProvider services={s}>
        <WebOpenRepoDialog onClose={() => {}} onOpened={() => {}} onSignIn={onSignIn} initialUrl="https://gitlab.com/acme/private" />
      </ServicesProvider>,
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Sign in' }));
    expect(onSignIn).toHaveBeenCalledWith('gitlab', 'https://gitlab.com/acme/private');
    // GitHub answers 404 to whoever may not see a private repository: Sign in is offered there too.
    clone.mockImplementation(() =>
      failing(new GitEditError('NOT_FOUND', 'There is no repository at this address, or it is private.', { details: { reason: 'maybe-private' } })),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(within(dialog).getAllByRole('button', { name: 'Sign in' }).length).toBeGreaterThan(0));
  });
});

describe('Open repository keeps the address through the sign-in it asks for', () => {
  const URL_PRIVATE = 'https://gitlab.com/acme/private';

  it('Cancel in Sign in goes back to Open repository with the address; signing in opens the repository right away', async () => {
    const s = mount(<WebStart />);
    const signedIn = () => s.accounts.hosts!.get().gitlab.status === 'signed-in';
    // GitLab asks for a sign-in until there is one; then the download starts and is held, to look at.
    const clone = vi
      .spyOn(s.repositories, 'clone')
      .mockImplementation(() =>
        signedIn()
          ? runTask<OpenResult>('Clone', () => new Promise(() => {}))
          : runTask<OpenResult>('Clone', async () => Promise.reject(new GitEditError('AUTH_REQUIRED', 'This repository needs a sign-in.'))),
      );
    await userEvent.click(screen.getByRole('button', { name: /Open repository/ }));
    let dialog = await screen.findByRole('dialog', { name: 'Open repository' });
    await userEvent.type(within(dialog).getByLabelText('Repository address'), URL_PRIVATE);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Sign in' }));
    expect(location.hash).toBe('#/welcome?dialog=sign-in&host=gitlab');

    // Cancel: back to Open repository, the address still there, nothing started.
    let signIn = await screen.findByRole('dialog', { name: 'Sign in to your git host' });
    await userEvent.click(within(signIn).getByRole('button', { name: 'Cancel' }));
    dialog = await screen.findByRole('dialog', { name: 'Open repository' });
    expect(location.hash).toBe('#/welcome?dialog=open-repository');
    expect((within(dialog).getByLabelText('Repository address') as HTMLInputElement).value).toBe(URL_PRIVATE);
    expect(clone).toHaveBeenCalledTimes(1);

    // Signed in: back to Open repository, which opens the address without another press.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Sign in' }));
    signIn = await screen.findByRole('dialog', { name: 'Sign in to your git host' });
    await userEvent.type(within(signIn).getByLabelText('Personal access token'), 'glpat-good');
    await userEvent.click(within(signIn).getByRole('button', { name: 'Sign in' }));
    dialog = await screen.findByRole('dialog', { name: 'Open repository' });
    expect((within(dialog).getByLabelText('Repository address') as HTMLInputElement).value).toBe(URL_PRIVATE);
    await waitFor(() => expect(clone).toHaveBeenCalledTimes(3));
    expect(clone.mock.calls[2]?.[0]).toMatchObject({ url: URL_PRIVATE });
    expect(await within(dialog).findByText('Downloading acme/private')).toBeTruthy();
  });

  it('Sign in from the start page closes as before, signed in or not', async () => {
    mount(<WebStart />);
    await userEvent.click(screen.getByRole('button', { name: /Sign in to GitHub/ }));
    const signIn = await screen.findByRole('dialog', { name: 'Sign in to your git host' });
    await userEvent.click(within(signIn).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(location.hash).toBe('#/welcome');
  });
});

describe('Open repository explains missing GitHub App access (an organization without the app)', () => {
  const ACCESS = 'https://github.com/apps/gitedit-md/installations/new';
  const signedIn = { status: 'signed-in', login: 'maria-keller', method: 'browser', accessUrl: ACCESS } as const;
  const handlers = { chooseRepositories: () => {}, retry: () => {} };

  it('applies only to GitHub, signed in through the app, when GitHub refuses or hides the repository', () => {
    const refused = new GitEditError('AUTH_FAILED', 'github.com did not accept your sign-in for this repository.');
    const hidden = new GitEditError('NOT_FOUND', 'There is no repository at this address, or your sign-in cannot reach it.');
    expect(gitHubAppAccessNotice(refused, 'https://github.com/acme/handbook', signedIn, handlers)?.title).toBe('GitEdit.md has no access to this repository');
    expect(gitHubAppAccessNotice(hidden, 'https://github.com/acme/handbook', signedIn, handlers)?.message).toMatch(/^If the address is right/);
    // A token reaches what the token reaches (no app page); signed out is Sign in; other hosts have no app.
    expect(
      gitHubAppAccessNotice(refused, 'https://github.com/acme/handbook', { status: 'signed-in', login: 'maria-keller', method: 'token' }, handlers),
    ).toBeNull();
    expect(gitHubAppAccessNotice(refused, 'https://github.com/acme/handbook', { status: 'signed-out' }, handlers)).toBeNull();
    expect(gitHubAppAccessNotice(refused, 'https://gitlab.com/acme/handbook', signedIn, handlers)).toBeNull();
    expect(
      gitHubAppAccessNotice(
        new GitEditError('NOT_FOUND', 'private', { details: { reason: 'maybe-private' } }),
        'https://github.com/acme/handbook',
        signedIn,
        handlers,
      ),
    ).toBeNull();
    expect(gitHubAppAccessNotice(new GitEditError('NETWORK', 'offline'), 'https://github.com/acme/handbook', signedIn, handlers)).toBeNull();
  });

  it('offers Choose repositories instead of Sign in, and says that an organization’s owner gives access', async () => {
    const s = mount(<div />);
    cleanup();
    // The mock keeps the account in a ValueStore: signed in through the app, as after Sign in by code.
    (s.accounts.github as ValueStore<GitHubAccountState>).set(signedIn);
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue();
    vi.spyOn(s.repositories, 'clone').mockImplementation(() =>
      runTask<OpenResult>('Clone', async () =>
        Promise.reject(new GitEditError('AUTH_FAILED', 'github.com did not accept your sign-in for this repository.', { details: { status: 403 } })),
      ),
    );
    const onSignIn = vi.fn();
    render(
      <ServicesProvider services={s}>
        <WebOpenRepoDialog onClose={() => {}} onOpened={() => {}} onSignIn={onSignIn} initialUrl="https://github.com/acme/handbook" />
      </ServicesProvider>,
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('GitEdit.md has no access to this repository');
    expect(alert.textContent).toContain('pick acme and this repository');
    expect(alert.textContent).toContain('only its owners can give access');
    expect(within(alert).queryByRole('button', { name: 'Sign in' })).toBeNull();
    await userEvent.click(within(alert).getByRole('button', { name: 'Choose repositories' }));
    expect(open).toHaveBeenCalledWith(ACCESS);
    expect(onSignIn).not.toHaveBeenCalled();
  });
});
