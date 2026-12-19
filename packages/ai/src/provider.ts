import type { Effort } from './messages';

/**
 * The provider configuration (FR-AI-29, D-42): user settings on this computer, never repository settings, so a cloned
 * repository can not redirect AI requests. Several providers can be set up at once; each model the chat uses carries
 * its provider. Credentials are not part of it: API keys live in the system keychain and only the host process reads
 * them; GitHub Copilot and Codex sign in to the user's own account through their vendor's runtime, which keeps its
 * login itself.
 *
 * - `anthropic`: Anthropic's API with the user's API key.
 * - `openai`: an OpenAI-compatible endpoint (OpenAI itself, Ollama, LM Studio, vLLM), API key optional.
 * - `copilot`: GitHub Copilot with the user's GitHub account and Copilot plan (GitHub Copilot SDK).
 * - `codex`: OpenAI Codex with the user's ChatGPT account and plan (Codex runtime).
 * - `claude`: Claude with the user's Claude plan, through the Claude Code the user installed and signed in to (F45, D-58).
 */
export type ProviderKind = 'anthropic' | 'openai' | 'copilot' | 'codex' | 'claude';

/** Every provider, in the order Settings lists them and the model picker groups their models. */
export const PROVIDER_KINDS: readonly ProviderKind[] = ['anthropic', 'claude', 'copilot', 'codex', 'openai'];

/** Providers that send requests with an API key the user stores in GitEdit. */
export type KeyProviderKind = 'anthropic' | 'openai';
/** Providers the user signs in to with their own account (and subscription) instead of an API key. */
export type AccountProviderKind = 'copilot' | 'codex' | 'claude';

export function isKeyProvider(kind: ProviderKind): kind is KeyProviderKind {
  return kind === 'anthropic' || kind === 'openai';
}

/**
 * Account providers the user can give a token instead of signing in (D-42): GitHub Copilot takes a fine-grained GitHub
 * token with only the Copilot Requests permission, where its sign-in asks GitHub for the Copilot CLI's broad scopes.
 */
export type TokenProviderKind = 'copilot';

/** Where the user creates the fine-grained token for GitHub Copilot (D-42). */
export const GITHUB_TOKEN_PAGE = 'https://github.com/settings/personal-access-tokens/new';

/**
 * Why a token can not be GitHub Copilot's, or `null` (D-42): a fine-grained token (`github_pat_…`), or an OAuth or
 * GitHub App user token (`gho_…`, `ghu_…`). Copilot ignores classic tokens (`ghp_…`).
 */
export function githubTokenProblem(token: string): string | null {
  const t = token.trim();
  if (!t) return 'Enter the token.';
  if (/\s/.test(t)) return 'Enter the token as one word, without spaces.';
  if (t.startsWith('ghp_')) return 'Classic tokens don’t work with GitHub Copilot. Create a fine-grained token with the Copilot Requests permission.';
  if (!/^(github_pat_|gho_|ghu_)[A-Za-z0-9_]{20,}$/.test(t)) return 'This isn’t a GitHub token. A fine-grained token starts with github_pat_.';
  return null;
}

/** Where Anthropic says how to install Claude Code (F45, D-58: the Claude plan provider uses the user's own install). */
export const CLAUDE_CODE_SETUP_PAGE = 'https://code.claude.com/docs/en/setup';
/** The Claude plan provider's account messages (D-58), shared by the desktop host and the mock services. */
export const CLAUDE_CODE_NOT_INSTALLED =
  'Claude Code isn’t installed on this computer. Install it, sign in there with your Claude account, then press Check again.';
export const CLAUDE_CODE_NOT_SIGNED_IN =
  'Claude Code isn’t signed in. Open a terminal, run claude and sign in with your Claude account, then press Check again.';

/** The provider's name in the app's words (`GitHub Copilot`). The OpenAI-compatible endpoint's host is shown where it matters. */
export function providerLabel(kind: ProviderKind): string {
  switch (kind) {
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI-compatible';
    case 'copilot':
      return 'GitHub Copilot';
    case 'codex':
      return 'Codex';
    case 'claude':
      return 'Claude plan';
  }
}

/** A model with the provider that offers it (the same model can come from several providers, D-42). */
export interface ModelRef {
  readonly provider: ProviderKind;
  readonly id: string;
}

export function isProviderKind(v: unknown): v is ProviderKind {
  return v === 'anthropic' || v === 'openai' || v === 'copilot' || v === 'codex' || v === 'claude';
}

/** A model with its provider as one key (`copilot:gpt-6`); model ids may hold `:` and `/`, provider kinds never. */
export function modelRefKey(ref: ModelRef): string {
  return `${ref.provider}:${ref.id}`;
}

export function modelRefOfKey(key: string): ModelRef | null {
  const i = key.indexOf(':');
  if (i <= 0) return null;
  const provider = key.slice(0, i);
  return isProviderKind(provider) ? { provider, id: key.slice(i + 1) } : null;
}

/** A date stamp with dashes inside an id (`gpt-4o-2024-08-06-preview`); {@link sameModelKey} drops one at the end. */
const DASHED_DATE = /-\d{4}-\d{2}-\d{2}(?=-|$)/g;

/**
 * The family and version of a model id (`claude-opus-4-8`: `claude-opus` 4.8; `gpt-5.6-luna`: `gpt-luna` 5.6;
 * `claude-3-7-sonnet-20250219`: `claude-sonnet` 3.7): the parts that are numbers make the version, the rest the
 * family (by {@link sameModelKey}, so without a date stamp). A number of four digits or more is a date stamp, never
 * a version (`gpt-4-0613`, OpenAI's `gpt-5-2025-08-07`: `gpt` 5). `null` when the id has no version (`kimi-k3`,
 * `gpt-4o`).
 */
function familyOf(id: string): { readonly family: string; readonly version: readonly number[] } | null {
  const parts = sameModelKey(id).replace(DASHED_DATE, '').split('-');
  const numbers = parts.filter((p) => /^\d+$/.test(p));
  const version = numbers.filter((p) => p.length < 4).map(Number);
  if (version.length === 0) return null;
  return { family: parts.filter((p) => !/^\d+$/.test(p)).join('-'), version };
}

function newerVersion(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/**
 * The models of one provider's list that are outdated (D-42): the provider says so ({@link ModelInfo.outdated}: Codex
 * names the model that replaces it), or the same list has a newer version of the model's family (Claude Opus 5.5 next
 * to Opus 4.8; GPT-6 Luna next to GPT-5.6 Luna). Outdated models are off in the chat until the user turns them on.
 */
export function outdatedModels(models: readonly ModelInfo[]): Set<string> {
  const families = models.map((m) => familyOf(m.id));
  const out = new Set<string>();
  models.forEach((m, i) => {
    const f = families[i];
    if (m.outdated || (f && families.some((g) => g !== null && g.family === f.family && newerVersion(g.version, f.version)))) out.add(m.id);
  });
  return out;
}

/**
 * The newest model of `models` in the family of `id` that is newer than it (`claude-sonnet-5-6` for
 * `claude-sonnet-5-5`), among those `usable` accepts; `null` when there is none (D-42). A chosen model that became
 * outdated gives way to it, not to whichever model a list happens to name first.
 */
export function newerModelOf(models: readonly ModelInfo[], id: string, usable: (m: ModelInfo) => boolean = () => true): string | null {
  const f = familyOf(id);
  if (!f) return null;
  let best: { readonly id: string; readonly version: readonly number[] } | null = null;
  for (const m of models) {
    const g = familyOf(m.id);
    if (!g || g.family !== f.family || !newerVersion(g.version, f.version) || !usable(m)) continue;
    if (!best || newerVersion(g.version, best.version)) best = { id: m.id, version: g.version };
  }
  return best?.id ?? null;
}

/**
 * Whether a model is offered in the chat (D-42): the user's choice in Settings (by {@link modelRefKey}), else on unless
 * it is outdated.
 */
export function modelOn(choices: Readonly<Record<string, boolean>>, ref: ModelRef, outdated: boolean): boolean {
  return choices[modelRefKey(ref)] ?? !outdated;
}

/**
 * A key that is equal for one model offered by several providers (`claude-sonnet-4-5-20250929` at Anthropic and
 * `claude-sonnet-4.5` at GitHub Copilot; `gpt-5.5` at Codex and Copilot): lower case, dots and spaces as dashes, without
 * a date stamp (`-20250929`, OpenAI's `-2025-08-07`) or `-latest`, and without a vendor prefix (`openai/gpt-5`).
 */
export function sameModelKey(id: string): string {
  return id
    .toLowerCase()
    .replace(/^[a-z0-9-]+\//, '')
    .replace(/[\s._]+/g, '-')
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, '')
    .replace(/-+/g, '-');
}

export interface ProviderConfig {
  readonly kind: ProviderKind;
  /** OpenAI-compatible base URL (`http://localhost:11434/v1`); `null` for Anthropic. */
  readonly endpoint: string | null;
  readonly model: string;
}

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5';
/** What a new setup starts with: Anthropic's default model. */
export const DEFAULT_MODEL: ModelRef = Object.freeze({ provider: 'anthropic', id: DEFAULT_ANTHROPIC_MODEL });
export const DEFAULT_OPENAI_ENDPOINT = 'http://localhost:11434/v1';

/** A model the provider offers (Models API, or the OpenAI-compatible `/models` list). */
export interface ModelInfo {
  readonly id: string;
  readonly name: string;
  /** Efforts the model supports; empty = no effort setting (the picker hides it). */
  readonly efforts: readonly Effort[];
  readonly images: boolean | null;
  readonly contextWindow: number | null;
  readonly maxOutput: number | null;
  /**
   * What one request costs against the user's plan where the provider counts requests instead of tokens (GitHub
   * Copilot's premium request multiplier: `1`, `0.33`, `0` for included models; only plans that still count premium
   * requests have one, AI Credits go by tokens); absent or `null` elsewhere.
   */
  readonly multiplier?: number | null;
  /**
   * The provider marks the model as replaced (Codex: another model is its upgrade); {@link outdatedModels} also finds
   * older versions in a list. Absent where the provider says nothing.
   */
  readonly outdated?: boolean;
}

/** The result of "Test connection" (FR-AI-29). */
export interface ConnectionTest {
  readonly ok: boolean;
  /** The model can call tools (required). */
  readonly tools: boolean | null;
  /** The model can read images (otherwise read_asset returns text only). */
  readonly images: boolean | null;
  readonly message: string;
}

/** Checks an OpenAI-compatible endpoint URL: http(s) only, no credentials in it. Returns the problem or `null`. */
export function endpointProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'Enter the full address, e.g. http://localhost:11434/v1.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'The address must start with http:// or https://.';
  if (u.username || u.password) return 'Leave the user name and password out of the address; use the API key field.';
  return null;
}

/**
 * The origin (`scheme://host[:port]`) of an http(s) endpoint without user name or password, else `null`: the server an
 * OpenAI-compatible API key is bound to (NFR-07; the desktop host sends it nowhere else).
 */
export function endpointOrigin(endpoint: unknown): string | null {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(endpoint.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username !== '' || u.password !== '' || u.host === '') return null;
  return u.origin;
}

/** Display name of a model id (`claude-sonnet-5-5` → `Claude Sonnet 5.5`). */
export function modelDisplayName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id);
  if (m) return `Claude ${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  return id;
}
