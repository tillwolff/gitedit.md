import { createHash } from 'node:crypto';
import { GitEditError, isGitEditError, toGitEditError } from '@gitedit/platform';
import {
  addUsage,
  ZERO_USAGE,
  type ChatMessage,
  type ConnectionTest,
  type ContentBlock,
  type ImageData,
  type ModelRequest,
  type ModelStreamEvent,
  type StopReason,
  type Usage,
} from '@gitedit/ai';
import type { RuntimeAdapter, RuntimeEvent, RuntimeSession, RuntimeSessionConfig } from './ai-runtime-types';
import { cancelled } from './ai-runtime-update';

/**
 * The bridge between GitEdit's agent loop and an account provider's runtime (D-42 "Our loop stays in charge: the
 * runtime is a model that waits for our tools"), shared by GitHub Copilot and Codex.
 *
 * `runAgent` sends the whole conversation with every request; a runtime keeps the conversation itself and runs one
 * turn per user message, stopping to wait whenever the model asks for tools. The bridge keeps one runtime session per
 * chat (`ModelRequest.session`) together with the messages that session has seen, and turns each request into what
 * changed since:
 *
 * - one more user message holding the results of exactly the tool calls the session waits for: they are answered and
 *   the runtime goes on with the same turn (a Copilot plan that still counts premium requests counts one per turn, not
 *   per tool round trip; AI Credits go by tokens);
 * - one more user message with text or images while nothing waits: a new turn;
 * - anything else (a new chat, compaction, a stopped request, another model, effort, system prompt or tool set, a host
 *   restart): a new session with the earlier messages as history.
 *
 * A request ends with `done`: `tool_use` when the runtime waits for tools (its calls stay open until the next request
 * answers them), or `end`, `max_tokens`, `refusal` when the turn is over. Stop (the request's signal) interrupts the
 * turn and drops the session; so does a runtime error. A Stop while our tools run comes after the request ended and
 * never reaches the bridge: the owner calls {@link RuntimeBridge.forget} for the chat then. A session nobody uses for
 * 30 minutes is dropped, and requests without a session (commit messages, rewrites, summaries) get a throwaway one.
 *
 * What the bridge expects of an adapter, beyond the order {@link RuntimeEvent} describes: one `turn-end` per turn, one
 * `tool-call` per call id (a repeat of a call that is still open is ignored) and `waiting` after the calls of a
 * response. Calls that arrive after their response's `waiting` (Codex reports it after a short quiet time, while the
 * model may still stream a later call) are held while our tools run, and while the answers go out, and passed on once
 * every earlier call is answered: the runtime waits for all of them, so a request never ends before it sent each
 * answer. An `error` is never held: it ends the request at once. Any other event while no request runs (a second
 * `turn-end`, text after the turn ended) means the runtime went on without us: the session is dropped, and the next
 * request starts a new one.
 */
export interface RuntimeBridge {
  /**
   * One model request; `onEvent` gets `text`, `thinking`, `tool_use` and finally `done`. Rejects with `CANCELLED` on
   * Stop and with `INVALID_ARGUMENT` for a request that is not one (nothing is touched then).
   */
  stream(request: ModelRequest, signal: AbortSignal, onEvent: (event: ModelStreamEvent) => void): Promise<void>;
  /** "Test connection" for one model; `images` is `null` (the caller knows it from the model list). */
  test(model: string): Promise<ConnectionTest>;
  /**
   * Drops the runtime session of a chat: the chat was deleted, or its request was stopped while our tools ran (the
   * runtime still waits for their answers). A request of it that runs is stopped.
   */
  forget(session: string): Promise<void>;
  /**
   * Drops every session and stops what runs (sign-out, host shutdown). The bridge stays usable: a later request starts
   * a new session. The adapter belongs to the caller.
   */
  dispose(): Promise<void>;
}

/** Options of {@link createRuntimeBridge}. */
interface RuntimeBridgeOptions {
  /** How long a session nobody uses lives (default 30 minutes, D-42). */
  readonly idleMs?: number;
  /** How long "Test connection" waits for the model (default one minute). */
  readonly testMs?: number;
  readonly log?: (message: string, err?: unknown) => void;
  /** Timers (tests). Default: `setTimeout` / `clearTimeout`, not keeping the process alive. */
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

const IDLE_MS = 30 * 60_000;
const TEST_MS = 60_000;
/** Sent when a new session starts from a conversation that ends with tool results (Continue after a host restart). */
export const CONTINUE_FROM_RESULTS = 'Continue from the tool results above.';

const TEST_CONFIG = (model: string): RuntimeSessionConfig => ({
  model,
  effort: null,
  system: 'You are testing a connection. Call the tool once.',
  tools: [
    {
      name: 'ping',
      description: 'Reports that the connection works.',
      inputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    },
  ],
  // Reasoning models think before the call: room for that, or the test reports no tool use.
  maxTokens: 2048,
});

type ToolUse = Extract<ContentBlock, { type: 'tool_use' }>;
type ToolResult = Extract<ContentBlock, { type: 'tool_result' }>;
type UserInput = { readonly text: string; readonly images: readonly ImageData[] };
type Opening = { readonly history: readonly ChatMessage[]; readonly input: UserInput };

/** The request a session serves right now. */
interface Turn {
  readonly onEvent: (event: ModelStreamEvent) => void;
  /** The request's messages ({@link keyOf}), which the session has seen once this request is done. */
  readonly keys: readonly string[];
  /** The request's id (`ModelRequest.continues`), or `null`. */
  readonly request: string | null;
  text: string;
  readonly uses: ToolUse[];
  usage: Usage;
  /** Resolves (`null`) or rejects the request's promise, once. */
  readonly settle: (err: GitEditError | null) => void;
}

interface Entry {
  /** The chat id, or `null` for a throwaway session. */
  readonly key: string | null;
  readonly fingerprint: string;
  /** `null` while the adapter creates it. */
  session: RuntimeSession | null;
  /** The messages this session has ({@link keyOf}), including the assistant messages the bridge emitted. */
  seen: readonly string[];
  /** The request whose messages {@link seen} holds (before the answer), when it named itself; see {@link keysOf}. */
  request: string | null;
  /** Tool calls the runtime waits for that the loop was told of (`tool_use`); held ones join once passed on. */
  readonly pending: Set<string>;
  /**
   * What the runtime reported of a turn that waits for our answers while no request ran or while the answers went out
   * (a later call of the same response and its `waiting`), for the request that answers, after its last answer;
   * `null` when nothing is held.
   */
  held: RuntimeEvent[] | null;
  turn: Turn | null;
  /** Usage the runtime reported between requests; counted with the next one. */
  carry: Usage;
  timer: unknown;
  off: (() => void) | null;
  closed: boolean;
}

type Step = { readonly kind: 'answer'; readonly results: readonly ToolResult[] } | { readonly kind: 'send'; readonly input: UserInput };

/** A bridge over one runtime's adapter (D-42); the host keeps one per account provider. */
export function createRuntimeBridge(adapter: RuntimeAdapter, o: RuntimeBridgeOptions = {}): RuntimeBridge {
  const idleMs = o.idleMs ?? IDLE_MS;
  const testMs = o.testMs ?? TEST_MS;
  const log = o.log ?? (() => {});
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const sessions = new Map<string, Entry>();
  /** Every session, throwaway ones too (dispose drops them all). */
  const live = new Set<Entry>();
  const tests = new Set<AbortController>();

  /** Interrupts and disposes a runtime session; failures are logged (the session is gone for us either way). */
  async function end(session: RuntimeSession): Promise<void> {
    try {
      await session.interrupt();
    } catch (err) {
      log('AI runtime: could not interrupt a session', err);
    }
    try {
      await session.dispose();
    } catch (err) {
      log('AI runtime: could not dispose a session', err);
    }
  }

  /** Forgets a session and ends it; a request it serves is rejected with `reason`. */
  function drop(entry: Entry, reason: GitEditError = cancelled()): Promise<void> {
    if (entry.closed) return Promise.resolve();
    entry.closed = true;
    live.delete(entry);
    if (entry.key !== null && sessions.get(entry.key) === entry) sessions.delete(entry.key);
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = null;
    entry.off?.();
    entry.off = null;
    entry.held = null;
    const turn = entry.turn;
    entry.turn = null;
    turn?.settle(reason);
    // A session the adapter is still creating is ended by `run` when it arrives.
    return entry.session ? end(entry.session) : Promise.resolve();
  }

  function touch(entry: Entry): void {
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (entry.turn) return;
      log(`AI runtime: closed a session nobody used for ${Math.round(idleMs / 60_000)} minutes`);
      void drop(entry);
    }, idleMs);
  }

  function emit(turn: Turn, event: ModelStreamEvent): void {
    try {
      turn.onEvent(event);
    } catch (err) {
      log('AI runtime: could not deliver an event', err);
    }
  }

  function finish(entry: Entry, turn: Turn, stopReason: StopReason): void {
    const content: ContentBlock[] = [...(turn.text ? [{ type: 'text' as const, text: turn.text }] : []), ...turn.uses];
    const message: ChatMessage = { role: 'assistant', content };
    // The loop appends exactly this message, so the next request extends what the session has.
    if (entry.key !== null) {
      entry.seen = [...turn.keys, keyOf(message)];
      entry.request = turn.request;
    }
    entry.turn = null;
    emit(turn, { type: 'done', message, stopReason, usage: turn.usage });
    turn.settle(null);
    if (entry.key === null) void drop(entry);
    else touch(entry);
  }

  function onRuntimeEvent(entry: Entry, event: RuntimeEvent): void {
    if (entry.closed) return;
    const turn = entry.turn;
    if (!turn) return betweenRequests(entry, event);
    // The request answers the calls and passes on what was held after that; until then, new events queue behind it. An
    // error ends the turn whatever was held.
    if (entry.held && event.type !== 'error') return void entry.held.push(event);
    switch (event.type) {
      case 'text':
        if (!event.text) return;
        turn.text += event.text;
        return emit(turn, { type: 'text', text: event.text });
      case 'thinking':
        if (event.text) emit(turn, { type: 'thinking', text: event.text });
        return;
      case 'tool-call': {
        // A repeat of a call that is still open: one answer reaches the runtime either way.
        if (entry.pending.has(event.id)) return;
        entry.pending.add(event.id);
        turn.uses.push({ type: 'tool_use', id: event.id, name: event.name, input: event.input });
        return emit(turn, { type: 'tool_use', id: event.id, name: event.name, input: event.input });
      }
      case 'usage':
        turn.usage = addUsage(turn.usage, event.usage);
        return;
      case 'waiting':
        if (turn.uses.length === 0)
          return void drop(entry, new GitEditError('INTERNAL', 'The AI runtime waits for tools the model did not ask for. Try again.'));
        return finish(entry, turn, 'tool_use');
      case 'turn-end':
        // A turn that ends while its tool calls are open would leave the loop with calls nobody answers.
        if (entry.pending.size > 0) return void drop(entry, new GitEditError('INTERNAL', 'The answer ended while tools were still open. Try again.'));
        return finish(entry, turn, event.stop);
      case 'error':
        return void drop(entry, toGitEditError(event.error));
    }
  }

  /**
   * An event while no request runs, handled like one during a request where it can be: usage counts toward the next
   * request, and while the runtime waits for our answers the rest of that turn is held for the request that answers
   * (a repeat of an open call is ignored, as during a request). Anything else (a turn end or an error while nothing
   * runs, text after the turn ended) means the runtime went on without us, so what it has no longer matches the chat.
   */
  function betweenRequests(entry: Entry, event: RuntimeEvent): void {
    if (event.type === 'usage') {
      entry.carry = addUsage(entry.carry, event.usage);
      return;
    }
    if ((event.type === 'text' || event.type === 'thinking') && !event.text) return;
    if (event.type === 'tool-call') {
      const id = event.id;
      if (entry.pending.has(id) || entry.held?.some((e) => e.type === 'tool-call' && e.id === id)) return;
    }
    if (entry.pending.size > 0 && event.type !== 'turn-end' && event.type !== 'error') {
      (entry.held ??= []).push(event);
      return;
    }
    log(`AI runtime: dropped a session after a "${event.type}" event between requests`, event.type === 'error' ? event.error : undefined);
    void drop(entry);
  }

  /** What a request asks of a session that waits for it, or `null` when only a new session can serve it. */
  function nextStep(entry: Entry, fingerprint: string, keys: readonly string[], messages: readonly ChatMessage[]): Step | null {
    if (!entry.session || entry.fingerprint !== fingerprint || keys.length !== entry.seen.length + 1) return null;
    for (let i = 0; i < entry.seen.length; i++) if (keys[i] !== entry.seen[i]) return null;
    const last = messages[messages.length - 1];
    if (last?.role !== 'user') return null;
    const results = last.content.filter(isToolResult);
    if (entry.pending.size > 0) {
      // Exactly the open calls, nothing else: a user text merged into the results (typed after a stop) needs a new turn
      // the runtime can not start while it waits, so it gets a new session.
      if (results.length !== last.content.length || results.length !== entry.pending.size) return null;
      const ids = new Set(results.map((r) => r.toolUseId));
      if (ids.size !== results.length || ![...ids].every((id) => entry.pending.has(id))) return null;
      return { kind: 'answer', results };
    }
    if (results.length > 0) return null;
    const input = userInput(last);
    return hasInput(input) ? { kind: 'send', input } : null;
  }

  async function run(entry: Entry, turn: Turn, step: Step | null, start: Opening, request: ModelRequest, signal: AbortSignal): Promise<void> {
    if (step?.kind === 'answer') {
      entry.pending.clear();
      // What the runtime reports while the answers go out (a later call of the same response, and its `waiting`) is
      // held too: passed on now, that `waiting` would end this request with answers still owed, and the runtime would
      // wait for them forever.
      entry.held ??= [];
      for (const r of step.results) {
        if (entry.closed || entry.turn !== turn) return;
        await entry.session!.answer(r.toolUseId, { content: r.content, isError: r.isError });
      }
      // Passed on only now: a held `waiting` would end this request before the runtime has every answer.
      const held = entry.held;
      entry.held = null;
      if (!entry.closed && entry.turn === turn) for (const e of held ?? []) onRuntimeEvent(entry, e);
      return;
    }
    if (step?.kind === 'send') {
      try {
        return await entry.session!.send(step.input);
      } catch (err) {
        // The runtime ended while the chat was idle (Copilot notices only at the next call): nothing of this turn was
        // passed on yet, so a new session with the chat as history serves it.
        if (entry.turn !== turn || !runtimeStopped(err)) throw err;
        log('AI runtime: the session ended while the chat was idle; starting a new one', err);
        const old = entry.session!;
        entry.off?.();
        entry.off = null;
        entry.session = null;
        entry.pending.clear();
        entry.held = null;
        void end(old);
      }
    }
    const session = await adapter.createSession(configOf(request), start.history, signal);
    if (entry.closed) {
      // Stopped or replaced while the runtime created it: the request was settled by `drop`.
      void end(session);
      return;
    }
    entry.session = session;
    // Listening before the first message: the runtime may answer before `send` resolves.
    entry.off = session.onEvent((event) => onRuntimeEvent(entry, event));
    await session.send(start.input);
  }

  return {
    async stream(request, signal, onEvent) {
      if (signal.aborted) throw cancelled();
      // Checked before anything is touched: a request that is not one leaves the chat's session as it is.
      checkRequest(request);
      const start = opening(request.messages);
      const key = request.session ?? null;
      const fingerprint = fingerprintOf(request);
      let entry = key === null ? undefined : sessions.get(key);
      // A throwaway session never serves a second request: nothing to compare.
      const keys = key === null ? [] : keysOf(request, entry);
      // One request at a time per chat: a new one while the last still streams replaces it.
      if (entry?.turn) {
        void drop(entry);
        entry = undefined;
      }
      const step = entry ? nextStep(entry, fingerprint, keys, request.messages) : null;
      let carry = ZERO_USAGE;
      if (!step && entry) {
        // Usage the old session reported after its last request still belongs to this chat.
        carry = entry.carry;
        void drop(entry);
        entry = undefined;
      }
      const target: Entry = entry ?? {
        key,
        fingerprint,
        session: null,
        seen: [],
        request: null,
        pending: new Set(),
        held: null,
        turn: null,
        carry,
        timer: null,
        off: null,
        closed: false,
      };
      if (!entry) {
        live.add(target);
        if (key !== null) sessions.set(key, target);
      }
      if (target.timer !== null) clearTimer(target.timer);
      target.timer = null;
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (target.turn === turn) void drop(target, cancelled());
        };
        const turn: Turn = {
          onEvent,
          keys,
          request: request.continues?.id ?? null,
          text: '',
          uses: [],
          usage: target.carry,
          settle: (err) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve();
          },
        };
        target.carry = ZERO_USAGE;
        target.turn = turn;
        signal.addEventListener('abort', onAbort, { once: true });
        run(target, turn, step, start, request, signal).catch((err: unknown) => {
          if (target.turn === turn) void drop(target, signal.aborted ? cancelled() : toGitEditError(err));
          else if (!signal.aborted) log('AI runtime: a call failed after its request was over', err);
        });
      });
    },

    async test(model) {
      const ctrl = new AbortController();
      tests.add(ctrl);
      const timer = setTimer(() => ctrl.abort(new GitEditError('TIMEOUT', 'The model did not answer in time.', { retryable: true })), testMs);
      // A holder, not `let`s: the callbacks below set them.
      const state: { session: RuntimeSession | null; off: (() => void) | null; over: boolean } = { session: null, off: null, over: false };
      try {
        const tools = await new Promise<boolean>((resolve, reject) => {
          // The reason says why: the time ran out, or `dispose` stopped it.
          ctrl.signal.addEventListener('abort', () => reject(toGitEditError(ctrl.signal.reason)), { once: true });
          void (async () => {
            const session = await adapter.createSession(TEST_CONFIG(model), [], ctrl.signal);
            if (state.over) return void end(session);
            state.session = session;
            state.off = session.onEvent((event) => {
              if (event.type === 'tool-call') resolve(true);
              else if (event.type === 'turn-end' || event.type === 'waiting') resolve(false);
              else if (event.type === 'error') reject(event.error);
            });
            await session.send({ text: 'Call the ping tool with ok set to true.', images: [] });
          })().catch(reject);
        });
        return { ok: true, tools, images: null, message: tools ? 'Connected' : 'Connected, but the model did not call the test tool.' };
      } catch (err) {
        return { ok: false, tools: null, images: null, message: toGitEditError(err).message };
      } finally {
        state.over = true;
        tests.delete(ctrl);
        clearTimer(timer);
        state.off?.();
        if (state.session) void end(state.session);
      }
    },

    async forget(session) {
      const entry = sessions.get(session);
      if (entry) await drop(entry);
    },

    async dispose() {
      for (const t of tests) t.abort(cancelled());
      await Promise.all([...live].map((e) => drop(e)));
    },
  };
}

// ---------------------------------------------------------------------------------------------------- helpers

/** The session's runtime ended since its last turn ({@link RuntimeSession.send}'s `details.runtimeStopped`). */
function runtimeStopped(err: unknown): boolean {
  return isGitEditError(err) && err.details?.['runtimeStopped'] === true;
}

function isToolResult(b: ContentBlock): b is ToolResult {
  return b.type === 'tool_result';
}

/**
 * A message's identity for the prefix check. A hash, not the JSON itself: a chat's images and pages would otherwise
 * be kept a second time in the host for as long as its session lives.
 */
function keyOf(message: ChatMessage): string {
  return createHash('sha256').update(JSON.stringify(message)).digest('base64');
}

/**
 * The keys of a request's messages ({@link keyOf}). The leading messages the request says are the very ones of the
 * request the entry's session saw last (`ModelRequest.continues`: the same message objects in the app) take their keys
 * from {@link Entry.seen}, so a tool round trip hashes what it added, not the whole conversation again. A request
 * that names another one (it went elsewhere, or failed) has every message hashed.
 */
function keysOf(request: ModelRequest, entry: Entry | undefined): string[] {
  const c = request.continues;
  const kept = entry && c && c.previous !== null && c.previous === entry.request ? entry.seen.slice(0, Math.min(c.unchanged, entry.seen.length - 1)) : [];
  return request.messages.map((m, i) => kept[i] ?? keyOf(m));
}

/** A plain object (not `null`, not an array). */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `ModelRequest.continues`: its id, the request before (or `null`) and a count of messages. */
function continuesOk(v: unknown): boolean {
  return (
    isRecord(v) &&
    typeof v['id'] === 'string' &&
    v['id'] !== '' &&
    (v['previous'] === null || typeof v['previous'] === 'string') &&
    Number.isSafeInteger(v['unchanged']) &&
    (v['unchanged'] as number) >= 0
  );
}

/**
 * The host checks a request only as a plain object; what the bridge relies on is checked here, so a broken request
 * fails as one instead of as a `TypeError`, and a non-string chat id can not start a new session with every request.
 */
function checkRequest(request: ModelRequest): void {
  const r: unknown = request;
  const ok =
    isRecord(r) &&
    typeof r['model'] === 'string' &&
    typeof r['system'] === 'string' &&
    typeof r['maxTokens'] === 'number' &&
    Array.isArray(r['messages']) &&
    r['messages'].every(
      (m) =>
        isRecord(m) &&
        (m['role'] === 'user' || m['role'] === 'assistant') &&
        Array.isArray(m['content']) &&
        m['content'].every((b) => isRecord(b) && typeof b['type'] === 'string'),
    ) &&
    Array.isArray(r['tools']) &&
    r['tools'].every((t) => isRecord(t) && typeof t['name'] === 'string') &&
    (r['session'] === undefined || (typeof r['session'] === 'string' && r['session'] !== '')) &&
    (r['continues'] === undefined || continuesOk(r['continues']));
  if (!ok) throw new GitEditError('INVALID_ARGUMENT', 'The request to the AI runtime is not valid.');
}

/** What a session is created with; a request that differs in any of it needs a new session. */
function configOf(request: ModelRequest): RuntimeSessionConfig {
  return { model: request.model, effort: request.effort, system: request.system, tools: request.tools, maxTokens: request.maxTokens };
}

function fingerprintOf(request: ModelRequest): string {
  return JSON.stringify([request.model, request.effort, request.system, request.tools.map((t) => [t.name, t.description, t.inputSchema]), request.maxTokens]);
}

/** A user message as a runtime takes it: its text blocks (the app's context block among them) and its images. */
function userInput(message: ChatMessage): UserInput {
  const text: string[] = [];
  const images: ImageData[] = [];
  for (const b of message.content) {
    if (b.type === 'text') text.push(b.text);
    else if (b.type === 'image') images.push({ mediaType: b.mediaType, data: b.data });
  }
  return { text: text.join('\n\n'), images };
}

function hasInput(input: UserInput): boolean {
  return input.text.trim() !== '' || input.images.length > 0;
}

/**
 * How a new session starts from a whole conversation: the earlier messages as history and the last user message as
 * the first turn. Tool results in that message stay in the history (a text typed after a stop is merged into them);
 * a message of tool results alone (Continue after the host restarted) puts the whole conversation into the history.
 * `INVALID_ARGUMENT` for a conversation without a user message to answer (no session could serve that either).
 */
function opening(messages: readonly ChatMessage[]): Opening {
  const last = messages[messages.length - 1];
  if (last?.role !== 'user') throw new GitEditError('INVALID_ARGUMENT', 'The conversation has no message to answer.');
  const results = last.content.filter(isToolResult);
  const input = userInput(last);
  const before = messages.slice(0, -1);
  if (hasInput(input)) return { history: results.length ? [...before, { role: 'user', content: results }] : before, input };
  if (results.length) return { history: [...messages], input: { text: CONTINUE_FROM_RESULTS, images: [] } };
  throw new GitEditError('INVALID_ARGUMENT', 'The conversation has no message to answer.');
}
