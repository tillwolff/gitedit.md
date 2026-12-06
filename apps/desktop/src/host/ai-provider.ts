import Anthropic, { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import {
  anthropicRequestParams,
  createOpenAiResponsesDecoder,
  createOpenAiStreamDecoder,
  createSseReader,
  effortFor,
  endpointProblem,
  fromAnthropicMessage,
  knownEfforts,
  modelDisplayName,
  openAiRequestBody,
  openAiResponsesBody,
  type ConnectionTest,
  type Effort,
  type ModelInfo,
  type ModelRequest,
  type ModelStreamEvent,
  type ProviderConfig,
} from '@gitedit/ai';
import type { AccountProviders } from './ai-account-providers';

/**
 * The provider side of the AI features (FR-AI-29, FR-AI-33), in the host process: the API key never leaves it
 * (main encrypts it with the OS keychain and hands it over on the main connection; renderers only see a hint).
 *
 * - **Anthropic** through `@anthropic-ai/sdk`, configured explicitly (no `ANTHROPIC_*` environment variables reach it,
 *   the official endpoint only) on Chromium's network stack (system proxy and certificates). The SDK's own retries are
 *   off: {@link withRetries} retries busy and rate-limited answers (408/409/429/5xx, `overloaded_error`, dropped
 *   connections) up to 5 attempts, honouring `retry-after`, and reports each wait as a `retry` event; nothing is
 *   retried once text was streamed (the chat would show it twice), and a wait of more than a minute gives up.
 * - **OpenAI-compatible** endpoints (Ollama, LM Studio, vLLM, …) with plain `fetch` and the SSE decoders of
 *   `@gitedit/ai`: Chat Completions, and OpenAI's Responses API for `api.openai.com` (its reasoning models use tools
 *   while they reason only there, its pro and codex models answer only there; D-34). The key is sent only when one is
 *   stored. A refused connection to this computer is not retried ("Is the server running?"). A request field the
 *   server refuses is left out from then on (see `refused`).
 *
 * - **GitHub Copilot and Codex** (D-42) through their runtimes, with the user's own account: {@link AccountProviders}
 *   (downloaded on first sign-in, one runtime session per conversation). They retry by themselves, so the host does not.
 *
 * Errors are `GitEditError`s the chat maps to its notices: `AUTH_REQUIRED` (no key, not signed in), `AUTH_FAILED`,
 * `NETWORK`, `TOO_LARGE`, `RATE_LIMITED`, `PERMISSION_DENIED` (no credit or plan limit), `NOT_FOUND` (unknown model),
 * `CANCELLED`.
 */
export interface AiProviderOptions {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** The stored API key of a key provider, or `null` (each provider has its own, D-42). */
  readonly key: (provider: 'anthropic' | 'openai') => string | null;
  /** The OpenAI-compatible key for a request to `origin`: `null` when the key is for another server (`ai-key-origin.ts`). */
  readonly keyFor: (provider: 'openai', origin: string) => Promise<string | null>;
  /** The server the OpenAI-compatible key is for, `null` when it is not bound to one yet (`ai-key-origin.ts`). */
  readonly keyBoundTo?: (provider: 'openai') => Promise<string | null>;
  /** GitHub Copilot and Codex; without them those providers are `UNSUPPORTED`. */
  readonly accounts?: Pick<AccountProviders, 'stream' | 'models' | 'test'>;
  readonly log?: (message: string, err?: unknown) => void;
  /** Waits between retries (tests). Default: real time, aborted by the signal. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface AiProvider {
  /** One streamed request; `onEvent` gets `retry`, `text`, `thinking`, `tool_use` and finally `done`. */
  stream(config: ProviderConfig, request: ModelRequest, signal: AbortSignal, onEvent: (event: ModelStreamEvent) => void): Promise<void>;
  models(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]>;
  test(config: ProviderConfig): Promise<ConnectionTest>;
}

const MAX_ATTEMPTS = 5;
const MAX_WAIT_MS = 60_000;
const ANTHROPIC_BASE = 'https://api.anthropic.com';
const TOO_LONG = /prompt is too long|context length|maximum context|context_length_exceeded|too many tokens|input is too long/i;

export function createAiProvider(o: AiProviderOptions): AiProvider {
  const sleep =
    o.sleep ??
    ((ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(cancelled());
        const t = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(t);
          reject(cancelled());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }));

  const anthropic = (): Anthropic => {
    const apiKey = o.key('anthropic');
    if (!apiKey) throw new GitEditError('AUTH_REQUIRED', 'Add your Anthropic API key in Settings › AI.');
    return new Anthropic({
      apiKey,
      authToken: null,
      baseURL: ANTHROPIC_BASE,
      fetch: (url, init) => o.fetch(String(url), init ?? {}),
      maxRetries: 0,
      timeout: 120_000,
      logLevel: 'warn',
      dangerouslyAllowBrowser: false,
    });
  };

  /** Runs `attempt` again while the provider is busy, reporting each wait (FR-AI-33). */
  async function withRetries<T>(
    signal: AbortSignal,
    onEvent: ((e: ModelStreamEvent) => void) | null,
    attempt: (streamed: () => void) => Promise<T>,
  ): Promise<T> {
    for (let n = 1; ; n++) {
      let streamed = false;
      try {
        return await attempt(() => {
          streamed = true;
        });
      } catch (err) {
        if (signal.aborted) throw cancelled();
        const e = toGitEditError(err);
        const delay = retryDelay(err, n);
        // Only a busy or rate-limited provider is tried again (what the chat's "busy" notice says); a connection
        // that fails shows the offline notice at once.
        if (e.code !== 'RATE_LIMITED' || streamed || n >= MAX_ATTEMPTS || delay === null) throw e;
        if (delay > MAX_WAIT_MS) throw new GitEditError('RATE_LIMITED', `${e.message} The provider asks to wait more than a minute.`, { cause: err });
        onEvent?.({ type: 'retry', attempt: n + 1, maxAttempts: MAX_ATTEMPTS, delayMs: delay, reason: e.message });
        await sleep(delay, signal);
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ Anthropic

  async function anthropicStream(config: ProviderConfig, request: ModelRequest, signal: AbortSignal, onEvent: (e: ModelStreamEvent) => void): Promise<void> {
    const client = anthropic();
    const params = anthropicRequestParams({ ...request, model: config.model });
    await withRetries(signal, onEvent, async (streamed) => {
      const stream = client.messages.stream(params as unknown as Anthropic.MessageStreamParams, { signal });
      stream.on('text', (delta) => {
        if (!delta) return;
        streamed();
        onEvent({ type: 'text', text: delta });
      });
      stream.on('thinking', (delta) => {
        if (!delta) return;
        streamed();
        onEvent({ type: 'thinking', text: delta });
      });
      const message = await stream.finalMessage();
      const done = fromAnthropicMessage(message as unknown as Parameters<typeof fromAnthropicMessage>[0]);
      for (const b of done.message.content) if (b.type === 'tool_use') onEvent({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
      onEvent({ type: 'done', ...done });
    });
  }

  async function anthropicModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const client = anthropic();
    const ctrl = signal ?? new AbortController().signal;
    return withRetries(ctrl, null, async () => {
      const out: ModelInfo[] = [];
      for await (const m of client.models.list({ limit: 100 }, { signal: ctrl })) out.push(anthropicModelInfo(m));
      return out;
    });
  }

  async function anthropicTest(config: ProviderConfig): Promise<ConnectionTest> {
    const client = anthropic();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60_000);
    try {
      let info: ModelInfo | null = null;
      try {
        info = anthropicModelInfo(await client.models.retrieve(config.model, {}, { signal: ctrl.signal }));
      } catch (err) {
        const e = toGitEditError(err);
        if (e.code !== 'NOT_FOUND') throw e;
        return { ok: false, tools: null, images: null, message: `Anthropic does not offer the model ${config.model}. Choose another one.` };
      }
      // A tiny request with one tool the model is asked to use (`auto`: forcing a tool is refused with thinking on).
      const effort = effortFor(info.efforts, 'low');
      const params = anthropicRequestParams({
        model: config.model,
        system: 'You are testing a connection. Call the tool once.',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Call the ping tool with ok set to true.' }] }],
        tools: [
          {
            name: 'ping',
            description: 'Reports that the connection works.',
            inputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
          },
        ],
        maxTokens: 1024,
        effort,
        cache: false,
      });
      const msg = await client.messages.create(params as unknown as Anthropic.MessageCreateParamsNonStreaming, { signal: ctrl.signal });
      const used = msg.content.some((b) => b.type === 'tool_use');
      return {
        ok: true,
        tools: used,
        images: info.images,
        message: used ? 'Connected' : 'Connected, but the model did not use the test tool.',
      };
    } catch (err) {
      return { ok: false, tools: null, images: null, message: toGitEditError(err).message };
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------------------------------------------ OpenAI-compatible

  const base = (config: ProviderConfig): string => {
    const endpoint = (config.endpoint ?? '').trim();
    const problem = endpointProblem(endpoint);
    if (problem) throw new GitEditError('INVALID_ARGUMENT', problem);
    return endpoint.replace(/\/+$/, '');
  };
  /**
   * What an OpenAI-compatible server refused once, per endpoint and model, so later requests leave it out at once:
   * OpenAI's newer models take only `max_completion_tokens` (OpenAI's own endpoint gets it from the start), servers
   * without a reasoning setting refuse `reasoning_effort`, and models that reason by default use tools on this endpoint
   * only with `reasoning_effort: 'none'` (OpenAI's GPT-6 models).
   */
  const refused = new Map<string, Shape>();
  const shapeOf = (config: ProviderConfig, url: string) =>
    refused.get(`${url}|${config.model}`) ?? (new URL(url).hostname === 'api.openai.com' ? { completionTokens: true as const } : {});
  /**
   * Headers and redirect mode of a request to `url` (NFR-07): the key only when it is for that server, and then no
   * redirects, which would take the key to wherever the server (or an open redirect on it) points.
   */
  const keyed = async (url: string): Promise<Pick<RequestInit, 'headers' | 'redirect'>> => {
    const key = await o.keyFor('openai', new URL(url).origin);
    const accept = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    return key ? { headers: { ...accept, authorization: `Bearer ${key}` }, redirect: 'error' } : { headers: accept };
  };

  async function openAiFetch(url: string, init: Omit<RequestInit, 'headers' | 'signal' | 'redirect'>, signal: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await o.fetch(url, { ...init, ...(await keyed(url)), signal });
    } catch (err) {
      if (signal.aborted) throw cancelled();
      const local = isLocal(url);
      throw new GitEditError(
        'NETWORK',
        local ? `Could not reach ${new URL(url).host}. Is the server running?` : `Could not reach ${new URL(url).host}. Check the connection.`,
        { cause: err, retryable: !local },
      );
    }
    if (!res.ok) {
      const err = await httpError(res, new URL(url).host);
      // The saved key went to another server: say so, rather than that this one refused a key it never got.
      const boundTo = err.code === 'AUTH_FAILED' ? await o.keyBoundTo?.('openai') : null;
      if (boundTo && boundTo !== new URL(url).origin) {
        throw new GitEditError(
          'AUTH_REQUIRED',
          `Your API key is saved for ${new URL(boundTo).host}, so it was not sent to ${new URL(url).host}. To use it there, enter it again in Settings › AI.`,
        );
      }
      throw err;
    }
    return res;
  }

  async function openAiStream(config: ProviderConfig, request: ModelRequest, signal: AbortSignal, onEvent: (e: ModelStreamEvent) => void): Promise<void> {
    const responses = isOpenAiApi(base(config));
    const url = `${base(config)}/${responses ? 'responses' : 'chat/completions'}`;
    const req = { ...request, model: config.model };
    const body = responses ? openAiResponsesBody(req) : openAiRequestBody(req);
    const memo = `${url}|${config.model}`;
    await withRetries(signal, onEvent, async (streamed) => {
      let res: Response | null = null;
      for (let attempt = 0; res === null; attempt++) {
        const shape = shapeOf(config, url);
        const sent = shapedBody(body, shape);
        try {
          res = await openAiFetch(url, { method: 'POST', body: JSON.stringify(sent) }, signal);
        } catch (err) {
          // A field the server refused: send the request once more without it, and from now on.
          const fix = attempt < 2 ? refusedField(err, sent) : null;
          if (!fix) throw err;
          refused.set(memo, { ...shape, ...fix });
        }
      }
      const decoder = responses ? createOpenAiResponsesDecoder() : chatDecoder();
      let failure: unknown = null;
      const emit = (events: ModelStreamEvent[]) => {
        for (const e of events) {
          if (e.type === 'text' || e.type === 'thinking') streamed();
          onEvent(e);
        }
      };
      const sse = createSseReader((ev) => {
        if (failure) return;
        try {
          emit(decoder.push(ev.event, ev.data));
        } catch (err) {
          failure = err;
        }
      });
      if (!res.body) throw new GitEditError('NETWORK', 'The server sent no answer.', { retryable: true });
      const reader = res.body.getReader();
      const text = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          sse.push(text.decode(value, { stream: true }));
          if (failure) throw failure;
        }
        sse.push(text.decode());
        sse.end();
        if (failure) throw failure;
      } catch (err) {
        if (signal.aborted) throw cancelled();
        throw isGitEditError(err) ? err : new GitEditError('NETWORK', 'The connection broke while the answer arrived.', { cause: err, retryable: true });
      } finally {
        reader.releaseLock();
      }
      emit(decoder.finish());
    });
  }

  async function openAiModels(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]> {
    const s = signal ?? new AbortController().signal;
    const url = `${base(config)}/models`;
    const res = await openAiFetch(url, { method: 'GET' }, s);
    const json = (await res.json().catch(() => null)) as {
      data?: { id?: unknown; created?: unknown }[];
      models?: { name?: unknown; model?: unknown }[];
    } | null;
    const listed = (json?.data ?? [])
      .map((m) => ({ id: m.id, created: typeof m.created === 'number' ? m.created : 0 }))
      .concat((json?.models ?? []).map((m) => ({ id: m.model ?? m.name, created: 0 })));
    // Newest first (OpenAI lists over a hundred models in no order); the first is the default for a new setup.
    listed.sort((a, b) => b.created - a.created);
    const official = isOpenAiApi(url);
    const out: ModelInfo[] = [];
    for (const { id } of listed)
      if (typeof id === 'string' && id && !NOT_CHAT.test(id) && !(official && OPENAI_NOT_CHAT.test(id)) && !out.some((m) => m.id === id)) {
        // OpenAI's reasoning models take an effort, and need room to reason before they answer (their docs: 25,000+).
        const reasoning = official && OPENAI_REASONING.test(id) && !/chat/.test(id);
        out.push({ id, name: id, efforts: reasoning ? [...EFFORTS] : [], images: null, contextWindow: null, maxOutput: reasoning ? 32_000 : null });
      }
    // Ollama tells what a model can do (`/api/show`); other servers keep "unknown".
    if (isLocal(url) && out.length <= 50) {
      const origin = new URL(url).origin;
      await Promise.all(
        out.map(async (m, i) => {
          const caps = await ollamaCapabilities(origin, m.id, s).catch(() => null);
          if (caps) out[i] = { ...m, images: caps.vision, contextWindow: caps.context, efforts: caps.thinking ? ['low', 'medium', 'high'] : [] };
        }),
      );
    }
    return out;
  }

  async function ollamaCapabilities(
    origin: string,
    model: string,
    signal: AbortSignal,
  ): Promise<{ vision: boolean; thinking: boolean; context: number | null } | null> {
    const res = await o.fetch(`${origin}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      signal,
    });
    if (!res.ok || !/json/i.test(res.headers.get('content-type') ?? '')) return null;
    const json = (await res.json()) as { capabilities?: unknown; model_info?: Record<string, unknown> };
    if (!Array.isArray(json.capabilities)) return null;
    const caps = json.capabilities as unknown[];
    const ctxKey = Object.keys(json.model_info ?? {}).find((k) => k.endsWith('.context_length'));
    const ctx = ctxKey ? json.model_info![ctxKey] : null;
    return { vision: caps.includes('vision'), thinking: caps.includes('thinking'), context: typeof ctx === 'number' ? ctx : null };
  }

  async function openAiTest(config: ProviderConfig): Promise<ConnectionTest> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60_000);
    try {
      // No model to test with (the server listed none, or could not be reached): the listing says which.
      if (!config.model) {
        const listed = await openAiModels(config, ctrl.signal);
        return {
          ok: false,
          tools: null,
          images: null,
          message: listed.length ? 'Choose a model first.' : 'The server lists no models. Load a model there first.',
        };
      }
      const models = await openAiModels(config, ctrl.signal).catch(() => [] as ModelInfo[]);
      const info = models.find((m) => m.id === config.model) ?? null;
      let usedTool = false;
      await openAiStream(
        config,
        {
          model: config.model,
          system: 'You are testing a connection. Call the tool once.',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Call the ping tool with ok set to true.' }] }],
          tools: [
            {
              name: 'ping',
              description: 'Reports that the connection works.',
              inputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
            },
          ],
          // Reasoning models think before the call: room for that, or the test reports no tool use.
          maxTokens: 2048,
          effort: null,
          cache: false,
        },
        ctrl.signal,
        (e) => {
          if (e.type === 'tool_use' || (e.type === 'done' && e.message.content.some((b) => b.type === 'tool_use'))) usedTool = true;
        },
      );
      const small = info?.contextWindow !== null && info?.contextWindow !== undefined && info.contextWindow < 32_000;
      return {
        ok: true,
        tools: usedTool,
        images: info?.images ?? null,
        message: usedTool
          ? small
            ? `Connected. This model reads at most ${info!.contextWindow!.toLocaleString('en-US')} tokens; set a larger context on the server for longer pages.`
            : 'Connected'
          : 'Connected, but the model did not call the test tool.',
      };
    } catch (err) {
      return { ok: false, tools: null, images: null, message: toGitEditError(err).message };
    } finally {
      clearTimeout(timer);
    }
  }

  const accounts = () => {
    if (!o.accounts) throw new GitEditError('UNSUPPORTED', 'GitHub Copilot and Codex are not available here.');
    return o.accounts;
  };

  return {
    async stream(config, request, signal, onEvent) {
      if (signal.aborted) throw cancelled();
      switch (config.kind) {
        case 'anthropic':
          return anthropicStream(config, request, signal, onEvent);
        case 'openai':
          return openAiStream(config, request, signal, onEvent);
        default:
          return accounts().stream(config.kind, { ...request, model: config.model }, signal, onEvent);
      }
    },
    async models(config, signal) {
      switch (config.kind) {
        case 'anthropic':
          return anthropicModels(signal);
        case 'openai':
          return openAiModels(config, signal);
        default:
          return accounts().models(config.kind, signal);
      }
    },
    async test(config) {
      switch (config.kind) {
        case 'anthropic':
          return anthropicTest(config);
        case 'openai':
          return openAiTest(config);
        default:
          try {
            return await accounts().test(config.kind, config.model);
          } catch (err) {
            return { ok: false, tools: null, images: null, message: toGitEditError(err).message };
          }
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------- helpers

function cancelled(): GitEditError {
  return new GitEditError('CANCELLED', 'Stopped.');
}

/**
 * Models that never answer a chat: embeddings, speech, transcription, images, video, moderation and realtime audio
 * (OpenAI's `/models` lists them all next to the chat models; Ollama's embedding models too).
 */
const NOT_CHAT = /embed|(^|[-_.:/])(tts|whisper|transcribe|dall-e|image|sora|moderation|realtime|audio|babbage|davinci)([-_.:/]|$)/i;

/** OpenAI's own models without a chat: live voice. */
const OPENAI_NOT_CHAT = /(^|[-_.])live([-_.]|$)/;
/** OpenAI's reasoning models (o-series, GPT-5 and later; their `chat` variants do not reason). */
const OPENAI_REASONING = /^(o\d|gpt-([5-9]|\d\d))/;

/** OpenAI's own API, which gets the Responses API. */
function isOpenAiApi(url: string): boolean {
  try {
    return new URL(url).hostname === 'api.openai.com';
  } catch {
    return false;
  }
}

/** Chat Completions' decoder with the Responses decoder's signature. */
function chatDecoder(): { push(event: string, data: string): ModelStreamEvent[]; finish(): ModelStreamEvent[] } {
  const d = createOpenAiStreamDecoder();
  return { push: (_event, data) => d.push(data), finish: () => d.finish() };
}

/** The request body as this server takes it (see `refused`). */
interface Shape {
  readonly completionTokens?: true;
  readonly noReasoning?: true;
  readonly reasoningNone?: true;
  /** Responses API: reasoning without a summary (an organization OpenAI has not verified gets none). */
  readonly noSummary?: true;
}

function shapedBody(body: Record<string, unknown>, shape: Shape): Record<string, unknown> {
  let out = body;
  if (shape.completionTokens && 'max_tokens' in out) {
    const { max_tokens: tokens, ...rest } = out;
    out = { ...rest, max_completion_tokens: tokens };
  }
  if (shape.noReasoning && ('reasoning_effort' in out || 'reasoning' in out)) {
    const { reasoning_effort: _drop, reasoning: _drop2, ...rest } = out;
    out = rest;
  }
  if (shape.noSummary && out['reasoning'] && typeof out['reasoning'] === 'object') {
    const { summary: _drop, ...reasoning } = out['reasoning'] as Record<string, unknown>;
    out = { ...out, reasoning };
  }
  if (shape.reasoningNone) out = { ...out, reasoning_effort: 'none' };
  return out;
}

/** The field a refusal is about, when sending the request another way may work (see `refused`). */
function refusedField(err: unknown, sent: Record<string, unknown>): Partial<Shape> | null {
  if (!isGitEditError(err) || err.code !== 'INVALID_ARGUMENT') return null;
  if ('max_tokens' in sent && /max_completion_tokens/.test(err.message)) return { completionTokens: true };
  if (sent['reasoning_effort'] !== 'none' && /reasoning_effort to ['"]?none/i.test(err.message)) return { reasoningNone: true };
  if ('reasoning_effort' in sent && sent['reasoning_effort'] !== 'none' && /reasoning/i.test(err.message)) return { noReasoning: true };
  const reasoning = sent['reasoning'] as Record<string, unknown> | undefined;
  if (reasoning && 'summary' in reasoning && /summar/i.test(err.message)) return { noSummary: true };
  if (reasoning && /reasoning/i.test(err.message)) return { noReasoning: true };
  return null;
}

function isLocal(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
  } catch {
    return false;
  }
}

/** What OpenAI's reasoning models and Ollama's thinking models take (their lists don't say per model). */
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];

/** The SDK's model entry → {@link ModelInfo} (capabilities may be missing on older entries). */
export function anthropicModelInfo(m: {
  readonly id: string;
  readonly display_name?: string | null;
  readonly max_input_tokens?: number | null;
  readonly max_tokens?: number | null;
  readonly capabilities?: unknown;
}): ModelInfo {
  const caps = (m.capabilities ?? null) as {
    image_input?: { supported?: boolean };
    /** `{ supported, low: { supported }, …, max: { supported } }` */
    effort?: { readonly supported?: boolean; readonly [level: string]: { readonly supported?: boolean } | boolean | null | undefined };
  } | null;
  // Every level the model offers (low to max on the newest models, FR-AI-30).
  const effort = caps?.effort;
  const levels = effort?.supported
    ? Object.keys(effort).filter((k) => {
        const v = effort[k];
        return typeof v === 'object' && v?.supported === true;
      })
    : [];
  const efforts = knownEfforts(levels);
  return {
    id: m.id,
    name: m.display_name || modelDisplayName(m.id),
    efforts,
    images: caps?.image_input ? caps.image_input.supported === true : null,
    contextWindow: m.max_input_tokens ?? null,
    maxOutput: m.max_tokens ?? null,
  };
}

/** How long to wait before attempt `n + 1`, or `null` when the error is not worth another try. */
function retryDelay(err: unknown, n: number): number | null {
  const headers = err instanceof APIError ? err.headers : null;
  if (headers && headers.get?.('x-should-retry') === 'false') return null;
  const ms = Number(headers?.get?.('retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return ms;
  const s = headers?.get?.('retry-after');
  if (s) {
    const secs = Number(s);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(s);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  const exp = 2000 * 2 ** (n - 1);
  return Math.round(exp * (0.8 + Math.random() * 0.4));
}

/** Any provider failure → the `GitEditError` the chat understands. */
export function toGitEditError(err: unknown): GitEditError {
  if (isGitEditError(err)) return err;
  if (err instanceof APIUserAbortError) return cancelled();
  if (err instanceof APIConnectionTimeoutError) return new GitEditError('NETWORK', 'The provider did not answer in time.', { cause: err, retryable: true });
  if (err instanceof APIConnectionError)
    return new GitEditError('NETWORK', 'Could not reach Anthropic. Check the connection.', { cause: err, retryable: true });
  if (err instanceof APIError) {
    const message = apiMessage(err);
    const type = (err.error as { error?: { type?: string } } | undefined)?.error?.type ?? (err as { type?: string }).type ?? '';
    const status = err.status;
    if (status === 401) return new GitEditError('AUTH_FAILED', 'Anthropic did not accept the API key. Check it in Settings › AI.', { cause: err });
    if (status === 403) return new GitEditError('AUTH_FAILED', `Anthropic refused the request: ${message}`, { cause: err });
    if (status === 404) return new GitEditError('NOT_FOUND', `Anthropic does not know this model or address: ${message}`, { cause: err });
    if (status === 413 || (status === 400 && TOO_LONG.test(message)))
      return new GitEditError('TOO_LARGE', 'The conversation is too long for the model.', { cause: err });
    if (status === 429 || type === 'rate_limit_error') {
      // A limit Anthropic says not to wait for (one set for the workspace in the Console, such as 0 requests per minute
      // for a model) is no busy provider: its own words say what to change.
      if (err.headers?.get?.('x-should-retry') === 'false')
        return new GitEditError('PERMISSION_DENIED', `Anthropic refused the request: ${message}`, { cause: err });
      return new GitEditError('RATE_LIMITED', 'Anthropic limits the rate of requests right now.', { cause: err, retryable: true });
    }
    if (
      status === 408 ||
      status === 409 ||
      (status !== undefined && status >= 500) ||
      type === 'overloaded_error' ||
      type === 'api_error' ||
      type === 'timeout_error'
    )
      return new GitEditError('RATE_LIMITED', 'Anthropic is busy right now.', { cause: err, retryable: true });
    return new GitEditError('INVALID_ARGUMENT', `Anthropic refused the request: ${message}`, { cause: err });
  }
  if (err instanceof Error && err.name === 'AbortError') return cancelled();
  return new GitEditError('NETWORK', err instanceof Error ? err.message : String(err), { cause: err, retryable: true });
}

function apiMessage(err: APIError): string {
  const body = err.error as { error?: { message?: string }; message?: string } | undefined;
  return body?.error?.message ?? body?.message ?? err.message;
}

/** An HTTP error of an OpenAI-compatible server (its JSON error shapes differ by server). */
async function httpError(res: Response, host: string): Promise<GitEditError> {
  let message = `${host} answered ${res.status}.`;
  let kind: unknown = null;
  try {
    const text = await res.text();
    const json = JSON.parse(text) as { error?: string | { message?: string; code?: unknown; type?: unknown }; message?: string; detail?: unknown };
    const m = typeof json.error === 'string' ? json.error : (json.error?.message ?? json.message ?? (typeof json.detail === 'string' ? json.detail : null));
    if (m) message = m;
    if (typeof json.error === 'object') kind = json.error.code ?? json.error.type ?? null;
  } catch {
    // keep the status line
  }
  // No credit left (OpenAI: 429 `insufficient_quota`): waiting does not help, so it is not retried.
  if (res.status === 429 && (kind === 'insufficient_quota' || /quota|billing|credit/i.test(message)))
    return new GitEditError('PERMISSION_DENIED', `${host} has no credit left for this key: ${message}`, { retryable: false });
  if (res.status === 401 || res.status === 403) return new GitEditError('AUTH_FAILED', `${host} did not accept the API key: ${message}`);
  if (res.status === 404) return new GitEditError('NOT_FOUND', `${host} does not know this model or address: ${message}`);
  if (res.status === 413 || TOO_LONG.test(message)) return new GitEditError('TOO_LARGE', 'The conversation is too long for the model.');
  if (res.status === 429) return new GitEditError('RATE_LIMITED', `${host} limits the rate of requests right now.`, { retryable: true });
  if (res.status === 408 || res.status === 409 || res.status >= 500)
    return new GitEditError('RATE_LIMITED', `${host} is busy right now: ${message}`, { retryable: true });
  return new GitEditError('INVALID_ARGUMENT', `${host} refused the request: ${message}`);
}
