import { GitEditError } from '@gitedit/platform';
import {
  ZERO_USAGE,
  type ChatMessage,
  type ContentBlock,
  type ImageData,
  type ModelRequest,
  type ModelStreamEvent,
  type StopReason,
  type Usage,
} from '../messages';

/**
 * OpenAI's Responses API (FR-AI-29, D-34): what `api.openai.com` gets instead of Chat Completions, because OpenAI's
 * reasoning models use tools while they reason only there (GPT-6), and its pro and codex models answer only there.
 * Other OpenAI-compatible servers keep Chat Completions (`openai.ts`). Pure translation: {@link openAiResponsesBody}
 * builds the request, {@link createOpenAiResponsesDecoder} turns the SSE events into {@link ModelStreamEvent}s; the host
 * sends the request with the user's key.
 *
 * - Stateless (`store: false`): the whole conversation goes as `input` items. Reasoning items come back with their
 *   encrypted content and are sent back unchanged, as the API asks while a tool loop goes on; they are kept as
 *   `thinking` blocks with `openai`, which the other formats leave out.
 * - The final message is built from the complete output items of `response.completed` (text and reasoning summaries
 *   also stream as deltas for the chat).
 * - `max_output_tokens` counts reasoning and the answer together.
 * - Images of a tool result go into its `function_call_output`.
 */

type Item = Record<string, unknown>;

export function openAiResponsesBody(req: ModelRequest): Record<string, unknown> {
  return {
    model: req.model,
    instructions: req.system,
    input: req.messages.flatMap(toInput),
    stream: true,
    store: false,
    max_output_tokens: req.maxTokens,
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: withoutSchemaKeyword(t.inputSchema),
            strict: false,
          })),
        }
      : {}),
    // Stateless, so the reasoning items of a tool loop must come back with their encrypted content: without it the
    // next request of the loop names items OpenAI did not keep, and is refused.
    ...(req.effort ? { reasoning: { effort: req.effort, summary: 'auto' }, include: ['reasoning.encrypted_content'] } : {}),
  };
}

function withoutSchemaKeyword(schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { $schema: _drop, ...rest } = schema as Record<string, unknown>;
  return rest;
}

const dataUrl = (i: ImageData) => `data:${i.mediaType};base64,${i.data}`;

function toInput(m: ChatMessage): Item[] {
  const out: Item[] = [];
  if (m.role === 'assistant') {
    // In the order the model produced them: a reasoning item comes before the calls it led to.
    let text = '';
    const flush = () => {
      if (text) out.push({ role: 'assistant', content: text });
      text = '';
    };
    for (const b of m.content) {
      if (b.type === 'text') text += b.text;
      else if (b.type === 'thinking' && b.openai) {
        flush();
        // Stateless: an item without its encrypted content (a request sent without an effort) names something OpenAI
        // did not keep, and the whole request would be refused; it is left out.
        const content = (b.openai.item as { readonly encrypted_content?: unknown }).encrypted_content;
        if (typeof content === 'string' && content !== '') out.push({ ...b.openai.item });
      } else if (b.type === 'tool_use') {
        flush();
        out.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
      }
    }
    flush();
    return out;
  }
  const parts: Item[] = [];
  for (const b of m.content) {
    if (b.type === 'tool_result') out.push({ type: 'function_call_output', call_id: b.toolUseId, output: toolOutput(b) });
    else if (b.type === 'text') parts.push({ type: 'input_text', text: b.text });
    else if (b.type === 'image') parts.push({ type: 'input_image', image_url: dataUrl(b) });
  }
  if (parts.length) out.push({ role: 'user', content: parts });
  return out;
}

function toolOutput(b: Extract<ContentBlock, { type: 'tool_result' }>): string | Item[] {
  const prefix = b.isError ? 'Error: ' : '';
  if (!b.content.some((c) => c.type === 'image'))
    return (
      prefix +
      b.content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .filter(Boolean)
        .join('\n')
    );
  return b.content.map((c, i) =>
    c.type === 'text' ? { type: 'input_text', text: (i === 0 ? prefix : '') + c.text } : { type: 'input_image', image_url: dataUrl(c) },
  );
}

interface ResponseObject {
  readonly status?: string;
  readonly output?: readonly Item[];
  readonly incomplete_details?: { readonly reason?: string } | null;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly input_tokens_details?: { readonly cached_tokens?: number } | null;
  } | null;
  readonly error?: { readonly code?: string | null; readonly message?: string } | null;
}

/** Decodes the SSE events of one streamed response (`event` is the SSE event name; the payload repeats it as `type`). */
export function createOpenAiResponsesDecoder(): { push(event: string, data: string): ModelStreamEvent[]; finish(): ModelStreamEvent[] } {
  const done = new Map<number, Item>();
  let final: ResponseObject | null = null;
  let finished = false;
  return {
    push(event, data) {
      let ev: Item;
      try {
        ev = JSON.parse(data) as Item;
      } catch {
        return [];
      }
      const type = typeof ev['type'] === 'string' ? ev['type'] : event;
      const delta = typeof ev['delta'] === 'string' ? ev['delta'] : '';
      switch (type) {
        case 'response.output_text.delta':
          return delta ? [{ type: 'text', text: delta }] : [];
        case 'response.reasoning_summary_text.delta':
          return delta ? [{ type: 'thinking', text: delta }] : [];
        case 'response.output_item.done':
          if (typeof ev['output_index'] === 'number' && ev['item'] && typeof ev['item'] === 'object') done.set(ev['output_index'], ev['item'] as Item);
          return [];
        case 'response.completed':
        case 'response.incomplete':
          final = (ev['response'] ?? {}) as ResponseObject;
          return [];
        case 'response.failed':
          throw streamFailure(((ev['response'] ?? {}) as ResponseObject).error ?? null);
        case 'error':
          throw streamFailure(ev as { code?: string; message?: string });
        default:
          return [];
      }
    },
    finish() {
      if (finished) return [];
      finished = true;
      const f = final as ResponseObject | null;
      if (!f) throw new GitEditError('NETWORK', 'The connection broke while the answer arrived.', { retryable: true });
      const output = f.output?.length ? f.output : [...done.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
      const content: ContentBlock[] = [];
      const out: ModelStreamEvent[] = [];
      let refused = false;
      for (const item of output) {
        switch (item['type']) {
          case 'reasoning':
            content.push({ type: 'thinking', thinking: summaryOf(item), openai: { item: reasoningInput(item) } });
            break;
          case 'message':
            for (const c of (item['content'] ?? []) as Item[]) {
              if (c['type'] === 'output_text' && typeof c['text'] === 'string' && c['text']) content.push({ type: 'text', text: c['text'] });
              else if (c['type'] === 'refusal' && typeof c['refusal'] === 'string') {
                refused = true;
                content.push({ type: 'text', text: c['refusal'] });
              }
            }
            break;
          case 'function_call': {
            const id = String(item['call_id'] ?? item['id'] ?? `call_${content.length}`);
            const name = String(item['name'] ?? '');
            const input = parseArguments(item['arguments']);
            content.push({ type: 'tool_use', id, name, input });
            out.push({ type: 'tool_use', id, name, input });
            break;
          }
          default:
            // Built-in tool items and future item types are not sent back (they belong to features we do not use).
            break;
        }
      }
      const reason = f.incomplete_details?.reason;
      const stop: StopReason =
        f.status === 'incomplete' && reason === 'max_output_tokens'
          ? 'max_tokens'
          : reason === 'content_filter' || refused
            ? 'refusal'
            : content.some((b) => b.type === 'tool_use')
              ? 'tool_use'
              : 'end';
      out.push({ type: 'done', message: { role: 'assistant', content }, stopReason: stop, usage: usageOf(f) });
      return out;
    },
  };
}

function summaryOf(item: Item): string {
  return ((item['summary'] ?? []) as Item[])
    .map((s) => (typeof s['text'] === 'string' ? s['text'] : ''))
    .filter(Boolean)
    .join('\n\n');
}

/** The reasoning item as it is sent back: unchanged, without the output-only `status`. */
function reasoningInput(item: Item): Item {
  const { status: _status, ...rest } = item;
  return rest;
}

function parseArguments(args: unknown): Record<string, unknown> {
  if (typeof args !== 'string' || !args.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(args);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { __invalidJson: args };
  }
}

function usageOf(f: ResponseObject): Usage {
  const u = f.usage;
  if (!u) return ZERO_USAGE;
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  return { inputTokens: (u.input_tokens ?? 0) - cached, outputTokens: u.output_tokens ?? 0, cacheReadTokens: cached, cacheWriteTokens: 0 };
}

/** An error the stream reported (`error` events and `response.failed`). */
function streamFailure(e: { readonly code?: string | null; readonly message?: string } | null): GitEditError {
  const message = e?.message ?? 'OpenAI reported an error.';
  switch (e?.code) {
    case 'context_length_exceeded':
      return new GitEditError('TOO_LARGE', 'The conversation is too long for the model.');
    case 'insufficient_quota':
      return new GitEditError('PERMISSION_DENIED', `api.openai.com has no credit left for this key: ${message}`, { retryable: false });
    case 'rate_limit_exceeded':
    case 'server_error':
    case 'server_is_overloaded':
      return new GitEditError('RATE_LIMITED', `api.openai.com is busy right now: ${message}`, { retryable: true });
    default:
      // OpenAI answered and said why: not a connection problem (FR-AI-33), so the chat shows its reason.
      return new GitEditError('INTERNAL', `api.openai.com reported an error: ${message}`, { retryable: true, details: { provider: e?.code ?? null } });
  }
}
