import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../src/services/context';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import type { OpenResult, WebShellService } from '../src/services/types';
import { WEB_PRIVACY_TEXT, WebStart } from '../src/web/WebStart';
import { checkWebAddress, WebOpenRepoDialog } from '../src/web/WebOpenRepoDialog';
import { localOnlyText } from '../src/web/WebRemoveRepoDialog';
import { gitHostLabel, httpsForSsh, isWebRepoAddressTooLong, webRepoFolder, webRepoHost } from '../src/web/repoFolders';

/**
 * The web app's start (the web plan's phase 2, D-60): the start page (WebStart board), Open repository (WebOpenRepo)
 * and How this works (WebHowItWorks), on the mock services as the web app.
 */
let services: MockAppServices | null = null;
afterEach(() => {
  cleanup();
  history.replaceState(null, '', '#/');
  services?.dispose();
  services = null;
});

function webShell(o: { localFolders?: boolean } = {}): WebShellService {
  return {
    demo: false,
    startOverDemo: vi.fn(),
    leaveDemo: vi.fn(),
    openDemo: vi.fn(),
    updateReady: new ValueStore(false),
    reloadToUpdate: vi.fn(),
    ...(o.localFolders ? { localFolders: true } : {}),
  };
}

function mount(node: React.ReactNode, o: { first?: boolean; localFolders?: boolean } = {}): { services: MockAppServices; web: WebShellService } {
  const web = webShell(o);
  services = createMockServices({ latencyMs: 0, web, webFirstVisit: o.first ?? false });
  render(<ServicesProvider services={services}>{node}</ServicesProvider>);
  return { services, web };
}

describe('where the web app keeps a repository', () => {
  it('names one folder per address: host, owner and name', () => {
    for (const url of [
      'https://github.com/acme/platform',
      'https://github.com/acme/platform.git',
      'https://GitHub.com/acme/platform/',
      ' https://github.com/acme/platform.git ',
    ])
      expect(webRepoFolder(url)).toBe('/repos/github.com+acme+platform');
    expect(webRepoFolder('https://gitlab.com/acme/docs/handbook.git')).toBe('/repos/gitlab.com+acme+docs+handbook');
    expect(webRepoFolder('https://git.example.com:8443/a+b/c')).toBe('/repos/git.example.com%3A8443+a%2Bb+c');
    expect(webRepoFolder('https://github.com/a/b+c')).not.toBe(webRepoFolder('https://github.com/a+b/c'));
    expect(webRepoFolder('https://github.com/')).toBeNull();
    expect(webRepoFolder('not an address')).toBeNull();
    // A name the browser cannot hold is refused, never shortened: two repositories would share a folder (F58 review, S11).
    const longest = `https://github.com/acme/${'x'.repeat(255 - 'github.com+acme+'.length)}`;
    expect(webRepoFolder(longest)!.length).toBe('/repos/'.length + 255);
    expect(webRepoHost(webRepoFolder(longest)!)).toBe('github.com');
    expect(webRepoFolder(`${longest}x`)).toBeNull();
    expect(isWebRepoAddressTooLong(`${longest}x`)).toBe(true);
    expect(isWebRepoAddressTooLong(longest)).toBe(false);
    expect(checkWebAddress(`${longest}x`)).toEqual({ kind: 'too-long' });
  });

  it('shows the git host of its folders', () => {
    expect(webRepoHost('/repos/github.com+acme+platform')).toBe('github.com');
    expect(webRepoHost('/repos/git.example.com%3A8443+a+b')).toBe('git.example.com:8443');
    expect(webRepoHost('/repos/handbook')).toBeNull();
    expect(webRepoHost('/home/maria/src/platform')).toBeNull();
    expect(gitHostLabel('github.com')).toBe('GitHub');
    expect(gitHostLabel('git.example.com')).toBe('git.example.com');
  });

  it('offers the HTTPS address for an SSH address', () => {
    expect(httpsForSsh('git@github.com:acme/platform.git')).toBe('https://github.com/acme/platform.git');
    expect(httpsForSsh('ssh://git@gitlab.com:2222/acme/docs/handbook.git')).toBe('https://gitlab.com/acme/docs/handbook.git');
    expect(httpsForSsh('https://github.com/acme/platform')).toBeNull();
    expect(checkWebAddress('git@github.com:acme/platform.git')).toEqual({ kind: 'ssh', https: 'https://github.com/acme/platform.git' });
    expect(checkWebAddress('https://github.com/acme/platform.git')).toMatchObject({ kind: 'ok', name: 'acme/platform', hint: 'GitHub · acme/platform' });
    expect(checkWebAddress('http://github.com/acme/platform')).toEqual({ kind: 'invalid' });
    expect(checkWebAddress('  ')).toEqual({ kind: 'empty' });
  });
});

describe('the start page (WebStart board)', () => {
  it('makes its promise in exactly these words and offers the demo on a first visit', async () => {
    const { web } = mount(<WebStart />, { first: true });
    expect(WEB_PRIVACY_TEXT).toBe(
      "GitEdit doesn't store or have access to your files. Your git actions are encrypted, so we can't read any data that goes through our servers.",
    );
    expect(screen.getByText(WEB_PRIVACY_TEXT)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Docs that live in git.' })).toBeTruthy();
    // Signing in is there (WebSignIn, F56); local folders only where the browser opens them (Chromium).
    expect(screen.getByRole('button', { name: /Sign in to GitHub.*for private repos and push/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /local folder/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Open the demo' }));
    expect(web.openDemo).toHaveBeenCalledOnce();
    expect(screen.getByText('Repositories you open are kept in this browser, so they open fast and work offline.')).toBeTruthy();
  });

  it('lists the repositories in this browser with their git host, filterable', async () => {
    mount(<WebStart />);
    const list = screen.getByRole('list');
    expect(within(list).getByRole('button', { name: /^acme\/platform, github\.com, branch docs\/deploy-guide/ })).toBeTruthy();
    expect(within(list).getByRole('button', { name: /^acme\/handbook, gitlab\.com/ })).toBeTruthy();
    expect(screen.queryByText('Try it with the demo repository')).toBeNull();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Filter repositories' }), 'gitlab');
    expect(within(list).getAllByRole('button', { name: /, opened / })).toHaveLength(1);
    expect(screen.getByText('Pushed work is safe on your git host. Work you haven’t pushed lives only in this browser.')).toBeTruthy();
  });

  it('removes a repository from this browser, warning about work only here (F58 security review, S1)', async () => {
    const { services } = mount(<WebStart />);
    const list = screen.getByRole('list');
    await userEvent.click(within(list).getByRole('button', { name: 'Remove acme/platform from this browser' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove acme/platform from this browser?' });
    expect(await within(dialog).findByText('3 commits on 2 branches and changes to 1 file are not pushed yet. They will be lost.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Download a copy' })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(services.repositories.recent.get().map((r) => r.displayName)).not.toContain('acme/platform');
    expect(within(list).queryByRole('button', { name: /^acme\/platform,/ })).toBeNull();

    // Everything pushed: no warning and no copy to offer.
    await userEvent.click(within(list).getByRole('button', { name: 'Remove acme/design-system from this browser' }));
    const second = await screen.findByRole('dialog', { name: 'Remove acme/design-system from this browser?' });
    await within(second).findByRole('button', { name: 'Remove' });
    await act(async () => {});
    expect(within(second).queryByText(/not pushed yet/)).toBeNull();
    expect(within(second).queryByRole('button', { name: 'Download a copy' })).toBeNull();
    await userEvent.click(within(second).getByRole('button', { name: 'Cancel' }));
    expect(services.repositories.recent.get().map((r) => r.displayName)).toContain('acme/design-system');
  });

  it('says why a repository could not be removed, and keeps it', async () => {
    const web = webShell();
    services = createMockServices({ latencyMs: 0, web, webRemoveFails: true });
    history.replaceState(null, '', '#/welcome?dialog=remove-repository&repo=repo-acme-platform');
    render(
      <ServicesProvider services={services}>
        <WebStart />
      </ServicesProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Remove acme/platform from this browser?' });
    await within(dialog).findByText(/not pushed yet/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByText('acme/platform could not be removed: the browser’s storage did not answer. Try again.')).toBeTruthy();
    expect(services.repositories.recent.get().map((r) => r.displayName)).toContain('acme/platform');
  });

  it('words the work only in this browser', () => {
    expect(localOnlyText({ commits: 0, branches: 0, files: 0 })).toBeNull();
    expect(localOnlyText({ commits: 1, branches: 1, files: 0 })).toBe('1 commit is not pushed yet. It will be lost.');
    expect(localOnlyText({ commits: 4, branches: 1, files: 0 })).toBe('4 commits are not pushed yet. They will be lost.');
    expect(localOnlyText({ commits: 0, branches: 0, files: 1 })).toBe('Changes to 1 file are not pushed yet. They will be lost.');
    expect(localOnlyText({ commits: 3, branches: 2, files: 1 })).toBe('3 commits on 2 branches and changes to 1 file are not pushed yet. They will be lost.');
  });

  it('explains how it works, and links the desktop app', async () => {
    const { services } = mount(<WebStart />);
    const open = vi.spyOn(services.system, 'openExternal').mockResolvedValue();
    await userEvent.click(screen.getAllByRole('button', { name: 'Desktop app' })[0]!);
    expect(open).toHaveBeenCalledWith('https://gitedit.md/#download');
    await userEvent.click(screen.getAllByRole('button', { name: 'How this works' })[0]!);
    const dialog = screen.getByRole('dialog', { name: 'How GitEdit.md works in your browser' });
    for (const h of ['Your files stay with you and your git host', 'Your git actions are encrypted', 'What the relay sees for a moment', 'No GitEdit account'])
      expect(within(dialog).getByRole('heading', { name: h })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('link', { name: 'Source code' }));
    expect(open).toHaveBeenLastCalledWith('https://github.com/tillwolff/gitedit.md');
    expect(location.hash).toBe('#/welcome?dialog=how-it-works');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(location.hash).toBe('#/welcome');
  });

  it('offers Open local folder, marked experimental, where the browser opens folders of the computer (F59)', async () => {
    const { services } = mount(<WebStart />, { localFolders: true });
    const pick = vi.spyOn(services.repositories, 'pickFolder').mockResolvedValue(null);
    const button = screen.getByRole('button', { name: /Open local folder…/ });
    expect(button.textContent).toContain('Experimental');
    await userEvent.click(button);
    expect(pick).toHaveBeenCalledOnce();
  });

  it('opens Open repository from its address (the gallery links to it)', async () => {
    location.hash = '#/welcome?dialog=open-repository';
    mount(<WebStart />);
    expect(await screen.findByRole('dialog', { name: 'Open repository' })).toBeTruthy();
  });
});

describe('Open repository (WebOpenRepo board)', () => {
  it('offers the HTTPS address for an SSH one, then downloads and opens at the suggested docs root, kept in this browser', async () => {
    const onOpened = vi.fn<(r: OpenResult) => void>();
    const { services } = mount(<WebOpenRepoDialog onClose={() => {}} onOpened={onOpened} />);
    const clone = vi.spyOn(services.repositories, 'clone');
    const confirm = vi.spyOn(services.repositories, 'confirmDocsRoot');
    const field = screen.getByRole('textbox', { name: 'Repository address' });
    await userEvent.type(field, 'git@github.com:acme/platform.git');
    expect(screen.getByText('Browsers can’t use SSH addresses. Use the HTTPS address of the same repository.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Open' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: /Use this address/ }));
    expect((field as HTMLInputElement).value).toBe('https://github.com/acme/platform.git');
    expect(screen.getByText('GitHub · acme/platform')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    for (let i = 0; i < 200 && onOpened.mock.calls.length === 0; i++) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(clone).toHaveBeenCalledWith({ url: 'https://github.com/acme/platform.git', destination: '/repos/github.com+acme+platform' });
    expect(confirm).toHaveBeenCalledWith('/repos/github.com+acme+platform', { root: 'docs', scope: 'local' });
    expect(onOpened.mock.calls[0]![0].kind).toBe('opened');
  });

  it('opens a repository already in this browser instead of downloading it again', async () => {
    const onOpened = vi.fn<(r: OpenResult) => void>();
    const { services } = mount(<WebOpenRepoDialog onClose={() => {}} onOpened={onOpened} initialUrl="https://github.com/acme/platform" />);
    const known = services.repositories.recent.get()[0]!;
    vi.spyOn(services.repositories, 'suggestCloneDestination').mockResolvedValue(known.absPath);
    const clone = vi.spyOn(services.repositories, 'clone');
    const openRecent = vi.spyOn(services.repositories, 'openRecent');
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    for (let i = 0; i < 200 && onOpened.mock.calls.length === 0; i++) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(openRecent).toHaveBeenCalledWith(known.id);
    expect(clone).not.toHaveBeenCalled();
  });
});
