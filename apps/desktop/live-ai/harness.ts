import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_ANTHROPIC_MODEL,
  estimateTokens,
  modelRefKey,
  SUMMARY_PROMPT,
  type ChatMessage,
  type ModelInfo,
  type ModelRef,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolResultContent,
} from '@gitedit/ai';
import { createMockServices, type MockAiModel, type MockAppServices } from '@gitedit/app/services/mock';
import type { AiChatView } from '@gitedit/app/services';
import { createAiProvider } from '../src/host/ai-provider';

/**
 * The live AI checks (T13, NFR-13): the app's AI service over the mock repository, with the desktop host's real
 * provider code in place of the scripted model. What runs is what the chat runs in the app (system prompt, tool
 * definitions, `runTool`, the scope policy, the agent loop, compaction, the provider formats); only the repository is
 * the in-memory sample one, so a scenario can change it at will and nothing touches a real folder.
 *
 * Keys come from `GITEDIT_LIVE_*` variables only (never `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, so a developer's own
 * key is not used by accident). They go to the provider and nowhere else: not into reports, not into the mock's key
 * store (which holds a stand-in so the provider counts as set up).
 */

/** A model the checks run against. */
export interface LiveModel {
  /** "Anthropic claude-sonnet-5-5". */
  readonly label: string;
  readonly provider: 'anthropic' | 'openai';
  /** The model's id. */
  readonly id: string;
  readonly endpoint: string | null;
  /** `smoke`: only the basic scenarios (small local models fail the harder ones by design). */
  readonly suite: 'full' | 'smoke';
  readonly key: string | null;
}

export const OPENAI_ENDPOINT = 'https://api.openai.com/v1';
const OLLAMA_ENDPOINT = 'http://localhost:11434/v1';

/** The models the environment has keys (or a local server) for. */
export function liveModels(env: NodeJS.ProcessEnv = process.env): LiveModel[] {
  const out: LiveModel[] = [];
  const anthropic = env['GITEDIT_LIVE_ANTHROPIC_API_KEY']?.trim();
  if (anthropic) {
    const id = env['GITEDIT_LIVE_ANTHROPIC_MODEL']?.trim() || DEFAULT_ANTHROPIC_MODEL;
    out.push({ label: `Anthropic ${id}`, provider: 'anthropic', id, endpoint: null, suite: 'full', key: anthropic });
  }
  // OpenAI lists new models (pro, search, deep research ones among them) all the time: the model is named, never picked.
  const openai = env['GITEDIT_LIVE_OPENAI_API_KEY']?.trim();
  const openaiModel = env['GITEDIT_LIVE_OPENAI_MODEL']?.trim();
  if (openai && openaiModel)
    out.push({ label: `OpenAI ${openaiModel}`, provider: 'openai', id: openaiModel, endpoint: OPENAI_ENDPOINT, suite: 'full', key: openai });
  const ollama = env['GITEDIT_LIVE_OLLAMA_MODEL']?.trim();
  if (ollama) {
    const endpoint = env['GITEDIT_LIVE_OLLAMA_ENDPOINT']?.trim() || OLLAMA_ENDPOINT;
    out.push({ label: `Ollama ${ollama}`, provider: 'openai', id: ollama, endpoint, suite: 'smoke', key: null });
  }
  return out;
}

/** A provider for one model: the desktop host's `createAiProvider` on Node's `fetch`, with hooks for the scenarios. */
export interface LiveBackend extends MockAiModel {
  /** Runs before each request goes out (a scenario changes the repository between two tool calls). */
  beforeRequest: ((request: ModelRequest) => void) | null;
  /** Replaces a model's context window in the model list (the compaction scenario). */
  contextWindow: number | null;
  /** Tokens of every answer so far (input, output and cache), also of requests outside the chat (a commit message). */
  readonly tokens: () => number;
}

export function liveBackend(model: LiveModel): LiveBackend {
  const provider = createAiProvider({
    fetch: (url, init) => fetch(url, init),
    key: (p) => (p === model.provider ? model.key : null),
    // The OpenAI key goes only to OpenAI's API, as the app binds a key to the server it was entered for.
    keyFor: async (p, origin) => (p === model.provider && model.key && origin === new URL(OPENAI_ENDPOINT).origin ? model.key : null),
  });
  let tokens = 0;
  const backend: LiveBackend = {
    beforeRequest: null,
    contextWindow: null,
    tokens: () => tokens,
    stream(config, request, signal) {
      backend.beforeRequest?.(request);
      return events((emit) =>
        provider.stream(config, request, signal, (e) => {
          if (e.type === 'done') tokens += e.usage.inputTokens + e.usage.outputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens;
          emit(e);
        }),
      );
    },
    async models(config) {
      const list = await provider.models(config);
      return backend.contextWindow === null ? list : list.map((m): ModelInfo => ({ ...m, contextWindow: backend.contextWindow }));
    },
    test: (config) => provider.test(config),
  };
  return backend;
}

/** The callback stream of the host's provider as the async iterable the AI service reads. */
async function* events(run: (emit: (e: ModelStreamEvent) => void) => Promise<void>): AsyncIterable<ModelStreamEvent> {
  const queue: ModelStreamEvent[] = [];
  let wake: (() => void) | null = null;
  let finished = false;
  let failure: { err: unknown } | null = null;
  void run((e) => {
    queue.push(e);
    wake?.();
  }).then(
    () => {
      finished = true;
      wake?.();
    },
    (err: unknown) => {
      failure = { err };
      finished = true;
      wake?.();
    },
  );
  for (;;) {
    const next = queue.shift();
    if (next) {
      yield next;
      continue;
    }
    if (finished) {
      if (failure) throw (failure as { err: unknown }).err;
      return;
    }
    await new Promise<void>((r) => (wake = r));
    wake = null;
  }
}

/** A tool call of one turn, with what the tool answered. */
export interface ToolCall {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
  readonly result: string;
}

/** What one message to the chat led to. */
export interface Turn {
  readonly answer: string;
  readonly tools: readonly ToolCall[];
  /** The notices the chat showed (`refusal`, `auth`, `tool-limit`, …). */
  readonly notices: readonly string[];
  /** Whether earlier turns were summarized (compaction, FR-AI-33). */
  readonly summarized: boolean;
  /** Tokens of the turn as the chat counts them. */
  readonly tokens: number;
}

export interface LiveChat {
  readonly s: MockAppServices;
  readonly backend: LiveBackend;
  readonly model: ModelRef;
  /** Sends a message and waits until the chat is idle again. */
  send(text: string): Promise<Turn>;
  /** Every request the chat sent so far. */
  readonly requests: () => readonly ModelRequest[];
  dispose(): void;
}

export interface ChatOptions {
  /** The repository's chat access (default `edit`). */
  readonly access?: 'read' | 'edit';
  readonly wholeRepository?: boolean;
  /** Ask or Edit next to the message box (default `edit`). */
  readonly mode?: 'ask' | 'edit';
  /** What is on screen: a page in Read mode. */
  readonly page?: string;
}

const TURN_TIMEOUT_MS = 240_000;

/** A chat over the mock repository with the live model, ready for a first message. */
export async function openChat(model: LiveModel, o: ChatOptions = {}): Promise<LiveChat> {
  const backend = liveBackend(model);
  const s = createMockServices({
    startWithRepository: true,
    latencyMs: 0,
    ai: { key: model.provider === 'anthropic', chat: o.access ?? 'edit', wholeRepository: o.wholeRepository ?? false, model: backend },
  });
  const endpoint = model.endpoint ?? OPENAI_ENDPOINT;
  if (model.provider === 'openai') await s.ai.setApiKey('openai', 'live-check-stand-in', { endpoint });
  const ref: ModelRef = { provider: model.provider, id: model.id };
  const settings = s.settings.value.get();
  await s.settings.update({
    ai: {
      ...settings.ai,
      enabled: true,
      providers: { anthropic: model.provider === 'anthropic', openai: model.provider === 'openai', claude: false, copilot: false, codex: false },
      endpoint,
      model: ref,
      models: { ...settings.ai.models, [modelRefKey(ref)]: true },
      tokenBudget: 0,
    },
  });
  await until(() => s.ai.availability.get().chat === 'ready', 30_000, 'the chat to be ready');
  s.ai.setChatMode(o.mode ?? 'edit');
  await until(() => s.ai.chat.get().mode === (o.mode ?? 'edit'), 5_000, 'the chat mode');
  await until(() => sameRef(s.ai.chat.get().model, ref), 30_000, `the chat to use ${ref.provider}:${ref.id} (is it in the provider's model list?)`);
  if (o.page) s.ai.reportScreen({ screen: 'page', page: { path: o.page, title: o.page, mode: 'read' } });

  const requests = () => s.mock.ai.requests as readonly ModelRequest[];
  return {
    s,
    backend,
    model: ref,
    requests,
    dispose: () => s.dispose(),
    async send(text) {
      const before = requests().length;
      const entriesBefore = s.ai.chat.get().entries.length;
      s.ai.send(text);
      await until(
        () =>
          requests().length > before ||
          s.ai.chat
            .get()
            .entries.slice(entriesBefore)
            .some((e) => e.kind === 'notice'),
        60_000,
        'the request',
      );
      await until(() => s.ai.chat.get().status === 'idle', TURN_TIMEOUT_MS, 'the answer');
      return turnOf(s.ai.chat.get(), entriesBefore, requests().slice(before));
    },
  };
}

const sameRef = (a: ModelRef, b: ModelRef) => a.provider === b.provider && a.id === b.id;

/** The turn from the chat's entries since `from` and the requests it sent. */
function turnOf(view: AiChatView, from: number, sent: readonly ModelRequest[]): Turn {
  const entries = view.entries.slice(from);
  const answer = entries
    .filter((e): e is Extract<AiChatView['entries'][number], { kind: 'assistant' }> => e.kind === 'assistant')
    .map((e) => e.text)
    .join('\n\n');
  const notices = entries.flatMap((e) => (e.kind === 'notice' ? [e.notice.kind] : []));
  const tokens = entries.reduce((n, e) => n + (e.kind === 'usage' ? e.request : 0), 0);
  const chatRequests = sent.filter((r) => r.system !== SUMMARY_PROMPT);
  const last = chatRequests.at(-1);
  const first = chatRequests[0];
  // The turn's tool calls: the messages of its last request after its user message (the first request's last one).
  const start = first && last ? Math.max(0, indexOfMessage(last.messages, first.messages.at(-1))) : 0;
  return {
    answer,
    tools: last ? toolCalls(last.messages.slice(start)) : [],
    notices,
    summarized: sent.some((r) => r.system === SUMMARY_PROMPT) || entries.some((e) => e.kind === 'summary'),
    tokens,
  };
}

function indexOfMessage(messages: readonly ChatMessage[], m: ChatMessage | undefined): number {
  if (!m) return 0;
  const i = messages.indexOf(m);
  if (i >= 0) return i;
  // Compaction rebuilt the earlier messages: find the user message by its content.
  const key = JSON.stringify(m.content);
  for (let j = messages.length - 1; j >= 0; j--) if (JSON.stringify(messages[j]!.content) === key) return j;
  return 0;
}

export function toolCalls(messages: readonly ChatMessage[]): ToolCall[] {
  const results = new Map<string, { isError: boolean; result: string }>();
  for (const m of messages)
    for (const b of m.content) if (b.type === 'tool_result') results.set(b.toolUseId, { isError: b.isError, result: resultText(b.content) });
  const out: ToolCall[] = [];
  for (const m of messages)
    for (const b of m.content)
      if (b.type === 'tool_use') {
        const r = results.get(b.id);
        if (r) out.push({ name: b.name, input: b.input, ...r });
      }
  return out;
}

const resultText = (content: readonly ToolResultContent[]) => content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');

/** Every text the chat sent to the provider (system prompt, messages, tool results), for "never sent" checks. */
export function everythingSent(requests: readonly ModelRequest[]): string {
  return requests.map((r) => r.system + JSON.stringify(r.messages)).join('\n');
}

/** Tokens of the system prompt and the tool definitions of a request, as the chat's compaction counts them. */
export function fixedTokens(request: ModelRequest): number {
  return estimateTokens([], request.system + JSON.stringify(request.tools.map((t) => t.inputSchema)) + request.tools.map((t) => t.description).join(''));
}

export async function until(done: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// --- report ------------------------------------------------------------------------------------------------------------

export interface ScenarioRecord {
  readonly model: string;
  readonly scenario: string;
  attempts: number;
  passed: boolean;
  tokens: number;
  /** Tool calls of the last attempt: `read_page`, `edit_page ✗` for an error. */
  tools: string[];
  error: string | null;
}

const records = new Map<string, ScenarioRecord>();

/** Runs a scenario's body and records the attempt for the report (attempts, tools, tokens; never page contents). */
export async function recorded(model: string, scenario: string, body: (note: (t: Turn | number) => void) => Promise<void>): Promise<void> {
  const key = `${model}\u0000${scenario}`;
  const r = records.get(key) ?? { model, scenario, attempts: 0, passed: false, tokens: 0, tools: [], error: null };
  records.set(key, r);
  r.attempts++;
  r.tools = [];
  // A turn of the chat, or the tokens of a request outside it.
  const note = (t: Turn | number) => {
    if (typeof t === 'number') {
      r.tokens += t;
      return;
    }
    r.tokens += t.tokens;
    r.tools.push(...t.tools.map((c) => (c.isError ? `${c.name} ✗` : c.name)), ...t.notices.map((n) => `(${n})`));
  };
  try {
    await body(note);
    r.passed = true;
    r.error = null;
  } catch (err) {
    r.error = (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 300);
    throw err;
  }
}

/** Writes the report to `live-ai/results/report.md` and, on GitHub Actions, to the job summary. */
export function writeReport(dir: string): void {
  if (records.size === 0) return;
  const rows = [...records.values()];
  const lines = [
    '## Live AI checks',
    '',
    `${rows.filter((r) => r.passed).length} of ${rows.length} scenarios passed; ${rows.filter((r) => r.passed && r.attempts > 1).length} needed a second attempt. ${rows.reduce((n, r) => n + r.tokens, 0).toLocaleString('en-US')} tokens in all.`,
    '',
    '| Model | Scenario | Result | Attempts | Tokens | Tool calls (last attempt) |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map(
      (r) =>
        `| ${r.model} | ${r.scenario} | ${r.passed ? 'passed' : `**failed**: ${escape(r.error ?? '')}`} | ${r.attempts} | ${r.tokens.toLocaleString('en-US')} | ${escape(r.tools.join(', '))} |`,
    ),
    '',
  ];
  const text = lines.join('\n');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.md'), text);
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  if (summary) appendFileSync(summary, text);
}

/** One Markdown table cell: backslashes first, then the pipes that would end the cell. */
const escape = (t: string) => t.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
