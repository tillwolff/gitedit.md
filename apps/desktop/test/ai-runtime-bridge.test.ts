import { describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import {
  allowedTools,
  runAgent,
  type ChatMessage,
  type ContentBlock,
  type ImageData,
  type LoopEvent,
  type ModelClient,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolResultContent,
  type ToolRunResult,
} from '@gitedit/ai';
import { CONTINUE_FROM_RESULTS, createRuntimeBridge, type RuntimeBridge } from '../src/host/ai-runtime-bridge';
import {
  SIGNED_OUT,
  type RuntimeAccount,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeSession,
  type RuntimeSessionConfig,
} from '../src/host/ai-runtime-types';

/**
 * The runtime bridge (D-42 "Our loop stays in charge"): GitEdit's real agent loop (`runAgent`) against a fake runtime
 * that records what the bridge asks of it, so the contract between the loop (whole conversation per request, tool
 * results in the next request, Stop, Continue) and a runtime that keeps the conversation itself is proven end to end.
 */

// ---------------------------------------------------------------------------------------------------- the fake runtime

/** What the fake model answers next: the events of one model response (no `turn-end`/`waiting`: it hangs). */
type Response = readonly RuntimeEvent[];

class FakeSession implements RuntimeSession {
  readonly log: string[] = [];
  readonly sends: { text: string; images: readonly ImageData[] }[] = [];
  readonly answers: { id: string; content: readonly ToolResultContent[]; isError: boolean }[] = [];
  readonly config: RuntimeSessionConfig;
  readonly history: readonly ChatMessage[];
  failSend: GitEditError | null = null;
  /** Holds `answer` until it resolves. */
  answerGate: Promise<void> | null = null;
  private listener: ((e: RuntimeEvent) => void) | null = null;
  private readonly open = new Set<string>();
  private readonly adapter: FakeAdapter;

  constructor(adapter: FakeAdapter, config: RuntimeSessionConfig, history: readonly ChatMessage[]) {
    this.adapter = adapter;
    this.config = config;
    this.history = history;
  }

  async send(message: { readonly text: string; readonly images: readonly ImageData[] }): Promise<void> {
    this.log.push('send');
    this.sends.push({ text: message.text, images: message.images });
    if (this.failSend) throw this.failSend;
    this.respond();
  }

  async answer(callId: string, result: { readonly content: readonly ToolResultContent[]; readonly isError: boolean }): Promise<void> {
    this.log.push(`answer:${callId}`);
    this.answers.push({ id: callId, content: result.content, isError: result.isError });
    if (this.answerGate) await this.answerGate;
    this.open.delete(callId);
    // The model goes on once every call of its response is answered.
    if (this.open.size === 0) this.respond();
  }

  onEvent(listener: (event: RuntimeEvent) => void): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  async interrupt(): Promise<void> {
    this.log.push('interrupt');
    this.open.clear();
  }

  async dispose(): Promise<void> {
    this.log.push('dispose');
  }

  /** Reports events now (as the runtime would, also between requests). */
  emit(...events: readonly RuntimeEvent[]): void {
    for (const e of events) {
      if (e.type === 'tool-call') this.open.add(e.id);
      this.listener?.(e);
    }
  }

  private respond(): void {
    const next = this.adapter.script.shift();
    if (next) setTimeout(() => this.emit(...next), 0);
  }
}

class FakeAdapter implements RuntimeAdapter {
  readonly kind = 'copilot' as const;
  readonly sessions: FakeSession[] = [];
  /** The model's responses, in order, across sessions. */
  readonly script: Response[];
  createError: GitEditError | null = null;
  /** Holds `createSession` until it resolves. */
  gate: Promise<void> | null = null;

  constructor(...script: Response[]) {
    this.script = script;
  }

  async account(): Promise<RuntimeAccount> {
    return SIGNED_OUT;
  }
  async signIn(): Promise<RuntimeAccount> {
    return { ...SIGNED_OUT, status: 'signed-in', name: 'octocat' };
  }
  async signOut(): Promise<RuntimeAccount> {
    return SIGNED_OUT;
  }
  async models() {
    return [];
  }
  async createSession(config: RuntimeSessionConfig, history: readonly ChatMessage[], _signal: AbortSignal): Promise<RuntimeSession> {
    if (this.gate) await this.gate;
    if (this.createError) throw this.createError;
    const s = new FakeSession(this, config, history);
    this.sessions.push(s);
    return s;
  }
  async dispose(): Promise<void> {}

  session(i: number): FakeSession {
    const s = this.sessions[i];
    if (!s) throw new Error(`no session ${i}`);
    return s;
  }
}

class Timers {
  readonly list = new Map<number, { fn: () => void; ms: number }>();
  private n = 0;
  readonly set = (fn: () => void, ms: number): unknown => {
    const id = ++this.n;
    this.list.set(id, { fn, ms });
    return id;
  };
  readonly clear = (h: unknown): void => {
    this.list.delete(h as number);
  };
  fire(ms: number): void {
    for (const [id, t] of Array.from(this.list.entries()))
      if (t.ms === ms) {
        this.list.delete(id);
        t.fn();
      }
  }
  count(ms: number): number {
    return [...this.list.values()].filter((t) => t.ms === ms).length;
  }
}

// ---------------------------------------------------------------------------------------------------- helpers

const IDLE = 1_000;
const TEST = 2_000;

const text = (t: string): RuntimeEvent => ({ type: 'text', text: t });
const thinking = (t: string): RuntimeEvent => ({ type: 'thinking', text: t });
const call = (id: string, name = 'read_page', input: Record<string, unknown> = { path: 'a.md' }): RuntimeEvent => ({ type: 'tool-call', id, name, input });
const usage = (input: number, output: number): RuntimeEvent => ({
  type: 'usage',
  usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 },
});
const WAIT: RuntimeEvent = { type: 'waiting' };
const END: RuntimeEvent = { type: 'turn-end', stop: 'end' };

const user = (...texts: string[]): ChatMessage => ({ role: 'user', content: texts.map((t) => ({ type: 'text' as const, text: t })) });
const assistant = (t: string): ChatMessage => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
const flush = () => new Promise((r) => setTimeout(r, 5));

function setup(...script: Response[]) {
  const adapter = new FakeAdapter(...script);
  const timers = new Timers();
  const logs: string[] = [];
  const bridge = createRuntimeBridge(adapter, { idleMs: IDLE, testMs: TEST, setTimer: timers.set, clearTimer: timers.clear, log: (m) => logs.push(m) });
  return { adapter, timers, bridge, logs };
}

/**
 * The bridge as the loop's model client, with the chat id the app's service puts on chat requests. `clone`: the request
 * arrives as a copy, as it does over RPC.
 */
function clientFor(bridge: RuntimeBridge, session: string | undefined, clone: boolean): ModelClient {
  return {
    async *stream(req, signal) {
      const queue: ModelStreamEvent[] = [];
      const state: { wake: (() => void) | null; end: { error: unknown } | null } = { wake: null, end: null };
      const sent = session === undefined ? req : { ...req, session };
      bridge
        .stream(clone ? structuredClone(sent) : sent, signal, (e) => {
          queue.push(e);
          state.wake?.();
        })
        .then(
          () => (state.end = { error: null }),
          (error: unknown) => (state.end = { error }),
        )
        .finally(() => state.wake?.());
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (state.end) {
          if (state.end.error) throw state.end.error;
          return;
        }
        await new Promise<void>((r) => (state.wake = r));
        state.wake = null;
      }
    },
  };
}

const ok = (t: string): ToolRunResult => ({
  content: [{ type: 'text', text: t }],
  isError: false,
  activity: { tool: 't', summary: t, read: [], changed: [], input: {}, size: t.length, ok: true },
});

interface LoopRun {
  readonly events: LoopEvent[];
  readonly ran: string[];
}

function loop(
  bridge: RuntimeBridge,
  conversation: readonly ChatMessage[],
  o: {
    session?: string | null;
    system?: string;
    model?: string;
    tools?: ReturnType<typeof allowedTools>;
    maxToolCalls?: number;
    signal?: AbortSignal;
    clone?: boolean;
    runTool?: (name: string, input: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolRunResult>;
  } = {},
  run: LoopRun = { events: [], ran: [] },
) {
  return runAgent(conversation, {
    client: clientFor(bridge, o.session === null ? undefined : (o.session ?? 'chat-1'), o.clone ?? false),
    model: o.model ?? 'claude-sonnet-5.5',
    system: o.system ?? 'You are the GitEdit.md assistant.',
    tools: o.tools ?? allowedTools('read', false),
    runTool:
      o.runTool ??
      (async (name, input) => {
        run.ran.push(name);
        return ok(`${name} ${JSON.stringify(input)}`);
      }),
    effort: null,
    maxTokens: 8000,
    maxToolCalls: o.maxToolCalls ?? 25,
    tokenBudget: 0,
    cache: false,
    signal: o.signal ?? new AbortController().signal,
    onEvent: (e) => run.events.push(e),
  });
}

/** A request as the loop sends it, for driving the bridge directly. */
function request(messages: readonly ChatMessage[], session?: string): ModelRequest {
  return {
    model: 'gpt-5.5',
    system: 'You are the GitEdit.md assistant.',
    messages,
    tools: [{ name: 'read_page', description: 'Reads a page.', inputSchema: { type: 'object', properties: {} } }],
    maxTokens: 8000,
    effort: null,
    cache: false,
    ...(session === undefined ? {} : { session }),
  };
}

function streamed(bridge: RuntimeBridge, req: ModelRequest, signal = new AbortController().signal) {
  const events: ModelStreamEvent[] = [];
  const done = bridge.stream(req, signal, (e) => events.push(e));
  return { events, done };
}

function doneOf(events: readonly ModelStreamEvent[]): Extract<ModelStreamEvent, { type: 'done' }> {
  const done = events.find((e) => e.type === 'done');
  if (done?.type !== 'done') throw new Error('no done');
  return done;
}

const results = (...ids: string[]): ChatMessage => ({
  role: 'user',
  content: ids.map((id) => ({ type: 'tool_result', toolUseId: id, content: [{ type: 'text', text: `result ${id}` }], isError: false })),
});

function lastText(conversation: readonly ChatMessage[]): string {
  const m = conversation[conversation.length - 1];
  return (m?.content ?? [])
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

// ---------------------------------------------------------------------------------------------------- tests

describe('runtime bridge with the agent loop', () => {
  it('answers the tool calls of a two-round conversation in the same runtime session', async () => {
    const { adapter, bridge } = setup(
      [text('Let me look. '), call('t1', 'read_page', { path: 'a.md' }), usage(100, 20), WAIT],
      [text('a.md is fine.'), usage(150, 10), END],
    );
    const run: LoopRun = { events: [], ran: [] };
    const r = await loop(bridge, [user('Check a.md')], {}, run);

    expect(r.stop).toBe('end');
    expect(adapter.sessions).toHaveLength(1);
    const s = adapter.session(0);
    expect(s.history).toEqual([]);
    expect(s.config).toMatchObject({ model: 'claude-sonnet-5.5', effort: null, system: 'You are the GitEdit.md assistant.', maxTokens: 8000 });
    expect(s.config.tools.map((t) => t.name)).toEqual(allowedTools('read', false).map((t) => t.name));
    expect(s.log).toEqual(['send', 'answer:t1']);
    expect(s.sends[0]).toEqual({ text: 'Check a.md', images: [] });
    expect(s.answers[0]).toEqual({ id: 't1', content: [{ type: 'text', text: 'read_page {"path":"a.md"}' }], isError: false });
    expect(run.ran).toEqual(['read_page']);
    // user, assistant (text + tool_use), user (tool result), assistant (answer)
    expect(r.conversation.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(r.conversation[1]!.content).toEqual([
      { type: 'text', text: 'Let me look. ' },
      { type: 'tool_use', id: 't1', name: 'read_page', input: { path: 'a.md' } },
    ]);
    expect(lastText(r.conversation)).toBe('a.md is fine.');
    expect(run.events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text)).toEqual(['Let me look. ', 'a.md is fine.']);
  });

  it('reuses the session for a follow-up message (a second turn)', async () => {
    const { adapter, bridge } = setup([text('Hello.'), END], [text('Sure.'), END]);
    const first = await loop(bridge, [user('Hi')]);
    const second = await loop(bridge, [...first.conversation, user('<app-context>\nPage: a.md\n</app-context>', 'And b.md?')]);

    expect(second.stop).toBe('end');
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.session(0).log).toEqual(['send', 'send']);
    expect(adapter.session(0).sends[1]).toEqual({ text: '<app-context>\nPage: a.md\n</app-context>\n\nAnd b.md?', images: [] });
    expect(lastText(second.conversation)).toBe('Sure.');
  });

  it('passes the images of a user message with its text', async () => {
    const { adapter, bridge } = setup([text('A cat.'), END]);
    const image: ImageData = { mediaType: 'image/png', data: 'iVBORw0KGgo=' };
    await loop(bridge, [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image', ...image },
        ],
      },
    ]);
    expect(adapter.session(0).sends[0]).toEqual({ text: 'What is this?', images: [image] });
  });

  it('answers the pending calls when Continue follows a tool-limit stop', async () => {
    const { adapter, bridge } = setup([call('t1'), call('t2', 'read_page', { path: 'b.md' }), WAIT], [text('Finished.'), END]);
    const stopped = await loop(bridge, [user('Read both')], { maxToolCalls: 1 });
    expect(stopped.stop).toBe('tool-limit');
    expect(stopped.conversation[stopped.conversation.length - 1]!.content.map((b) => b.type)).toEqual(['tool_result', 'tool_result']);

    // "Continue": the same conversation again, which ends with the results the runtime waits for.
    const continued = await loop(bridge, stopped.conversation);
    expect(continued.stop).toBe('end');
    expect(adapter.sessions).toHaveLength(1);
    const s = adapter.session(0);
    expect(s.log).toEqual(['send', 'answer:t1', 'answer:t2']);
    expect(s.answers[0]!.isError).toBe(false);
    expect(s.answers[1]!.isError).toBe(true);
    expect(s.answers[1]!.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Not run') });
    expect(lastText(continued.conversation)).toBe('Finished.');
  });

  it('runs parallel tool calls of one response and answers both', async () => {
    const { adapter, bridge } = setup([call('t1', 'read_page', { path: 'a.md' }), call('t2', 'read_page', { path: 'b.md' }), WAIT], [text('Both read.'), END]);
    const run: LoopRun = { events: [], ran: [] };
    const r = await loop(bridge, [user('Read a and b')], {}, run);
    expect(r.stop).toBe('end');
    expect(run.ran).toEqual(['read_page', 'read_page']);
    expect(r.conversation[1]!.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id)).toEqual(['t1', 't2']);
    expect(adapter.session(0).log).toEqual(['send', 'answer:t1', 'answer:t2']);
    expect(adapter.session(0).answers.map((a) => a.content)).toEqual([
      [{ type: 'text', text: 'read_page {"path":"a.md"}' }],
      [{ type: 'text', text: 'read_page {"path":"b.md"}' }],
    ]);
  });

  it('starts a new session with the history after a stopped request', async () => {
    const { adapter, bridge } = setup([text('Answer one.'), END], [text('Part')]);
    const first = await loop(bridge, [user('Q1')]);
    const ctrl = new AbortController();
    const run: LoopRun = { events: [], ran: [] };
    const stopped = loop(bridge, [...first.conversation, user('Q2')], { signal: ctrl.signal }, run);
    await expect.poll(() => run.events.some((e) => e.type === 'text' && e.text === 'Part')).toBe(true);
    ctrl.abort();
    await expect(stopped).rejects.toMatchObject({ code: 'CANCELLED' });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'send', 'interrupt', 'dispose']);

    // The service keeps Q2 (no answer arrived); a new message joins it.
    adapter.script.push([text('Answer two.'), END]);
    const next = await loop(bridge, [...first.conversation, user('Q2', 'Q3')]);
    expect(next.stop).toBe('end');
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(1).history).toEqual(first.conversation);
    expect(adapter.session(1).sends[0]!.text).toBe('Q2\n\nQ3');
  });

  it('starts a new session when a message is typed after a stop while tools ran', async () => {
    const { adapter, bridge } = setup([call('t1'), WAIT], [text('Fine.'), END]);
    const ctrl = new AbortController();
    const run: LoopRun = { events: [], ran: [] };
    await expect(
      loop(
        bridge,
        [user('Read a.md')],
        {
          signal: ctrl.signal,
          runTool: async () => {
            ctrl.abort();
            throw new GitEditError('CANCELLED', 'Stopped.');
          },
        },
        run,
      ),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    // The request was over when Stop came: the runtime still waits for t1.
    expect(adapter.session(0).log).toEqual(['send']);
    const asked = run.events.flatMap((e) => (e.type === 'message' ? [e.message] : []));
    // The loop answers the stopped call itself: t1 was running when Stop came, so it may have made its change.
    expect(asked).toHaveLength(2);
    const stopped = asked[1]!;
    expect(stopped).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: 't1',
          content: [{ type: 'text', text: 'Stopped while it ran: it may or may not have made its change. Check before calling it again.' }],
          isError: true,
        },
      ],
    });

    // The app merges the new text into those results (appendUser).
    const conversation: ChatMessage[] = [user('Read a.md'), asked[0]!, { role: 'user', content: [...stopped.content, { type: 'text', text: 'Never mind.' }] }];
    const r = await loop(bridge, conversation);
    expect(r.stop).toBe('end');
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    expect(adapter.session(1).history).toEqual([user('Read a.md'), asked[0], stopped]);
    expect(adapter.session(1).sends[0]!.text).toBe('Never mind.');
  });

  it('forget ends a turn that still waits for tools after a Stop while they ran', async () => {
    const { adapter, bridge } = setup([call('t1'), WAIT]);
    const ctrl = new AbortController();
    const stop = async (): Promise<ToolRunResult> => {
      ctrl.abort();
      throw new GitEditError('CANCELLED', 'Stopped.');
    };
    await expect(loop(bridge, [user('Read a.md')], { signal: ctrl.signal, runTool: stop })).rejects.toMatchObject({ code: 'CANCELLED' });
    // The request was over when Stop came, so the bridge never saw it: the owner forgets the chat's session (D-42).
    expect(adapter.session(0).log).toEqual(['send']);
    await bridge.forget('chat-1');
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
  });

  it('passes on a call that arrives after its response was reported complete, once the earlier calls are answered', async () => {
    const { adapter, bridge, logs } = setup([call('t1', 'read_page', { path: 'a.md' }), WAIT], [text('Both read.'), END]);
    const run: LoopRun = { events: [], ran: [] };
    let late = true;
    const r = await loop(
      bridge,
      [user('Read a and b')],
      {
        runTool: async (name, input) => {
          run.ran.push(`${name} ${JSON.stringify(input)}`);
          // Codex: the model streamed a second call after the adapter's quiet time, while our first tool runs.
          if (late) adapter.session(0).emit(text(''), call('t2', 'read_page', { path: 'b.md' }), usage(5, 1), WAIT);
          late = false;
          return ok(name);
        },
      },
      run,
    );
    expect(r.stop).toBe('end');
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.session(0).log).toEqual(['send', 'answer:t1', 'answer:t2']);
    expect(run.ran).toEqual(['read_page {"path":"a.md"}', 'read_page {"path":"b.md"}']);
    expect(r.conversation.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(r.conversation[3]!.content).toEqual([{ type: 'tool_use', id: 't2', name: 'read_page', input: { path: 'b.md' } }]);
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(lastText(r.conversation)).toBe('Both read.');
    expect(logs).toEqual([]);
  });

  it('keeps the session when the conversation comes back as a copy (RPC, a reopened chat)', async () => {
    const { adapter, bridge } = setup(
      [call('t1', 'read_page', { path: 'a.md', lines: [1, 2], skip: undefined }), WAIT],
      [text('Done.'), END],
      [text('Again.'), END],
    );
    const first = await loop(bridge, [user('Read a.md')], { clone: true });
    const reopened = JSON.parse(JSON.stringify(first.conversation)) as ChatMessage[];
    const second = await loop(bridge, [...reopened, user('Thanks')], { clone: true });
    expect(lastText(second.conversation)).toBe('Again.');
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.session(0).log).toEqual(['send', 'answer:t1', 'send']);
  });

  it('starts a new session when the system prompt, model or tools change', async () => {
    const { adapter, bridge } = setup([text('One.'), END], [text('Two.'), END], [text('Three.'), END], [text('Four.'), END], [text('Five.'), END]);
    let c = (await loop(bridge, [user('Q1')])).conversation;
    c = (await loop(bridge, [...c, user('Q2')], { system: 'You are the GitEdit.md assistant. Ask mode: read only.' })).conversation;
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(1).history).toEqual([user('Q1'), assistant('One.')]);
    expect(adapter.session(1).config.system).toBe('You are the GitEdit.md assistant. Ask mode: read only.');
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);

    const system = 'You are the GitEdit.md assistant. Ask mode: read only.';
    c = (await loop(bridge, [...c, user('Q3')], { system, model: 'gpt-5.5' })).conversation;
    c = (await loop(bridge, [...c, user('Q4')], { system, model: 'gpt-5.5', tools: allowedTools('edit', false) })).conversation;
    expect(adapter.sessions).toHaveLength(4);
    // Same settings again: the session goes on.
    await loop(bridge, [...c, user('Q5')], { system, model: 'gpt-5.5', tools: allowedTools('edit', false) });
    expect(adapter.sessions).toHaveLength(4);
    expect(adapter.session(3).log).toEqual(['send', 'send']);
  });

  it('starts a new session when earlier messages changed (compaction)', async () => {
    const { adapter, bridge } = setup([text('One.'), END], [text('Two.'), END]);
    const first = await loop(bridge, [user('A long question')]);
    const shortened = [user('[Summary] A question'), first.conversation[1]!];
    await loop(bridge, [...shortened, user('Q2')]);
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(1).history).toEqual(shortened);
  });

  it('sums the usage of a request, also usage reported between requests', async () => {
    const { adapter, bridge } = setup([thinking('Hmm.'), usage(10, 5), text('a'), usage(20, 7), END], [text('b'), END], [text('c'), END], [text('d'), END]);
    const run: LoopRun = { events: [], ran: [] };
    const first = await loop(bridge, [user('Q1')], {}, run);
    expect(first.usage).toEqual({ inputTokens: 30, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(run.events.some((e) => e.type === 'thinking' && e.text === 'Hmm.')).toBe(true);
    // A late usage report counts toward the next request.
    adapter.session(0).emit(usage(3, 1));
    const second = await loop(bridge, [...first.conversation, user('Q2')]);
    expect(second.usage).toEqual({ inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
    // No usage at all: zero.
    const third = await loop(bridge, [...second.conversation, user('Q3')]);
    expect(third.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(adapter.sessions).toHaveLength(1);
    // Also when the next request needs a new session: the usage was the chat's.
    adapter.session(0).emit(usage(2, 2));
    const fourth = await loop(bridge, [...third.conversation, user('Q4')], { system: 'Another prompt.' });
    expect(adapter.sessions).toHaveLength(2);
    expect(fourth.usage).toEqual({ inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it('drops the session on an error event and starts a new one next time', async () => {
    const limit = new GitEditError('RATE_LIMITED', 'GitHub Copilot limits the rate of requests right now.', { retryable: true });
    const { adapter, bridge } = setup([text('Wor'), { type: 'error', error: limit }], [text('Works.'), END]);
    await expect(loop(bridge, [user('Q1')])).rejects.toMatchObject({ code: 'RATE_LIMITED', message: limit.message });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    // "Try again": the same conversation.
    const r = await loop(bridge, [user('Q1')]);
    expect(lastText(r.conversation)).toBe('Works.');
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(1).history).toEqual([]);
  });

  it('maps the end of a turn: cut off and refused', async () => {
    const { bridge } = setup([text('Long'), { type: 'turn-end', stop: 'max_tokens' }], [{ type: 'turn-end', stop: 'refusal' }]);
    const cut = await loop(bridge, [user('Q1')]);
    expect(cut.stop).toBe('max-tokens');
    const refused = await loop(bridge, [...cut.conversation, user('Continue.')]);
    expect(refused.stop).toBe('refusal');
  });

  it('drops a session nobody used for the idle time', async () => {
    const { adapter, bridge, timers } = setup([text('One.'), END], [text('Two.'), END]);
    const first = await loop(bridge, [user('Q1')]);
    expect(timers.count(IDLE)).toBe(1);
    timers.fire(IDLE);
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    await loop(bridge, [...first.conversation, user('Q2')]);
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(1).history).toEqual(first.conversation);
  });

  it('restarts the idle time with every request', async () => {
    const { adapter, bridge, timers } = setup([text('One.'), END], [text('Two.'), END]);
    const first = await loop(bridge, [user('Q1')]);
    const [firstTimer] = [...timers.list.keys()];
    await loop(bridge, [...first.conversation, user('Q2')]);
    expect(timers.count(IDLE)).toBe(1);
    expect(timers.list.has(firstTimer!)).toBe(false);
    expect(adapter.session(0).log).toEqual(['send', 'send']);
  });

  it('uses a throwaway session for requests without a session key', async () => {
    const { adapter, bridge, timers } = setup([text('Fix typo'), END], [text('Again'), END], [text('Par')]);
    const first = await loop(bridge, [user('Write a commit message')], { session: null });
    expect(lastText(first.conversation)).toBe('Fix typo');
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    expect(timers.count(IDLE)).toBe(0);
    await loop(bridge, [...first.conversation, user('Shorter')], { session: null });
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(1).history).toEqual(first.conversation);
    // Stopped: also ended.
    const ctrl = new AbortController();
    const run: LoopRun = { events: [], ran: [] };
    const stopped = loop(bridge, [user('Summarize')], { session: null, signal: ctrl.signal }, run);
    await expect.poll(() => run.events.length > 0).toBe(true);
    ctrl.abort();
    await expect(stopped).rejects.toMatchObject({ code: 'CANCELLED' });
    await flush();
    expect(adapter.session(2).log).toEqual(['send', 'interrupt', 'dispose']);
  });
});

describe('runtime bridge requests', () => {
  it('starts a new session from a conversation that ends with tool results (Continue after a host restart)', async () => {
    const { adapter, bridge } = setup([text('Going on.'), END]);
    const asked: ChatMessage = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_page', input: { path: 'a.md' } }] };
    const answered: ChatMessage = {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 't1', content: [{ type: 'text', text: '# A' }], isError: false }],
    };
    const messages = [user('Read a.md'), asked, answered];
    const r = streamed(bridge, request(messages, 'chat-9'));
    await r.done;
    expect(adapter.session(0).history).toEqual(messages);
    expect(adapter.session(0).sends[0]).toEqual({ text: CONTINUE_FROM_RESULTS, images: [] });
    expect(r.events[r.events.length - 1]).toMatchObject({ type: 'done', stopReason: 'end', message: assistant('Going on.') });
  });

  it('starts a new session when the tool results are not the ones the runtime waits for', async () => {
    const { adapter, bridge } = setup([call('t1'), WAIT], [text('OK.'), END]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    const done = first.events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    const wrong: ChatMessage = { role: 'user', content: [{ type: 'tool_result', toolUseId: 'other', content: [], isError: false }] };
    await streamed(bridge, request([user('Q1'), done.message, wrong], 'c')).done;
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(1).sends[0]!.text).toBe(CONTINUE_FROM_RESULTS);
  });

  it('takes the messages a request kept from the request before as seen, and compares only what it added', async () => {
    const { adapter, bridge } = setup([call('t1'), WAIT], [text('OK.'), END]);
    const first = streamed(bridge, { ...request([user('Q1')], 'c'), continues: { id: 'r1', previous: null, unchanged: 0 } });
    await first.done;
    const done = first.events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    const results: ChatMessage = {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 't1', content: [{ type: 'text', text: '# A' }], isError: false }],
    };
    // Regression: every request hashed the whole conversation again. The first message is the very one of r1 (the
    // app's own message object), so it is not read again: here it even differs, which only hashing it would find.
    await streamed(bridge, { ...request([user('Not read again'), done.message, results], 'c'), continues: { id: 'r2', previous: 'r1', unchanged: 1 } }).done;
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.session(0).answers.map((a) => a.id)).toEqual(['t1']);
  });

  it('compares every message of a request that names another request than the one the session saw', async () => {
    const { adapter, bridge } = setup([call('t1'), WAIT], [text('OK.'), END]);
    const first = streamed(bridge, { ...request([user('Q1')], 'c'), continues: { id: 'r1', previous: null, unchanged: 0 } });
    await first.done;
    const done = first.events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    const results: ChatMessage = {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 't1', content: [{ type: 'text', text: '# A' }], isError: false }],
    };
    // r2 went to another provider: what it kept says nothing about what this session saw.
    await streamed(bridge, { ...request([user('Changed'), done.message, results], 'c'), continues: { id: 'r3', previous: 'r2', unchanged: 1 } }).done;
    expect(adapter.sessions).toHaveLength(2);
    await expect(streamed(bridge, { ...request([user('Q1')], 'c'), continues: { id: 'r4', previous: null, unchanged: -1 } }).done).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('serves the next message from a new session when the runtime ended while the chat was idle', async () => {
    const { adapter, bridge } = setup([text('A1.'), END], [text('A2.'), END]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    const done = first.events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    adapter.session(0).failSend = new GitEditError('INTERNAL', 'GitHub Copilot stopped unexpectedly. Try again.', {
      retryable: true,
      details: { runtimeStopped: true },
    });
    const conversation = [user('Q1'), done.message, user('Q2')];
    const second = streamed(bridge, request(conversation, 'c'));
    await second.done;
    expect(second.events[second.events.length - 1]).toMatchObject({ type: 'done', stopReason: 'end', message: assistant('A2.') });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'send', 'interrupt', 'dispose']);
    // The new session gets the chat so far as history and the new message.
    expect(adapter.session(1).history).toEqual([user('Q1'), done.message]);
    expect(adapter.session(1).sends).toEqual([{ text: 'Q2', images: [] }]);
  });

  it('passes on other failures of a message to a live session', async () => {
    const { adapter, bridge } = setup([text('A1.'), END]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    const done = first.events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    adapter.session(0).failSend = new GitEditError('RATE_LIMITED', 'Too many requests.', { retryable: true });
    await expect(streamed(bridge, request([user('Q1'), done.message, user('Q2')], 'c')).done).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(adapter.sessions).toHaveLength(1);
  });

  it('rejects an already stopped request without touching the runtime', async () => {
    const { adapter, bridge } = setup();
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(bridge.stream(request([user('Q')], 'c'), ctrl.signal, () => {})).rejects.toMatchObject({ code: 'CANCELLED', message: 'Stopped.' });
    expect(adapter.sessions).toHaveLength(0);
  });

  it('refuses a conversation that does not end with a user message', async () => {
    const { adapter, bridge } = setup();
    await expect(bridge.stream(request([user('Q'), assistant('A')], 'c'), new AbortController().signal, () => {})).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(bridge.stream(request([], 'c'), new AbortController().signal, () => {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(adapter.sessions).toHaveLength(0);
  });

  it('replaces a request of the same chat that still streams', async () => {
    const { adapter, bridge } = setup([text('Slow')], [text('Fast.'), END]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await expect.poll(() => first.events.length).toBe(1);
    const second = streamed(bridge, request([user('Q1', 'Q2')], 'c'));
    await expect(first.done).rejects.toMatchObject({ code: 'CANCELLED' });
    await second.done;
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    expect(adapter.session(1).sends[0]!.text).toBe('Q1\n\nQ2');
  });

  it('fails when a turn ends while tool calls are open, or waits without any', async () => {
    const { adapter, bridge } = setup([call('t1'), END], [WAIT]);
    await expect(streamed(bridge, request([user('Q1')], 'c')).done).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(streamed(bridge, request([user('Q1')], 'c')).done).rejects.toMatchObject({ code: 'INTERNAL' });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    expect(adapter.session(1).log).toEqual(['send', 'interrupt', 'dispose']);
  });

  it('drops a session after an event between requests that belongs to no request', async () => {
    // A second turn end (an adapter reports one per turn), a call or text after the turn ended, an error.
    const late: RuntimeEvent[] = [END, call('late'), text('More.'), WAIT, { type: 'error', error: new GitEditError('NETWORK', 'The runtime stopped.') }];
    for (const event of late) {
      const { adapter, bridge, logs } = setup([text('One.'), END], [text('Two.'), END]);
      await streamed(bridge, request([user('Q1')], 'c')).done;
      // Neither usage nor empty text is a reason.
      adapter.session(0).emit(usage(1, 1), text(''), thinking(''));
      expect(adapter.session(0).log).toEqual(['send']);
      adapter.session(0).emit(event);
      await flush();
      expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
      expect(logs.some((m) => m.includes(`"${event.type}"`))).toBe(true);
      await streamed(bridge, request([user('Q1'), assistant('One.'), user('Q2')], 'c')).done;
      expect(adapter.sessions).toHaveLength(2);
      expect(adapter.session(1).history).toEqual([user('Q1'), assistant('One.')]);
    }
  });

  it('ignores a repeat of an open call, during and between requests', async () => {
    const { adapter, bridge, logs } = setup([call('t1'), call('t1'), WAIT], [text('OK.'), END]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    expect(first.events.filter((e) => e.type === 'tool_use')).toHaveLength(1);
    expect(doneOf(first.events).message.content).toHaveLength(1);
    adapter.session(0).emit(call('t1'));
    await flush();
    expect(adapter.session(0).log).toEqual(['send']);
    const second = streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('t1')], 'c'));
    await second.done;
    expect(doneOf(second.events)).toMatchObject({ stopReason: 'end', message: assistant('OK.') });
    expect(adapter.session(0).log).toEqual(['send', 'answer:t1']);
    expect(logs).toEqual([]);
  });

  it('drops a session whose turn ends or fails while the loop runs its tools', async () => {
    for (const event of [END, { type: 'error', error: new GitEditError('NETWORK', 'The runtime stopped.') }] as RuntimeEvent[]) {
      const { adapter, bridge } = setup([call('t1'), WAIT], [text('Again.'), END]);
      const first = streamed(bridge, request([user('Q1')], 'c'));
      await first.done;
      // Held events of that turn go with it.
      adapter.session(0).emit(call('t2'), event);
      await flush();
      expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
      await streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('t1')], 'c')).done;
      expect(adapter.sessions).toHaveLength(2);
      expect(adapter.session(1).sends[0]!.text).toBe(CONTINUE_FROM_RESULTS);
    }
  });

  it('fails the request that answers when the held events end in waiting without a call', async () => {
    const { adapter, bridge } = setup([call('t1'), WAIT]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    adapter.session(0).emit(WAIT);
    const second = streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('t1')], 'c'));
    await expect(second.done).rejects.toMatchObject({ code: 'INTERNAL' });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'answer:t1', 'interrupt', 'dispose']);
  });

  it('stops during the answer step without sending the other answers', async () => {
    const { adapter, bridge } = setup([call('t1'), call('t2'), WAIT]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    const s = adapter.session(0);
    let release = () => {};
    s.answerGate = new Promise<void>((r) => (release = r));
    // A late call is held meanwhile; it goes with the session.
    s.emit(call('t3'));
    const ctrl = new AbortController();
    const second = streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('t1', 't2')], 'c'), ctrl.signal);
    await flush();
    ctrl.abort();
    await expect(second.done).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
    await flush();
    expect(s.log).toEqual(['send', 'answer:t1', 'interrupt', 'dispose']);
    expect(second.events).toEqual([]);
  });

  it('sends every answer when a later call and its waiting arrive while the answers go out', async () => {
    // Copilot: while the answer of a1 is on its way, the runtime reports a later call b of the same response and its
    // `waiting`. The request must still answer a2 (the runtime waits for every call) before it ends with b.
    const { adapter, bridge } = setup([call('a1'), call('a2'), WAIT], [text('Done.'), END]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    const s = adapter.session(0);
    let release = () => {};
    s.answerGate = new Promise<void>((r) => (release = r));
    const second = streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('a1', 'a2')], 'c'));
    await flush();
    expect(s.log).toEqual(['send', 'answer:a1']);
    s.emit(call('b'), WAIT);
    s.answerGate = null;
    release();
    await second.done;
    expect(s.log).toEqual(['send', 'answer:a1', 'answer:a2']);
    expect(doneOf(second.events)).toMatchObject({ stopReason: 'tool_use' });
    expect(second.events.flatMap((e) => (e.type === 'tool_use' ? [e.id] : []))).toEqual(['b']);
    // The next request answers b, and the model goes on in the same session.
    const third = streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('a1', 'a2'), doneOf(second.events).message, results('b')], 'c'));
    await third.done;
    expect(doneOf(third.events)).toMatchObject({ stopReason: 'end', message: assistant('Done.') });
    expect(s.log).toEqual(['send', 'answer:a1', 'answer:a2', 'answer:b']);
    expect(adapter.sessions).toHaveLength(1);
  });

  it('ends the request at once when the runtime fails while the answers go out', async () => {
    const { adapter, bridge } = setup([call('a1'), call('a2'), WAIT]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    const s = adapter.session(0);
    let release = () => {};
    s.answerGate = new Promise<void>((r) => (release = r));
    const second = streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('a1', 'a2')], 'c'));
    await flush();
    s.emit({ type: 'error', error: new GitEditError('RATE_LIMITED', 'Slow down.') });
    await expect(second.done).rejects.toMatchObject({ code: 'RATE_LIMITED', message: 'Slow down.' });
    release();
    await flush();
    // The other answer is not sent to a session that is gone.
    expect(s.log).toEqual(['send', 'answer:a1', 'interrupt', 'dispose']);
  });

  it('starts a new session when the results repeat a call instead of answering each', async () => {
    const { adapter, bridge } = setup([call('t1'), call('t2'), WAIT], [text('OK.'), END]);
    const first = streamed(bridge, request([user('Q1')], 'c'));
    await first.done;
    await streamed(bridge, request([user('Q1'), doneOf(first.events).message, results('t1', 't1')], 'c')).done;
    expect(adapter.sessions).toHaveLength(2);
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
  });

  it('refuses an empty message and keeps the session for the next one', async () => {
    const { adapter, bridge } = setup([text('One.'), END], [text('Two.'), END]);
    await streamed(bridge, request([user('Q1')], 'c')).done;
    await expect(streamed(bridge, request([user('Q1'), assistant('One.'), user('  ')], 'c')).done).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await streamed(bridge, request([user('Q1'), assistant('One.'), user('Q2')], 'c')).done;
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.session(0).log).toEqual(['send', 'send']);
  });

  it('rejects a malformed request as not valid instead of throwing, without touching the runtime', async () => {
    const { adapter, bridge } = setup();
    const valid = request([user('Q')], 'c');
    const malformed = [
      null,
      { model: 'm' },
      { ...valid, messages: 'Q' },
      { ...valid, messages: [{ role: 'user', content: 'Q' }] },
      { ...valid, messages: [{ role: 'system', content: [] }] },
      { ...valid, tools: null },
      { ...valid, tools: [{ description: 'No name.' }] },
      { ...valid, session: 42 },
      { ...valid, session: '' },
    ] as unknown as ModelRequest[];
    for (const r of malformed) {
      let result: Promise<void> | undefined;
      expect(() => (result = bridge.stream(r, new AbortController().signal, () => {}))).not.toThrow();
      await expect(result).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'The request to the AI runtime is not valid.' });
    }
    expect(adapter.sessions).toHaveLength(0);
  });

  it('goes on when the receiver of the events fails', async () => {
    const { adapter, bridge, logs } = setup([text('One.'), END]);
    const failing = () => {
      throw new Error('The window is gone.');
    };
    await expect(bridge.stream(request([user('Q1')], 'c'), new AbortController().signal, failing)).resolves.toBeUndefined();
    expect(logs.filter((m) => m.includes('could not deliver'))).toHaveLength(2);
    expect(adapter.session(0).log).toEqual(['send']);
  });

  it('ends a session that arrives after its request was stopped or its chat forgotten', async () => {
    const { adapter, bridge } = setup([text('Never')], [text('Never')]);
    let release = () => {};
    adapter.gate = new Promise<void>((r) => (release = r));
    const ctrl = new AbortController();
    const stopped = streamed(bridge, request([user('Q1')], 'c'), ctrl.signal);
    const forgotten = streamed(bridge, request([user('Q1')], 'd'));
    await flush();
    ctrl.abort();
    await bridge.forget('d');
    await expect(stopped.done).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(forgotten.done).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
    await flush();
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.session(0).log).toEqual(['interrupt', 'dispose']);
    expect(adapter.session(1).log).toEqual(['interrupt', 'dispose']);
  });

  it('drops the session when the runtime fails to take a message or to start', async () => {
    const { adapter, bridge } = setup();
    adapter.createError = new GitEditError('AUTH_REQUIRED', 'Sign in to GitHub Copilot again.');
    await expect(streamed(bridge, request([user('Q1')], 'c')).done).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    adapter.createError = null;
    const failing = streamed(bridge, request([user('Q1')], 'c'));
    adapter.session(0).failSend = new GitEditError('NETWORK', 'The runtime stopped.');
    await expect(failing.done).rejects.toMatchObject({ code: 'NETWORK' });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
  });

  it('forget and dispose end the sessions and stop what runs', async () => {
    const { adapter, bridge } = setup([text('A.'), END], [text('Slow')], [], [text('After.'), END]);
    await streamed(bridge, request([user('Q1')], 'a')).done;
    const running = streamed(bridge, request([user('Q1')], 'b'));
    await expect.poll(() => running.events.length).toBe(1);
    const testing = bridge.test('m');
    await expect.poll(() => adapter.sessions.length).toBe(3);

    await bridge.forget('a');
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    await bridge.forget('unknown');

    await bridge.dispose();
    await expect(running.done).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(adapter.session(1).log).toEqual(['send', 'interrupt', 'dispose']);
    expect(await testing).toEqual({ ok: false, tools: null, images: null, message: 'Stopped.' });
    await flush();
    expect(adapter.session(2).log).toEqual(['send', 'interrupt', 'dispose']);

    // Disposing is not the end (the owner disposes on sign-out): a later request starts a new session.
    await streamed(bridge, request([user('Q1'), assistant('A.'), user('Q2')], 'a')).done;
    expect(adapter.sessions).toHaveLength(4);
    expect(adapter.session(3).history).toEqual([user('Q1'), assistant('A.')]);
  });
});

describe('runtime bridge connection test', () => {
  it('reports a model that calls the test tool', async () => {
    const { adapter, bridge } = setup([call('p1', 'ping', { ok: true }), WAIT]);
    expect(await bridge.test('gpt-5.5')).toEqual({ ok: true, tools: true, images: null, message: 'Connected' });
    const s = adapter.session(0);
    expect(s.config).toEqual({
      model: 'gpt-5.5',
      effort: null,
      system: 'You are testing a connection. Call the tool once.',
      tools: [
        {
          name: 'ping',
          description: 'Reports that the connection works.',
          inputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        },
      ],
      maxTokens: 2048,
    });
    expect(s.history).toEqual([]);
    expect(s.sends[0]!.text).toBe('Call the ping tool with ok set to true.');
    await flush();
    expect(s.log).toEqual(['send', 'interrupt', 'dispose']);
  });

  it('reports a model that answers without the tool', async () => {
    const { adapter, bridge } = setup([text('Hello!'), END]);
    expect(await bridge.test('m')).toEqual({ ok: true, tools: false, images: null, message: 'Connected, but the model did not call the test tool.' });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
  });

  it('reports runtime errors and a missing sign-in', async () => {
    const { adapter, bridge } = setup([{ type: 'error', error: new GitEditError('PERMISSION_DENIED', 'You reached the limit of your plan.') }]);
    expect(await bridge.test('m')).toEqual({ ok: false, tools: null, images: null, message: 'You reached the limit of your plan.' });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    adapter.createError = new GitEditError('AUTH_REQUIRED', 'Sign in to GitHub Copilot again.');
    expect(await bridge.test('m')).toEqual({ ok: false, tools: null, images: null, message: 'Sign in to GitHub Copilot again.' });
  });

  it('gives up when the model does not answer in time', async () => {
    const { adapter, bridge, timers } = setup([]);
    const result = bridge.test('m');
    await flush();
    expect(timers.count(TEST)).toBe(1);
    timers.fire(TEST);
    expect(await result).toEqual({ ok: false, tools: null, images: null, message: 'The model did not answer in time.' });
    await flush();
    expect(adapter.session(0).log).toEqual(['send', 'interrupt', 'dispose']);
    expect(timers.count(TEST)).toBe(0);
  });
});
