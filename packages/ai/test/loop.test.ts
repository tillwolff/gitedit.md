import { describe, expect, it } from 'vitest';
import {
  allowedTools,
  anthropicRequestParams,
  createOpenAiStreamDecoder,
  createSseReader,
  fromAnthropicMessage,
  openAiRequestBody,
  repairConversation,
  runAgent,
  stoppedUsage,
  ZERO_USAGE,
  type ChatMessage,
  type LoopEvent,
  type ModelClient,
  type ModelRequest,
  type ModelStreamEvent,
} from '../src';

/** A scripted model: each call returns the next turn (AI-A11). */
function scripted(turns: ((req: ModelRequest) => ModelStreamEvent[])[]): ModelClient & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    async *stream(req) {
      requests.push(req);
      const turn = turns[requests.length - 1];
      if (!turn) throw new Error('no more turns');
      for (const ev of turn(req)) yield ev;
    },
  };
}

const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
const toolTurn = (n: number): ModelStreamEvent[] => {
  const content = Array.from({ length: n }, (_, i) => ({ type: 'tool_use' as const, id: `t${i}`, name: 'get_workspace', input: {} }));
  return [{ type: 'done', message: { role: 'assistant', content }, stopReason: 'tool_use', usage }];
};
const textTurn = (t: string): ModelStreamEvent[] => [
  { type: 'text', text: t },
  { type: 'done', message: { role: 'assistant', content: [{ type: 'text', text: t }] }, stopReason: 'end', usage },
];

function options(client: ModelClient, o: { maxToolCalls?: number; tokenBudget?: number } = {}) {
  const events: LoopEvent[] = [];
  return {
    events,
    opts: {
      client,
      model: 'm',
      system: 's',
      tools: allowedTools('read', false),
      runTool: async () => ({
        content: [{ type: 'text' as const, text: 'ok' }],
        isError: false,
        activity: { tool: 'get_workspace', summary: '', read: [], changed: [], input: {}, size: 2, ok: true },
      }),
      effort: null,
      maxTokens: 1000,
      maxToolCalls: o.maxToolCalls ?? 25,
      tokenBudget: o.tokenBudget ?? 0,
      cache: true,
      signal: new AbortController().signal,
      onEvent: (e: LoopEvent) => events.push(e),
    },
  };
}

const user: ChatMessage = { role: 'user', content: [{ type: 'text', text: 'Hi' }] };

describe('agent loop (FR-AI-33)', () => {
  it('runs tools until the model answers', async () => {
    const client = scripted([() => toolTurn(2), () => textTurn('Done.')]);
    const { opts, events } = options(client);
    const r = await runAgent([user], opts);
    expect(r.stop).toBe('end');
    expect(r.toolCalls).toBe(2);
    expect(r.conversation.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(client.requests[1]!.messages).toHaveLength(3);
    expect(events.filter((e) => e.type === 'tool-end')).toHaveLength(2);
    expect(r.usage.inputTokens).toBe(200);
  });

  it('stops after the tool call limit and answers every tool use', async () => {
    const client = scripted([() => toolTurn(3), () => toolTurn(3)]);
    const { opts } = options(client, { maxToolCalls: 4 });
    const r = await runAgent([user], opts);
    expect(r.stop).toBe('tool-limit');
    expect(r.toolCalls).toBe(4);
    const last = r.conversation[r.conversation.length - 1]!;
    expect(last.content).toHaveLength(3);
    expect(last.content.filter((b) => b.type === 'tool_result' && b.isError)).toHaveLength(2);
  });

  it('stops at the token budget', async () => {
    const client = scripted([() => toolTurn(1), () => toolTurn(1)]);
    const { opts } = options(client, { tokenBudget: 150 });
    expect((await runAgent([user], opts)).stop).toBe('token-limit');
  });

  it('goes on with the conversation prepare shortened', async () => {
    const client = scripted([() => toolTurn(1), () => textTurn('Done.')]);
    const { opts, events } = options(client);
    let calls = 0;
    const r = await runAgent([user], {
      ...opts,
      prepare: async (conv) => (++calls === 2 ? [{ role: 'user', content: [{ type: 'text', text: 'summary' }] }, ...conv.slice(1)] : conv),
    });
    expect(calls).toBe(2);
    expect(events.some((e) => e.type === 'compacted')).toBe(true);
    expect(client.requests[1]!.messages[0]!.content[0]).toEqual({ type: 'text', text: 'summary' });
    expect(r.conversation).toHaveLength(4);
  });

  it('counts the tokens prepare spent (a summary) in the usage and against the budget (FR-AI-33)', async () => {
    // Regression: the summary request's tokens were in neither the usage line nor the budget.
    const client = scripted([() => toolTurn(1), () => textTurn('Done.')]);
    const { opts, events } = options(client, { tokenBudget: 1000 });
    const r = await runAgent([user], {
      ...opts,
      prepare: async (conv, _signal, spend) => {
        spend({ inputTokens: 900, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 });
        return conv;
      },
    });
    expect(r.usage.inputTokens).toBe(900 + 100);
    expect(events.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 900, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    // 900 + 50 + 110 is past the budget of 1,000 after the first tool turn.
    expect(r.stop).toBe('token-limit');
  });

  it('runs no tool call of an answer cut off at the output limit: its input may be incomplete', async () => {
    // Regression: a create_page cut off mid-text ran and wrote a stub page.
    const cut: ModelStreamEvent[] = [
      {
        type: 'done',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't0', name: 'get_workspace', input: {} }] },
        stopReason: 'max_tokens',
        usage,
      },
    ];
    const client = scripted([() => cut]);
    const { opts } = options(client);
    let ran = 0;
    const r = await runAgent([user], { ...opts, runTool: async () => (ran++, opts.runTool()) });
    expect(ran).toBe(0);
    expect(r.stop).toBe('max-tokens');
    const last = r.conversation.at(-1)!;
    expect(last.role).toBe('user');
    expect(JSON.stringify(last.content)).toContain('its input may be incomplete');
  });

  it('a Stop keeps the results of the tool calls that ran and says which did not', async () => {
    const ctl = new AbortController();
    const client = scripted([() => toolTurn(3)]);
    const { opts, events } = options(client);
    let calls = 0;
    const run = runAgent([user], {
      ...opts,
      signal: ctl.signal,
      runTool: async () => {
        if (++calls === 2) {
          ctl.abort();
          throw new DOMException('stopped', 'AbortError');
        }
        return opts.runTool();
      },
    });
    await expect(run).rejects.toMatchObject({ code: 'CANCELLED' });
    // Regression: every call said "Not run", also the one whose change was made.
    const results = events.filter((e) => e.type === 'message').at(-1)!;
    const content = results.type === 'message' ? results.message.content : [];
    expect(content.map((b) => (b.type === 'tool_result' ? [b.toolUseId, b.isError, b.content[0]?.type === 'text' ? b.content[0].text : ''] : null))).toEqual([
      ['t0', false, 'ok'],
      ['t1', true, 'Stopped while it ran: it may or may not have made its change. Check before calling it again.'],
      ['t2', true, 'Not run: the request was stopped.'],
    ]);
  });

  it('rejects with CANCELLED when stopped', async () => {
    const ctl = new AbortController();
    const client: ModelClient = {
      async *stream() {
        ctl.abort();
        yield { type: 'text', text: 'x' } as ModelStreamEvent;
      },
    };
    const { opts, events } = options(client);
    await expect(runAgent([user], { ...opts, signal: ctl.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    // The stopped request still counts: an estimate of what was sent and what came back (FR-AI-33).
    const usage = events.filter((e) => e.type === 'usage').at(-1);
    expect(usage?.type === 'usage' && usage.usage.inputTokens).toBeGreaterThan(0);
    expect(usage?.type === 'usage' && usage.usage.outputTokens).toBe(1);
  });

  it('a Stop after the answer arrived, before its stream closed, counts the usage the provider reported (FR-AI-33)', async () => {
    // Regression: the request was rejected with CANCELLED and its exact usage dropped, so it counted nothing.
    const ctl = new AbortController();
    const client: ModelClient = {
      async *stream() {
        yield* textTurn('Done.');
        ctl.abort();
      },
    };
    const { opts, events } = options(client);
    await expect(runAgent([user], { ...opts, signal: ctl.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(events.filter((e) => e.type === 'usage').at(-1)).toEqual({ type: 'usage', usage });
  });

  it('estimates a stopped request’s usage from what was sent and what came back (FR-AI-33)', () => {
    const request: ModelRequest = {
      model: 'm',
      system: 'x'.repeat(400),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'y'.repeat(800) }] }],
      tools: [],
      maxTokens: 100,
      effort: null,
      cache: false,
    };
    expect(stoppedUsage(request, 41)).toEqual({ ...ZERO_USAGE, inputTokens: Math.ceil((400 + 2 + 800) / 4), outputTokens: 11 });
  });

  it('closes a stopped tool turn before the next request', () => {
    const conv: ChatMessage[] = [user, { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'search', input: {} }] }];
    const fixed = repairConversation(conv);
    expect(fixed).toHaveLength(3);
    expect(fixed[2]!.content[0]).toMatchObject({ type: 'tool_result', toolUseId: 'x', isError: true });
  });
});

describe('providers', () => {
  const req: ModelRequest = {
    model: 'claude-sonnet-5-5',
    system: 'sys',
    messages: [
      user,
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 't', signature: 'sig' },
          { type: 'tool_use', id: 'a', name: 'read_asset', input: { path: 'x.png' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'a',
            isError: false,
            content: [
              { type: 'text', text: 'img' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA' },
            ],
          },
        ],
      },
    ],
    tools: [{ name: 'read_asset', description: 'd', inputSchema: { type: 'object', properties: {} } }],
    maxTokens: 100,
    effort: 'medium',
    cache: true,
  };

  it('builds Anthropic requests with effort, caching and thinking replayed', () => {
    const p = anthropicRequestParams(req) as Record<string, any>;
    expect(p['output_config']).toEqual({ effort: 'medium' });
    expect(p['thinking']).toEqual({ type: 'adaptive' });
    expect(p['cache_control']).toEqual({ type: 'ephemeral' });
    expect(p['messages'][1].content[0]).toEqual({ type: 'thinking', thinking: 't', signature: 'sig' });
    expect(p['messages'][2].content[0].content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
    const m = fromAnthropicMessage({
      content: [
        { type: 'text', text: 'Hi' },
        { type: 'tool_use', id: 'b', name: 'search', input: { query: 'x' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 3 },
    });
    expect(m.stopReason).toBe('tool_use');
    expect(m.usage).toEqual({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 });
  });

  it('builds OpenAI-compatible requests with images after tool messages', () => {
    const body = openAiRequestBody(req) as Record<string, any>;
    expect(body['reasoning_effort']).toBe('medium');
    const roles = body['messages'].map((m: { role: string }) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(body['messages'][4].content[1].image_url.url).toBe('data:image/png;base64,AAAA');
  });

  it('an error an OpenAI-compatible server reports in the stream is its reason, not a broken connection (FR-AI-33)', () => {
    const dec = (json: string) => () => createOpenAiStreamDecoder().push(json);
    expect(dec('{"error":{"message":"model not loaded","type":"invalid_request_error"}}')).toThrow(
      expect.objectContaining({ code: 'INTERNAL', message: 'The provider reported an error: model not loaded' }),
    );
    expect(dec('{"error":{"message":"slow down","code":429}}')).toThrow(expect.objectContaining({ code: 'RATE_LIMITED' }));
  });

  it('an OpenAI-compatible stream without a finish reason or [DONE] did not end: finish throws NETWORK (FR-AI-33)', () => {
    const cut = createOpenAiStreamDecoder();
    expect(cut.push('{"choices":[{"delta":{"content":"The deploy pipeline runs in three "}}]}')).toHaveLength(1);
    expect(() => cut.finish()).toThrow(expect.objectContaining({ code: 'NETWORK', retryable: true }));
    expect(() => createOpenAiStreamDecoder().finish()).toThrow(expect.objectContaining({ code: 'NETWORK' }));
    const done = createOpenAiStreamDecoder();
    done.push('{"choices":[{"delta":{"content":"Hi"}}]}');
    done.push('[DONE]');
    expect(done.finish().at(-1)).toMatchObject({ type: 'done', stopReason: 'end' });
  });

  it('decodes OpenAI-compatible streams with tool call fragments and usage', () => {
    const events: ModelStreamEvent[] = [];
    const dec = createOpenAiStreamDecoder();
    const sse = createSseReader((e) => events.push(...dec.push(e.data)));
    sse.push('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\r\n\r\n');
    sse.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"search","arguments":"{\\"qu"}}]}}]}\n\n');
    sse.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ery\\":\\"x\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n');
    sse.push(': keep-alive\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4}}\n\ndata: [DONE]\n\n');
    sse.end();
    events.push(...dec.finish());
    expect(
      events
        .filter((e) => e.type === 'text')
        .map((e) => (e as { text: string }).text)
        .join(''),
    ).toBe('Hello');
    const done = events.find((e) => e.type === 'done') as Extract<ModelStreamEvent, { type: 'done' }>;
    expect(done.stopReason).toBe('tool_use');
    expect(done.message.content[1]).toEqual({ type: 'tool_use', id: 'c1', name: 'search', input: { query: 'x' } });
    expect(done.usage).toEqual({ ...ZERO_USAGE, inputTokens: 10, outputTokens: 4 });
  });
});
