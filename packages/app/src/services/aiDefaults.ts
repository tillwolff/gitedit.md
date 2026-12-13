import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_MODEL,
  DEFAULT_OPENAI_ENDPOINT,
  isEffort,
  isProviderKind,
  modelRefOfKey,
  PROVIDER_KINDS,
  type ModelRef,
  type ProviderKind,
} from '@gitedit/ai';
import type { AiRepoSettings, AiUserSettings } from './types';

/**
 * AI defaults (FR-AI-09, FR-AI-29, FR-AI-30, FR-AI-33). "Use AI features" is on, but every repository starts with AI off
 * for the chat and for MCP clients, so nothing is sent until the user turns it on for a repository. Anthropic is the
 * provider a new setup offers first; the others are off until the user turns them on (D-42). Every model starts with
 * Medium effort, and every model that is not outdated is on.
 */
export const DEFAULT_AI_SETTINGS: AiUserSettings = Object.freeze({
  enabled: true,
  providers: Object.freeze({ anthropic: true, openai: false, copilot: false, codex: false, claude: false }),
  endpoint: DEFAULT_OPENAI_ENDPOINT,
  model: DEFAULT_MODEL,
  efforts: Object.freeze({}),
  models: Object.freeze({}),
  chatMode: 'edit',
  tokenBudget: 200_000,
  assistedBy: true,
});

export const DEFAULT_AI_REPO_SETTINGS: AiRepoSettings = Object.freeze({
  chat: 'off',
  mcp: 'off',
  chatWholeRepository: false,
  mcpWholeRepository: false,
  neverRead: Object.freeze([]) as readonly string[],
  approvals: Object.freeze([]) as AiRepoSettings['approvals'],
});

/** The token budgets Settings offers ("Most tokens per request"). */
export const AI_TOKEN_BUDGETS: readonly number[] = [50_000, 100_000, 200_000, 500_000, 1_000_000, 0];

/**
 * Stored AI settings as this version reads them (D-42). Settings of versions with one provider (`provider` and a
 * `model` id) become that provider turned on with the model as the default model; anything missing or malformed takes
 * its default.
 */
export function normalizeAiSettings(raw: unknown): AiUserSettings {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_AI_SETTINGS;
  const legacy = isProviderKind(v['provider']) ? v['provider'] : null;
  const providers = { ...d.providers };
  const stored = v['providers'];
  if (stored && typeof stored === 'object') {
    for (const k of PROVIDER_KINDS) {
      const on = (stored as Record<string, unknown>)[k];
      if (typeof on === 'boolean') providers[k] = on;
    }
  } else if (legacy) {
    for (const k of PROVIDER_KINDS) providers[k] = k === legacy;
  }
  return {
    enabled: typeof v['enabled'] === 'boolean' ? v['enabled'] : d.enabled,
    providers,
    endpoint: typeof v['endpoint'] === 'string' ? v['endpoint'] : d.endpoint,
    model: modelRefOf(v['model'], legacy ?? 'anthropic') ?? (legacy === 'openai' ? { provider: 'openai', id: '' } : d.model),
    // The one effort of earlier versions is dropped: each model starts with Medium (FR-AI-30).
    efforts: byModel(v['efforts'], isEffort),
    models: byModel(v['models'], (x): x is boolean => typeof x === 'boolean'),
    chatMode: v['chatMode'] === 'ask' ? 'ask' : 'edit',
    tokenBudget: typeof v['tokenBudget'] === 'number' && Number.isFinite(v['tokenBudget']) && v['tokenBudget'] >= 0 ? v['tokenBudget'] : d.tokenBudget,
    assistedBy: typeof v['assistedBy'] === 'boolean' ? v['assistedBy'] : d.assistedBy,
  };
}

/** A stored per-model setting (by `modelRefKey`): the entries with a model key and a valid value. */
function byModel<T>(v: unknown, valid: (x: unknown) => x is T): Record<string, T> {
  const out: Record<string, T> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v)) if (modelRefOfKey(k) && valid(x)) out[k] = x;
  return out;
}

/**
 * A stored model: a {@link ModelRef}, or a bare id of a version with one provider (`provider` then names it). `null`
 * when there is none.
 */
export function modelRefOf(v: unknown, provider: ProviderKind): ModelRef | null {
  if (typeof v === 'string') return v ? { provider, id: v } : null;
  if (v && typeof v === 'object') {
    const r = v as { provider?: unknown; id?: unknown };
    if (isProviderKind(r.provider) && typeof r.id === 'string') return { provider: r.provider, id: r.id };
  }
  return null;
}

/**
 * A stored chat's model (D-42): a {@link ModelRef}, else `null`, so the chat follows the default model. A bare id of a
 * version with one provider says nothing about the provider it was for (the default model may have moved to another
 * provider since), and sending it to the wrong one fails or bills the wrong plan.
 */
export function storedChatModel(v: unknown): ModelRef | null {
  return typeof v === 'string' ? null : modelRefOf(v, 'anthropic');
}

/** The model a provider starts with before its list is known (`null`: the first one it lists). */
export function defaultModelId(provider: ProviderKind): string | null {
  return provider === 'anthropic' ? DEFAULT_ANTHROPIC_MODEL : null;
}
