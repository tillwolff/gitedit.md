import { describe, expect, it } from 'vitest';
import {
  effortFor,
  EFFORTS,
  githubTokenProblem,
  isEffort,
  isKeyProvider,
  isProviderKind,
  knownEfforts,
  modelOn,
  modelRefKey,
  modelRefOfKey,
  newerModelOf,
  outdatedModels,
  PROVIDER_KINDS,
  providerLabel,
  sameModelKey,
  type ModelInfo,
} from '../src';

/** Several providers at once (D-42): which models are the same, and the providers in the app's words. */
describe('providers', () => {
  it('finds the same model offered by several providers', () => {
    // Anthropic's id with a date stamp, GitHub Copilot's with dots.
    expect(sameModelKey('claude-sonnet-4-5-20250929')).toBe(sameModelKey('claude-sonnet-4.5'));
    expect(sameModelKey('claude-sonnet-5-5')).toBe(sameModelKey('claude-sonnet-5.5'));
    // Codex and Copilot name OpenAI's models alike; a vendor prefix and `-latest` do not matter.
    expect(sameModelKey('gpt-6')).toBe(sameModelKey('openai/gpt-6'));
    expect(sameModelKey('gpt-6-mini-latest')).toBe(sameModelKey('GPT-6 mini'));
    // OpenAI's own API dates its snapshots with dashes.
    expect(sameModelKey('gpt-5-2025-08-07')).toBe(sameModelKey('gpt-5'));
    // Different models stay apart.
    expect(sameModelKey('gpt-6')).not.toBe(sameModelKey('gpt-6-codex'));
    expect(sameModelKey('claude-opus-5-5')).not.toBe(sameModelKey('claude-sonnet-5-5'));
  });

  it('names every provider and tells key providers from account providers', () => {
    expect(PROVIDER_KINDS).toEqual(['anthropic', 'claude', 'copilot', 'codex', 'openai']);
    expect(PROVIDER_KINDS.map(providerLabel)).toEqual(['Anthropic', 'Claude plan', 'GitHub Copilot', 'Codex', 'OpenAI-compatible']);
    expect(PROVIDER_KINDS.filter(isKeyProvider)).toEqual(['anthropic', 'openai']);
    expect(isProviderKind('copilot')).toBe(true);
    expect(isProviderKind('gemini')).toBe(false);
  });

  it('takes GitHub tokens Copilot accepts, and says why it does not take others (D-42)', () => {
    const fineGrained = 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012345678';
    expect(githubTokenProblem(fineGrained)).toBeNull();
    expect(githubTokenProblem(`  ${fineGrained}\n`)).toBeNull();
    expect(githubTokenProblem('gho_16C7e42F292c6912E7710c838347Ae178B4a')).toBeNull();
    expect(githubTokenProblem('ghu_16C7e42F292c6912E7710c838347Ae178B4a')).toBeNull();
    expect(githubTokenProblem('')).toBe('Enter the token.');
    expect(githubTokenProblem('github_pat_abc def')).toBe('Enter the token as one word, without spaces.');
    expect(githubTokenProblem('ghp_16C7e42F292c6912E7710c838347Ae178B4a')).toMatch(/^Classic tokens don’t work with GitHub Copilot/);
    expect(githubTokenProblem('sk-ant-api03-key')).toMatch(/^This isn’t a GitHub token/);
    expect(githubTokenProblem('github_pat_short')).toMatch(/^This isn’t a GitHub token/);
  });
});

/** Each model's own efforts (FR-AI-30): every level a provider lists, and the level a request gets when one is missing. */
describe('efforts', () => {
  it('knows the levels of every provider, from the least thinking to the most', () => {
    expect(EFFORTS).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    // A provider's list in its own order, with a level GitEdit has no words for.
    expect(knownEfforts(['ultra', 'low', 'turbo', 'xhigh', 'none'])).toEqual(['none', 'low', 'xhigh', 'ultra']);
    expect(isEffort('xhigh')).toBe(true);
    expect(isEffort('turbo')).toBe(false);
  });

  it('uses the wanted level, else the next one up, else the highest below', () => {
    expect(effortFor(['low', 'medium', 'high', 'xhigh', 'max'], 'medium')).toBe('medium');
    // Kimi K3 at GitHub Copilot offers low, high and max: Medium becomes High.
    expect(effortFor(['low', 'high', 'max'], 'medium')).toBe('high');
    // A model that only thinks hard, and one that never reaches the wanted level.
    expect(effortFor(['high', 'xhigh'], 'low')).toBe('high');
    expect(effortFor(['none', 'low'], 'max')).toBe('low');
    expect(effortFor([], 'medium')).toBeNull();
  });
});

/** Models on and off for the chat (D-42): outdated models start off. */
describe('outdated models', () => {
  const info = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
    id,
    name: id,
    efforts: [],
    images: null,
    contextWindow: null,
    maxOutput: null,
    ...extra,
  });
  const outdated = (...ids: string[]) => [...outdatedModels(ids.map((id) => info(id)))].sort();

  it('finds older versions of a family in one provider’s list', () => {
    // Anthropic: dashes for dots, date stamps, and the Claude 3 names with the version first.
    expect(
      outdated(
        'claude-opus-5-5',
        'claude-opus-4-8',
        'claude-opus-4-1-20250805',
        'claude-sonnet-5-5',
        'claude-3-7-sonnet-20250219',
        'claude-haiku-5-5',
        'claude-haiku-4-5-20251001',
      ),
    ).toEqual(['claude-3-7-sonnet-20250219', 'claude-haiku-4-5-20251001', 'claude-opus-4-1-20250805', 'claude-opus-4-8']);
    // GitHub Copilot: dotted versions, the variant after the version; a family with one model is current.
    expect(
      outdated('claude-sonnet-5.5', 'claude-sonnet-5', 'gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.3-codex', 'grok-4.7', 'grok-4.6', 'kimi-k3'),
    ).toEqual(['claude-sonnet-5', 'gpt-5.6-luna', 'grok-4.6']);
    // Codex: 6.1 is newer than 6; versions compare as numbers (4.10 after 4.9).
    expect(outdated('gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra')).toEqual(['gpt-6-sol']);
    expect(outdated('claude-opus-4-10', 'claude-opus-4-9')).toEqual(['claude-opus-4-9']);
    // Ids without a version are never outdated by one.
    expect(outdated('gpt-4o', 'o4-mini', 'llama3.1:8b', 'qwen2.5vl:7b')).toEqual([]);
  });

  it('takes date stamps for no version (OpenAI’s own model list)', () => {
    // Regression: `gpt-5-2025-08-07` read as version 5.2025.8.7, so the newer GPT-5.1 and the gpt-5 alias were off.
    expect(
      outdated('gpt-5', 'gpt-5-2025-08-07', 'gpt-5.1', 'gpt-5.1-2025-11-13', 'gpt-4.1', 'gpt-4-0613', 'gpt-4-0125-preview', 'gpt-4o', 'gpt-4o-2024-08-06'),
    ).toEqual(['gpt-4-0613', 'gpt-4.1', 'gpt-5', 'gpt-5-2025-08-07']);
    expect(outdated('gpt-5', 'gpt-5-2025-08-07')).toEqual([]);
    expect(outdated('gpt-4o-2024-05-13-preview', 'gpt-4o-2024-08-06')).toEqual([]);
  });

  it('names the newest version of a model’s family', () => {
    const list = ['claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-7', 'gpt-4o'].map((id) => info(id));
    expect(newerModelOf(list, 'claude-sonnet-5-5')).toBe('claude-sonnet-5-7');
    expect(newerModelOf(list, 'claude-sonnet-5-5', (m) => m.id !== 'claude-sonnet-5-7')).toBe('claude-sonnet-5-6');
    expect(newerModelOf(list, 'claude-sonnet-5-7')).toBeNull();
    expect(newerModelOf(list, 'gpt-4o')).toBeNull();
  });

  it('takes the provider’s word that a model is replaced', () => {
    expect([...outdatedModels([info('gpt-5.5', { outdated: true }), info('gpt-6-sol')])]).toEqual(['gpt-5.5']);
  });

  it('offers a model the user turned on or off as chosen, else every model that is not outdated', () => {
    const ref = { provider: 'copilot' as const, id: 'gpt-5.6-luna' };
    expect(modelRefKey(ref)).toBe('copilot:gpt-5.6-luna');
    expect(modelRefOfKey('copilot:openai/gpt-6:latest')).toEqual({ provider: 'copilot', id: 'openai/gpt-6:latest' });
    expect(modelRefOfKey('gemini:x')).toBeNull();
    expect(modelOn({}, ref, true)).toBe(false);
    expect(modelOn({}, ref, false)).toBe(true);
    expect(modelOn({ 'copilot:gpt-5.6-luna': true }, ref, true)).toBe(true);
    expect(modelOn({ 'copilot:gpt-5.6-luna': false }, ref, false)).toBe(false);
    expect(modelOn({ 'codex:gpt-5.6-luna': true }, ref, true)).toBe(false);
  });
});
