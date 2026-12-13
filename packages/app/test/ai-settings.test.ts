import { describe, expect, it } from 'vitest';
import { DEFAULT_AI_SETTINGS, modelRefOf, normalizeAiSettings, storedChatModel } from '../src/services/aiDefaults';

/** AI settings of this version and of the versions with one provider (D-42). */
describe('normalizeAiSettings', () => {
  it('reads settings with one Anthropic provider: Anthropic on, its model the default', () => {
    const v = normalizeAiSettings({
      enabled: true,
      provider: 'anthropic',
      endpoint: 'http://localhost:11434/v1',
      model: 'claude-opus-5-5',
      effort: 'high',
      tokenBudget: 0,
    });
    expect(v).toEqual({
      enabled: true,
      providers: { anthropic: true, openai: false, copilot: false, codex: false, claude: false },
      endpoint: 'http://localhost:11434/v1',
      model: { provider: 'anthropic', id: 'claude-opus-5-5' },
      // The one effort of a version before efforts per model: every model starts with Medium (FR-AI-30).
      efforts: {},
      models: {},
      chatMode: 'edit',
      tokenBudget: 0,
      // Settings from before FR-AI-45 note AI help in commits (D-59).
      assistedBy: true,
    });
  });

  it('reads settings with one OpenAI-compatible endpoint: only it on, its model (or its first model) the default', () => {
    const v = normalizeAiSettings({ enabled: false, provider: 'openai', endpoint: 'https://api.openai.com/v1', model: 'llama3.1:8b' });
    expect(v.providers).toEqual({ anthropic: false, openai: true, copilot: false, codex: false, claude: false });
    expect(v.model).toEqual({ provider: 'openai', id: 'llama3.1:8b' });
    expect(v.enabled).toBe(false);
    expect(normalizeAiSettings({ provider: 'openai', model: '' }).model).toEqual({ provider: 'openai', id: '' });
  });

  it('keeps settings of this version and fills in what is missing or malformed', () => {
    const now = {
      ...DEFAULT_AI_SETTINGS,
      providers: { anthropic: false, openai: false, copilot: true, codex: true, claude: true },
      model: { provider: 'codex', id: 'gpt-6-codex' },
      efforts: { 'codex:gpt-6-codex': 'ultra', 'copilot:gpt-6-luna': 'none' },
      models: { 'anthropic:claude-opus-4-8': true, 'copilot:gpt-5.6-luna': false },
      chatMode: 'ask',
      assistedBy: false,
    };
    expect(normalizeAiSettings(now)).toEqual(now);
    expect(normalizeAiSettings(undefined)).toEqual(DEFAULT_AI_SETTINGS);
    const odd = normalizeAiSettings({
      providers: { copilot: true, gemini: true },
      model: { provider: 'gemini', id: 'x' },
      efforts: { 'codex:gpt-6': 'turbo', 'gemini:x': 'high', 'copilot:gpt-6': 'xhigh', anthropic: 'low' },
      models: { 'codex:gpt-6': 'yes', 'copilot:gpt-6': false },
      tokenBudget: -1,
      chatMode: 'agent',
      assistedBy: 'no',
    });
    expect(odd.providers).toEqual({ ...DEFAULT_AI_SETTINGS.providers, copilot: true });
    expect(odd.model).toEqual(DEFAULT_AI_SETTINGS.model);
    expect(odd.efforts).toEqual({ 'copilot:gpt-6': 'xhigh' });
    expect(odd.models).toEqual({ 'copilot:gpt-6': false });
    expect(normalizeAiSettings({ efforts: ['high'], models: null })).toMatchObject({ efforts: {}, models: {} });
    expect(odd.tokenBudget).toBe(DEFAULT_AI_SETTINGS.tokenBudget);
    expect(odd.chatMode).toBe('edit');
    expect(odd.assistedBy).toBe(true);
  });

  it('reads a stored chat model: a model with its provider, or an id of a one-provider version', () => {
    expect(modelRefOf({ provider: 'copilot', id: 'gpt-6' }, 'anthropic')).toEqual({ provider: 'copilot', id: 'gpt-6' });
    expect(modelRefOf('claude-sonnet-5-5', 'anthropic')).toEqual({ provider: 'anthropic', id: 'claude-sonnet-5-5' });
    expect(modelRefOf(null, 'anthropic')).toBeNull();
    expect(modelRefOf('', 'openai')).toBeNull();
  });

  it('reads a chat’s stored model: a model with its provider; an id of a one-provider version follows the default model', () => {
    expect(storedChatModel({ provider: 'codex', id: 'gpt-6-codex' })).toEqual({ provider: 'codex', id: 'gpt-6-codex' });
    // Regression: the id took the provider of the default model when the chat was opened (Codex with a Claude model).
    expect(storedChatModel('claude-opus-5-5')).toBeNull();
    expect(storedChatModel(null)).toBeNull();
    expect(storedChatModel(undefined)).toBeNull();
    expect(storedChatModel({ provider: 'gemini', id: 'x' })).toBeNull();
  });
});
