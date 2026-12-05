import { GitEditError, isAbortError } from '@gitedit/platform';
import { addUsage, totalTokens, ZERO_USAGE, type ChatMessage, type ContentBlock, type ModelRequest, type ModelStreamEvent, type Usage } from './messages';
import type { ToolDefinition } from './tools/definitions';
import type { ToolRunResult } from './tools/run';
import { estimateTokens } from './compact';

/**
 * The agent loop (FR-AI-30, FR-AI-33): send the conversation, stream the answer, run the tools the model asks for,
 * send their results, until the model is done or a limit stops the request. Provider-neutral: the app passes a
 * {@link ModelClient} (the host's streaming request on desktop, a scripted mock in dev:web and tests).
 *
 * Limits: at most {@link LoopOptions.maxToolCalls} tool calls (25) and {@link LoopOptions.tokenBudget} tokens per request.
 * When one is reached the loop stops after the current tool calls and says why; "Continue" runs the loop again on the
 * same conversation, which then ends with tool results the model goes on from.
 *
 * Long conversations (FR-AI-33): before every model request {@link LoopOptions.prepare} may shorten the conversation
 * (drop old tool results, summarize earlier turns); a shortened conversation replaces the one the loop goes on with.
 */

export interface ModelClient {
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
}

export interface LoopOptions {
  readonly client: ModelClient;
  readonly model: string;
  readonly system: string;
  readonly tools: readonly ToolDefinition[];
  readonly runTool: (name: string, input: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolRunResult>;
  readonly effort: ModelRequest['effort'];
  readonly maxTokens: number;
  readonly maxToolCalls: number;
  /** Most tokens (input, output and cache) this request may use; `0` = no budget. */
  readonly tokenBudget: number;
  readonly cache: boolean;
  readonly signal: AbortSignal;
  readonly onEvent: (event: LoopEvent) => void;
  /**
   * Called before every model request with the conversation so far. Returns it unchanged, or a shorter one that
   * replaces it from then on (reported as a `compacted` event). `spend` adds the tokens of a request it made itself (a
   * summary) to the request's usage and token budget (FR-AI-33).
   */
  readonly prepare?: (conversation: readonly ChatMessage[], signal: AbortSignal, spend: (usage: Usage) => void) => Promise<readonly ChatMessage[]>;
}

/** What the chat panel shows while a request runs. */
export type LoopEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'retry'; readonly attempt: number; readonly maxAttempts: number; readonly delayMs: number; readonly reason: string }
  | { readonly type: 'tool-start'; readonly id: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  | { readonly type: 'tool-end'; readonly id: string; readonly name: string; readonly result: ToolRunResult }
  /** A message joined the conversation (the assistant's answer, or the user message with tool results). */
  | { readonly type: 'message'; readonly message: ChatMessage }
  /** {@link LoopOptions.prepare} shortened the conversation: this is the whole conversation from now on. */
  | { readonly type: 'compacted'; readonly conversation: readonly ChatMessage[] }
  | { readonly type: 'usage'; readonly usage: Usage };

export type LoopStop =
  | 'end'
  /** 25 tool calls (FR-AI-33). */
  | 'tool-limit'
  /** The token budget of Settings > AI. */
  | 'token-limit'
  /** The answer hit `maxTokens`. */
  | 'max-tokens'
  | 'refusal';

export interface LoopResult {
  readonly stop: LoopStop;
  /** The whole conversation after this run (shortened by `prepare` where it did). */
  readonly conversation: readonly ChatMessage[];
  readonly usage: Usage;
  readonly toolCalls: number;
}

export async function runAgent(conversation: readonly ChatMessage[], o: LoopOptions): Promise<LoopResult> {
  let messages: ChatMessage[] = repairConversation(conversation);
  let usage = ZERO_USAGE;
  let toolCalls = 0;
  const push = (m: ChatMessage) => {
    messages.push(m);
    o.onEvent({ type: 'message', message: m });
  };
  const cancelled = () => new GitEditError('CANCELLED', 'The request was stopped.');
  for (;;) {
    if (o.signal.aborted) throw cancelled();
    if (o.prepare) {
      const prepared = await o.prepare(messages, o.signal, (spent) => {
        usage = addUsage(usage, spent);
        o.onEvent({ type: 'usage', usage });
      });
      if (prepared !== messages) {
        messages = [...prepared];
        o.onEvent({ type: 'compacted', conversation: messages });
      }
    }
    const request: ModelRequest = {
      model: o.model,
      system: o.system,
      // A snapshot: the conversation grows after the request.
      messages: [...messages],
      tools: o.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as unknown as Record<string, unknown> })),
      maxTokens: o.maxTokens,
      effort: o.effort,
      cache: o.cache,
    };
    let done: Extract<ModelStreamEvent, { type: 'done' }> | null = null;
    let streamed = 0;
    /**
     * Stopped while the provider answered (FR-AI-33): the request counts with the usage the provider reported when its
     * answer arrived before the Stop, else with an estimate.
     */
    const stoppedNow = () => {
      usage = addUsage(usage, done ? done.usage : stoppedUsage(request, streamed));
      o.onEvent({ type: 'usage', usage });
      return cancelled();
    };
    try {
      for await (const ev of o.client.stream(request, o.signal)) {
        if (ev.type === 'text' || ev.type === 'thinking') streamed += ev.text.length;
        if (ev.type === 'text' || ev.type === 'thinking' || ev.type === 'retry') o.onEvent(ev);
        else if (ev.type === 'done') done = ev;
      }
    } catch (err) {
      if (isAbortError(err) || o.signal.aborted) throw stoppedNow();
      throw err;
    }
    if (o.signal.aborted) throw stoppedNow();
    if (!done) throw new GitEditError('NETWORK', 'The answer ended before it was complete. Try again.', { retryable: true });
    usage = addUsage(usage, done.usage);
    o.onEvent({ type: 'usage', usage });
    push(done.message);
    if (done.stopReason === 'refusal') return { stop: 'refusal', conversation: messages, usage, toolCalls };
    const uses = done.message.content.filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
    if (uses.length === 0) {
      if (done.stopReason === 'max_tokens') return { stop: 'max-tokens', conversation: messages, usage, toolCalls };
      // `pause`: the provider paused a long turn; sending the conversation again lets it go on.
      if (done.stopReason === 'pause') continue;
      return { stop: 'end', conversation: messages, usage, toolCalls };
    }
    // Cut off at the output limit while it wrote a tool call: its input may be incomplete (a page with half its text, a
    // partial edit), so none of them runs; Continue lets the model call them again in full.
    if (done.stopReason === 'max_tokens') {
      push({
        role: 'user',
        content: uses.map((u) =>
          notRun(u.id, 'Not run: the answer reached its output limit while writing this tool call, so its input may be incomplete. Call it again.'),
        ),
      });
      return { stop: 'max-tokens', conversation: messages, usage, toolCalls };
    }
    // Every tool_use needs a tool_result (the provider requires it), also the ones over the limit.
    const results: ContentBlock[] = [];
    /**
     * A Stop between or during tool calls: the calls that ran keep their results (their changes are made), the one
     * that was running may or may not have made its change, the others did not run.
     */
    const stopped = (running: string | null) => {
      const answered = new Set(results.map((r) => (r.type === 'tool_result' ? r.toolUseId : '')));
      push({
        role: 'user',
        content: [
          ...results,
          ...uses
            .filter((u) => !answered.has(u.id))
            .map((u) =>
              notRun(
                u.id,
                u.id === running
                  ? 'Stopped while it ran: it may or may not have made its change. Check before calling it again.'
                  : 'Not run: the request was stopped.',
              ),
            ),
        ],
      });
      return cancelled();
    };
    for (const use of uses) {
      if (toolCalls >= o.maxToolCalls) {
        results.push({
          type: 'tool_result',
          toolUseId: use.id,
          content: [{ type: 'text', text: `Not run: this request reached its limit of ${o.maxToolCalls} tool calls. The user can let it continue.` }],
          isError: true,
        });
        continue;
      }
      if (o.signal.aborted) throw stopped(null);
      toolCalls++;
      o.onEvent({ type: 'tool-start', id: use.id, name: use.name, input: use.input });
      let result: ToolRunResult;
      try {
        result = await o.runTool(use.name, use.input, o.signal);
      } catch (err) {
        if (isAbortError(err) || o.signal.aborted) throw stopped(use.id);
        throw err;
      }
      o.onEvent({ type: 'tool-end', id: use.id, name: use.name, result });
      results.push({ type: 'tool_result', toolUseId: use.id, content: result.content, isError: result.isError });
    }
    push({ role: 'user', content: results });
    if (toolCalls >= o.maxToolCalls) return { stop: 'tool-limit', conversation: messages, usage, toolCalls };
    if (o.tokenBudget > 0 && totalTokens(usage) >= o.tokenBudget) return { stop: 'token-limit', conversation: messages, usage, toolCalls };
  }
}

/**
 * The usage of a request stopped before the provider reported it (FR-AI-33): the provider still bills what it took in,
 * so the request counts, estimated from what was sent and the characters (text and thinking) that came back so far.
 */
export function stoppedUsage(request: ModelRequest, streamedChars: number): Usage {
  return {
    ...ZERO_USAGE,
    inputTokens: estimateTokens(request.messages, request.system + JSON.stringify(request.tools)),
    outputTokens: Math.ceil(streamedChars / 4),
  };
}

function notRun(toolUseId: string, text: string): ContentBlock {
  return { type: 'tool_result', toolUseId, content: [{ type: 'text', text }], isError: true };
}

/**
 * A conversation that can be sent on as it is: one that ends with an assistant message asking for tools without
 * their results (a request stopped mid-way) gets results saying the tools did not run.
 */
export function repairConversation(conversation: readonly ChatMessage[]): ChatMessage[] {
  const out = [...conversation];
  const last = out[out.length - 1];
  if (last?.role === 'assistant') {
    const uses = last.content.filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
    if (uses.length)
      out.push({
        role: 'user',
        content: uses.map((u) => ({
          type: 'tool_result',
          toolUseId: u.id,
          content: [{ type: 'text', text: 'Not run: the request was stopped.' }],
          isError: true,
        })),
      });
  }
  return out;
}
