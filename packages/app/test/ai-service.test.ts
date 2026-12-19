import { afterEach, describe, expect, it } from 'vitest';
import { GitEditError, ValueStore } from '@gitedit/platform';
import { createMockServices, type MockAiModel, type MockAppServices } from '../src/services/mock';
import type { McpResponse } from '../src/services/ai/env';
import { cleanRewrite } from '../src/services/ai/service';
import type { AiChatView, PageEditSession } from '../src/services/types';

/**
 * The AI service over the mock environment (AI-A11, NFR-13): the chat runs the shared tools against the mock
 * repository, AI edits are written to the files like the user's, marked with the caller's name (D-36), and the limits
 * and errors show as the chat boards say.
 */
const DEPLOY = 'docs/guides/deploy.md';
let services: MockAppServices | null = null;

afterEach(() => {
  services?.dispose();
  services = null;
});

function open(o: Parameters<typeof createMockServices>[0] = {}): MockAppServices {
  services = createMockServices({ startWithRepository: true, latencyMs: 0, ai: { key: true, chat: 'edit', mcp: 'edit' }, ...o });
  return services;
}

async function settle(s: MockAppServices, done: (v: AiChatView) => boolean = (v) => v.status === 'idle'): Promise<AiChatView> {
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 5));
    const v = s.ai.chat.get();
    if (done(v) && v.entries.length > 0) return v;
  }
  throw new Error(`chat did not settle: ${JSON.stringify(s.ai.chat.get().entries.map((e) => e.kind))}`);
}

async function ready(s: MockAppServices, front: 'chat' | 'mcp' = 'chat'): Promise<void> {
  for (let i = 0; i < 100 && s.ai.availability.get()[front] !== 'ready'; i++) await new Promise((r) => setTimeout(r, 5));
  expect(s.ai.availability.get()[front]).toBe('ready');
}

const textOf = (r: McpResponse): string => (r.kind === 'tool' ? r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') : '');

/** Counts the edit sessions the AI opens and closes; `meanwhile` runs between opening and handing the session over. */
function countSessions(s: MockAppServices, meanwhile?: (session: PageEditSession) => void) {
  const counts = { opened: 0, closed: 0 };
  const pages = s.pages as { openEditor: MockAppServices['pages']['openEditor'] };
  const openEditor = pages.openEditor;
  pages.openEditor = async (path) => {
    const session = await openEditor(path);
    counts.opened++;
    meanwhile?.(session);
    return {
      ...session,
      close: () => {
        counts.closed++;
        return session.close();
      },
    };
  };
  return counts;
}

describe('AI service (FR-AI-08 to FR-AI-34)', () => {
  it('is off for a repository until the user turns it on (FR-AI-09)', async () => {
    const s = (services = createMockServices({ startWithRepository: true, latencyMs: 0, ai: { key: true } }));
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.ai.availability.get().chat).toBe('off');
    expect(s.ai.availability.get().mcp).toBe('off');
    await s.ai.setRepoSettings({ chat: 'read' });
    expect(s.ai.availability.get().chat).toBe('ready');
    await s.settings.update({ ai: { ...s.settings.value.get().ai, enabled: false } });
    expect(s.ai.availability.get().chat).toBe('disabled');
  });

  it('writes the AI edit to the file at once, marked with the AI’s name (FR-AI-22, FR-AI-27, D-36)', async () => {
    const s = open();
    await ready(s);
    s.ai.reportScreen({ screen: 'page', page: { path: DEPLOY, title: 'Deploy to production', mode: 'edit' }, selection: { anchor: 10, head: 10 } });
    s.ai.send('Add the smoke test command to step 3.');
    const v = await settle(s);
    const tools = v.entries.find((e) => e.kind === 'tools');
    expect(tools?.kind === 'tools' && tools.calls.map((c) => c.name)).toEqual(['read_page', 'validate_page', 'edit_page']);
    expect(v.entries.some((e) => e.kind === 'usage')).toBe(true);
    expect(await s.pages.markdown(DEPLOY)).toContain('make smoke ENV=staging');
    // On disk already, with no editor open: nothing is held back until a save.
    expect(s.mock.pageText(DEPLOY)).toContain('make smoke ENV=staging');
    expect(s.pages.changeMarks.get().get(DEPLOY)).toEqual({ ai: 'Chat', ais: ['Chat'], external: false });
    // The marks stay with the file: the page opened later shows them.
    const editor = await s.pages.openEditor(DEPLOY);
    expect(editor.changeMarks?.get().map((m) => [m.kind, m.by])).toEqual([['ai', 'Chat']]);
    await editor.close();
    // The context the message carried: the page and the cursor.
    const sent = s.mock.ai.requests[0]!.messages[0]!;
    expect(JSON.stringify(sent)).toContain('<app-context>');
    // The activity log lists every tool call with its caller (FR-AI-14).
    expect(s.ai.activity.get().map((a) => a.tool)).toEqual(['edit_page', 'validate_page', 'read_page']);
    expect(s.ai.activity.get().every((a) => a.caller === 'Chat')).toBe(true);
  });

  it('keeps read-only access from changing pages (FR-AI-09)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    s.ai.reportScreen({ screen: 'page', page: { path: DEPLOY, title: 'Deploy', mode: 'read' } });
    s.ai.send('Fix this page.');
    await settle(s);
    expect(s.mock.ai.requests[0]!.tools.some((t) => t.name === 'edit_page')).toBe(false);
    expect(await s.pages.markdown(DEPLOY)).not.toContain('make smoke');
  });

  it('Ask mode only reads, even where the repository allows edits, and the choice stays (FR-AI-30)', async () => {
    const s = open();
    await ready(s);
    expect(s.ai.chat.get()).toMatchObject({ mode: 'edit', canEdit: true });
    s.ai.setChatMode('ask');
    for (let i = 0; i < 20 && s.ai.chat.get().mode !== 'ask'; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.settings.value.get().ai.chatMode).toBe('ask');
    expect(s.ai.chat.get().mode).toBe('ask');
    s.ai.reportScreen({ screen: 'page', page: { path: DEPLOY, title: 'Deploy', mode: 'read' } });
    s.ai.send('Add the smoke test command to step 3.');
    await settle(s);
    const req = s.mock.ai.requests[0]!;
    expect(req.tools.some((t) => t.name === 'edit_page')).toBe(false);
    expect(req.tools.some((t) => t.name === 'read_page')).toBe(true);
    expect(req.system).toContain('The user chose Ask mode');
    expect(await s.pages.markdown(DEPLOY)).not.toContain('make smoke');
    // A new conversation keeps the mode; Edit lets the agent change the page again.
    s.ai.newChat();
    expect(s.ai.chat.get().mode).toBe('ask');
    s.ai.setChatMode('edit');
    for (let i = 0; i < 20 && s.ai.chat.get().mode !== 'edit'; i++) await new Promise((r) => setTimeout(r, 5));
    s.ai.send('Add the smoke test command to step 3.');
    await settle(s, (v) => v.status === 'idle' && v.entries.some((e) => e.kind === 'usage'));
    expect(s.mock.ai.requests.at(-1)!.tools.some((t) => t.name === 'edit_page')).toBe(true);
  });

  it('Edit mode never widens Read access (FR-AI-09, FR-AI-30)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    expect(s.ai.chat.get()).toMatchObject({ mode: 'edit', canEdit: false });
    s.ai.send('Fix this page.');
    await settle(s);
    const req = s.mock.ai.requests[0]!;
    expect(req.tools.some((t) => t.name === 'edit_page')).toBe(false);
    expect(req.system).toContain('the user allowed Read only');
  });

  it('a request stopped by a new conversation writes nothing into the new one (FR-AI-34)', async () => {
    const s = open();
    await ready(s);
    s.mock.ai.failNext('branch-wait');
    s.ai.send('Wait a moment');
    await settle(s, (v) => v.status === 'running');
    s.ai.newChat();
    for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.ai.chat.get()).toMatchObject({ id: null, status: 'idle', entries: [] });
    // The next message goes alone: the stopped request's history stayed with its own chat.
    s.ai.send('Hello');
    await settle(s);
    expect(s.mock.ai.requests.at(-1)!.messages).toHaveLength(1);
    expect(
      s.ai.chat
        .get()
        .entries.filter((e) => e.kind === 'user')
        .map((e) => e.kind === 'user' && e.text),
    ).toEqual(['Hello']);
  });

  it('New chat waits for the request it stops, so the old chat is kept with its end (FR-AI-34)', async () => {
    const s = open();
    await ready(s);
    // read_page waits until the test lets it go: the tool call runs when the user presses New chat.
    const pages = s.pages as { markdown: MockAppServices['pages']['markdown'] };
    const markdown = pages.markdown;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    pages.markdown = async (path) => {
      await gate;
      return markdown(path);
    };
    s.ai.reportScreen({ screen: 'page', page: { path: DEPLOY, title: 'Deploy to production', mode: 'read' } });
    s.ai.send('Add the smoke test command to step 3.');
    await settle(s, (v) => v.entries.some((e) => e.kind === 'tools' && e.running));
    const chatId = s.ai.chat.get().id!;
    s.ai.newChat();
    release();
    for (let i = 0; i < 200 && (s.ai.chat.get().id !== null || s.ai.chat.get().status !== 'idle'); i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.ai.chat.get()).toMatchObject({ id: null, status: 'idle', entries: [] });
    // Regression: the chat was kept halfway through the request: its tool calls spinning for good, no "Stopped", and
    // the messages without the model's turns.
    await s.ai.openChat(chatId);
    const v = s.ai.chat.get();
    expect(
      v.entries.some((e) => (e.kind === 'tools' && (e.running || e.calls.some((c) => c.status === 'running'))) || (e.kind === 'assistant' && e.streaming)),
    ).toBe(false);
    expect(v.entries.find((e) => e.kind === 'notice')).toMatchObject({ notice: { kind: 'cancelled' } });
    const key = [...s.mock.ai.store.keys()].find((k) => k.endsWith(`/ai-chat/${chatId}`))!;
    expect((s.mock.ai.store.get(key) as { messages: { role: string }[] }).messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('a new message waits for the request it stops, then goes after its end', async () => {
    const s = open();
    await ready(s);
    s.mock.ai.failNext('branch-wait');
    s.ai.send('First question');
    await settle(s, (v) => v.status === 'running');
    s.ai.send('Second question');
    await settle(s, (v) => v.status === 'idle' && v.entries.filter((e) => e.kind === 'user').length === 2 && v.entries.some((e) => e.kind === 'usage'));
    const last = s.mock.ai.requests.at(-1)!;
    expect(JSON.stringify(last.messages)).toContain('Second question');
    // The stopped request's notice is gone with the new message.
    expect(s.ai.chat.get().entries.some((e) => e.kind === 'notice')).toBe(false);
  });

  it('two messages sent at once run one request at a time: the second stops the first', async () => {
    const s = open();
    await ready(s);
    s.mock.ai.failNext('branch-wait');
    // Regression: both sends gathered their context, then each started a request; the first one ran on where Stop and
    // a branch switch could not reach it.
    s.ai.send('First question');
    s.ai.send('Second question');
    await settle(s, (v) => v.status === 'idle' && v.entries.filter((e) => e.kind === 'user').length === 2 && v.entries.some((e) => e.kind === 'usage'));
    expect(s.mock.ai.requests).toHaveLength(2);
    // The first request was stopped (a stopped request ends its runtime session), and nothing runs any more.
    expect(s.mock.ai.forgotten).toEqual([s.ai.chat.get().id]);
    expect(JSON.stringify(s.mock.ai.requests.at(-1)!.messages)).toContain('Second question');
  });

  it('names each chat request and says how many of its messages are the very ones of the request before (D-42)', async () => {
    const s = open();
    await ready(s);
    s.ai.reportScreen({ screen: 'page', page: { path: DEPLOY, title: 'Deploy to production', mode: 'read' } });
    s.ai.send('Add the smoke test command to step 3.');
    await settle(s);
    s.ai.send('Thanks');
    await settle(
      s,
      (v) => v.status === 'idle' && v.entries.filter((e) => e.kind === 'user').length === 2 && v.entries.filter((e) => e.kind === 'usage').length === 2,
    );
    const requests = s.mock.ai.requests;
    expect(requests.length).toBeGreaterThan(2);
    expect(requests[0]!.continues).toMatchObject({ previous: null, unchanged: 0 });
    // Regression: the host compared the whole conversation with every request. Each request names the one before and
    // keeps all of its messages (a tool round trip, the next message of the chat).
    for (let i = 1; i < requests.length; i++)
      expect(requests[i]!.continues).toEqual({ id: expect.any(String), previous: requests[i - 1]!.continues!.id, unchanged: requests[i - 1]!.messages.length });
    expect(new Set(requests.map((r) => r.continues!.id)).size).toBe(requests.length);
  });

  it('a Stop ends the chat’s runtime session, as deleting the chat does (D-42)', async () => {
    const s = open();
    await ready(s);
    s.mock.ai.failNext('branch-wait');
    s.ai.send('Wait a moment');
    await settle(s, (v) => v.status === 'running');
    const chatId = s.ai.chat.get().id!;
    expect(s.mock.ai.forgotten).toEqual([]);
    s.ai.stop();
    await settle(s, (v) => v.status === 'idle' && v.entries.some((e) => e.kind === 'notice'));
    expect(s.mock.ai.forgotten).toEqual([chatId]);
    // A request that ends by itself keeps its session for the next message.
    s.ai.send('Hello');
    await settle(s, (v) => v.status === 'idle' && v.entries.filter((e) => e.kind === 'user').length === 2 && v.entries.some((e) => e.kind === 'usage'));
    expect(s.mock.ai.forgotten).toEqual([chatId]);
    await s.ai.deleteChat(chatId);
    expect(s.mock.ai.forgotten).toEqual([chatId, chatId]);
  });

  it('shows provider errors and lets the user try again (FR-AI-33)', async () => {
    const s = open();
    await ready(s);
    s.mock.ai.failNext('auth');
    s.ai.send('Hello');
    let v = await settle(s);
    const notice = v.entries.find((e) => e.kind === 'notice');
    expect(notice?.kind === 'notice' && notice.notice.kind).toBe('auth');
    expect(v.canRetry).toBe(true);
    s.ai.retry();
    v = await settle(s, (x) => x.status === 'idle' && x.entries.some((e) => e.kind === 'assistant'));
    expect(v.entries.some((e) => e.kind === 'assistant')).toBe(true);
    expect(v.canRetry).toBe(false);
  });

  it('says which server the API key is for when the host did not send it there (NFR-07)', async () => {
    const s = open();
    await ready(s);
    s.mock.ai.failNext('key-elsewhere');
    s.ai.send('Hello');
    const v = await settle(s);
    const notice = v.entries.find((e) => e.kind === 'notice');
    expect(notice?.kind === 'notice' && notice.notice).toMatchObject({ kind: 'auth', message: expect.stringContaining('saved for api.openai.com') });
  });

  it('stops after 25 tool calls and continues on request (FR-AI-33)', async () => {
    const s = open();
    await ready(s);
    s.ai.send('Add a description to every page that has none.');
    let v = await settle(s);
    const limit = v.entries.find((e) => e.kind === 'notice');
    expect(limit?.kind === 'notice' && limit.notice.kind).toBe('tool-limit');
    expect(v.canContinue).toBe(true);
    s.ai.continue();
    v = await settle(s, (x) => x.status === 'idle' && !x.entries.some((e) => e.kind === 'notice' && e.notice.kind === 'tool-limit'));
    expect(v.status).toBe('idle');
  });

  it('cancels a request when the branch changes (FR-AI-16)', async () => {
    const s = open();
    await ready(s);
    s.mock.ai.failNext('branch-wait');
    s.ai.send('Wait a moment');
    await new Promise((r) => setTimeout(r, 20));
    expect(s.ai.chat.get().status).toBe('running');
    await s.git.checkout({ name: 'main', localChanges: 'carry' }).result.catch(() => {});
    const v = await settle(s);
    const n = v.entries.find((e) => e.kind === 'notice');
    expect(n?.kind === 'notice' && n.notice.kind).toBe('branch');
  });

  it('keeps conversations per repository (FR-AI-34)', async () => {
    const s = open();
    await ready(s);
    s.ai.send('First question');
    await settle(s);
    s.ai.newChat();
    await new Promise((r) => setTimeout(r, 10));
    expect(s.ai.history.get().map((h) => h.title)).toEqual(['First question']);
    await s.ai.openChat(s.ai.history.get()[0]!.id);
    expect(s.ai.chat.get().entries[0]).toMatchObject({ kind: 'user', text: 'First question' });
    await s.ai.deleteAllChats();
    expect(s.ai.history.get()).toEqual([]);
  });

  it('rewrites a selection as one marked AI edit (FR-AI-32)', async () => {
    const s = open();
    await ready(s);
    const text = await s.pages.markdown(DEPLOY);
    const from = text.indexOf('Every tag runs through');
    const to = text.indexOf('\n\n', from);
    await s.ai.rewrite({ path: DEPLOY, from, to, action: 'shorter' });
    const after = await s.pages.markdown(DEPLOY);
    expect(after.slice(0, from)).toBe(text.slice(0, from));
    expect(after.slice(to - text.length)).toBe(text.slice(to));
    expect(after.length).toBeLessThan(text.length);
    // What the model says around the new text does not go into the page.
    expect(after).not.toContain('I rewrite the selection');
    expect(s.mock.pageText(DEPLOY)).toBe(after);
    expect(s.pages.changeMarks.get().get(DEPLOY)?.ai).toBe('Chat');
  });

  it('takes only the text between the replacement tags of a rewrite’s answer (FR-AI-32)', () => {
    const answer = 'The user asks: "Add quickly". Insert it before "run":\n\n<replacement>\nThen quickly run the tests.\n</replacement>';
    expect(cleanRewrite(answer, 'Then run the tests.')).toBe('Then quickly run the tests.');
    // Without the tags, the whole answer (a model that did not use them), without its fence or quotes.
    expect(cleanRewrite('"Then quickly run."', 'Then run. ')).toBe('Then quickly run. ');
    // A selection that has the closing tag in it keeps it.
    expect(cleanRewrite('<replacement>Use </replacement> here.</replacement>', 'Use </replacement> there.')).toBe('Use </replacement> here.');
    // Regression: without the closing tag, the whole answer went into the page, the model's words and the tag with it.
    expect(cleanRewrite('I made it clearer.\n\n<replacement>\nThen quickly run the tests.\n', 'Then run the tests.')).toBe('Then quickly run the tests.');
  });

  it('does not write a rewrite whose answer was cut off at the model’s limit (FR-AI-32)', async () => {
    // Regression: the cut-off answer replaced the selection, so the end of the selected text was lost.
    const s = open();
    await ready(s);
    const text = await s.pages.markdown(DEPLOY);
    const from = text.indexOf('Every tag runs through');
    const to = text.indexOf('\n\n', from);
    s.mock.ai.failNext('cut-off');
    await expect(s.ai.rewrite({ path: DEPLOY, from, to, action: 'shorter' })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect(await s.pages.markdown(DEPLOY)).toBe(text);
    expect(s.pages.changeMarks.get().get(DEPLOY)?.ai).toBeUndefined();
  });

  it('does not write a refusal or an empty answer of a rewrite into the page (FR-AI-32)', async () => {
    // Regression: the refusal replaced the selection, and an empty answer deleted it, both as a marked AI edit.
    const s = open();
    await ready(s);
    const text = await s.pages.markdown(DEPLOY);
    const from = text.indexOf('Every tag runs through');
    const to = text.indexOf('\n\n', from);
    s.mock.ai.failNext('refusal');
    await expect(s.ai.rewrite({ path: DEPLOY, from, to, action: 'clearer' })).rejects.toMatchObject({ message: expect.stringMatching(/declined/) });
    s.mock.ai.failNext('empty');
    await expect(s.ai.rewrite({ path: DEPLOY, from, to, action: 'clearer' })).rejects.toMatchObject({ message: expect.stringMatching(/no text/) });
    expect(await s.pages.markdown(DEPLOY)).toBe(text);
    expect(s.pages.changeMarks.get().get(DEPLOY)?.ai).toBeUndefined();
  });

  it('rejects a refused or empty commit message suggestion, so the field keeps what the user typed (FR-AI-31)', async () => {
    // Regression: an empty answer resolved '' and the commit form replaced the user's message with an empty field.
    const s = open();
    await ready(s);
    s.mock.ai.failNext('empty');
    await expect(s.ai.suggestCommitMessage({ onText: () => {} })).rejects.toMatchObject({ message: expect.stringMatching(/no text/) });
    s.mock.ai.failNext('refusal');
    await expect(s.ai.suggestCommitMessage({ onText: () => {} })).rejects.toMatchObject({ message: expect.stringMatching(/declined/) });
  });

  it('marks a page the AI created with a title only as its change (FR-AI-24, FR-AI-27)', async () => {
    const s = open();
    await ready(s, 'mcp');
    const done = await s.mock.ai.callTool('Claude Code', 'create_page', { path: 'docs/guides/rollback.md', title: 'Rollback' });
    expect(textOf(done)).toMatch(/^Created docs\/guides\/rollback\.md, marked as yours/);
    expect(s.mock.pageText('docs/guides/rollback.md')).toBe('# Rollback\n');
    // Regression: the new page had the text already, so nothing marked it.
    expect(s.pages.changeMarks.get().get('docs/guides/rollback.md')).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
  });

  it('closes every page it opened for an edit, also when the edit is refused (FR-AI-22, D-36)', async () => {
    const s = open();
    await ready(s, 'mcp');
    let typeMeanwhile = false;
    const counts = countSessions(s, (session) => {
      // The user types between the agent's read and its edit.
      if (typeMeanwhile) session.update({ edits: [{ from: 0, to: 0, insert: 'Typed. ' }], text: `Typed. ${s.mock.pageText(DEPLOY)}` });
    });
    const read = textOf(await s.mock.ai.callTool('Claude Code', 'read_page', { path: DEPLOY }));
    const version = /version: (v[0-9a-f]+)/.exec(read)![1]!;
    const edits = [{ old: 'Run the smoke tests against staging.', new: 'Run the smoke tests against staging with `make smoke`.' }];
    const done = await s.mock.ai.callTool('Claude Code', 'edit_page', { path: DEPLOY, version, edits });
    expect(done.kind === 'tool' && done.isError).toBe(false);
    expect(textOf(done)).toMatch(/Written to the file and marked as yours until the user commits\. New version: v[0-9a-f]+/);
    expect(s.mock.pageText(DEPLOY)).toContain('with `make smoke`.');
    expect(s.pages.changeMarks.get().get(DEPLOY)?.ai).toBe('Claude Code');
    expect(counts).toEqual({ opened: 1, closed: 1 });

    // The version the result named is the page's version now: the next edit needs no new read.
    const next = /New version: (v[0-9a-f]+)/.exec(textOf(done))![1]!;
    const again = await s.mock.ai.callTool('Claude Code', 'edit_page', {
      path: DEPLOY,
      version: next,
      edits: [{ old: 'with `make smoke`.', new: 'with `make smoke ENV=staging`.' }],
    });
    expect(textOf(again)).toMatch(/^Changed /);
    expect(counts).toEqual({ opened: 2, closed: 2 });

    // Regression: a refused edit (CONFLICT) used to leave the page held open by the AI.
    const current = textOf(await s.mock.ai.callTool('Claude Code', 'read_page', { path: DEPLOY }));
    typeMeanwhile = true;
    const refused = await s.mock.ai.callTool('Claude Code', 'edit_page', {
      path: DEPLOY,
      version: /version: (v[0-9a-f]+)/.exec(current)![1]!,
      edits: [{ old: 'with `make smoke ENV=staging`.', new: 'with `make smoke`.' }],
    });
    expect(refused.kind === 'tool' && refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/changed meanwhile/);
    expect(counts).toEqual({ opened: 3, closed: 3 });
  });

  it('does not report an edit as written when the file did not get it: deleted on disk, replaced meanwhile (FR-AI-22, D-36)', async () => {
    const s = open();
    await ready(s, 'mcp');
    const before = s.mock.pageText(DEPLOY);
    const read = textOf(await s.mock.ai.callTool('Claude Code', 'read_page', { path: DEPLOY }));
    const version = /version: (v[0-9a-f]+)/.exec(read)![1]!;
    const edits = [{ old: 'Run the smoke tests against staging.', new: 'Run the smoke tests.' }];
    const pages = s.pages as { openEditor: MockAppServices['pages']['openEditor'] };
    const openEditor = pages.openEditor;
    let closed = 0;
    // The page is open in Edit and its file was deleted on disk ("This page was deleted on disk." with Put it back).
    pages.openEditor = async (path) => {
      const session = await openEditor(path);
      return { ...session, state: new ValueStore({ ...session.state.get(), deleted: true }), close: () => (closed++, session.close()) };
    };
    const deleted = await s.mock.ai.callTool('Claude Code', 'edit_page', { path: DEPLOY, version, edits });
    expect(deleted.kind === 'tool' && deleted.isError).toBe(true);
    expect(textOf(deleted)).toMatch(/was deleted on disk/);
    expect(textOf(deleted)).not.toMatch(/Written to the file/);
    expect(s.mock.pageText(DEPLOY)).toBe(before);
    expect(closed).toBe(1);

    // A change on disk replaced the edit while it was written: `flush` rejects, and the agent hears it.
    pages.openEditor = async (path) => {
      const session = await openEditor(path);
      return {
        ...session,
        flush: async () => {
          throw new GitEditError('CONFLICT', 'deploy.md changed outside GitEdit.md meanwhile, and the version on disk replaced the last edits.');
        },
      };
    };
    const replaced = await s.mock.ai.callTool('Claude Code', 'edit_page', { path: DEPLOY, version, edits });
    expect(replaced.kind === 'tool' && replaced.isError).toBe(true);
    expect(textOf(replaced)).toMatch(/could not be written: deploy\.md changed outside GitEdit\.md meanwhile/);
  });

  it('takes an AI edit into a page open in the editor and leaves the editor open (FR-AI-22)', async () => {
    const s = open();
    await ready(s);
    const editor = await s.pages.openEditor(DEPLOY);
    const incoming: string[] = [];
    editor.incoming.subscribe((e) => incoming.push(e.reason));
    const text = await s.pages.markdown(DEPLOY);
    const from = text.indexOf('Every tag runs through');
    await s.ai.rewrite({ path: DEPLOY, from, to: text.indexOf('\n\n', from), action: 'shorter' });
    expect(incoming).toEqual(['ai']);
    expect(editor.changeMarks?.get().map((m) => m.by)).toEqual(['Chat']);
    expect(s.mock.pageText(DEPLOY)).toBe(await s.pages.markdown(DEPLOY));
    // Still open: the session takes the user's next change.
    editor.update({ edits: [{ from: 0, to: 0, insert: 'x' }], text: `x${await s.pages.markdown(DEPLOY)}` });
    expect(await s.pages.markdown(DEPLOY)).toMatch(/^x/);
    await editor.close();
  });

  it('suggests a commit message from the staged changes (FR-AI-31)', async () => {
    const s = open();
    await ready(s);
    const seen: string[] = [];
    const message = await s.ai.suggestCommitMessage({ onText: (t) => seen.push(t) });
    expect(message).toMatch(/^docs: /);
    expect(seen.length).toBeGreaterThan(0);
    expect(s.mock.ai.requests[0]!.system).toMatch(/^Write a git commit message/);
  });

  it('holds remote images the AI added behind click-to-load (FR-AI-13)', async () => {
    const s = open();
    await ready(s);
    s.ai.reportScreen({ screen: 'page', page: { path: DEPLOY, title: 'Deploy', mode: 'edit' } });
    s.ai.send('Add the alert list screenshot from the Grafana docs below Roll back.');
    await settle(s);
    expect([...s.ai.addedImages.get().keys()]).toEqual(['https://grafana.com/media/docs/grafana/alerting/alert-rule-list.png']);
    expect(s.ai.addedImages.get().get('https://grafana.com/media/docs/grafana/alerting/alert-rule-list.png')).toBe('Chat');
  });

  it('serves MCP clients only after the user allowed them (FR-AI-35, FR-AI-36)', async () => {
    const s = open({ ai: { key: true, mcp: 'read' } });
    await ready(s).catch(() => {});
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.mock.ai.published()?.access).toBe('read');
    // The seed allows Claude Code; Cursor asks first.
    s.mock.ai.connectClient('Cursor');
    expect(s.ai.mcp.get().pending?.client).toBe('Cursor');
    const refused = await s.mock.ai.callTool('Cursor', 'get_workspace', {});
    expect(refused.kind === 'tool' && refused.isError).toBe(true);
    await s.ai.answerApproval(s.ai.mcp.get().pending!.id, true);
    expect(s.ai.settings.get()?.approvals.map((a) => a.name)).toContain('Cursor');
    const ok = await s.mock.ai.callTool('Cursor', 'get_workspace', {});
    expect(ok.kind === 'tool' && ok.isError).toBe(false);
    // Read access offers no write tools.
    const write = await s.mock.ai.callTool('Cursor', 'delete_page', { path: DEPLOY });
    expect(write.kind === 'tool' && write.isError).toBe(true);
    expect(s.ai.activity.get()[0]?.caller).toBe('Cursor');
  });

  it('closes every "Allow …?" of a client once the user allowed one of them (FR-AI-36)', async () => {
    const s = open();
    await ready(s, 'mcp');
    // Two terminals of Cursor connect before the user answers: the server asks once per session.
    s.mock.ai.connectClient('Cursor');
    s.mock.ai.connectSession('Cursor');
    const first = s.ai.mcp.get().pending!;
    expect(first.client).toBe('Cursor');
    await s.ai.answerApproval(first.id, true);
    // Regression: the second dialog stayed up, and its "Don't allow" revoked nothing.
    expect(s.ai.mcp.get().pending).toBeNull();
    expect(s.ai.settings.get()?.approvals.map((a) => a.name)).toContain('Cursor');
  });

  it('does not ask about a client again right after the user removed it (FR-AI-36)', async () => {
    const s = open();
    await ready(s, 'mcp');
    s.mock.ai.connectClient('Claude Code');
    expect(s.ai.mcp.get().clients.find((c) => c.name === 'Claude Code')?.connected).toBe(true);
    const asked: string[] = [];
    const off = s.ai.mcp.subscribe((m) => void (m.pending && asked.push(m.pending.client)));
    await s.ai.removeApproval('Claude Code');
    off();
    expect(s.ai.settings.get()?.approvals.map((a) => a.name)).not.toContain('Claude Code');
    // Regression: the window published without the approval while the client was still connected, so "Allow …?"
    // popped up at once (and stayed after the disconnect).
    expect(asked).toEqual([]);
    expect(s.ai.mcp.get().pending).toBeNull();
    expect(s.ai.mcp.get().clients.some((c) => c.name === 'Claude Code')).toBe(false);
    // Its next connection asks again.
    s.mock.ai.connectClient('Claude Code');
    expect(s.ai.mcp.get().pending?.client).toBe('Claude Code');
  });

  it('forgets a provider’s connection test when the default model changes, and its model list when the endpoint changes (FR-AI-29)', async () => {
    const s = open();
    await ready(s);
    const anthropic = () => s.ai.providers.get().find((p) => p.kind === 'anthropic')!;
    const openai = () => s.ai.providers.get().find((p) => p.kind === 'openai')!;
    await s.ai.refreshModels('anthropic');
    const test = await s.ai.testConnection('anthropic');
    expect(test.ok).toBe(true);
    expect(anthropic().test).not.toBeNull();
    // Another default model of the same provider: the test result goes, the list stays.
    await s.settings.update({ ai: { ...s.settings.value.get().ai, model: { provider: 'anthropic', id: 'claude-opus-5-5' } } });
    expect(anthropic().test).toBeNull();
    expect(anthropic().models).not.toBeNull();
    // The OpenAI-compatible endpoint changes: its test goes and its list is fetched again from the new endpoint;
    // Anthropic's stay.
    await s.settings.update({ ai: { ...s.settings.value.get().ai, providers: { ...s.settings.value.get().ai.providers, openai: true } } });
    await s.ai.refreshModels('openai');
    await s.ai.testConnection('openai');
    const listed = openai().models;
    await s.settings.update({ ai: { ...s.settings.value.get().ai, endpoint: 'http://localhost:1234/v1' } });
    expect(openai().test).toBeNull();
    expect(openai().models).not.toBe(listed);
    expect(anthropic().models).not.toBeNull();
    expect(openai().name).toBe('localhost:1234');
  });
});

describe('AI providers in parallel (FR-AI-29, D-42)', () => {
  const view = (s: MockAppServices, kind: string) => s.ai.providers.get().find((p) => p.kind === kind)!;
  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(check()).toBe(true);
  }

  it('offers the models of every provider that is on and ready, with marks on the models two providers offer', async () => {
    const s = open({ ai: { key: true, chat: 'edit', signedIn: ['copilot', 'codex'] } });
    await ready(s);
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'codex'));
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'copilot'));
    const options = s.ai.models.get();
    // In provider order: Anthropic, GitHub Copilot, Codex.
    expect([...new Set(options.map((o) => o.ref.provider))]).toEqual(['anthropic', 'copilot', 'codex']);
    const shared = (provider: string, id: string) => options.find((o) => o.ref.provider === provider && o.ref.id === id)?.shared;
    // Claude Sonnet 5.5 comes from Anthropic and Copilot, GPT-6 from Copilot and Codex.
    expect(shared('anthropic', 'claude-sonnet-5-5')).toBe(true);
    expect(shared('copilot', 'claude-sonnet-5.5')).toBe(true);
    expect(shared('copilot', 'gpt-6')).toBe(true);
    expect(shared('codex', 'gpt-6')).toBe(true);
    // Only one provider offers these.
    expect(shared('anthropic', 'claude-opus-5-5')).toBe(false);
    expect(shared('codex', 'gpt-6-codex')).toBe(false);
    expect(shared('copilot', 'gemini-3-pro')).toBe(false);
    // Turning a provider off takes its models away, and the marks of models only it shared.
    await s.settings.update({ ai: { ...s.settings.value.get().ai, providers: { ...s.settings.value.get().ai.providers, codex: false } } });
    expect(s.ai.models.get().some((o) => o.ref.provider === 'codex')).toBe(false);
    expect(s.ai.models.get().find((o) => o.ref.provider === 'copilot' && o.ref.id === 'gpt-6')?.shared).toBe(false);
  });

  it('sends each request to the chosen model’s provider and keeps the choice per conversation', async () => {
    const s = open({ ai: { key: true, chat: 'read', signedIn: ['codex'] } });
    await ready(s);
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'codex'));
    s.ai.setChatModel({ provider: 'codex', id: 'gpt-6-codex' });
    expect(s.ai.chat.get().model).toEqual({ provider: 'codex', id: 'gpt-6-codex' });
    s.ai.send('What does this page say?');
    await settle(s);
    expect(s.mock.ai.requestProviders.at(-1)).toBe('codex');
    expect(s.mock.ai.requests.at(-1)!.model).toBe('gpt-6-codex');
    // A new conversation starts with the default model again.
    s.ai.newChat();
    expect(s.ai.chat.get().model).toEqual({ provider: 'anthropic', id: 'claude-sonnet-5-5' });
  });

  it('keeps the effort per model: Medium to start, the last choice the next time, as the model offers it (FR-AI-30)', async () => {
    const s = open({ ai: { key: true, chat: 'read', signedIn: ['copilot', 'codex'] } });
    await ready(s);
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'codex'));
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'copilot'));
    // Each model lists its own levels; every model starts with Medium.
    expect(s.ai.chat.get()).toMatchObject({ effort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    s.ai.setChatModel({ provider: 'codex', id: 'gpt-6-codex' });
    expect(s.ai.chat.get()).toMatchObject({ effort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] });
    s.ai.setChatEffort('ultra');
    expect(s.ai.chat.get().effort).toBe('ultra');
    s.ai.send('What does this page say?');
    await settle(s);
    expect(s.mock.ai.requests.at(-1)!.effort).toBe('ultra');
    // Another model keeps its own effort; coming back to Codex brings Ultra back, in a new chat too.
    s.ai.setChatModel({ provider: 'copilot', id: 'gpt-6' });
    expect(s.ai.chat.get()).toMatchObject({ effort: 'medium', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] });
    s.ai.setChatEffort('none');
    s.ai.newChat();
    s.ai.setChatModel({ provider: 'codex', id: 'gpt-6-codex' });
    expect(s.ai.chat.get().effort).toBe('ultra');
    expect(s.settings.value.get().ai.efforts).toEqual({ 'codex:gpt-6-codex': 'ultra', 'copilot:gpt-6': 'none' });
    // A model without that level gets the nearest one it offers; one without any has no effort.
    s.ai.setChatModel({ provider: 'codex', id: 'gpt-6-mini' });
    await s.settings.update({ ai: { ...s.settings.value.get().ai, efforts: { ...s.settings.value.get().ai.efforts, 'codex:gpt-6-mini': 'ultra' } } });
    expect(s.ai.chat.get().effort).toBe('max');
    s.ai.setChatModel({ provider: 'copilot', id: 'gemini-3-pro' });
    expect(s.ai.chat.get()).toMatchObject({ effort: null, efforts: [] });
  });

  it('offers only the models that are on: outdated ones start off, the user’s choice counts (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read', signedIn: ['copilot', 'codex'] } });
    await ready(s);
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'codex'));
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'copilot'));
    const offered = () => s.ai.models.get().map((o) => `${o.ref.provider}:${o.ref.id}`);
    // Opus 4.8 next to Opus 5.5, Sonnet 5 next to Sonnet 5.5, and GPT-5.5 that Codex names an upgrade for.
    expect(view(s, 'anthropic').models?.find((m) => m.id === 'claude-opus-4-8')?.outdated).toBe(true);
    expect(view(s, 'copilot').models?.find((m) => m.id === 'claude-sonnet-5')?.outdated).toBe(true);
    expect(view(s, 'codex').models?.find((m) => m.id === 'gpt-5.5')?.outdated).toBe(true);
    expect(view(s, 'anthropic').models?.find((m) => m.id === 'claude-opus-5-5')?.outdated).toBe(false);
    expect(offered()).not.toContain('anthropic:claude-opus-4-8');
    expect(offered()).not.toContain('copilot:claude-sonnet-5');
    expect(offered()).not.toContain('codex:gpt-5.5');
    // Turned on, an outdated model is offered; turned off, a current one goes.
    const ai = s.settings.value.get().ai;
    await s.settings.update({ ai: { ...ai, models: { 'anthropic:claude-opus-4-8': true, 'copilot:gemini-3-pro': false } } });
    expect(offered()).toContain('anthropic:claude-opus-4-8');
    expect(offered()).not.toContain('copilot:gemini-3-pro');
    // A conversation whose model was turned off goes on with the default model.
    s.ai.setChatModel({ provider: 'codex', id: 'gpt-6' });
    await s.settings.update({ ai: { ...s.settings.value.get().ai, models: { ...s.settings.value.get().ai.models, 'codex:gpt-6': false } } });
    expect(s.ai.chat.get().model).toEqual({ provider: 'anthropic', id: 'claude-sonnet-5-5' });
    s.ai.send('What does this page say?');
    await settle(s);
    expect(s.mock.ai.requestProviders.at(-1)).toBe('anthropic');
    // With the default model off too, the first model that is on answers.
    await s.settings.update({ ai: { ...s.settings.value.get().ai, models: { ...s.settings.value.get().ai.models, 'anthropic:claude-sonnet-5-5': false } } });
    expect(s.ai.chat.get().model).toEqual({ provider: 'anthropic', id: 'claude-opus-5-5' });
  });

  it('a chosen model that became outdated gives way to its newer version, not to the first model listed (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    const answer = s.mock.ai.holdModels('anthropic');
    await until(() => s.mock.ai.modelListings.some((l) => l.provider === 'anthropic'));
    const info = (id: string) => ({ id, name: id, efforts: [], images: true, contextWindow: 200_000, maxOutput: 64_000 });
    // Regression: once Sonnet 5.6 came out, the default Sonnet 5.5 gave way to Opus, the model listed first.
    answer(['claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5'].map(info));
    await until(() => view(s, 'anthropic').models?.length === 3);
    expect(view(s, 'anthropic').models?.find((m) => m.id === 'claude-sonnet-5-5')?.outdated).toBe(true);
    expect(s.settings.value.get().ai.model).toEqual({ provider: 'anthropic', id: 'claude-sonnet-5-5' });
    expect(s.ai.chat.get().model).toEqual({ provider: 'anthropic', id: 'claude-sonnet-5-6' });
    s.ai.send('What does this page say?');
    await settle(s);
    expect(s.mock.ai.requests.at(-1)!.model).toBe('claude-sonnet-5-6');
    // A model the user turned on again stays theirs.
    await s.settings.update({ ai: { ...s.settings.value.get().ai, models: { 'anthropic:claude-sonnet-5-5': true } } });
    expect(s.ai.chat.get().model).toEqual({ provider: 'anthropic', id: 'claude-sonnet-5-5' });
  });

  it('tells a provider still being checked or listed from none set up (D-42)', async () => {
    // Only GitHub Copilot, and Anthropic (the default model's provider) without a key.
    const s = open({ ai: { key: false, chat: 'read', signedIn: ['copilot'] } });
    const release = s.mock.ai.holdAccounts();
    const answer = s.mock.ai.holdModels('copilot');
    await until(() => view(s, 'copilot').checking && s.ai.availability.get().chat !== 'no-repository');
    // Regression: the chat said to set up a provider while Copilot's runtime was still starting.
    expect(s.ai.availability.get().chat).toBe('no-model');
    release();
    await until(() => view(s, 'copilot').ready);
    expect(s.ai.availability.get().chat).toBe('no-model');
    // The listing fails (offline): the chat waits for a model, and its notice says why.
    answer('NETWORK');
    await until(() => view(s, 'copilot').modelsError !== null);
    expect(s.ai.availability.get().chat).toBe('no-model');
    s.ai.send('Hello');
    const v = await settle(s, (x) => x.entries.some((e) => e.kind === 'notice'));
    expect(v.entries.find((e) => e.kind === 'notice')).toMatchObject({
      notice: { title: 'No model to answer yet', message: expect.stringContaining('Couldn’t list the models of GitHub Copilot') },
    });
    // Listed again: ready.
    await s.ai.refreshModels('copilot');
    await ready(s);
    // Signed out, nothing is set up any more.
    await s.ai.signOut('copilot');
    expect(s.ai.availability.get().chat).toBe('no-key');
  });

  it('falls back to a ready provider when the default model’s provider is off, and is not ready without any', async () => {
    const s = open({ ai: { key: false, chat: 'read', signedIn: ['copilot'] } });
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'copilot'));
    await ready(s);
    // Anthropic (the default model's provider) has no key: Copilot's first model answers.
    expect(s.ai.chat.get().model.provider).toBe('copilot');
    expect(s.ai.availability.get().providerName).toBe('GitHub Copilot');
    await s.ai.signOut('copilot');
    expect(view(s, 'copilot').account?.status).toBe('signed-out');
    expect(s.ai.availability.get().chat).toBe('no-key');
  });

  it('signs in to an account provider through the browser and turns it on (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    expect(s.settings.value.get().ai.providers.copilot).toBe(false);
    const done = s.ai.signIn('copilot');
    await until(() => view(s, 'copilot').account?.status === 'signing-in');
    expect(view(s, 'copilot').account?.verification).toEqual({ url: 'https://github.com/login/device', code: 'B2F4-91KD' });
    s.mock.ai.finishSignIn('copilot');
    await done;
    expect(view(s, 'copilot').account).toMatchObject({ status: 'signed-in', name: 'maria-dev', plan: 'Copilot Pro' });
    expect(s.settings.value.get().ai.providers.copilot).toBe(true);
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'copilot'));
    // Cancelling a second sign-in leaves the account as it is, without a message.
    await s.ai.signOut('copilot');
    const again = s.ai.signIn('copilot');
    await until(() => view(s, 'copilot').account?.status === 'signing-in');
    s.ai.cancelSignIn('copilot');
    await expect(again).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(view(s, 'copilot').account).toMatchObject({ status: 'signed-out', message: null });
    // A refused sign-in says why.
    const refused = s.ai.signIn('codex');
    await until(() => view(s, 'codex').account?.status === 'signing-in');
    s.mock.ai.finishSignIn('codex', false);
    await expect(refused).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(view(s, 'codex').account?.message).toMatch(/did not complete the sign-in/);
  });

  it('signs in to GitHub Copilot with a fine-grained token instead, and removing it signs out (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    expect(view(s, 'copilot').token).toEqual({ status: 'none', hint: null });
    // Not such a token: refused before anything is stored.
    await expect(s.ai.signInWithToken('copilot', 'ghp_16C7e42F292c6912E7710c838347Ae178B4a')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(view(s, 'copilot').token?.status).toBe('none');
    await s.ai.signInWithToken('copilot', ' github_pat_11ABCDEFG0123456789_tokenvalue9z9z ');
    expect(view(s, 'copilot').token).toMatchObject({ status: 'stored', hint: 'github…9z9z' });
    expect(view(s, 'copilot').account).toMatchObject({ status: 'signed-in', name: 'maria-dev' });
    expect(s.settings.value.get().ai.providers.copilot).toBe(true);
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'copilot'));
    // Signing out of an account signed in with a token removes the token.
    await s.ai.signOut('copilot');
    expect(view(s, 'copilot').token?.status).toBe('none');
    expect(view(s, 'copilot').account).toMatchObject({ status: 'signed-out', message: null });
    expect(s.ai.models.get().some((o) => o.ref.provider === 'copilot')).toBe(false);
    // A token GitHub does not accept goes again, and the account says why.
    await expect(s.ai.signInWithToken('copilot', 'github_pat_11ABCDEFG0123456789_rejectedtoken')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(view(s, 'copilot').token?.status).toBe('none');
    expect(view(s, 'copilot').account?.message).toMatch(/^GitHub didn’t accept the token/);
    // Remove (the token's line) signs out the same way.
    await s.ai.signInWithToken('copilot', 'github_pat_11ABCDEFG0123456789_tokenvalue9z9z');
    await s.ai.removeToken('copilot');
    expect(view(s, 'copilot')).toMatchObject({ token: { status: 'none' }, account: { status: 'signed-out' } });
  });

  it('asks for an account only while AI features and that provider are on (FR-AI-09: off contacts nothing)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.mock.ai.accountReads).toEqual([]);
    await s.settings.update({ ai: { ...s.settings.value.get().ai, providers: { ...s.settings.value.get().ai.providers, codex: true } } });
    await until(() => s.mock.ai.accountReads.includes('codex'));
    expect(s.mock.ai.accountReads).not.toContain('copilot');
    // With AI features off, turning a provider on asks nothing.
    await s.settings.update({ ai: { ...s.settings.value.get().ai, enabled: false } });
    await s.settings.update({ ai: { ...s.settings.value.get().ai, providers: { ...s.settings.value.get().ai.providers, copilot: true } } });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.mock.ai.accountReads).not.toContain('copilot');
  });

  it('shows a runtime update after a GitEdit.md update as such, and the account once it is done (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read', signedIn: ['copilot'] } });
    await ready(s);
    await until(() => view(s, 'copilot').ready);
    // The provider is turned on again while the host updates its runtime.
    s.mock.ai.updateRuntime('copilot', true);
    const providers = (copilot: boolean) => ({ ai: { ...s.settings.value.get().ai, providers: { ...s.settings.value.get().ai.providers, copilot } } });
    await s.settings.update(providers(false));
    await s.settings.update(providers(true));
    await until(() => view(s, 'copilot').updating);
    expect(view(s, 'copilot').account).toMatchObject({ status: 'signing-in', message: 'Updating GitHub Copilot… 40%' });
    expect(view(s, 'copilot').ready).toBe(false);
    s.mock.ai.updateRuntime('copilot', false);
    // Settings looks again by itself until the update is done.
    for (let i = 0; i < 80 && view(s, 'copilot').updating; i++) await new Promise((r) => setTimeout(r, 50));
    expect(view(s, 'copilot')).toMatchObject({ updating: false, ready: true, account: { status: 'signed-in' } });
    const reads = s.mock.ai.accountReads.length;
    await new Promise((r) => setTimeout(r, 1700));
    expect(s.mock.ai.accountReads).toHaveLength(reads);
  });

  const ai = (s: MockAppServices) => s.settings.value.get().ai;
  const turn = (s: MockAppServices, kind: 'anthropic' | 'openai' | 'copilot' | 'codex', on: boolean) =>
    s.settings.update({ ai: { ...ai(s), providers: { ...ai(s).providers, [kind]: on } } });
  const tick = async (n = 10) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 5));
  };

  it('lists a provider’s models again after a listing failed or found nothing: turned on again, a test that connects, List models again', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    const openai = () => view(s, 'openai');
    // The server is not running yet when the provider is turned on.
    let answer = s.mock.ai.holdModels('openai');
    await turn(s, 'openai', true);
    answer('NETWORK');
    await until(() => openai().modelsError !== null);
    expect(openai().models).toBeNull();
    // Regression: turning it off and on again, or a test that connects, did not list again (until a restart).
    await turn(s, 'openai', false);
    await turn(s, 'openai', true);
    await until(() => openai().models !== null);
    expect(openai().modelsError).toBeNull();
    expect(s.ai.models.get().some((o) => o.ref.provider === 'openai')).toBe(true);

    // Another endpoint whose server is not running yet: a test that connects lists it again.
    answer = s.mock.ai.holdModels('openai');
    await s.settings.update({ ai: { ...ai(s), endpoint: 'http://localhost:1234/v1' } });
    answer('NETWORK');
    await until(() => openai().modelsError !== null);
    expect(openai().models).toBeNull();
    expect((await s.ai.testConnection('openai')).ok).toBe(true);
    await until(() => openai().models !== null);
    expect(openai().modelsError).toBeNull();

    // A server with no models yet: listed again once it is turned on again, or once a test connects.
    answer = s.mock.ai.holdModels('openai');
    await s.settings.update({ ai: { ...ai(s), endpoint: 'http://localhost:8080/v1' } });
    answer([]);
    await until(() => openai().models?.length === 0);
    await turn(s, 'openai', false);
    await turn(s, 'openai', true);
    await until(() => (openai().models?.length ?? 0) > 0);
    answer = s.mock.ai.holdModels('openai');
    await s.settings.update({ ai: { ...ai(s), endpoint: 'http://localhost:11434/v1' } });
    answer([]);
    await until(() => openai().models?.length === 0);
    expect((await s.ai.testConnection('openai')).ok).toBe(true);
    await until(() => (openai().models?.length ?? 0) > 0);
    // A provider with models is not listed again when it is turned on again or a test connects.
    const listings = s.mock.ai.modelListings.length;
    await turn(s, 'openai', false);
    await turn(s, 'openai', true);
    await s.ai.testConnection('openai');
    await tick();
    expect(s.mock.ai.modelListings).toHaveLength(listings);

    // List models again (Settings): the error goes while it lists.
    answer = s.mock.ai.holdModels('openai');
    const failing = s.ai.refreshModels('openai');
    answer('NETWORK');
    await expect(failing).rejects.toMatchObject({ code: 'NETWORK' });
    expect(openai().modelsError).toMatch(/could not be reached/);
    answer = s.mock.ai.holdModels('openai');
    const again = s.ai.refreshModels('openai');
    expect(openai().modelsError).toBeNull();
    answer();
    expect((await again).length).toBeGreaterThan(0);
    expect(openai().modelsError).toBeNull();
  });

  it('drops a model listing of the settings before and lists for the new ones (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    const openai = () => view(s, 'openai');
    const listed = () => s.mock.ai.modelListings.filter((l) => l.provider === 'openai').map((l) => l.endpoint);
    const first = ai(s).endpoint;
    // The first endpoint is slow to answer; the user corrects it meanwhile.
    const slow = s.mock.ai.holdModels('openai');
    await turn(s, 'openai', true);
    await until(() => listed().length === 1);
    await s.settings.update({ ai: { ...ai(s), endpoint: 'http://localhost:1234/v1' } });
    // Regression: the new endpoint was not listed while the old listing ran, and got the old endpoint's answer.
    await until(() => openai().models !== null);
    expect(listed()).toEqual([first, 'http://localhost:1234/v1']);
    const models = openai().models;
    slow([{ id: 'from-the-old-endpoint', name: 'from-the-old-endpoint', efforts: [], images: false, contextWindow: 8_000, maxOutput: null }]);
    await tick();
    expect(openai().models).toBe(models);
    expect(s.ai.models.get().some((o) => o.ref.id === 'from-the-old-endpoint')).toBe(false);

    // An error of the old endpoint does not land on the new one either; a listing asked for it says it was replaced.
    const failing = s.mock.ai.holdModels('openai');
    const replaced = s.ai.refreshModels('openai');
    await s.settings.update({ ai: { ...ai(s), endpoint: 'http://localhost:8080/v1' } });
    await until(() => listed().length === 4 && openai().models !== null);
    failing('NETWORK');
    await expect(replaced).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(openai().modelsError).toBeNull();
    expect(openai().models).not.toBeNull();
    expect(listed().at(-1)).toBe('http://localhost:8080/v1');
  });

  it('checks an account provider from the moment it is on until its runtime answers, an error or a sign-in too (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    const copilot = () => view(s, 'copilot');
    const seen: { enabled: boolean; checking: boolean }[] = [];
    s.ai.providers.subscribe((list) => {
      const c = list.find((p) => p.kind === 'copilot')!;
      seen.push({ enabled: c.enabled, checking: c.checking });
    });
    let answer = s.mock.ai.holdAccounts();
    await turn(s, 'copilot', true);
    // Never on without checking before the first answer (the account line would offer a sign-in meanwhile).
    expect(seen.find((v) => v.enabled)).toEqual({ enabled: true, checking: true });
    expect(copilot()).toMatchObject({ enabled: true, checking: true, ready: false });
    answer();
    await until(() => !copilot().checking);
    expect(copilot().account?.status).toBe('signed-out');

    // A runtime that does not start answers with an error: the check ends with it.
    await turn(s, 'copilot', false);
    expect(copilot().checking).toBe(false);
    answer = s.mock.ai.holdAccounts();
    await turn(s, 'copilot', true);
    expect(copilot().checking).toBe(true);
    answer('The GitHub Copilot runtime did not start.');
    await until(() => !copilot().checking);
    expect(copilot().account).toMatchObject({ status: 'unavailable', message: 'The GitHub Copilot runtime did not start.' });

    // AI features turned on again with the provider on: checking again, in the same update that turns it on.
    await s.settings.update({ ai: { ...ai(s), enabled: false } });
    expect(copilot()).toMatchObject({ enabled: false, checking: false });
    seen.length = 0;
    answer = s.mock.ai.holdAccounts();
    await s.settings.update({ ai: { ...ai(s), enabled: true } });
    expect(seen.find((v) => v.enabled)).toEqual({ enabled: true, checking: true });
    answer();
    await until(() => !copilot().checking);

    // A sign-in the user starts ends the check; the look it replaced drops its answer, also when it comes last.
    await turn(s, 'copilot', false);
    const replaced = s.mock.ai.holdAccounts();
    await turn(s, 'copilot', true);
    expect(copilot().checking).toBe(true);
    const done = s.ai.signIn('copilot');
    expect(copilot().checking).toBe(false);
    await until(() => copilot().account?.status === 'signing-in');
    const reads = s.mock.ai.accountReads.length;
    answer = s.mock.ai.holdAccounts();
    s.mock.ai.finishSignIn('copilot');
    // The account is read once more after the sign-in.
    await until(() => s.mock.ai.accountReads.length === reads + 1);
    answer();
    await done;
    expect(copilot()).toMatchObject({ checking: false, ready: true, account: { status: 'signed-in' } });
    replaced();
    await tick();
    expect(copilot()).toMatchObject({ checking: false, ready: true, account: { status: 'signed-in' } });
    // A sign-out ends a check too.
    await turn(s, 'copilot', false);
    answer = s.mock.ai.holdAccounts();
    await turn(s, 'copilot', true);
    expect(copilot().checking).toBe(true);
    await s.ai.signOut('copilot');
    expect(copilot()).toMatchObject({ checking: false, account: { status: 'signed-out' } });
    answer();
    await tick();
    expect(copilot()).toMatchObject({ checking: false, account: { status: 'signed-out' } });
    // Key providers are never checking.
    expect(s.ai.providers.get().filter((p) => p.checking)).toEqual([]);
  });

  it('reads the account through again after a sign-in ends, so a runtime update the host starts then shows and is followed (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    const copilot = () => view(s, 'copilot');
    const signingIn = () => until(() => copilot().account?.status === 'signing-in' && copilot().account?.verification !== null);
    await turn(s, 'copilot', true);
    await until(() => copilot().account?.status === 'signed-out' && !copilot().checking);
    // The user cancels the sign-in, and the host starts updating the runtime at that moment (an older install is there
    // after a GitEdit.md update).
    const cancelled = s.ai.signIn('copilot');
    await signingIn();
    s.mock.ai.updateRuntime('copilot', true);
    s.ai.cancelSignIn('copilot');
    await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' });
    // Regression: the account was read once, so "signing-in" without a sign-in stayed: a spinner for good, its Cancel
    // doing nothing, and no Sign in.
    expect(copilot()).toMatchObject({
      updating: true,
      checking: false,
      account: { status: 'signing-in', message: 'Updating GitHub Copilot… 40%', verification: null },
    });
    s.mock.ai.updateRuntime('copilot', false);
    for (let i = 0; i < 80 && copilot().updating; i++) await new Promise((r) => setTimeout(r, 50));
    expect(copilot()).toMatchObject({ updating: false, account: { status: 'signed-out', message: null } });

    // A refused sign-in says why; while the runtime updates, the update's progress shows instead.
    const refused = s.ai.signIn('copilot');
    await signingIn();
    s.mock.ai.finishSignIn('copilot', false);
    await expect(refused).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(copilot()).toMatchObject({ updating: false, account: { status: 'signed-out', message: 'GitHub did not complete the sign-in.' } });
    const refusedWhileUpdating = s.ai.signIn('copilot');
    await signingIn();
    s.mock.ai.updateRuntime('copilot', true);
    s.mock.ai.finishSignIn('copilot', false);
    await expect(refusedWhileUpdating).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(copilot()).toMatchObject({ updating: true, account: { status: 'signing-in', message: 'Updating GitHub Copilot… 40%' } });
    s.mock.ai.updateRuntime('copilot', false);
    for (let i = 0; i < 80 && copilot().updating; i++) await new Promise((r) => setTimeout(r, 50));
    expect(copilot()).toMatchObject({ updating: false, account: { status: 'signed-out' } });

    // A sign-in that succeeds is read through once more as well.
    const reads = s.mock.ai.accountReads.length;
    const ok = s.ai.signIn('copilot');
    await signingIn();
    s.mock.ai.finishSignIn('copilot');
    await ok;
    expect(s.mock.ai.accountReads).toHaveLength(reads + 1);
    expect(copilot()).toMatchObject({ checking: false, updating: false, ready: true, account: { status: 'signed-in', name: 'maria-dev' } });
  });

  it('a chat kept by a version with one provider follows the default model (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read', signedIn: ['codex'] } });
    await ready(s);
    await until(() => s.ai.models.get().some((o) => o.ref.provider === 'codex'));
    s.ai.send('First question');
    await settle(s);
    const chatId = s.ai.chat.get().id!;
    s.ai.newChat();
    await tick(2);
    // As a version with one provider kept it: the model's id only, from the time Anthropic was the provider.
    const key = [...s.mock.ai.store.keys()].find((k) => k.endsWith(`/ai-chat/${chatId}`))!;
    s.mock.ai.store.set(key, { ...(s.mock.ai.store.get(key) as object), model: 'claude-opus-5-5' });
    await s.settings.update({ ai: { ...ai(s), model: { provider: 'codex', id: 'gpt-6-codex' } } });
    await s.ai.openChat(chatId);
    // Regression: it became Codex with a Claude model's id.
    expect(s.ai.chat.get().model).toEqual({ provider: 'codex', id: 'gpt-6-codex' });
    s.ai.send('Second question');
    await settle(
      s,
      (v) => v.status === 'idle' && v.entries.filter((e) => e.kind === 'user').length === 2 && v.entries.filter((e) => e.kind === 'usage').length === 2,
    );
    expect(s.mock.ai.requestProviders.at(-1)).toBe('codex');
    expect(s.mock.ai.requests.at(-1)!.model).toBe('gpt-6-codex');
  });

  it('keeps the account with why when a sign-out fails (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read', signedIn: ['copilot'] } });
    await ready(s);
    await until(() => view(s, 'copilot').account?.status === 'signed-in');
    s.mock.ai.failNextSignOut('copilot', new GitEditError('TIMEOUT', 'GitHub Copilot did not answer. Try again.', { retryable: true }));
    await expect(s.ai.signOut('copilot')).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(view(s, 'copilot')).toMatchObject({ checking: false, account: { status: 'signed-in', message: 'GitHub Copilot did not answer. Try again.' } });
    await s.ai.signOut('copilot');
    expect(view(s, 'copilot').account).toMatchObject({ status: 'signed-out', message: null });
  });

  it('reads the account again after a failed sign-out: a logout that went through after all shows as signed out (D-42)', async () => {
    const s = open({ ai: { key: true, chat: 'read', signedIn: ['copilot'] } });
    await ready(s);
    await until(() => view(s, 'copilot').account?.status === 'signed-in');
    // The host's time limit ran out, but the logout finished after it.
    s.mock.ai.failNextSignOut('copilot', new GitEditError('TIMEOUT', 'GitHub Copilot did not answer. Try again.', { retryable: true }), { signedOut: true });
    const reads = s.mock.ai.accountReads.length;
    await expect(s.ai.signOut('copilot')).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(s.mock.ai.accountReads.length).toBe(reads + 1);
    expect(view(s, 'copilot')).toMatchObject({ checking: false, ready: false, account: { status: 'signed-out', message: null } });
    expect(s.ai.models.get().some((o) => o.ref.provider === 'copilot')).toBe(false);
  });

  it('keeps an API key per provider', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    await s.ai.setApiKey('openai', 'sk-openai-test-9z9z');
    expect(view(s, 'openai').key?.status).toBe('stored');
    expect(view(s, 'anthropic').key?.hint).toBe('sk-ant…4f2a');
    expect(s.settings.value.get().ai.providers.openai).toBe(true);
    await s.ai.removeApiKey('anthropic');
    expect(view(s, 'anthropic').key?.status).toBe('none');
    expect(view(s, 'openai').key?.status).toBe('stored');
  });

  it('saves the OpenAI-compatible key with the endpoint it is for (NFR-07)', async () => {
    const s = open({ ai: { key: true, chat: 'read' } });
    await ready(s);
    await s.ai.setApiKey('openai', 'sk-openai-test-9z9z');
    await s.ai.setApiKey('openai', 'sk-openai-test-8y8y', { endpoint: ' https://api.openai.com/v1 ' });
    await s.ai.setApiKey('anthropic', 'sk-ant-api03-test-7x7x');
    expect(s.mock.ai.keySaves).toEqual([
      { provider: 'openai', endpoint: s.settings.value.get().ai.endpoint },
      { provider: 'openai', endpoint: 'https://api.openai.com/v1' },
      { provider: 'anthropic', endpoint: undefined },
    ]);
  });
});

describe('a real provider in place of the scripted model (the live AI checks, T13)', () => {
  it('sends the chat’s requests, model lists and connection tests to it', async () => {
    const seen: string[] = [];
    const model: MockAiModel = {
      async *stream(config, request) {
        seen.push(`stream ${config.kind}:${config.model} ${request.tools.length > 0}`);
        yield { type: 'text', text: 'From the real model.' };
        yield {
          type: 'done',
          message: { role: 'assistant', content: [{ type: 'text', text: 'From the real model.' }] },
          stopReason: 'end',
          usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
      async models(config) {
        seen.push(`models ${config.kind}`);
        return [{ id: 'live-model', name: 'Live model', efforts: [], images: false, contextWindow: 100_000, maxOutput: null }];
      },
      async test(config) {
        seen.push(`test ${config.kind}`);
        return { ok: true, tools: true, images: false, message: 'Connected' };
      },
    };
    const s = open({ ai: { key: true, chat: 'edit', model } });
    await s.settings.update({ ai: { ...s.settings.value.get().ai, model: { provider: 'anthropic', id: 'live-model' } } });
    await ready(s);
    s.ai.send('Hello');
    const v = await settle(s);
    expect(v.entries.find((e) => e.kind === 'assistant')).toMatchObject({ text: 'From the real model.' });
    expect(seen).toContain('stream anthropic:live-model true');
    expect(seen).toContain('models anthropic');
    expect(await s.ai.testConnection('anthropic')).toMatchObject({ ok: true, message: 'Connected' });
    expect(seen).toContain('test anthropic');
  });
});
