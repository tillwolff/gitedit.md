/**
 * The provider-neutral conversation model (FR-AI-30, FR-AI-33). The agent loop and the chat history store these;
 * `providers/anthropic.ts` and `providers/openai.ts` translate them to each wire format and their streams back into
 * {@link ModelStreamEvent}s. Everything here is plain JSON (it crosses RPC and is stored as chat history).
 */

/** An image as base64 (PNG, JPEG, GIF or WebP; SVG is sent as text). */
export interface ImageData {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  /** Base64 without the `data:` prefix. */
  readonly data: string;
}

/** What a tool returns (FR-AI-15, FR-AI-19): text, and images for `read_asset` and diagram previews. */
export type ToolResultContent = { readonly type: 'text'; readonly text: string } | ({ readonly type: 'image' } & ImageData);

export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | ({ readonly type: 'image' } & ImageData)
  /** The model asked for a tool (`id` pairs it with its result). */
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  | {
      readonly type: 'tool_result';
      readonly toolUseId: string;
      readonly content: readonly ToolResultContent[];
      readonly isError: boolean;
    }
  /**
   * The model's reasoning: Anthropic extended thinking, or (with `openai`) a reasoning item of OpenAI's Responses API.
   * It is sent back unchanged while a tool loop goes on, as the provider requires, and only to the provider it came
   * from: Anthropic blocks with their signature (`redacted` blocks carry only `data`), OpenAI's as the item it was
   * (with its encrypted content); `thinking` is the readable summary.
   */
  | {
      readonly type: 'thinking';
      readonly thinking: string;
      readonly signature?: string;
      readonly redacted?: string;
      readonly openai?: { readonly item: Readonly<Record<string, unknown>> };
    };

export interface ChatMessage {
  readonly role: 'user' | 'assistant';
  readonly content: readonly ContentBlock[];
}

/**
 * Reasoning effort (FR-AI-30): sent as the provider's effort or thinking setting where the model supports one. Each
 * model offers its own levels (Anthropic's Models API, the Copilot and Codex runtimes' model lists): `none` (GPT models
 * at GitHub Copilot) to `ultra` (Codex).
 */
export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/** Every effort, from the least thinking to the most. */
export const EFFORTS: readonly Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** The effort a model starts with until the user picks another one for it (FR-AI-30). */
export const DEFAULT_EFFORT: Effort = 'medium';

export function isEffort(v: unknown): v is Effort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
}

/** The efforts of a provider's list that GitEdit knows, in {@link EFFORTS} order (unknown names are left out). */
export function knownEfforts(levels: Iterable<string>): Effort[] {
  const set = new Set(levels);
  return EFFORTS.filter((e) => set.has(e));
}

/**
 * The effort a request uses on a model that offers `levels` when `wanted` is asked for: `wanted` itself, else the next
 * one above it, else the highest below (a model without Medium, such as Kimi K3 with low, high and max, gets High).
 * `null` when the model has no effort setting.
 */
export function effortFor(levels: readonly Effort[], wanted: Effort): Effort | null {
  if (levels.includes(wanted)) return wanted;
  const at = EFFORTS.indexOf(wanted);
  const sorted = EFFORTS.filter((e) => levels.includes(e));
  return sorted.find((e) => EFFORTS.indexOf(e) > at) ?? sorted.at(-1) ?? null;
}

/** A tool as a model sees it. */
export interface ModelTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the input (an object schema). */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** One model request, the same for every provider. */
export interface ModelRequest {
  readonly model: string;
  /** The system prompt (versioned, {@link SYSTEM_PROMPT_VERSION}). */
  readonly system: string;
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly ModelTool[];
  /** Most output tokens for this response. */
  readonly maxTokens: number;
  /** `null`: the model has no effort setting (or the user's model does not support one). */
  readonly effort: Effort | null;
  /** Mark the system prompt, tools and conversation so far for prompt caching where the provider supports it. */
  readonly cache: boolean;
  /**
   * The conversation this request belongs to (the chat's id), for providers that keep a session per conversation
   * (GitHub Copilot, Codex: D-42); absent for one-shot requests (commit messages, rewrites, summaries).
   */
  readonly session?: string;
  /**
   * With {@link session} (D-42): this request's id, the id of the conversation's request before it (`null` for the
   * first), and how many of its leading messages are the very messages of that request (the same objects: a message
   * never changes once it is in a conversation). The host's session then checks only the messages after those.
   */
  readonly continues?: { readonly id: string; readonly previous: string | null; readonly unchanged: number };
}

/** Token usage of one response (FR-AI-33). */
export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Prompt tokens read from or written to the provider's cache (counted in neither field above). */
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** Every token a response cost (what the budget counts). */
export function totalTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

/** Why a response ended. */
export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause';

/**
 * A provider stream, normalized. Text and thinking stream as deltas; a tool call arrives complete (its JSON input is
 * assembled by the adapter); `done` ends every successful stream with the whole assistant message.
 */
export type ModelStreamEvent =
  /** The provider is busy or limits the rate: the request is tried again after `delayMs` (FR-AI-33). */
  | { readonly type: 'retry'; readonly attempt: number; readonly maxAttempts: number; readonly delayMs: number; readonly reason: string }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  | { readonly type: 'done'; readonly message: ChatMessage; readonly stopReason: StopReason; readonly usage: Usage };

/** The text of a message's text blocks. */
export function messageText(m: ChatMessage): string {
  return m.content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('');
}
