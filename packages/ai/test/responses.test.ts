import { describe, expect, it } from 'vitest';
import { anthropicRequestParams, createOpenAiResponsesDecoder, openAiResponsesBody, type ChatMessage, type ModelRequest, type ModelStreamEvent } from '../src';

/** OpenAI's Responses API (FR-AI-29, D-34): the request built from the neutral model, and the stream decoded back. */

const PNG = { mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' };
const REASONING = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Read the page first.' }], encrypted_content: 'gAAAA-secret' };

const conversation: ChatMessage[] = [
  { role: 'user', content: [{ type: 'text', text: 'Add the smoke test command.' }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Read the page first.', openai: { item: REASONING } },
      { type: 'text', text: 'Reading it.' },
      { type: 'tool_use', id: 'call_1', name: 'read_asset', input: { path: 'docs/a.png' } },
    ],
  },
  {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        toolUseId: 'call_1',
        isError: false,
        content: [
          { type: 'text', text: 'docs/a.png' },
          { type: 'image', ...PNG },
        ],
      },
    ],
  },
  // An Anthropic thinking block (another provider earlier in the conversation) is not sent to OpenAI.
  {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'x', signature: 'sig' },
      { type: 'tool_use', id: 'call_2', name: 'read_page', input: { path: 'docs/a.md' } },
    ],
  },
  { role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_2', isError: true, content: [{ type: 'text', text: 'Not found.' }] }] },
];

const request = (o: Partial<ModelRequest> = {}): ModelRequest => ({
  model: 'gpt-6-luna',
  system: 'You edit docs.',
  messages: conversation,
  tools: [{ name: 'read_page', description: 'Reads a page.', inputSchema: { $schema: 'x', type: 'object', properties: { path: { type: 'string' } } } }],
  maxTokens: 32_000,
  effort: 'high',
  cache: true,
  ...o,
});

describe('openAiResponsesBody', () => {
  it('sends the conversation as input items, stateless, with reasoning items sent back unchanged', () => {
    const body = openAiResponsesBody(request());
    expect(body).toMatchObject({
      model: 'gpt-6-luna',
      instructions: 'You edit docs.',
      stream: true,
      store: false,
      max_output_tokens: 32_000,
      reasoning: { effort: 'high', summary: 'auto' },
      // Regression: without it the reasoning items came back without their content, and the second request of every
      // tool loop was refused (stateless: OpenAI keeps nothing).
      include: ['reasoning.encrypted_content'],
      tools: [
        {
          type: 'function',
          name: 'read_page',
          description: 'Reads a page.',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
          strict: false,
        },
      ],
    });
    expect(body['input']).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Add the smoke test command.' }] },
      REASONING,
      { role: 'assistant', content: 'Reading it.' },
      { type: 'function_call', call_id: 'call_1', name: 'read_asset', arguments: '{"path":"docs/a.png"}' },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [
          { type: 'input_text', text: 'docs/a.png' },
          { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
        ],
      },
      { type: 'function_call', call_id: 'call_2', name: 'read_page', arguments: '{"path":"docs/a.md"}' },
      { type: 'function_call_output', call_id: 'call_2', output: 'Error: Not found.' },
    ]);
    expect(openAiResponsesBody(request({ effort: null, tools: [] }))).not.toHaveProperty('reasoning');
  });

  it('leaves out a reasoning item that came back without its encrypted content (OpenAI kept nothing to refer to)', () => {
    const { encrypted_content: _drop, ...bare } = REASONING;
    const req = request();
    const messages = req.messages.map((m) => ({
      ...m,
      content: m.content.map((b) => (b.type === 'thinking' && b.openai ? { ...b, openai: { ...b.openai, item: bare } } : b)),
    }));
    const input = openAiResponsesBody({ ...req, messages })['input'] as { type?: string }[];
    expect(input.some((i) => i.type === 'reasoning')).toBe(false);
  });

  it('Anthropic requests leave OpenAI reasoning out', () => {
    const params = anthropicRequestParams(request());
    const assistant = (params['messages'] as { role: string; content: { type: string }[] }[])[1]!;
    expect(assistant.content.map((b) => b.type)).toEqual(['text', 'tool_use']);
  });
});

describe('createOpenAiResponsesDecoder', () => {
  const feed = (events: readonly object[]) => {
    const d = createOpenAiResponsesDecoder();
    const out: ModelStreamEvent[] = [];
    for (const e of events) out.push(...d.push((e as { type: string }).type, JSON.stringify(e)));
    out.push(...d.finish());
    return out;
  };

  it('streams text and reasoning summaries, and ends with the complete output items and the usage', () => {
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'edit_page', arguments: '{"path":"docs/a.md"}', status: 'completed' };
    const events = feed([
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'Read the page ' },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'first.' },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Changing ' },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'it.' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 2, delta: '{"path"' },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { ...REASONING, status: 'completed' },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Changing it.', annotations: [] }] },
            call,
          ],
          usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 600 }, output_tokens: 80, output_tokens_details: { reasoning_tokens: 40 } },
        },
      },
    ]);
    expect(events.filter((e) => e.type === 'thinking').map((e) => (e as { text: string }).text)).toEqual(['Read the page ', 'first.']);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text)).toEqual(['Changing ', 'it.']);
    expect(events.find((e) => e.type === 'tool_use')).toEqual({ type: 'tool_use', id: 'call_9', name: 'edit_page', input: { path: 'docs/a.md' } });
    const done = events.at(-1) as Extract<ModelStreamEvent, { type: 'done' }>;
    expect(done.stopReason).toBe('tool_use');
    expect(done.usage).toEqual({ inputTokens: 400, outputTokens: 80, cacheReadTokens: 600, cacheWriteTokens: 0 });
    expect(done.message.content).toEqual([
      { type: 'thinking', thinking: 'Read the page first.', openai: { item: REASONING } },
      { type: 'text', text: 'Changing it.' },
      { type: 'tool_use', id: 'call_9', name: 'edit_page', input: { path: 'docs/a.md' } },
    ]);
    // What came back goes out again unchanged on the next request.
    expect(openAiResponsesBody(request({ messages: [done.message] }))['input']).toContainEqual(REASONING);
  });

  it('takes the finished items when the completed response lists none, and reads an incomplete answer as cut off', () => {
    const events = feed([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text: 'Half an ans' }] } },
      { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } },
    ]);
    const done = events.at(-1) as Extract<ModelStreamEvent, { type: 'done' }>;
    expect(done.stopReason).toBe('max_tokens');
    expect(done.message.content).toEqual([{ type: 'text', text: 'Half an ans' }]);
  });

  it('turns stream errors into GitEdit errors, and a stream without its end into a broken connection', () => {
    expect(() => feed([{ type: 'error', code: 'context_length_exceeded', message: 'Too long.' }])).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }));
    expect(() => feed([{ type: 'response.failed', response: { error: { code: 'server_error', message: 'Oops.' } } }])).toThrow(
      expect.objectContaining({ code: 'RATE_LIMITED', retryable: true }),
    );
    expect(() => feed([{ type: 'response.output_text.delta', delta: 'Hi' }])).toThrow(expect.objectContaining({ code: 'NETWORK' }));
    // Regression: an error OpenAI reported showed as "Can't reach api.openai.com, check your connection".
    expect(() => feed([{ type: 'error', code: 'invalid_request_error', message: 'Item rs_1 not found.' }])).toThrow(
      expect.objectContaining({ code: 'INTERNAL', message: 'api.openai.com reported an error: Item rs_1 not found.' }),
    );
  });
});
