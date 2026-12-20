import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ModelInfo, ProviderKind } from '@gitedit/ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { SettingsScreen } from '../src/screens/settings/SettingsScreen';
import { groupActivity } from '../src/screens/settings/AiSection';
import type { AiActivityEntry } from '../src/services/types';
import { ServicesProvider } from '../src/services/context';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import type { MockClaudeState } from '../src/services/mock/ai';

/**
 * Settings > AI, Chat in GitEdit (SettingsAI board; FR-AI-29, D-42): the providers' rows (an account's check, sign-in
 * steps, models errors with List models again) and why Default model has nothing to offer yet.
 */
let services: MockAppServices | null = null;

afterEach(() => {
  cleanup();
  services?.dispose();
  services = null;
});

function mount(
  ai: { readonly key?: boolean; readonly signedIn?: readonly ('copilot' | 'codex' | 'claude')[]; readonly claude?: MockClaudeState } = {},
): MockAppServices {
  services = createMockServices({
    startWithRepository: true,
    latencyMs: 0,
    ai: { key: ai.key ?? true, chat: 'read', ...(ai.signedIn ? { signedIn: ai.signedIn } : {}), ...(ai.claude ? { claude: ai.claude } : {}) },
  });
  render(
    <ServicesProvider services={services}>
      <SettingsScreen section="ai" dialog={null} tab="chat" />
    </ServicesProvider>,
  );
  return services;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(done()).toBe(true);
}

const settingsAi = (s: MockAppServices) => s.settings.value.get().ai;
const turn = (s: MockAppServices, kind: ProviderKind, on: boolean) =>
  act(() => s.settings.update({ ai: { ...settingsAi(s), providers: { ...settingsAi(s).providers, [kind]: on } } }));
const view = (s: MockAppServices, kind: ProviderKind) => s.ai.providers.get().find((p) => p.kind === kind)!;
const row = (kind: ProviderKind) => screen.getByTestId(`ai-provider-${kind}`);
const noModels = () => screen.queryByTestId('ai-default-model-none')?.textContent ?? null;
const ONE_MODEL: readonly ModelInfo[] = [{ id: 'llama3.1:8b', name: 'llama3.1:8b', efforts: [], images: false, contextWindow: 128_000, maxOutput: null }];

describe('Settings > AI: Default model without models (FR-AI-29)', () => {
  it('names the real reason: no provider on, not signed in or no key, checking, listing, the listing error', async () => {
    const s = mount({ key: false });
    // Regression: every one of these read "Turn on a provider first" while a provider was on just above.
    await until(() => noModels() === 'Add an API key first');
    const held = s.mock.ai.holdAccounts();
    await turn(s, 'copilot', true);
    expect(noModels()).toBe('Checking your sign-in…');
    held();
    await until(() => !view(s, 'copilot').checking);
    expect(noModels()).toBe('Sign in or add an API key first');
    await turn(s, 'anthropic', false);
    expect(noModels()).toBe('Sign in first');
    await turn(s, 'copilot', false);
    expect(noModels()).toBe('Turn on a provider first');

    // An OpenAI-compatible server: listing, then a server that is not running yet.
    let answer = s.mock.ai.holdModels('openai');
    await turn(s, 'openai', true);
    await until(() => noModels() === 'Listing models…');
    answer('NETWORK');
    await until(() => view(s, 'openai').modelsError !== null);
    expect(noModels()).toBe(`Couldn’t list the models of ${view(s, 'openai').name}: ${view(s, 'openai').modelsError}`);

    // It lists again from its row; one model reads "1 model".
    answer = s.mock.ai.holdModels('openai');
    await userEvent.click(within(row('openai')).getByRole('button', { name: 'List models again' }));
    answer(ONE_MODEL);
    await until(() => screen.queryByTestId('ai-default-model') !== null);
    expect(noModels()).toBeNull();
    expect(within(row('openai')).getByText('1 model')).toBeTruthy();
  });
});

describe('Settings > AI: models error (FR-AI-29, D-42)', () => {
  it('offers List models again next to the error; the button keeps focus while it lists', async () => {
    const s = mount();
    await turn(s, 'anthropic', false);
    let answer = s.mock.ai.holdModels('openai');
    await turn(s, 'openai', true);
    answer('NETWORK');
    await until(() => screen.queryByTestId('ai-models-openai') !== null);
    const line = screen.getByTestId('ai-models-openai');
    expect(within(line).getByRole('status').textContent).toBe(`Couldn’t list the models: ${view(s, 'openai').modelsError}`);
    // A server that can not be reached is not shown as Ready.
    expect(within(row('openai')).queryByText('Ready')).toBeNull();
    const again = within(line).getByRole('button', { name: 'List models again' });
    const listings = s.mock.ai.modelListings.length;

    // Still failing: the error shows again, focus stays on the button.
    answer = s.mock.ai.holdModels('openai');
    again.focus();
    await userEvent.keyboard('{Enter}');
    expect(s.mock.ai.modelListings.length).toBe(listings + 1);
    expect(within(screen.getByTestId('ai-models-openai')).getByRole('status').textContent).toBe('Listing the models…');
    expect(document.activeElement).toBe(again);
    await act(async () => answer('NETWORK'));
    await until(() => view(s, 'openai').modelsError !== null);
    expect(document.activeElement).toBe(again);

    // Listed: the line goes, and focus goes to Test connection, not the page.
    answer = s.mock.ai.holdModels('openai');
    await userEvent.keyboard('{Enter}');
    await act(async () => answer());
    await until(() => screen.queryByTestId('ai-models-openai') === null);
    expect(view(s, 'openai').models?.length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(within(row('openai')).getByRole('button', { name: 'Test connection' }));
  });
});

describe('Settings > AI: an account provider (D-42)', () => {
  it('says it checks the sign-in while the runtime is asked, with no sign-in offered meanwhile', async () => {
    const s = mount();
    const held = s.mock.ai.holdAccounts();
    await turn(s, 'codex', true);
    const checking = await screen.findByTestId('ai-checking-codex');
    expect(checking.getAttribute('role')).toBe('status');
    expect(checking.textContent).toContain('Checking your Codex sign-in…');
    expect(within(checking).getByRole('progressbar')).toBeTruthy();
    expect(within(row('codex')).queryByRole('button', { name: /Sign in/ })).toBeNull();
    held();
    await until(() => !view(s, 'codex').checking);
    expect(screen.queryByTestId('ai-checking-codex')).toBeNull();
    expect(within(row('codex')).getByRole('button', { name: 'Sign in with ChatGPT…' })).toBeTruthy();
  });

  it('keeps keyboard focus in the row through the sign-in steps (NFR-11, FR-AI-29)', async () => {
    const s = mount();
    await turn(s, 'copilot', true);
    await until(() => !view(s, 'copilot').checking);
    const r = () => within(row('copilot'));
    r().getByRole('button', { name: 'Sign in with GitHub…' }).focus();
    // Regression: each step unmounted the pressed button and focus fell to the page.
    await userEvent.keyboard('{Enter}');
    await until(() => view(s, 'copilot').account?.status === 'signing-in');
    expect(document.activeElement).toBe(r().getByRole('button', { name: 'Copy code' }));
    r().getByRole('button', { name: 'Cancel' }).focus();
    await userEvent.keyboard('{Enter}');
    await until(() => view(s, 'copilot').account?.status === 'signed-out');
    expect(document.activeElement).toBe(r().getByRole('button', { name: 'Sign in with GitHub…' }));

    await userEvent.keyboard('{Enter}');
    await until(() => view(s, 'copilot').account?.status === 'signing-in');
    expect(document.activeElement).toBe(r().getByRole('button', { name: 'Copy code' }));
    await act(async () => s.mock.ai.finishSignIn('copilot'));
    await until(() => view(s, 'copilot').account?.status === 'signed-in');
    expect(document.activeElement).toBe(r().getByRole('button', { name: 'Sign out' }));
    await userEvent.keyboard('{Enter}');
    await until(() => view(s, 'copilot').account?.status === 'signed-out');
    expect(document.activeElement).toBe(r().getByRole('button', { name: 'Sign in with GitHub…' }));
  });

  it('says GitHub Copilot uses AI Credits by tokens, not premium requests (its billing since June 2026)', async () => {
    mount();
    expect(row('copilot').textContent).toContain('Messages use your plan’s AI Credits, by the tokens they send and receive.');
    expect(screen.getByText(/GitHub Copilot’s AI Credits go by tokens too/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/premium request/i);
  });

  it('signs in to GitHub Copilot with a fine-grained token, shows its hint, and Remove signs out (D-42)', async () => {
    const user = userEvent.setup();
    const s = mount();
    await turn(s, 'copilot', true);
    await until(() => !view(s, 'copilot').checking);
    const r = () => within(row('copilot'));
    // The sign-in's note says what GitHub asks for, and that a token needs one permission.
    expect(row('copilot').textContent).toContain('repositories, gists, organizations and codespaces');
    expect(row('copilot').textContent).toContain('only the Copilot Requests permission');
    await user.click(r().getByRole('button', { name: 'Use a token instead…' }));
    const dialog = screen.getByRole('dialog', { name: 'GitHub token' });
    expect(within(dialog).getByRole('heading', { name: 'Use a GitHub token' })).toBeTruthy();
    expect(dialog.textContent).toContain('Copilot Requests');
    const opened = vi.spyOn(s.system, 'openExternal').mockResolvedValue();
    await user.click(within(dialog).getByRole('button', { name: 'Create a token on GitHub' }));
    expect(opened).toHaveBeenCalledWith('https://github.com/settings/personal-access-tokens/new');
    // A classic token is refused in the dialog; nothing is stored.
    const field = within(dialog).getByLabelText(/Fine-grained token/);
    await user.click(field);
    await user.paste('ghp_16C7e42F292c6912E7710c838347Ae178B4a');
    await user.click(within(dialog).getByRole('button', { name: 'Sign in' }));
    expect(dialog.textContent).toContain('Classic tokens don’t work with GitHub Copilot');
    expect(view(s, 'copilot').token?.status).toBe('none');
    await user.clear(field);
    await user.paste('github_pat_11ABCDEFG0123456789_tokenvalue9z9z');
    await user.click(within(dialog).getByRole('button', { name: 'Sign in' }));
    expect(screen.queryByRole('dialog', { name: 'GitHub token' })).toBeNull();
    await until(() => view(s, 'copilot').account?.status === 'signed-in');
    expect(screen.getByTestId('ai-token-hint-copilot').textContent).toBe('github…9z9z');
    expect(screen.getByTestId('ai-account-copilot').textContent).toContain('Signed in as maria-dev');
    // Signed in with the token: Remove on its line signs out, so the account line has no Sign out.
    expect(r().queryByRole('button', { name: 'Sign out' })).toBeNull();
    expect(r().queryByRole('button', { name: 'Use a token instead…' })).toBeNull();
    await user.click(screen.getByTestId('ai-remove-token-copilot'));
    await until(() => view(s, 'copilot').account?.status === 'signed-out');
    expect(screen.queryByTestId('ai-token-hint-copilot')).toBeNull();
    expect(r().getByRole('button', { name: 'Sign in with GitHub…' })).toBeTruthy();
  });

  it('offers to sign in with the token, not with GitHub, when GitHub stops accepting it (D-42)', async () => {
    const s = mount();
    await turn(s, 'copilot', true);
    await until(() => !view(s, 'copilot').checking);
    await act(() => s.ai.signInWithToken('copilot', 'github_pat_11ABCDEFG0123456789_tokenvalue9z9z'));
    expect(view(s, 'copilot').account?.status).toBe('signed-in');
    // Revoked or expired on GitHub (or the runtime has to be installed again): the account reads signed out, the token stays.
    s.mock.ai.rejectCopilotToken(true);
    await turn(s, 'copilot', false);
    await turn(s, 'copilot', true);
    await until(() => view(s, 'copilot').account?.status === 'signed-out');
    const r = within(row('copilot'));
    expect(screen.getByTestId('ai-token-hint-copilot').textContent).toBe('github…9z9z');
    expect(r.getByText(/^GitHub didn’t accept the token/)).toBeTruthy();
    // Regression: the button read "Sign in with GitHub…" but opened no browser.
    expect(r.queryByRole('button', { name: 'Sign in with GitHub…' })).toBeNull();
    s.mock.ai.rejectCopilotToken(false);
    await userEvent.click(r.getByRole('button', { name: 'Sign in with the token' }));
    await until(() => view(s, 'copilot').account?.status === 'signed-in');
  });

  it('leaves focus alone when it is elsewhere', async () => {
    const s = mount();
    await turn(s, 'copilot', true);
    await until(() => !view(s, 'copilot').checking);
    const use = screen.getByRole('switch', { name: 'Use GitHub Copilot' });
    use.focus();
    const done = s.ai.signIn('copilot').catch(() => {});
    await until(() => view(s, 'copilot').account?.status === 'signing-in');
    expect(document.activeElement).toBe(use);
    s.ai.cancelSignIn('copilot');
    await done;
  });
});

describe('Settings > AI: signing out (FR-AI-29, D-42)', () => {
  it('says in the provider’s row why a sign-out failed, and keeps the account', async () => {
    const s = mount({ signedIn: ['codex'] });
    await until(() => view(s, 'codex').account?.status === 'signed-in');
    s.mock.ai.failNextSignOut('codex', new GitEditError('UNSUPPORTED', 'Codex is being updated. Sign out again once the update is done.'));
    await userEvent.click(within(row('codex')).getByRole('button', { name: 'Sign out' }));
    await until(() => screen.queryByTestId('ai-account-message-codex') !== null);
    expect(screen.getByTestId('ai-account-message-codex').textContent).toBe('Codex is being updated. Sign out again once the update is done.');
    expect(within(row('codex')).getByTestId('ai-account-codex').textContent).toMatch(/^Signed in/);
    // Not as a notice of the whole screen with the error code's title.
    expect(screen.queryByText('Not available yet')).toBeNull();
    // The next sign-out goes through.
    await userEvent.click(within(row('codex')).getByRole('button', { name: 'Sign out' }));
    await until(() => view(s, 'codex').account?.status === 'signed-out');
    expect(screen.queryByTestId('ai-account-message-codex')).toBeNull();
  });
});

describe('Settings > AI: models of a provider (SettingsAIModels board, D-42)', () => {
  it('turns models on and off for the chat; outdated ones start off; Use the defaults forgets the choices', async () => {
    const s = mount({ signedIn: ['copilot'] });
    await turn(s, 'copilot', true);
    await until(() => (view(s, 'copilot').models?.length ?? 0) > 0);
    const line = () => screen.getByTestId('ai-chat-models-copilot');
    // Claude Sonnet 5 is outdated next to Sonnet 5.5: off until the user turns it on.
    expect(line().textContent).toContain('4 of 5 in the chat');
    await userEvent.click(screen.getByTestId('ai-choose-models-copilot'));
    const dialog = screen.getByRole('dialog', { name: 'Models of GitHub Copilot' });
    const box = (name: string) => within(dialog).getByRole('checkbox', { name });
    expect((box('Claude Sonnet 5, outdated') as HTMLInputElement).checked).toBe(false);
    expect((box('GPT-6') as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByRole('button', { name: 'Use the defaults' })).toHaveProperty('disabled', true);
    await userEvent.click(box('Claude Sonnet 5, outdated'));
    await userEvent.click(box('Gemini 3 Pro'));
    expect(settingsAi(s).models).toEqual({ 'copilot:claude-sonnet-5': true, 'copilot:gemini-3-pro': false });
    const offered = () =>
      s.ai.models
        .get()
        .filter((o) => o.ref.provider === 'copilot')
        .map((o) => o.ref.id);
    expect(offered()).toEqual(['claude-sonnet-5.5', 'gpt-6', 'gpt-6-mini', 'claude-sonnet-5']);
    expect(dialog.textContent).toContain('4 models on');
    // The defaults again: only this provider's choices go.
    await act(() => s.settings.update({ ai: { ...settingsAi(s), models: { ...settingsAi(s).models, 'anthropic:claude-opus-4-8': true } } }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use the defaults' }));
    expect(settingsAi(s).models).toEqual({ 'anthropic:claude-opus-4-8': true });
    expect(offered()).toEqual(['claude-sonnet-5.5', 'gpt-6', 'gpt-6-mini', 'gemini-3-pro']);
    await userEvent.click(within(dialog).getByTestId('ai-models-done'));
    expect(screen.queryByRole('dialog', { name: 'Models of GitHub Copilot' })).toBeNull();
  });

  it('has no Effort row: the effort is chosen next to the message box, per model (FR-AI-30)', () => {
    mount();
    expect(screen.queryByRole('radiogroup', { name: 'Effort' })).toBeNull();
    expect(screen.queryByText('Effort')).toBeNull();
  });

  it('says so when every model is off, instead of offering no default model without a reason', async () => {
    const s = mount();
    await until(() => (view(s, 'anthropic').models?.length ?? 0) > 0);
    const off = Object.fromEntries((view(s, 'anthropic').models ?? []).map((m) => [`anthropic:${m.id}`, false]));
    await act(() => s.settings.update({ ai: { ...settingsAi(s), models: off } }));
    expect(noModels()).toBe('Every model is off. Choose models for the chat first');
  });
});

describe('Settings > AI: activity log (FR-AI-14)', () => {
  it('groups entries by the local day their time is shown in', () => {
    const now = new Date(2026, 10, 6, 10, 0);
    const entry = (at: Date) => ({ at: at.toISOString() }) as unknown as AiActivityEntry;
    const groups = groupActivity([entry(new Date(2026, 10, 6, 0, 30)), entry(new Date(2026, 10, 5, 23, 50)), entry(new Date(2026, 10, 4, 0, 10))], now);
    expect(groups.map((g) => [g.label, g.rows.length])).toEqual([
      ['Today', 1],
      ['Yesterday', 1],
      ['Nov 4', 1],
    ]);
  });
});

describe('Settings > AI: Report an AI answer (Microsoft Store policy 11.16, D-53)', () => {
  it('opens an email to the GitEdit.md team that carries nothing by itself', async () => {
    const s = mount();
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue();
    await userEvent.click(screen.getByRole('button', { name: 'Write an email' }));
    expect(open).toHaveBeenCalledWith('mailto:contact@gitedit.md?subject=Report%20an%20AI%20answer');
    expect(screen.getByText(/If the agent wrote something harmful or inappropriate, tell us by email/)).toBeTruthy();
  });

  it('names the address when no email app opens', async () => {
    const s = mount();
    vi.spyOn(s.system, 'openExternal').mockRejectedValue(new GitEditError('INTERNAL', 'No handler.'));
    await userEvent.click(screen.getByRole('button', { name: 'Write an email' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Your email app could not be opened. Write to contact@gitedit.md.');
  });
});

describe('Settings > AI: the Claude plan through Claude Code (F45, D-58)', () => {
  it('offers no sign-in of its own: it says what Claude Code needs, and Check again finds the sign-in made there', async () => {
    const s = mount({ claude: 'signed-out' });
    await until(() => view(s, 'claude').account?.status === 'signed-out' && !view(s, 'claude').checking);
    const r = row('claude');
    expect(within(r).queryByRole('button', { name: /Sign in/ })).toBeNull();
    expect(r.textContent).toContain('Claude Code isn’t signed in. Open a terminal, run claude and sign in with your Claude account, then press Check again.');
    expect(r.textContent).toContain('never sees your sign-in');
    // Checking before signing in in Claude Code says so again.
    await userEvent.click(within(r).getByRole('button', { name: 'Check again' }));
    await until(() => !view(s, 'claude').checking && view(s, 'claude').account?.status === 'signed-out');
    expect(view(s, 'claude').ready).toBe(false);

    act(() => s.mock.ai.setClaude('signed-in'));
    await userEvent.click(within(r).getByRole('button', { name: 'Check again' }));
    await until(() => view(s, 'claude').account?.status === 'signed-in');
    await until(() => (view(s, 'claude').models?.length ?? 0) > 0);
    expect(within(row('claude')).getByTestId('ai-account-claude').textContent).toBe('Signed in as maria@example.com · Max');
    // No Sign out: GitEdit.md does not sign out of Claude Code; the row says how.
    expect(within(row('claude')).queryByRole('button', { name: 'Sign out' })).toBeNull();
    expect(row('claude').textContent).toContain('claude auth logout');
  });

  it('points to the install page when Claude Code is not on this computer', async () => {
    const s = mount({ claude: 'missing' });
    await until(() => view(s, 'claude').account?.status === 'unavailable');
    const r = row('claude');
    expect(within(r).getByTestId('ai-claude-missing').textContent).toContain('Claude Code isn’t installed on this computer.');
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue();
    await userEvent.click(within(r).getByRole('button', { name: 'How to install Claude Code' }));
    expect(open).toHaveBeenCalledWith('https://code.claude.com/docs/en/setup');
    act(() => s.mock.ai.setClaude('signed-in'));
    await userEvent.click(within(r).getByRole('button', { name: 'Check again' }));
    await until(() => view(s, 'claude').account?.status === 'signed-in');
  });

  it('lists the plan’s models next to the other providers once signed in', async () => {
    const s = mount({ signedIn: ['claude'] });
    await until(() => (view(s, 'claude').models?.length ?? 0) > 0);
    expect(view(s, 'claude').models!.map((m) => m.id)).toContain('claude-opus-5-5');
    expect(s.ai.models.get().some((o) => o.ref.provider === 'claude' && o.ref.id === 'claude-opus-5-5')).toBe(true);
  });
});

describe('Settings > AI: Note AI help in commits (FR-AI-45, D-59)', () => {
  it('is on by default and turns the Assisted-by trailer off on this computer', async () => {
    const s = mount();
    const toggle = await screen.findByRole<HTMLInputElement>('switch', { name: 'Note AI help in commits' });
    expect(toggle.checked).toBe(true);
    await userEvent.click(toggle);
    await until(() => !settingsAi(s).assistedBy);
  });
});
