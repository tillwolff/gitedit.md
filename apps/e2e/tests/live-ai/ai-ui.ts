import { expect, type Locator, type Page } from '@playwright/test';
import { DEFAULT_ANTHROPIC_MODEL } from '@gitedit/ai';

/**
 * The AI chat of the desktop app against a real provider, for the `live-ai` suites (T14, and the live AI checks of the
 * installed app, T15). Every helper takes only the window's `Page`, so it works on the built app launched by
 * Playwright (`tests/electron/support.ts`) and on an installed app reached over CDP (`--remote-debugging-port`). They
 * drive the window's services (`window.__gitedit`, set by apps/desktop/src/renderer/main.tsx) the way Settings > AI and
 * the chat panel do; the key goes to main's key store, as from Settings' API key dialog.
 */

/** A provider the live suites run against, from the `GITEDIT_LIVE_*` environment ({@link liveProviders}). */
export interface LiveProvider {
  readonly kind: 'anthropic' | 'openai';
  /** `Anthropic`, `OpenAI-compatible` (test titles). */
  readonly label: string;
  /** The API key; empty for a local OpenAI-compatible server (Ollama) that needs none. */
  readonly key: string;
  /** OpenAI-compatible only: the server (default OpenAI's own). */
  readonly endpoint?: string;
  /** The model id; `null`: the first model the provider lists. */
  readonly model: string | null;
}

const env = (name: string) => process.env[name]?.trim() ?? '';

/**
 * The providers configured in the environment, each run once:
 * - Anthropic: `GITEDIT_LIVE_ANTHROPIC_API_KEY`; `GITEDIT_LIVE_ANTHROPIC_MODEL`, a model id (default the app's own
 *   default, `DEFAULT_ANTHROPIC_MODEL`: what users get).
 * - OpenAI-compatible: `GITEDIT_LIVE_OPENAI_API_KEY` and/or `GITEDIT_LIVE_OPENAI_ENDPOINT` (default
 *   `https://api.openai.com/v1`; a local server such as Ollama needs no key), with `GITEDIT_LIVE_OPENAI_MODEL`, a model
 *   id (required: without it the provider does not run).
 * Never plain `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`: a developer's own key is not used by accident.
 */
export function liveProviders(): readonly LiveProvider[] {
  const out: LiveProvider[] = [];
  if (env('GITEDIT_LIVE_ANTHROPIC_API_KEY'))
    out.push({
      kind: 'anthropic',
      label: 'Anthropic',
      key: env('GITEDIT_LIVE_ANTHROPIC_API_KEY'),
      model: env('GITEDIT_LIVE_ANTHROPIC_MODEL') || DEFAULT_ANTHROPIC_MODEL,
    });
  // Only with a model named: the first one a server lists may not be a chat model (OpenAI lists embeddings too).
  if ((env('GITEDIT_LIVE_OPENAI_API_KEY') || env('GITEDIT_LIVE_OPENAI_ENDPOINT')) && env('GITEDIT_LIVE_OPENAI_MODEL'))
    out.push({
      kind: 'openai',
      label: 'OpenAI-compatible',
      key: env('GITEDIT_LIVE_OPENAI_API_KEY'),
      endpoint: env('GITEDIT_LIVE_OPENAI_ENDPOINT') || 'https://api.openai.com/v1',
      model: env('GITEDIT_LIVE_OPENAI_MODEL'),
    });
  return out;
}

/** One tool call of an answer, as the chat shows it under "Used n tools". */
export interface ToolCall {
  readonly name: string;
  /** "Read guides/deploy.md", "create_diagram (failed)". */
  readonly summary: string;
  readonly status: 'running' | 'done' | 'error';
}

/** What came back for a message. */
export interface ChatAnswer {
  /** The model's text. */
  readonly answer: string;
  readonly calls: readonly ToolCall[];
  /** Notices in the answer (`kind: title message`): provider errors, limits, refusals. */
  readonly notices: readonly string[];
}

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
}

type Entry =
  | { readonly kind: 'user'; readonly text: string }
  | { readonly kind: 'assistant'; readonly text: string; readonly streaming: boolean }
  | { readonly kind: 'tools'; readonly calls: readonly ToolCall[]; readonly running: boolean }
  | { readonly kind: 'notice'; readonly notice: { readonly kind: string; readonly title: string; readonly message: string } };

/** The window's services, as far as used here. */
interface Services {
  readonly ai: {
    setApiKey(provider: 'anthropic' | 'openai', key: string, o?: { readonly endpoint?: string }): Promise<void>;
    setRepoSettings(patch: { readonly chat?: 'off' | 'read' | 'edit' }): Promise<void>;
    readonly models: { get(): readonly { readonly ref: ModelRef; readonly name: string }[] };
    readonly providers: { get(): readonly { readonly kind: string; readonly models: readonly unknown[] | null; readonly modelsError: string | null }[] };
    readonly chat: { get(): { readonly status: 'idle' | 'running'; readonly entries: readonly Entry[] } };
    readonly availability: { get(): { readonly chat: string } };
    setChatModel(model: ModelRef): void;
    setChatMode(mode: 'ask' | 'edit'): void;
    newChat(): void;
  };
  readonly settings: {
    readonly value: { get(): { readonly ai: { readonly providers: Readonly<Record<string, boolean>> } & Record<string, unknown> } };
    update(patch: object): Promise<void>;
  };
}
type Globals = Record<string, { readonly services: Services } | undefined>;

/**
 * Turns the provider on with its key (and endpoint) and a token budget of 1,000,000 per request, lets the chat edit the open repository ({@link allowChatEdits}),
 * waits until the chat is ready with the provider's models listed, and makes the chosen model the chat's. Needs an open
 * repository. The model is also made the default one, so conversations started later ({@link newChat}) use it too.
 * Returns the model.
 */
export async function setUpProvider(page: Page, p: LiveProvider): Promise<{ readonly ref: ModelRef; readonly name: string }> {
  await page.evaluate(async (o) => {
    const { ai, settings } = (globalThis as unknown as Globals)['__gitedit']!.services;
    const cur = settings.value.get().ai;
    // A request with several tool turns resends the tools' descriptions (draw.io's XML rules) each turn: the default
    // budget of 200,000 tokens per request could stop it. Still a cap, so a looping model can not run up the bill.
    await settings.update({
      ai: { ...cur, providers: { ...cur.providers, [o.kind]: true }, tokenBudget: 1_000_000, ...(o.endpoint ? { endpoint: o.endpoint } : {}) },
    });
    if (o.key) await ai.setApiKey(o.kind, o.key, o.endpoint ? { endpoint: o.endpoint } : undefined);
  }, p);
  // The chat is `off` until the repository allows it, whatever the provider.
  await allowChatEdits(page);
  await expect
    .poll(() => page.evaluate(() => (globalThis as unknown as Globals)['__gitedit']!.services.ai.availability.get().chat), {
      message: `the chat is ready with ${p.label} (the key was accepted and the models listed)`,
      timeout: 60_000,
    })
    .toBe('ready');
  // `ready` comes as soon as the key is set (the chosen model counts as on before the list is in), so wait for the
  // provider's model list itself, and fail with its error when listing failed.
  await expect
    .poll(
      () =>
        page.evaluate((kind) => {
          const view = (globalThis as unknown as Globals)['__gitedit']!.services.ai.providers.get().find((v) => v.kind === kind);
          return view?.modelsError ?? (view?.models ? 'listed' : 'waiting');
        }, p.kind),
      { message: `the models of ${p.label} are listed`, timeout: 60_000 },
    )
    .toBe('listed');
  const models = await page.evaluate(() =>
    (globalThis as unknown as Globals)['__gitedit']!.services.ai.models.get().map((m) => ({ ref: m.ref, name: m.name })),
  );
  const model = models.find((m) => m.ref.provider === p.kind && (p.model === null || m.ref.id === p.model));
  expect(model, `the model ${p.model ?? `of ${p.label}`} among ${models.map((m) => m.ref.id).join(', ')}`).toBeTruthy();
  // The chat's model and the default model, which every new conversation starts with (Settings > AI).
  await page.evaluate(async (ref) => {
    const { ai, settings } = (globalThis as unknown as Globals)['__gitedit']!.services;
    await settings.update({ ai: { ...settings.value.get().ai, model: ref } });
    ai.setChatModel(ref);
  }, model!.ref);
  return model!;
}

/** Lets the chat edit the open repository (Settings > AI "What the chat may do": Edit). */
export async function allowChatEdits(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as Globals)['__gitedit']!.services.ai.setRepoSettings({ chat: 'edit' }));
}

/** Opens the chat beside the page on screen (its Agent button) and waits for the message box. */
export async function openChat(page: Page): Promise<void> {
  await page.getByTestId('agent-button').click();
  await expect(page.getByTestId('chat-input')).toBeVisible({ timeout: 20_000 });
}

/** Starts a new conversation in `mode` (default Edit). */
export async function newChat(page: Page, mode: 'ask' | 'edit' = 'edit'): Promise<void> {
  await page.evaluate((m) => {
    const ai = (globalThis as unknown as Globals)['__gitedit']!.services.ai;
    ai.newChat();
    ai.setChatMode(m);
  }, mode);
}

/**
 * Types `message` into the chat's message box and sends it with Enter, then waits for the whole answer (5 minutes at
 * most). `panel`: where the message box is when more than one shows (the diagram editor's); default the page.
 */
export async function sendChat(page: Page, message: string, panel?: Locator): Promise<ChatAnswer> {
  const box = (panel ?? page).getByTestId('chat-input');
  await box.fill(message);
  await box.press('Enter');
  await expect
    .poll(
      () =>
        page.evaluate((m) => {
          const c = (globalThis as unknown as Globals)['__gitedit']!.services.ai.chat.get();
          const at = c.entries.findLastIndex((e) => e.kind === 'user' && e.text === m);
          return at >= 0 && c.status === 'idle' && c.entries.length > at + 1;
        }, message),
      { message: 'the model answered', timeout: 5 * 60_000, intervals: [1000] },
    )
    .toBe(true);
  const entries = await page.evaluate((m) => {
    const c = (globalThis as unknown as Globals)['__gitedit']!.services.ai.chat.get();
    return c.entries.slice(c.entries.findLastIndex((e) => e.kind === 'user' && e.text === m) + 1);
  }, message);
  return {
    answer: entries.flatMap((e) => (e.kind === 'assistant' ? [e.text] : [])).join('\n'),
    calls: entries.flatMap((e) => (e.kind === 'tools' ? e.calls : [])),
    notices: entries.flatMap((e) => (e.kind === 'notice' ? [`${e.notice.kind}: ${e.notice.title} ${e.notice.message}`] : [])),
  };
}
