import { afterEach, describe, expect, it, vi } from 'vitest';
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import type { ModelRequest, ModelStreamEvent, ProviderConfig } from '@gitedit/ai';
import { anthropicModelInfo, createAiProvider, toGitEditError, type AiProviderOptions } from '../src/host/ai-provider';

/**
 * The provider side in the host (FR-AI-29, FR-AI-33, NFR-07, #188): how provider failures become the errors the chat
 * shows, which of them are tried again and how long it waits, that a Stop ends a request wherever it is, and where the
 * API key goes. Every request goes to a fake `fetch`; no network. The happy paths of the OpenAI-compatible endpoints
 * are in `ai-mcp.test.ts`.
 */
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const REQUEST: ModelRequest = {
  model: 'm',
  system: 'S',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
  tools: [],
  maxTokens: 100,
  effort: null,
  cache: false,
};
const LOCAL: ProviderConfig = { kind: 'openai', endpoint: 'http://localhost:11434/v1', model: 'm' };
const REMOTE: ProviderConfig = { kind: 'openai', endpoint: 'https://llm.example.com/v1', model: 'm' };
const ANTHROPIC: ProviderConfig = { kind: 'anthropic', endpoint: null, model: 'claude-sonnet-5-5' };

const sse = (chunks: readonly object[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
const OK = () => sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);

function provider(fetch: AiProviderOptions['fetch'], o: Partial<AiProviderOptions> = {}) {
  return createAiProvider({ key: () => 'sk-ant-test', keyFor: async () => null, sleep: async () => {}, fetch, ...o });
}

async function streamed(p: ReturnType<typeof createAiProvider>, config: ProviderConfig, signal = new AbortController().signal) {
  const events: ModelStreamEvent[] = [];
  const err = await p
    .stream(config, REQUEST, signal, (e) => events.push(e))
    .then(() => null)
    .catch((e: unknown) => e);
  return { err: err as (GitEditError & { retryable?: boolean }) | null, events, retries: events.filter((e) => e.type === 'retry') };
}

describe('provider failures as the chat shows them (FR-AI-33, #188)', () => {
  const api = (status: number | undefined, body: object, headers: Record<string, string> = {}) =>
    APIError.generate(status, body, undefined, new Headers(headers)) as APIError;
  const apiBody = (type: string, message: string) => ({ type: 'error', error: { type, message } });

  it('maps Anthropic answers to what the user can do', () => {
    const cases: [APIError, string, RegExp | string][] = [
      [api(401, apiBody('authentication_error', 'invalid x-api-key')), 'AUTH_FAILED', 'Anthropic did not accept the API key. Check it in Settings › AI.'],
      [
        api(403, apiBody('permission_error', 'Your key may not use this model.')),
        'AUTH_FAILED',
        'Anthropic refused the request: Your key may not use this model.',
      ],
      [api(404, apiBody('not_found_error', 'model: claude-x')), 'NOT_FOUND', 'Anthropic does not know this model or address: model: claude-x'],
      [api(413, apiBody('request_too_large', 'Request exceeds the maximum size')), 'TOO_LARGE', 'The conversation is too long for the model.'],
      [
        api(400, apiBody('invalid_request_error', 'prompt is too long: 210000 tokens > 200000 maximum')),
        'TOO_LARGE',
        'The conversation is too long for the model.',
      ],
      [api(429, apiBody('rate_limit_error', 'slow down')), 'RATE_LIMITED', 'Anthropic limits the rate of requests right now.'],
      [
        api(429, apiBody('rate_limit_error', '0 requests per minute'), { 'x-should-retry': 'false' }),
        'PERMISSION_DENIED',
        'Anthropic refused the request: 0 requests per minute',
      ],
      [api(529, apiBody('overloaded_error', 'Overloaded')), 'RATE_LIMITED', 'Anthropic is busy right now.'],
      [api(500, apiBody('api_error', 'Internal')), 'RATE_LIMITED', 'Anthropic is busy right now.'],
      [api(408, {}), 'RATE_LIMITED', 'Anthropic is busy right now.'],
      [api(409, {}), 'RATE_LIMITED', 'Anthropic is busy right now.'],
      // An error event in the middle of a stream has no status.
      [new APIError(undefined, apiBody('overloaded_error', 'Overloaded'), undefined, new Headers()), 'RATE_LIMITED', 'Anthropic is busy right now.'],
      [api(400, apiBody('invalid_request_error', 'tools.0.name: bad')), 'INVALID_ARGUMENT', 'Anthropic refused the request: tools.0.name: bad'],
    ];
    for (const [e, code, message] of cases) expect(toGitEditError(e)).toMatchObject({ code, message });
    // Busy and rate limited may be tried again; a refusal may not.
    expect(toGitEditError(cases[5]![0]).retryable).toBe(true);
    expect(toGitEditError(cases[6]![0]).retryable).toBe(false);
  });

  it('maps connection failures, aborts and anything else', () => {
    expect(toGitEditError(new APIUserAbortError())).toMatchObject({ code: 'CANCELLED', message: 'Stopped.' });
    expect(toGitEditError(new APIConnectionTimeoutError())).toMatchObject({
      code: 'NETWORK',
      message: 'The provider did not answer in time.',
      retryable: true,
    });
    expect(toGitEditError(new APIConnectionError({ message: 'ECONNRESET' }))).toMatchObject({
      code: 'NETWORK',
      message: 'Could not reach Anthropic. Check the connection.',
    });
    expect(toGitEditError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toMatchObject({ code: 'CANCELLED' });
    expect(toGitEditError(new Error('socket hang up'))).toMatchObject({ code: 'NETWORK', message: 'socket hang up' });
    expect(toGitEditError('weird')).toMatchObject({ code: 'NETWORK', message: 'weird' });
    const own = new GitEditError('AUTH_REQUIRED', 'Add a key.');
    expect(toGitEditError(own)).toBe(own);
  });

  it('maps the error answers of OpenAI-compatible servers, whatever JSON shape they use', async () => {
    const answer = async (status: number, body: string) =>
      (
        await streamed(
          provider(async () => new Response(body, { status })),
          REMOTE,
        )
      ).err;
    expect(await answer(401, JSON.stringify({ error: { message: 'Incorrect API key provided.' } }))).toMatchObject({
      code: 'AUTH_FAILED',
      message: 'llm.example.com did not accept the API key: Incorrect API key provided.',
    });
    expect(await answer(403, JSON.stringify({ error: 'forbidden' }))).toMatchObject({
      code: 'AUTH_FAILED',
      message: 'llm.example.com did not accept the API key: forbidden',
    });
    expect(await answer(404, JSON.stringify({ detail: 'Model not found' }))).toMatchObject({
      code: 'NOT_FOUND',
      message: 'llm.example.com does not know this model or address: Model not found',
    });
    expect(await answer(400, JSON.stringify({ message: "This model's maximum context length is 8192 tokens" }))).toMatchObject({ code: 'TOO_LARGE' });
    expect(await answer(413, 'Payload Too Large')).toMatchObject({ code: 'TOO_LARGE' });
    expect(await answer(400, '<html>Bad Request</html>')).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'llm.example.com refused the request: llm.example.com answered 400.',
    });
    expect(await answer(429, JSON.stringify({ error: { message: 'Please add billing details.' } }))).toMatchObject({
      code: 'PERMISSION_DENIED',
      retryable: false,
    });
  });

  it('says the key was kept from a server it is not saved for, instead of blaming that server', async () => {
    const p = provider(async () => Response.json({ error: { message: 'Missing bearer token' } }, { status: 401 }), {
      keyBoundTo: async () => 'https://api.openai.com',
    });
    expect((await streamed(p, REMOTE)).err).toMatchObject({
      code: 'AUTH_REQUIRED',
      message: 'Your API key is saved for api.openai.com, so it was not sent to llm.example.com. To use it there, enter it again in Settings › AI.',
    });
    // The server the key is saved for refused it: that is a wrong key.
    const same = provider(async () => Response.json({ error: { message: 'bad key' } }, { status: 401 }), { keyBoundTo: async () => 'https://llm.example.com' });
    expect((await streamed(same, REMOTE)).err).toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('refuses an endpoint that is not a web address, or that carries a password', async () => {
    const fetch = vi.fn(async () => OK());
    const p = provider(fetch);
    for (const endpoint of ['localhost:11434', 'ftp://example.com/v1', 'https://ann:secret@llm.example.com/v1', '']) {
      const { err } = await streamed(p, { ...LOCAL, endpoint });
      expect(err).toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('where the OpenAI-compatible key goes (NFR-07, #188)', () => {
  it('sends the key only to the server it is saved for, and then follows no redirects', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const origins: string[] = [];
    const p = provider(
      async (url, init) => {
        seen.push({ url, init });
        return OK();
      },
      { keyFor: async (_k, origin) => (origins.push(origin), origin === 'https://llm.example.com' ? 'sk-secret-123' : null) },
    );
    await streamed(p, REMOTE);
    await streamed(p, LOCAL);
    expect(origins).toEqual(['https://llm.example.com', 'http://localhost:11434']);
    expect(new Headers(seen[0]!.init.headers).get('authorization')).toBe('Bearer sk-secret-123');
    expect(seen[0]!.init.redirect).toBe('error');
    expect(new Headers(seen[1]!.init.headers).get('authorization')).toBeNull();
    expect(seen[1]!.init.redirect).toBeUndefined();
  });
});

describe('trying again (FR-AI-33, #188)', () => {
  it('tries a busy server up to five times, then gives up with its reason', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetch = vi.fn(async () => Response.json({ error: { message: 'overloaded' } }, { status: 503 }));
    const waits: number[] = [];
    const { err, retries } = await streamed(provider(fetch, { sleep: async (ms) => void waits.push(ms) }), REMOTE);
    expect(err).toMatchObject({ code: 'RATE_LIMITED', message: 'llm.example.com is busy right now: overloaded' });
    expect(fetch).toHaveBeenCalledTimes(5);
    // Exponential waits from two seconds, each reported before it starts.
    expect(waits).toEqual([2000, 4000, 8000, 16000]);
    expect(retries).toEqual(
      waits.map((delayMs, i) => ({ type: 'retry', attempt: i + 2, maxAttempts: 5, delayMs, reason: 'llm.example.com is busy right now: overloaded' })),
    );
  });

  it('does not try again what waiting does not fix', async () => {
    for (const status of [400, 401, 404]) {
      const fetch = vi.fn(async () => new Response('{}', { status }));
      const { err, retries } = await streamed(provider(fetch), REMOTE);
      expect(isGitEditError(err)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retries).toEqual([]);
    }
    // A server elsewhere that can not be reached is a connection problem (the offline notice), not a busy one.
    const down = vi.fn(async () => Promise.reject(new TypeError('fetch failed')));
    const { err } = await streamed(provider(down), REMOTE);
    expect(err).toMatchObject({ code: 'NETWORK', message: 'Could not reach llm.example.com. Check the connection.', retryable: true });
    expect(down).toHaveBeenCalledTimes(1);
  });

  it('waits as long as Anthropic asks, and gives up when it asks for more than a minute', async () => {
    const limited = (headers: Record<string, string>) =>
      new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', ...headers },
      });
    const waitsFor = async (headers: Record<string, string>) => {
      const waits: number[] = [];
      let calls = 0;
      const p = provider(async () => (calls++ === 0 ? limited(headers) : limited({ 'x-should-retry': 'false' })), { sleep: async (ms) => void waits.push(ms) });
      const r = await streamed(p, ANTHROPIC);
      return { waits, err: r.err, calls };
    };
    expect((await waitsFor({ 'retry-after-ms': '1500' })).waits).toEqual([1500]);
    expect((await waitsFor({ 'retry-after': '3' })).waits).toEqual([3000]);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-20T10:00:00Z') });
    expect((await waitsFor({ 'retry-after': 'Sun, 20 Dec 2026 10:00:30 GMT' })).waits).toEqual([30_000]);
    vi.useRealTimers();
    const long = await waitsFor({ 'retry-after': '120' });
    expect(long.waits).toEqual([]);
    expect(long.calls).toBe(1);
    expect(long.err).toMatchObject({
      code: 'RATE_LIMITED',
      message: 'Anthropic limits the rate of requests right now. The provider asks to wait more than a minute.',
    });
  });

  it('never tries again once text arrived, so the chat does not show it twice', async () => {
    const events = [
      [
        'message_start',
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        },
      ],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The deploy runs ' } }],
      ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
    ] as const;
    const fetch = vi.fn(
      async () =>
        new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }),
    );
    const { err, events: seen, retries } = await streamed(provider(fetch), ANTHROPIC);
    expect(err).toMatchObject({ code: 'RATE_LIMITED' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(retries).toEqual([]);
    expect(seen.filter((e) => e.type === 'text')).toEqual([{ type: 'text', text: 'The deploy runs ' }]);
  });
});

describe('Stop ends a request wherever it is (FR-AI-34, #188)', () => {
  it('sends nothing for a request stopped before it started', async () => {
    const fetch = vi.fn(async () => OK());
    const ctrl = new AbortController();
    ctrl.abort();
    for (const config of [LOCAL, ANTHROPIC])
      expect((await streamed(provider(fetch), config, ctrl.signal)).err).toMatchObject({ code: 'CANCELLED', message: 'Stopped.' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a stop while the server is asked is a stop, not a connection problem', async () => {
    const ctrl = new AbortController();
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      ctrl.abort();
      throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError', signal: init.signal });
    });
    expect((await streamed(provider(fetch), REMOTE, ctrl.signal)).err).toMatchObject({ code: 'CANCELLED' });
    expect(fetch.mock.calls[0]![1].signal).toBe(ctrl.signal);
  });

  it('a stop while the answer arrives ends it without a done event', async () => {
    const ctrl = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'));
      },
      pull(c) {
        ctrl.abort();
        c.error(new DOMException('aborted', 'AbortError'));
      },
    });
    const { err, events } = await streamed(
      provider(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })),
      LOCAL,
      ctrl.signal,
    );
    expect(err).toMatchObject({ code: 'CANCELLED' });
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('a stop during a wait before trying again ends the wait at once', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const fetch = vi.fn(async () => new Response('{}', { status: 503 }));
    // The default wait (real time, cut short by the signal).
    const p = createAiProvider({ key: () => null, keyFor: async () => null, fetch });
    const done = p.stream(LOCAL, REQUEST, ctrl.signal, (e) => {
      if (e.type === 'retry') queueMicrotask(() => ctrl.abort());
    });
    await expect(done).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the default wait waits the time asked, then tries again', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let calls = 0;
    const p = createAiProvider({ key: () => null, keyFor: async () => null, fetch: async () => (calls++ === 0 ? new Response('{}', { status: 503 }) : OK()) });
    const events: ModelStreamEvent[] = [];
    const done = p.stream(LOCAL, REQUEST, new AbortController().signal, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toBe(2);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('a server that sends no body is a broken connection', async () => {
    const { err } = await streamed(
      provider(async () => new Response(null, { status: 200 })),
      LOCAL,
    );
    expect(err).toMatchObject({ code: 'NETWORK', message: 'The server sent no answer.' });
  });
});

describe('Anthropic (FR-AI-29, #188)', () => {
  const sseOf = (events: readonly (readonly [string, object])[]) =>
    new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

  it('streams text and tool calls from the official endpoint with the stored key only', async () => {
    const seen: { url: string; key: string | null }[] = [];
    const p = provider(async (url, init) => {
      seen.push({ url, key: new Headers(init.headers).get('x-api-key') });
      return sseOf([
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-5-5',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 5, output_tokens: 1 },
            },
          },
        ],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Read it first.' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading.' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 1 }],
        ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_page', input: {} } }],
        ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"docs/a.md"}' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 2 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    });
    const { err, events } = await streamed(p, ANTHROPIC);
    expect(err).toBeNull();
    expect(seen).toEqual([{ url: 'https://api.anthropic.com/v1/messages', key: 'sk-ant-test' }]);
    expect(events.map((e) => e.type)).toEqual(['thinking', 'text', 'tool_use', 'done']);
    expect(events[2]).toEqual({ type: 'tool_use', id: 'toolu_1', name: 'read_page', input: { path: 'docs/a.md' } });
    expect(events[3]).toMatchObject({ type: 'done', stopReason: 'tool_use' });
  });

  it('lists the models with what each can do', async () => {
    const p = provider(async (url) => {
      expect(url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models\?limit=100/);
      return Response.json({
        data: [
          {
            type: 'model',
            id: 'claude-sonnet-5-5',
            display_name: 'Claude Sonnet 5.5',
            created_at: '2026-01-01T00:00:00Z',
            max_input_tokens: 1_000_000,
            max_tokens: 64_000,
          },
        ],
        has_more: false,
        first_id: 'claude-sonnet-5-5',
        last_id: 'claude-sonnet-5-5',
      });
    });
    expect(await p.models(ANTHROPIC)).toEqual([
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: [], images: null, contextWindow: 1_000_000, maxOutput: 64_000 },
    ]);
  });

  it('reads the effort levels and image input a model offers', () => {
    const info = anthropicModelInfo({
      id: 'claude-opus-5-5',
      capabilities: {
        image_input: { supported: true },
        effort: { supported: true, low: { supported: true }, high: { supported: true }, max: { supported: false } },
      },
    });
    expect(info).toMatchObject({ id: 'claude-opus-5-5', efforts: ['low', 'high'], images: true, contextWindow: null, maxOutput: null });
    expect(info.name).not.toBe('');
    // Effort not offered: no levels, whatever the entries say.
    expect(
      anthropicModelInfo({ id: 'x', capabilities: { effort: { supported: false, low: { supported: true } }, image_input: { supported: false } } }),
    ).toMatchObject({
      efforts: [],
      images: false,
    });
  });

  it('Test connection names a model Anthropic does not offer, and a key it refuses', async () => {
    const missing = provider(async () => Response.json({ type: 'error', error: { type: 'not_found_error', message: 'model: claude-x' } }, { status: 404 }));
    expect(await missing.test({ ...ANTHROPIC, model: 'claude-x' })).toEqual({
      ok: false,
      tools: null,
      images: null,
      message: 'Anthropic does not offer the model claude-x. Choose another one.',
    });
    const refused = provider(async () =>
      Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 }),
    );
    expect((await refused.test(ANTHROPIC)).message).toBe('Anthropic did not accept the API key. Check it in Settings › AI.');
    const noKey = createAiProvider({ key: () => null, keyFor: async () => null, fetch: async () => OK() });
    await expect(noKey.test(ANTHROPIC)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('Test connection says whether the model used the test tool', async () => {
    const message = (content: object[]) => ({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    const answering = (content: object[]) =>
      provider(async (url) =>
        url.includes('/v1/models/')
          ? Response.json({
              type: 'model',
              id: 'claude-sonnet-5-5',
              display_name: 'Claude Sonnet 5.5',
              created_at: '2026-01-01T00:00:00Z',
              capabilities: { image_input: { supported: true } },
            })
          : Response.json(message(content)),
      );
    expect(await answering([{ type: 'tool_use', id: 't1', name: 'ping', input: { ok: true } }]).test(ANTHROPIC)).toEqual({
      ok: true,
      tools: true,
      images: true,
      message: 'Connected',
    });
    expect(await answering([{ type: 'text', text: 'pong' }]).test(ANTHROPIC)).toEqual({
      ok: true,
      tools: false,
      images: true,
      message: 'Connected, but the model did not use the test tool.',
    });
  });
});

describe('OpenAI-compatible model lists and tests (FR-AI-29, #188)', () => {
  it('asks Ollama what each local model can do', async () => {
    const shown: unknown[] = [];
    const p = provider(async (url, init) => {
      if (url.endsWith('/models'))
        return Response.json({
          data: [{ id: 'llava' }, { id: 'qwen3' }, { id: 'tiny' }, { id: 'nomic-embed-text' }],
          models: [{ name: 'qwen3' }, { model: 'gemma' }],
        });
      const model = (JSON.parse(String(init.body)) as { model: string }).model;
      shown.push(model);
      if (model === 'llava') return Response.json({ capabilities: ['completion', 'vision'], model_info: { 'llama.context_length': 4096 } });
      if (model === 'qwen3') return Response.json({ capabilities: ['completion', 'tools', 'thinking'], model_info: {} });
      if (model === 'tiny') return new Response('not json', { headers: { 'content-type': 'text/plain' } });
      return Response.json({ license: 'x' });
    });
    const models = await p.models(LOCAL);
    // Embedding models are not chat models; a model listed twice is listed once.
    expect(models.map((m) => m.id)).toEqual(['llava', 'qwen3', 'tiny', 'gemma']);
    expect(shown.sort()).toEqual(['gemma', 'llava', 'qwen3', 'tiny']);
    expect(models.map((m) => [m.id, m.images, m.contextWindow, m.efforts])).toEqual([
      ['llava', true, 4096, []],
      ['qwen3', false, null, ['low', 'medium', 'high']],
      ['tiny', null, null, []],
      ['gemma', null, null, []],
    ]);
  });

  it('does not ask other servers what their models can do, and reads a list it can not parse as empty', async () => {
    const urls: string[] = [];
    const p = provider(async (url) => (urls.push(url), new Response('not json')));
    expect(await p.models(REMOTE)).toEqual([]);
    expect(urls).toEqual(['https://llm.example.com/v1/models']);
  });

  it('Test connection with a model says whether it used the tool, and warns about a small context', async () => {
    const answering = (body: () => Response) =>
      provider(async (url) =>
        url.endsWith('/models')
          ? Response.json({ data: [{ id: 'm' }] })
          : url.endsWith('/api/show')
            ? Response.json({ capabilities: ['completion'], model_info: { 'q.context_length': 8192 } })
            : body(),
      );
    const tool = () =>
      sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ping', arguments: '{"ok":true}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    expect(await answering(tool).test(LOCAL)).toEqual({
      ok: true,
      tools: true,
      images: false,
      message: 'Connected. This model reads at most 8,192 tokens; set a larger context on the server for longer pages.',
    });
    expect(await answering(OK).test(LOCAL)).toMatchObject({ ok: true, tools: false, message: 'Connected, but the model did not call the test tool.' });
    expect(await answering(() => new Response('{}', { status: 404 })).test(LOCAL)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/does not know this model/),
    });
    const listed = provider(async () => Response.json({ data: [{ id: 'm' }] }));
    expect((await listed.test({ ...REMOTE, model: '' })).message).toBe('Choose a model first.');
  });
});

describe('GitHub Copilot and Codex (D-42, #188)', () => {
  it('go to their runtimes with the chosen model, and are unsupported where there are none', async () => {
    const config: ProviderConfig = { kind: 'copilot', endpoint: null, model: 'gpt-6' };
    const none = provider(async () => OK());
    expect((await streamed(none, config)).err).toMatchObject({ code: 'UNSUPPORTED' });
    await expect(none.models(config)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(await none.test(config)).toEqual({ ok: false, tools: null, images: null, message: 'GitHub Copilot and Codex are not available here.' });
    const accounts = {
      stream: vi.fn(async () => {}),
      models: vi.fn(async () => []),
      test: vi.fn(async () => Promise.reject(new GitEditError('AUTH_REQUIRED', 'Sign in to GitHub Copilot.'))),
    };
    const p = provider(async () => OK(), { accounts });
    await p.stream(config, REQUEST, new AbortController().signal, () => {});
    expect(accounts.stream).toHaveBeenCalledWith('copilot', { ...REQUEST, model: 'gpt-6' }, expect.any(AbortSignal), expect.any(Function));
    await p.models(config);
    expect(accounts.models).toHaveBeenCalledWith('copilot', undefined);
    expect(await p.test(config)).toEqual({ ok: false, tools: null, images: null, message: 'Sign in to GitHub Copilot.' });
  });
});
