import type { ChatMessage, ContentBlock, ModelRequest, StopReason, ToolResultContent, Usage } from '../messages';

/**
 * Anthropic Messages API (FR-AI-29). Pure translation between the provider-neutral model and the request and message
 * shapes of `@anthropic-ai/sdk` (as plain objects, so this package does not depend on the SDK; the host passes them to
 * `client.messages.stream`).
 *
 * - Effort: `output_config.effort` with adaptive thinking; omitted for models without an effort setting.
 * - Prompt caching: one top-level `cache_control` (tools → system → messages are cached in that order).
 * - Thinking blocks are passed back unchanged, signature included, as the API requires during a tool loop.
 */

export const ANTHROPIC_API_VERSION = '2023-06-01';

export function anthropicRequestParams(req: ModelRequest): Record<string, unknown> {
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    system: req.system,
    messages: req.messages.map(toAnthropic),
    ...(req.tools.length ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {}),
    ...(req.effort ? { output_config: { effort: req.effort }, thinking: { type: 'adaptive' } } : {}),
    ...(req.cache ? { cache_control: { type: 'ephemeral' } } : {}),
  };
}

function toAnthropic(m: ChatMessage): Record<string, unknown> {
  // Tool results go first in a user turn (the API requires them before any text). OpenAI's reasoning is not sent here.
  const blocks =
    m.role === 'user'
      ? [...m.content.filter((b) => b.type === 'tool_result'), ...m.content.filter((b) => b.type !== 'tool_result')]
      : m.content.filter((b) => !(b.type === 'thinking' && b.openai));
  return { role: m.role, content: blocks.map(blockToAnthropic) };
}

function blockToAnthropic(b: ContentBlock): Record<string, unknown> {
  switch (b.type) {
    case 'text':
      return { type: 'text', text: b.text };
    case 'image':
      return { type: 'image', source: { type: 'base64', media_type: b.mediaType, data: b.data } };
    case 'tool_use':
      return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
    case 'tool_result':
      return { type: 'tool_result', tool_use_id: b.toolUseId, content: b.content.map(resultToAnthropic), ...(b.isError ? { is_error: true } : {}) };
    case 'thinking':
      return b.redacted !== undefined
        ? { type: 'redacted_thinking', data: b.redacted }
        : { type: 'thinking', thinking: b.thinking, signature: b.signature ?? '' };
  }
}

function resultToAnthropic(c: ToolResultContent): Record<string, unknown> {
  return c.type === 'text' ? { type: 'text', text: c.text } : { type: 'image', source: { type: 'base64', media_type: c.mediaType, data: c.data } };
}

/** The SDK's final `Message` (as received) → a {@link ChatMessage}, its stop reason and usage. */
export function fromAnthropicMessage(msg: {
  readonly content: readonly Record<string, unknown>[];
  readonly stop_reason?: string | null;
  readonly usage?: Record<string, unknown> | null;
}): { readonly message: ChatMessage; readonly stopReason: StopReason; readonly usage: Usage } {
  const content: ContentBlock[] = [];
  for (const b of msg.content) {
    switch (b['type']) {
      case 'text':
        if (typeof b['text'] === 'string' && b['text']) content.push({ type: 'text', text: b['text'] });
        break;
      case 'tool_use':
        content.push({ type: 'tool_use', id: String(b['id']), name: String(b['name']), input: (b['input'] ?? {}) as Record<string, unknown> });
        break;
      case 'thinking':
        content.push({ type: 'thinking', thinking: String(b['thinking'] ?? ''), signature: String(b['signature'] ?? '') });
        break;
      case 'redacted_thinking':
        content.push({ type: 'thinking', thinking: '', redacted: String(b['data'] ?? '') });
        break;
      default:
        // Server tool blocks and future block types are not sent back (they belong to features we do not use).
        break;
    }
  }
  const u = msg.usage ?? {};
  const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
  return {
    message: { role: 'assistant', content },
    stopReason: anthropicStopReason(msg.stop_reason ?? null),
    usage: {
      inputTokens: n('input_tokens'),
      outputTokens: n('output_tokens'),
      cacheReadTokens: n('cache_read_input_tokens'),
      cacheWriteTokens: n('cache_creation_input_tokens'),
    },
  };
}

export function anthropicStopReason(r: string | null): StopReason {
  switch (r) {
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    case 'pause_turn':
      return 'pause';
    default:
      return 'end';
  }
}
