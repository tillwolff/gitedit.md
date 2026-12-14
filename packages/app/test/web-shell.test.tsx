import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { AgentHeaderButton, useAgentCommand } from '../src/ai/entry';
import { CommitForm } from '../src/screens/changes/CommitForm';
import { SettingsScreen } from '../src/screens/settings/SettingsScreen';
import { ServicesProvider } from '../src/services/context';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import type { ChangesView, GitStateView, WebShellService } from '../src/services/types';
import { commands, installKeyboardShortcuts } from '../src/shell/commands';
import { DemoBanner } from '../src/web/DemoBanner';
import { UnpushedBanner, unpushedShown } from '../src/web/UnpushedBanner';
import { AI_PAGE_URL, DESKTOP_DOWNLOAD_URL, useAgentInviteStore } from '../src/web/invites';
import { RELEASE_NOTES_URL, WebUpdatePrompt } from '../src/web/UpdatePrompt';

/**
 * The shared app as the web app runs it (apps/web; `AppInfoService.web`): no AI, the desktop app's invitations where
 * the desktop has a feature the web leaves out (WebDesktopInvite), Settings > AI (WebSettingsAI), the demo banner
 * (WebEditorDemo) and "Reload to update" (WebEditorUpdate).
 */
let services: MockAppServices | null = null;

beforeEach(() => useAgentInviteStore.setState({ open: false, anchor: null }));
afterEach(() => {
  cleanup();
  services?.dispose();
  services = null;
});

function webShell(o: { demo?: boolean; updateReady?: boolean } = {}): WebShellService & { readonly ready: ValueStore<boolean> } {
  const ready = new ValueStore(o.updateReady ?? false);
  return { demo: o.demo ?? false, startOverDemo: vi.fn(), leaveDemo: vi.fn(), openDemo: vi.fn(), updateReady: ready, reloadToUpdate: vi.fn(), ready };
}

function mount(node: React.ReactNode, web: WebShellService | null = webShell()): MockAppServices {
  services = createMockServices({ startWithRepository: true, latencyMs: 0, ...(web ? { web } : {}) });
  render(<ServicesProvider services={services}>{node}</ServicesProvider>);
  return services;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(done()).toBe(true);
}

describe('mock services as the web app', () => {
  it('report the web shell, without a git program or app updates', () => {
    const web = webShell();
    services = createMockServices({ latencyMs: 0, web });
    expect(services.app.info.shell).toBe('web');
    expect(services.app.web).toBe(web);
    expect(services.app.gitProgram).toBeUndefined();
    expect(services.app.updates).toBeUndefined();
    expect(services.app.info.capabilities.nativeFolderDialog).toBe(false);
  });

  it('without `web` stay the mock shell', () => {
    services = createMockServices({ latencyMs: 0 });
    expect(services.app.info.shell).toBe('mock');
    expect(services.app.web).toBeUndefined();
    expect(services.app.updates).toBeDefined();
  });
});

describe('the agent on the web (WebDesktopInvite ai)', () => {
  it('the page header button opens the invitation, whose buttons open the website', async () => {
    const s = mount(<AgentHeaderButton />);
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue(undefined);
    await userEvent.click(screen.getByTestId('agent-button'));
    const invite = await screen.findByTestId('desktop-invite-ai');
    expect(invite.textContent).toContain('The agent works in the desktop app');
    await userEvent.click(screen.getByRole('button', { name: 'Get the desktop app' }));
    expect(open).toHaveBeenCalledWith(DESKTOP_DOWNLOAD_URL);
    await userEvent.click(screen.getByRole('link', { name: 'What AI can do' }));
    expect(open).toHaveBeenCalledWith(AI_PAGE_URL);
  });

  it('Ctrl L opens and closes the invitation', async () => {
    const keys = installKeyboardShortcuts(window, 'linux', commands);
    function Shortcut() {
      useAgentCommand();
      return null;
    }
    try {
      mount(
        <>
          <Shortcut />
          <AgentHeaderButton />
        </>,
      );
      const ctrlL = () => act(() => void fireEvent.keyDown(document.body, { key: 'l', code: 'KeyL', ctrlKey: true }));
      await ctrlL();
      expect(useAgentInviteStore.getState().open).toBe(true);
      await screen.findByTestId('desktop-invite-ai');
      await ctrlL();
      expect(useAgentInviteStore.getState().open).toBe(false);
    } finally {
      keys.dispose();
    }
  });

  it('Ctrl L does nothing where the button cannot be seen: without it, or behind a modal overlay', async () => {
    const keys = installKeyboardShortcuts(window, 'linux', commands);
    function Shortcut() {
      useAgentCommand();
      return null;
    }
    const ctrlL = () => act(() => void fireEvent.keyDown(document.body, { key: 'l', code: 'KeyL', ctrlKey: true }));
    try {
      // Regression: in the diagram editor (the shell behind it inert) Ctrl L opened the invitation under the editor.
      mount(
        <>
          <Shortcut />
          <div inert>
            <AgentHeaderButton />
          </div>
        </>,
      );
      await ctrlL();
      expect(useAgentInviteStore.getState().open).toBe(false);
      cleanup();
      services?.dispose();
      mount(<Shortcut />);
      await ctrlL();
      expect(useAgentInviteStore.getState().open).toBe(false);
    } finally {
      keys.dispose();
    }
  });

  it('closes when the button goes away, so it does not come back on the next page', async () => {
    mount(<AgentHeaderButton />);
    await userEvent.click(screen.getByTestId('agent-button'));
    expect(useAgentInviteStore.getState().open).toBe(true);
    cleanup();
    expect(useAgentInviteStore.getState()).toMatchObject({ open: false, anchor: null });
  });
});

describe('Suggest on the web (WebDesktopInvite commit)', () => {
  const changes = { groups: { staged: [{ path: 'docs/a.md', status: 'M', isAsset: false }], unstaged: [], conflicted: [] } } as unknown as ChangesView;

  it('shows Suggest while there are changes, and it opens the invitation', async () => {
    mount(<CommitForm changes={changes} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest' }));
    expect((await screen.findByTestId('desktop-invite-commit')).textContent).toContain('Suggested commit messages are in the desktop app');
  });

  it('the desktop shell without AI shows no Suggest', async () => {
    mount(<CommitForm changes={changes} />, null);
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.queryByRole('button', { name: 'Suggest' })).toBeNull();
  });
});

describe('Name and email for commits on the web (no git config to edit)', () => {
  const changes = { groups: { staged: [{ path: 'docs/a.md', status: 'M', isAsset: false }], unstaged: [], conflicted: [] } } as unknown as ChangesView;
  const mountWithout = (web: WebShellService | null) => {
    services = createMockServices({ startWithRepository: true, latencyMs: 0, noGitIdentity: true, ...(web ? { web } : {}) });
    render(
      <ServicesProvider services={services}>
        <CommitForm changes={changes} />
      </ServicesProvider>,
    );
    return services;
  };

  it('asks for them in the commit form, saves them, and the fields go away', async () => {
    const s = mountWithout(webShell());
    const group = await screen.findByRole('group', { name: 'Your name and email' });
    expect(group.textContent).toContain('They stay in this browser');
    // The desktop's "set them in git" note is not shown: there is no terminal here.
    expect(screen.queryByText(/in git before you commit/)).toBeNull();
    const save = screen.getByRole('button', { name: 'Save name and email' });
    expect(save.hasAttribute('disabled') || save.closest('[data-disabled]') !== null).toBe(true);
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Maria Keller');
    // Enter in a field saves (once both are filled) and never commits.
    const commit = vi.spyOn(s.git, 'commit');
    await userEvent.type(screen.getByRole('textbox', { name: 'Email' }), 'maria@example.com{Enter}');
    await until(() => screen.queryByRole('group', { name: 'Your name and email' }) === null);
    expect(commit).not.toHaveBeenCalled();
    expect(s.git.state.get()?.identity).toEqual({ name: 'Maria Keller', email: 'maria@example.com' });
    expect((await s.git.commitContext()).authorName).toBe('Maria Keller');
  });

  it('the desktop keeps the note that says to set them in git', async () => {
    const s = mountWithout(null);
    expect(await screen.findByText('Set your name and email (user.name, user.email) in git before you commit.')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Your name and email' })).toBeNull();
    expect(s.git.saveIdentity).toBeUndefined();
  });
});

describe('Only in this browser (NFR-05: commits no remote has)', () => {
  it('says how many commits are only here, and Later hides it until HEAD moves, also on the next page', async () => {
    const s = mount(<UnpushedBanner />);
    const banner = await screen.findByText(/2 commits on .+ are not on the remote yet/);
    // A lasting notice, not an alert that interrupts on every page.
    expect(banner.closest('[role="status"]')?.textContent).toContain('Only in this browser.');
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    await until(() => screen.queryByText(/not on the remote yet/) === null);
    // Another page mounts its own banner: still hidden.
    cleanup();
    render(
      <ServicesProvider services={s}>
        <UnpushedBanner />
      </ServicesProvider>,
    );
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.queryByText(/not on the remote yet/)).toBeNull();
  });

  it('Later is per commit: after a push, new commits show it again (and so does another branch)', () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0, web: webShell() });
    const git = { unpushed: 2, hasRemote: true, operation: null, headSha: 'a'.repeat(40) } as unknown as GitStateView;
    expect(unpushedShown(s, git, 'r1', new Map())).toBe(2);
    const hidden = new Map([['r1', 'a'.repeat(40)]]);
    expect(unpushedShown(s, git, 'r1', hidden)).toBe(0);
    // Pushed (0), then one new commit: fewer than when Later was pressed, and still shown.
    expect(unpushedShown(s, { ...git, unpushed: 0 }, 'r1', hidden)).toBe(0);
    expect(unpushedShown(s, { ...git, unpushed: 1, headSha: 'b'.repeat(40) }, 'r1', hidden)).toBe(1);
    expect(unpushedShown(s, git, 'r2', hidden)).toBe(2);
  });

  it('downloads a copy of the repository as a zip', async () => {
    const created: Blob[] = [];
    const urls = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => (created.push(b as Blob), 'blob:copy'));
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clicks: { download: string; href: string }[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ download: this.download, href: this.href });
    });
    try {
      const s = createMockServices({ startWithRepository: true, latencyMs: 0, web: webShell() });
      services = s;
      render(
        <ServicesProvider services={s}>
          <UnpushedBanner />
        </ServicesProvider>,
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Download a copy' }));
      await until(() => clicks.length === 1);
      expect(clicks[0]).toEqual({ download: 'platform.zip', href: 'blob:copy' });
      expect(created[0]?.type).toBe('application/zip');
    } finally {
      urls.mockRestore();
      revoke.mockRestore();
      click.mockRestore();
    }
  });

  it('is not in the demo, which has nowhere to push', async () => {
    mount(<UnpushedBanner />, webShell({ demo: true }));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.queryByText(/not on the remote yet/)).toBeNull();
  });
});

describe('Settings on the web', () => {
  it('Checks: links to other websites are off, and "Why not here?" says why (WebDesktopInvite links)', async () => {
    mount(<SettingsScreen section="checks" dialog={null} />);
    const toggle = await screen.findByRole('switch', { name: /Check links to other websites/ });
    expect(toggle.hasAttribute('disabled') || toggle.closest('[data-disabled]') !== null).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Why not here?' }));
    expect((await screen.findByTestId('desktop-invite-links')).textContent).toContain('Links to other websites are checked in the desktop app');
  });

  it('AI: what the desktop app adds, instead of providers (WebSettingsAI)', async () => {
    const s = mount(<SettingsScreen section="ai" dialog={null} tab="chat" />);
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue(undefined);
    expect(await screen.findByText(/On the web, GitEdit.md sends nothing to AI services/)).toBeTruthy();
    expect(screen.getByText('Claude Code, Cursor and other MCP tools')).toBeTruthy();
    expect(screen.queryByTestId('ai-provider-anthropic')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Get the desktop app' }));
    expect(open).toHaveBeenCalledWith(DESKTOP_DOWNLOAD_URL);
  });

  it('Spelling: the built-in languages only, the others are in the desktop app (no download that would fail)', async () => {
    mount(<SettingsScreen section="spelling" dialog="add-language" />);
    expect(
      await screen.findByText('The web app has the built-in languages for now. The desktop app downloads the others.', { selector: '.ge-settings-row__note' }),
    ).toBeTruthy();
    const dialog = screen.getByRole('dialog', { name: 'Add a spelling language' });
    expect(within(dialog).queryAllByRole('button', { name: 'Download' })).toEqual([]);
    const german = within(dialog).getByText('German (Germany)', { selector: '.ge-settings-langs__name' }).closest('li')!;
    expect(german.textContent).toContain('In the desktop app');
    const english = within(dialog).getByText('English (US)', { selector: '.ge-settings-langs__name' }).closest('li')!;
    expect(english.textContent).toContain('Built in');
  });

  it('lists neither Git nor Updates', async () => {
    mount(<SettingsScreen section="appearance" dialog={null} />);
    await screen.findByRole('heading', { name: 'Appearance' });
    expect(screen.queryByRole('link', { name: 'Git' }) ?? screen.queryByRole('button', { name: 'Git' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Updates' }) ?? screen.queryByRole('button', { name: 'Updates' })).toBeNull();
  });
});

describe('the demo banner (WebEditorDemo)', () => {
  it('Start over and Open your own repository go to the shell', async () => {
    const web = webShell({ demo: true });
    mount(<DemoBanner web={web} />, web);
    expect(screen.getByRole('status').textContent).toContain('It lives only in this browser and has nowhere to push.');
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }));
    expect(web.startOverDemo).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Open your own repository' }));
    expect(web.leaveDemo).toHaveBeenCalledOnce();
  });
});

describe('Reload to update (WebEditorUpdate)', () => {
  it('shows once an update waits; Reload to update asks the shell, Later hides it', async () => {
    const web = webShell();
    const s = mount(<WebUpdatePrompt />, web);
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue(undefined);
    expect(screen.queryByTestId('web-update')).toBeNull();
    act(() => web.ready.set(true));
    expect(screen.getByTestId('web-update').textContent).toContain('A new version of GitEdit.md is ready');
    await userEvent.click(screen.getByRole('link', { name: 'What’s new' }));
    expect(open).toHaveBeenCalledWith(RELEASE_NOTES_URL);
    await userEvent.click(screen.getByRole('button', { name: 'Reload to update' }));
    expect(web.reloadToUpdate).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByTestId('web-update')).toBeNull();
  });

  it('in the demo says that reloading starts it over', () => {
    const web = webShell({ demo: true, updateReady: true });
    mount(<WebUpdatePrompt />, web);
    expect(screen.getByTestId('web-update').textContent).toContain('The demo starts over when it reloads');
  });

  it('the desktop shell has none', async () => {
    mount(<WebUpdatePrompt />, null);
    await until(() => true);
    expect(screen.queryByTestId('web-update')).toBeNull();
  });
});
