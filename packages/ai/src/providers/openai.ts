import { GitEditError } from '@gitedit/platform';
import { ZERO_USAGE, type ChatMessage, type ContentBlock, type ModelRequest, type ModelStreamEvent, type StopReason, type Usage } from '../messages';

/**
 * OpenAI-compatible endpoints (FR-AI-29: Ollama, LM Studio, vLLM and other servers of the Chat Completions format).
 * Pure translation: {@link openAiRequestBody} builds the request, {@link createOpenAiStreamDecoder} turns the SSE
 * `data:` payloads into {@link ModelStreamEvent}s. The host sends the request (with the user's key) and feeds the
 * decoder.
 *
 * Tool messages carry text only in this format, so images of a tool result follow in a user message (FR-AI-19).
 */

type OpenAiMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export function openAiRequestBody(req: ModelRequest): Record<string, unknown> {
  const messages: OpenAiMessage[] = [{ role: 'system', content: req.system }];
  for (const m of req.messages) messages.push(...toOpenAi(m));
  return {
    model: req.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: req.maxTokens,
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: stripSchemaKeyword(t.inputSchema) },
          })),
        }
      : {}),
    ...(req.effort ? { reasoning_effort: req.effort } : {}),
  };
}

/** A tool's input schema without its `$schema` keyword, as the OpenAI formats' tool `parameters`. */
export function stripSchemaKeyword(schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { $schema: _drop, ...rest } = schema as Record<string, unknown>;
  return rest;
}

function toOpenAi(m: ChatMessage): OpenAiMessage[] {
  if (m.role === 'assistant') {
    const text = m.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const calls = m.content.filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
    return [
      {
        role: 'assistant',
        content: text || null,
        ...(calls.length
          ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.input) } })) }
          : {}),
      },
    ];
  }
  const out: OpenAiMessage[] = [];
  const images: { type: 'image_url'; image_url: { url: string } }[] = [];
  const parts: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] = [];
  for (const b of m.content) {
    if (b.type === 'tool_result') {
      const text = b.content.map((c) => (c.type === 'text' ? c.text : '[An image follows in the next message.]')).join('\n');
      out.push({ role: 'tool', tool_call_id: b.toolUseId, content: b.isError ? `Error: ${text}` : text });
      for (const c of b.content) if (c.type === 'image') images.push({ type: 'image_url', image_url: { url: `data:${c.mediaType};base64,${c.data}` } });
    } else if (b.type === 'text') parts.push({ type: 'text', text: b.text });
    else if (b.type === 'image') parts.push({ type: 'image_url', image_url: { url: `data:${b.mediaType};base64,${b.data}` } });
  }
  if (images.length) out.push({ role: 'user', content: [{ type: 'text', text: 'Images returned by the tools above:' }, ...images] });
  if (parts.length)
    out.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => (p as { text: string }).text).join('') : parts });
  return out;
}

/** Decodes the `data:` payloads of one streamed response. */
export function createOpenAiStreamDecoder(): { push(data: string): ModelStreamEvent[]; finish(): ModelStreamEvent[] } {
  let text = '';
  let stop: StopReason = 'end';
  let usage: Usage = ZERO_USAGE;
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let finished = false;
  /** `[DONE]` or a finish reason arrived: without either, the server closed the response before the answer ended. */
  let ended = false;
  return {
    push(data) {
      if (data.trim() === '[DONE]') {
        ended = true;
        return [];
      }
      let chunk: {
        choices?: {
          delta?: {
            content?: string | null;
            reasoning?: string;
            reasoning_content?: string;
            tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
          };
          finish_reason?: string | null;
        }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
        error?: { message?: string; code?: string | number | null; type?: string | null };
      };
      try {
        chunk = JSON.parse(data);
      } catch {
        return [];
      }
      if (chunk.error) throw streamError(chunk.error);
      const out: ModelStreamEvent[] = [];
      if (chunk.usage) {
        const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        usage = {
          inputTokens: (chunk.usage.prompt_tokens ?? 0) - cached,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          cacheReadTokens: cached,
          cacheWriteTokens: 0,
        };
      }
      for (const choice of chunk.choices ?? []) {
        const d = choice.delta;
        if (d?.content) {
          text += d.content;
          out.push({ type: 'text', text: d.content });
        }
        const reasoning = d?.reasoning ?? d?.reasoning_content;
        if (reasoning) out.push({ type: 'thinking', text: reasoning });
        for (const tc of d?.tool_calls ?? []) {
          const cur = calls.get(tc.index) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(tc.index, cur);
        }
        if (choice.finish_reason) {
          ended = true;
          stop =
            choice.finish_reason === 'length'
              ? 'max_tokens'
              : choice.finish_reason === 'tool_calls'
                ? 'tool_use'
                : choice.finish_reason === 'content_filter'
                  ? 'refusal'
                  : 'end';
        }
      }
      return out;
    },
    finish() {
      if (finished) return [];
      finished = true;
      // As the Responses decoder: a cut-off answer must not count as finished (a Rewrite would replace the selection).
      if (!ended) throw new GitEditError('NETWORK', 'The connection broke while the answer arrived.', { retryable: true });
      const out: ModelStreamEvent[] = [];
      const content: ContentBlock[] = [];
      if (text) content.push({ type: 'text', text });
      for (const [i, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        let input: Record<string, unknown> = {};
        try {
          const parsed: unknown = c.args.trim() ? JSON.parse(c.args) : {};
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed as Record<string, unknown>;
        } catch {
          input = { __invalidJson: c.args };
        }
        const id = c.id || `call_${i}`;
        content.push({ type: 'tool_use', id, name: c.name, input });
        out.push({ type: 'tool_use', id, name: c.name, input });
      }
      if (calls.size && stop === 'end') stop = 'tool_use';
      out.push({ type: 'done', message: { role: 'assistant', content }, stopReason: stop, usage });
      return out;
    },
  };
}

/**
 * An error the server reported inside the stream (FR-AI-33): it answered, so this is no connection problem. Busy and
 * rate limits are `RATE_LIMITED` (retried); anything else shows the server's reason.
 */
function streamError(e: { readonly message?: string; readonly code?: string | number | null; readonly type?: string | null }): GitEditError {
  const message = e.message ?? 'The provider reported an error.';
  const kind = `${e.code ?? ''} ${e.type ?? ''}`.toLowerCase();
  if (/rate|limit|overload|busy|429|503|server_error/.test(kind)) return new GitEditError('RATE_LIMITED', message, { retryable: true });
  if (/context_length|too_long|too_large/.test(kind)) return new GitEditError('TOO_LARGE', 'The conversation is too long for the model.');
  return new GitEditError('INTERNAL', `The provider reported an error: ${message}`, { retryable: true });
}
