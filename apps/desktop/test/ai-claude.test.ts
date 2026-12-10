import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_CODE_NOT_INSTALLED, CLAUDE_CODE_NOT_SIGNED_IN, type ChatMessage, type ModelStreamEvent, type ModelTool } from '@gitedit/ai';
import { isGitEditError } from '@gitedit/platform';
import {
  CLAUDE_REQUIRED_FLAGS,
  claudeAccount,
  claudeArgs,
  claudeError,
  claudeModels,
  claudeVersion,
  createClaudeAdapter,
  findClaude,
  type ClaudeRun,
  type ClaudeSpawn,
} from '../src/host/ai-claude';
import { createRuntimeBridge } from '../src/host/ai-runtime-bridge';
import type { RuntimeEvent, RuntimeSession } from '../src/host/ai-runtime-types';
import { tempDir, waitFor } from './helpers';

/**
 * The Claude plan provider (F45, D-58) against an in-process fake of Claude Code's stream-json protocol: the adapter's
 * `spawn` returns a fake child that answers `initialize`, asks our MCP server for its tools and plays a scripted turn.
 * The check against the real Claude Code at the end runs only with `GITEDIT_CLAUDE_BINARY` set (it talks to a fake
 * Anthropic API on this computer, so it needs no account).
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

const READ_PAGE: ModelTool = {
  name: 'read_page',
  description: 'Reads a page.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  /** The signals it was sent. */
  readonly kills: NodeJS.Signals[] = [];
  /** Like a process stuck in a request: only SIGKILL ends it. */
  ignoresTerm = false;
  kill(signal: NodeJS.Signals = 'SIGTERM') {
    this.kills.push(signal);
    if (signal !== 'SIGKILL' && this.ignoresTerm) return true;
    this.exit(null, signal);
    return true;
  }
  /** Ends like a real process: `exit`, then `close` once its pipes are drained. */
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    setImmediate(() => {
      this.emit('exit', code, signal);
      setImmediate(() => this.emit('close', code, signal));
    });
  }
}

/** A Claude Code process as the adapter sees it: lines in, lines out. */
class FakeClaude {
  readonly received: any[] = [];
  readonly responses = new Map<string, any>();
  private waiters: (() => void)[] = [];
  /** Our MCP server's answer to the `initialize` Claude Code sends before it answers ours. */
  earlyMcp: any = null;
  private seq = 0;
  constructor(
    readonly child: FakeChild,
    readonly args: readonly string[],
    readonly models: unknown = [],
  ) {
    let buf = '';
    child.stdin.on('data', (c: Buffer) => {
      buf += c.toString('utf8');
      let at = buf.indexOf('\n');
      while (at >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        at = buf.indexOf('\n');
        if (line.trim()) this.take(JSON.parse(line));
      }
    });
  }
  private take(m: any) {
    this.received.push(m);
    if (m.type === 'control_response') this.responses.set(m.response.request_id, m.response);
    if (m.type === 'control_request' && m.request.subtype === 'initialize') {
      // Like Claude Code: it connects to our MCP server first and answers initialize only once that answered.
      void this.mcp({ id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } }).then((r) => {
        this.earlyMcp = r;
        this.send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models: this.models } } });
      });
    }
    for (const w of this.waiters.splice(0)) w();
  }
  send(m: unknown) {
    this.child.stdout.write(`${JSON.stringify(m)}\n`);
  }
  /** Asks our MCP server (as Claude Code does) and resolves with its JSON-RPC answer. */
  async mcp(message: Record<string, unknown>): Promise<any> {
    const id = `cc-${++this.seq}`;
    this.send({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'mcp_message', server_name: 'gitedit', message: { jsonrpc: '2.0', ...message } },
    });
    const r = await waitFor(() => this.responses.get(id));
    return r.response.mcp_response;
  }
  userMessages(): any[] {
    return this.received.filter((m) => m.type === 'user');
  }
  init(): any {
    return this.received.find((m) => m.type === 'control_request' && m.request.subtype === 'initialize')?.request;
  }
  /** One model response: text, then tool uses (each as its own assistant message), then the stop. */
  respond(o: { readonly text?: string; readonly tools?: readonly { id: string; name: string; input: unknown }[]; readonly stop: string }) {
    const ev = (event: unknown) => this.send({ type: 'stream_event', event, parent_tool_use_id: null });
    ev({ type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 } } });
    if (o.text) {
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: o.text } });
      this.send({ type: 'assistant', message: { content: [{ type: 'text', text: o.text }] }, parent_tool_use_id: null });
    }
    for (const t of o.tools ?? []) this.send({ type: 'assistant', message: { content: [{ type: 'tool_use', ...t }] }, parent_tool_use_id: null });
    ev({ type: 'message_delta', delta: { stop_reason: o.stop }, usage: { output_tokens: 30 } });
    ev({ type: 'message_stop' });
  }
  result(o: { readonly stop?: string; readonly error?: string } = {}) {
    this.send({ type: 'result', subtype: 'success', is_error: o.error !== undefined, result: o.error ?? 'done', stop_reason: o.stop ?? 'end_turn' });
  }
}

const VERSION_OK = '2.1.339 (Claude Code)';
const HELP_OK = CLAUDE_REQUIRED_FLAGS.join('\n');
const SIGNED_IN_STATUS = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'maria@example.com', subscriptionType: 'max' });

function harness(o: { status?: string; version?: string; help?: string; installed?: boolean; models?: unknown } = {}) {
  const children: FakeClaude[] = [];
  const runs: string[][] = [];
  const state = { status: o.status ?? SIGNED_IN_STATUS, version: o.version ?? VERSION_OK, help: o.help ?? HELP_OK, installed: o.installed ?? true };
  const run: ClaudeRun = async (_exe, args) => {
    runs.push([...args]);
    if (args[0] === '--version') return { code: 0, stdout: state.version };
    if (args[0] === '--help') return { code: 0, stdout: state.help };
    if (args[0] === 'auth') return { code: state.status.includes('"loggedIn":true') ? 0 : 1, stdout: state.status };
    return { code: 1, stdout: '' };
  };
  const spawn: ClaudeSpawn = (_exe, args) => {
    const child = new FakeChild();
    children.push(new FakeClaude(child, args, o.models ?? []));
    return child;
  };
  const adapter = createClaudeAdapter({
    workDir: '/tmp/gitedit-claude-test-work',
    home: '/home/maria',
    clientVersion: '1.0.0',
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    exists: async (p) => state.installed && p === '/usr/bin/claude',
    run,
    spawn,
    startMs: 2000,
  });
  return { adapter, children, runs, state, claude: () => children.at(-1)! };
}

function collect(session: RuntimeSession) {
  const events: RuntimeEvent[] = [];
  session.onEvent((e) => events.push(e));
  return { events, until: (type: RuntimeEvent['type']) => waitFor(() => events.some((e) => e.type === type)) };
}

const CONFIG = { model: 'claude-opus-5-5', effort: 'high' as const, system: 'You are GitEdit.md.', tools: [READ_PAGE], maxTokens: 8000 };

describe('Claude plan provider: pure parts (D-58)', () => {
  it('runs Claude Code with only our tools, no customizations and no permission prompts', () => {
    const args = claudeArgs({ model: 'claude-opus-5-5', effort: 'high' });
    expect(args).toEqual(
      expect.arrayContaining(['-p', '--tools', '', '--strict-mcp-config', '--safe-mode', '--disable-slash-commands', '--no-session-persistence']),
    );
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__gitedit');
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { gitedit: { type: 'sdk', name: 'gitedit' } } });
    // `--model=…`: a model id can never read as a flag of its own.
    expect(args.slice(-2)).toEqual(['--model=claude-opus-5-5', '--effort=high']);
    expect(claudeArgs({ model: '--dangerously-skip-permissions', effort: null }).at(-1)).toBe('--model=--dangerously-skip-permissions');
    // Every flag is one the version check looks for, so an older Claude Code is refused instead of failing at start.
    const flags = args.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]!);
    for (const flag of flags.filter((f) => f !== '--verbose' && f !== '--model')) expect(CLAUDE_REQUIRED_FLAGS).toContain(flag);
    // Efforts Claude Code does not know are left out; the system prompt never goes on the command line.
    expect(claudeArgs({ model: 'x', effort: 'ultra' }).some((a) => a.startsWith('--effort'))).toBe(false);
    expect(claudeArgs({ model: 'x', effort: null }).join(' ')).not.toContain('GitEdit');
  });

  it('finds Claude Code on PATH first, then where its installers put it', async () => {
    const at =
      (...files: string[]) =>
      async (p: string) =>
        files.includes(p);
    const linux = { platform: 'linux' as const, home: '/home/m' };
    expect(await findClaude({ ...linux, env: { PATH: '/a:/b' }, exists: at('/b/claude', '/home/m/.local/bin/claude') })).toBe('/b/claude');
    expect(await findClaude({ ...linux, env: { PATH: '/a' }, exists: at('/home/m/.local/bin/claude') })).toBe('/home/m/.local/bin/claude');
    expect(await findClaude({ ...linux, env: {}, exists: at('/opt/homebrew/bin/claude') })).toBe('/opt/homebrew/bin/claude');
    expect(await findClaude({ ...linux, env: { PATH: '/a' }, exists: at() })).toBeNull();
    const win = { platform: 'win32' as const, home: 'C:\\Users\\m' };
    // npm's claude.cmd stands for the native program in its package: that one runs, never the .cmd.
    expect(
      await findClaude({
        ...win,
        env: { Path: 'C:\\Windows;"C:\\Users\\m\\AppData\\Roaming\\npm"' },
        exists: at('C:\\Users\\m\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'),
      }),
    ).toBe('C:\\Users\\m\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe');
    expect(await findClaude({ ...win, env: { Path: 'C:\\Windows' }, exists: at('C:\\Users\\m\\.local\\bin\\claude.exe') })).toBe(
      'C:\\Users\\m\\.local\\bin\\claude.exe',
    );
    expect(
      await findClaude({
        ...win,
        env: { LOCALAPPDATA: 'C:\\Users\\m\\AppData\\Local' },
        exists: at('C:\\Users\\m\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe'),
      }),
    ).toBe('C:\\Users\\m\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe');
  });

  it('reads the version', () => {
    expect(claudeVersion('2.1.339 (Claude Code)')).toEqual([2, 1, 339]);
    expect(claudeVersion('nope')).toBeNull();
  });

  it('shows who is signed in to Claude Code and how chats are billed', () => {
    expect(claudeAccount(null)).toMatchObject({ status: 'signed-out', message: CLAUDE_CODE_NOT_SIGNED_IN });
    expect(claudeAccount({ loggedIn: false, authMethod: 'none' })).toMatchObject({ status: 'signed-out' });
    expect(claudeAccount({ loggedIn: true, authMethod: 'claude.ai', email: 'm@x.org', subscriptionType: 'max' })).toEqual({
      status: 'signed-in',
      name: 'm@x.org',
      plan: 'Max',
      verification: null,
      message: null,
    });
    expect(claudeAccount({ loggedIn: true, authMethod: 'api_key' })).toMatchObject({
      status: 'signed-in',
      plan: 'API key',
      message: expect.stringContaining('billed to that key'),
    });
    expect(claudeAccount({ loggedIn: true, authMethod: 'third_party', apiProvider: 'bedrock' })).toMatchObject({
      plan: 'bedrock',
      message: expect.stringContaining('cloud provider'),
    });
  });

  it('turns what Claude Code reports into the chat’s errors', () => {
    expect(claudeError('authentication_failed', 'Not logged in · Please run /login').code).toBe('AUTH_REQUIRED');
    expect(claudeError(null, 'Not logged in · Please run /login').code).toBe('AUTH_REQUIRED');
    expect(claudeError('billing_error', 'Credit balance is too low').code).toBe('PERMISSION_DENIED');
    expect(claudeError('rate_limit', 'You’ve hit your limit · resets 3pm').code).toBe('PERMISSION_DENIED');
    expect(claudeError('rate_limit', 'Too many requests').code).toBe('RATE_LIMITED');
    expect(claudeError('invalid_request', 'Prompt is too long').code).toBe('TOO_LARGE');
    expect(claudeError('server_error', 'Overloaded').code).toBe('NETWORK');
    expect(claudeError('unknown', 'Something').message).toContain('Something');
  });

  it('lists the plan’s models by their full ids with their efforts', () => {
    const models = claudeModels([
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', supportedEffortLevels: ['low'] },
      {
        value: 'opus',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Opus',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', supportsEffort: false },
      { value: 'custom', displayName: 'Custom' },
    ]);
    expect(models?.map((m) => [m.id, m.name, m.efforts.length])).toEqual([
      ['claude-opus-5-5', 'Claude Opus 5.5', 5],
      ['claude-haiku-5-5', 'Claude Haiku 5.5', 0],
      ['custom', 'Custom', 0],
    ]);
    expect(claudeModels(undefined)).toBeNull();
    expect(claudeModels([])).toBeNull();
  });
});

describe('Claude plan provider: the account (D-58)', () => {
  it('says when Claude Code is not installed, too old, or not signed in, and never offers its own sign-in', async () => {
    const h = harness({ installed: false });
    expect(await h.adapter.account()).toMatchObject({ status: 'unavailable', message: CLAUDE_CODE_NOT_INSTALLED });

    const old = harness({ version: '2.0.1 (Claude Code)' });
    expect((await old.adapter.account()).message).toContain('too old');
    expect(old.runs.some((r) => r[0] === '--help')).toBe(false);
    const noFlag = harness({ help: HELP_OK.replace('--safe-mode', '') });
    expect((await noFlag.adapter.account()).message).toContain('claude update');

    const out = harness({ status: JSON.stringify({ loggedIn: false, authMethod: 'none' }) });
    expect(await out.adapter.account()).toMatchObject({ status: 'signed-out', message: CLAUDE_CODE_NOT_SIGNED_IN });
    // "Check again" reports why, and finds the sign-in the user made in Claude Code meanwhile.
    await expect(out.adapter.signIn({ signal: new AbortController().signal, onProgress: () => {} })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    out.state.status = SIGNED_IN_STATUS;
    expect(await out.adapter.signIn({ signal: new AbortController().signal, onProgress: () => {} })).toMatchObject({ status: 'signed-in', plan: 'Max' });
    await expect(out.adapter.signOut()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    // Only reads: GitEdit never runs Claude Code's login or logout.
    expect(out.runs.flat()).not.toContain('login');
    expect(out.runs.flat()).not.toContain('logout');
  });

  it('looks for the program once, and again on Check again (an install or update meanwhile)', async () => {
    const h = harness({ installed: false });
    expect((await h.adapter.account()).status).toBe('unavailable');
    h.state.installed = true;
    expect((await h.adapter.account()).status).toBe('unavailable');
    expect((await h.adapter.signIn({ signal: new AbortController().signal, onProgress: () => {} })).status).toBe('signed-in');
  });

  it('lists the models from initialize, or Opus, Sonnet and Haiku by alias', async () => {
    const h = harness({ models: [{ value: 'opus', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] }] });
    expect((await h.adapter.models()).map((m) => m.id)).toEqual(['claude-opus-5-5']);
    expect(h.claude().init()).toMatchObject({ subtype: 'initialize', sdkMcpServers: ['gitedit'] });
    await waitFor(() => h.claude().child.exitCode !== null || h.claude().child.signalCode !== null);
    const old = harness({ models: undefined });
    old.children.length = 0;
    expect((await old.adapter.models()).map((m) => m.id)).toEqual(['opus', 'sonnet', 'haiku']);
    const out = harness({ status: '{"loggedIn":false}' });
    await expect(out.adapter.models()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });
});

describe('Claude plan provider: sessions (D-58)', () => {
  it('sends our system prompt and tools in initialize, and answers Claude Code’s MCP requests', async () => {
    const h = harness();
    const session = await h.adapter.createSession(CONFIG, [], new AbortController().signal);
    cleanups.push(() => session.dispose());
    const c = h.claude();
    expect(c.init()).toMatchObject({ subtype: 'initialize', sdkMcpServers: ['gitedit'], systemPrompt: 'You are GitEdit.md.' });
    expect(c.args).toContain('--model=claude-opus-5-5');
    // The server answered before the session existed (regression: an unanswered one held the start for 30 s).
    expect(c.earlyMcp.result.serverInfo).toEqual({ name: 'gitedit', version: '1.0.0' });
    const init = await c.mcp({ id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });
    expect(init.result).toMatchObject({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'gitedit' } });
    expect((await c.mcp({ method: 'notifications/initialized' })).result).toEqual({});
    expect((await c.mcp({ id: 1, method: 'tools/list' })).result.tools).toEqual([READ_PAGE]);
    expect((await c.mcp({ id: 2, method: 'resources/list' })).error.code).toBe(-32601);
  });

  it('streams a turn: text, a tool call, waiting; the answer reaches Claude Code; then the end', async () => {
    const h = harness();
    const session = await h.adapter.createSession(CONFIG, [], new AbortController().signal);
    cleanups.push(() => session.dispose());
    const c = h.claude();
    const ev = collect(session);
    await session.send({ text: 'Read x.md', images: [{ mediaType: 'image/png', data: 'AAAA' }] });
    const sent = c.userMessages()[0];
    expect(sent.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'text', text: 'Read x.md' },
    ]);
    c.respond({ text: 'Let me look.', tools: [{ id: 'toolu_1', name: 'mcp__gitedit__read_page', input: { path: 'x.md' } }], stop: 'tool_use' });
    await ev.until('waiting');
    expect(ev.events).toEqual([
      { type: 'text', text: 'Let me look.' },
      { type: 'tool-call', id: 'toolu_1', name: 'read_page', input: { path: 'x.md' } },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 5 } },
      { type: 'waiting' },
    ]);
    // Claude Code asks after the bridge answered (an early answer waits), or before (the request waits).
    await session.answer('toolu_1', { content: [{ type: 'text', text: '# X' }], isError: false });
    const call = await c.mcp({
      id: 5,
      method: 'tools/call',
      params: { name: 'read_page', arguments: { path: 'x.md' }, _meta: { 'claudecode/toolUseId': 'toolu_1' } },
    });
    expect(call.result).toEqual({ content: [{ type: 'text', text: '# X' }] });
    const late = c.mcp({ id: 6, method: 'tools/call', params: { name: 'read_page', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_2' } } });
    await new Promise((r) => setTimeout(r, 30));
    await session.answer('toolu_2', { content: [{ type: 'image', mediaType: 'image/png', data: 'BBBB' }], isError: true });
    expect((await late).result).toEqual({ content: [{ type: 'image', data: 'BBBB', mimeType: 'image/png' }], isError: true });

    ev.events.length = 0;
    c.respond({ text: 'Done.', stop: 'end_turn' });
    c.result();
    await ev.until('turn-end');
    expect(ev.events.at(-1)).toEqual({ type: 'turn-end', stop: 'end' });
  });

  it('reports Claude Code’s errors as the chat’s, and a process that ends as stopped', async () => {
    const h = harness();
    const session = await h.adapter.createSession(CONFIG, [], new AbortController().signal);
    const c = h.claude();
    const ev = collect(session);
    await session.send({ text: 'Hi', images: [] });
    c.send({
      type: 'assistant',
      error: 'authentication_failed',
      message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] },
      parent_tool_use_id: null,
    });
    c.result({ error: 'Not logged in · Please run /login' });
    await ev.until('error');
    const err = ev.events.find((e) => e.type === 'error');
    expect(err?.type === 'error' && err.error.code).toBe('AUTH_REQUIRED');

    ev.events.length = 0;
    await session.send({ text: 'Again', images: [] });
    c.child.exit(1);
    await ev.until('error');
    const stopped = ev.events.find((e) => e.type === 'error');
    expect(stopped?.type === 'error' && stopped.error.details?.['runtimeStopped']).toBe(true);
    await expect(session.send({ text: 'More', images: [] })).rejects.toSatisfy((e: unknown) => isGitEditError(e) && e.details?.['runtimeStopped'] === true);
  });

  it('replays the history as a quoted transcript in the first message only', async () => {
    const h = harness();
    const history: ChatMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Earlier question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
    ];
    const session = await h.adapter.createSession(CONFIG, history, new AbortController().signal);
    cleanups.push(() => session.dispose());
    const c = h.claude();
    await session.send({ text: 'New question', images: [] });
    await session.send({ text: 'Next', images: [] });
    const [first, second] = c.userMessages().map((m) => m.message.content.at(-1).text as string);
    expect(first).toContain('Earlier question');
    expect(first).toContain('Earlier answer');
    expect(first!.trimEnd().endsWith('New question')).toBe(true);
    expect(second).toBe('Next');
  });

  it('fails to start with a clear message when Claude Code ends at once or does not answer', async () => {
    const h = harness();
    const spawnDies: ClaudeSpawn = () => {
      const child = new FakeChild();
      setImmediate(() => child.exit(1));
      return child;
    };
    const dies = createClaudeAdapter({
      workDir: '/tmp/gitedit-claude-test-work',
      home: '/home/m',
      clientVersion: '1',
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      exists: async (p) => p === '/usr/bin/claude',
      run: async (_e, a) => ({ code: 0, stdout: a[0] === '--version' ? VERSION_OK : a[0] === '--help' ? HELP_OK : SIGNED_IN_STATUS }),
      spawn: spawnDies,
      startMs: 2000,
    });
    await expect(dies.createSession(CONFIG, [], new AbortController().signal)).rejects.toMatchObject({
      code: 'INTERNAL',
      message: expect.stringContaining('could not start'),
    });
    const stop = new AbortController();
    const pending = h.adapter.createSession(CONFIG, [], stop.signal);
    // The fake answers initialize at once; stopping before that is a cancel.
    stop.abort();
    await pending.then(
      (s) => s.dispose(),
      (e: unknown) => expect(isGitEditError(e) && e.code).toBe('CANCELLED'),
    );
  });

  it('reads the last lines after the process exited, lines split across chunks, and skips lines that are not JSON', async () => {
    const h = harness();
    const session = await h.adapter.createSession(CONFIG, [], new AbortController().signal);
    const c = h.claude();
    const ev = collect(session);
    await session.send({ text: 'Hi', images: [] });
    const line = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Grüße' } } });
    const bytes = Buffer.from(`${line}\n`);
    const cut = bytes.indexOf(Buffer.from('ü')) + 1; // inside the two bytes of ü
    c.child.stdout.write(bytes.subarray(0, cut));
    c.child.stdout.write(bytes.subarray(cut));
    c.child.stdout.write('[warn] not JSON\n');
    await ev.until('text');
    expect(ev.events.find((e) => e.type === 'text')).toMatchObject({ text: 'Grüße' });
    // `exit` first, the turn's result still in the pipe, then `close`: the turn ends normally.
    c.child.exitCode = 0;
    c.child.emit('exit', 0, null);
    c.child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', stop_reason: 'end_turn' }));
    c.child.emit('close', 0, null);
    await ev.until('turn-end');
    expect(ev.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('answers control requests that are not ours with an error', async () => {
    const h = harness();
    const session = await h.adapter.createSession(CONFIG, [], new AbortController().signal);
    cleanups.push(() => session.dispose());
    const c = h.claude();
    c.send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
    c.send({
      type: 'control_request',
      request_id: 'mcp-other',
      request: { subtype: 'mcp_message', server_name: 'other', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
    });
    expect(await waitFor(() => c.responses.get('perm-1'))).toMatchObject({ subtype: 'error' });
    expect(await waitFor(() => c.responses.get('mcp-other'))).toMatchObject({ subtype: 'error' });
  });

  it('ends the process on interrupt and dispose, and kills one that does not stop', async () => {
    const children: FakeClaude[] = [];
    const adapter = createClaudeAdapter({
      workDir: '/tmp/gitedit-claude-test-work',
      home: '/home/m',
      clientVersion: '1',
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      exists: async (p) => p === '/usr/bin/claude',
      run: async (_e, a) => ({ code: 0, stdout: a[0] === '--version' ? VERSION_OK : a[0] === '--help' ? HELP_OK : SIGNED_IN_STATUS }),
      spawn: (_exe, args) => {
        const child = new FakeChild();
        children.push(new FakeClaude(child, args));
        return child;
      },
      startMs: 2000,
      stopMs: 50,
    });
    const a = await adapter.createSession(CONFIG, [], new AbortController().signal);
    await a.dispose();
    expect(children[0]!.child.kills).toEqual(['SIGTERM']);
    expect(children[0]!.child.signalCode).toBe('SIGTERM');
    const b = await adapter.createSession(CONFIG, [], new AbortController().signal);
    children[1]!.child.ignoresTerm = true;
    await b.send({ text: 'Hi', images: [] });
    await b.interrupt();
    expect(children[1]!.child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(children[1]!.child.signalCode).toBe('SIGKILL');
  });

  it('says Claude Code is not installed when it cannot be started, and looks for it again', async () => {
    let looks = 0;
    let code = 'ENOENT';
    const adapter = createClaudeAdapter({
      workDir: '/tmp/gitedit-claude-test-work',
      home: '/home/m',
      clientVersion: '1',
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      exists: async (p) => {
        if (p === '/usr/bin/claude') looks++;
        return p === '/usr/bin/claude';
      },
      run: async (_e, a) => ({ code: 0, stdout: a[0] === '--version' ? VERSION_OK : a[0] === '--help' ? HELP_OK : SIGNED_IN_STATUS }),
      spawn: () => {
        // A program that never started: `error`, then `close`, no `exit`.
        const child = new FakeChild();
        setImmediate(() => {
          child.emit('error', Object.assign(new Error(`spawn /usr/bin/claude ${code}`), { code }));
          child.emit('close', -2, null);
        });
        return child;
      },
      startMs: 2000,
    });
    await expect(adapter.createSession(CONFIG, [], new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(looks).toBe(1);
    code = 'EACCES';
    await expect(adapter.createSession(CONFIG, [], new AbortController().signal)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(looks).toBe(2);
  });

  it('serves the bridge like the other account providers', async () => {
    const h = harness();
    const bridge = createRuntimeBridge(h.adapter);
    cleanups.push(() => bridge.dispose());
    const events: ModelStreamEvent[] = [];
    const req = (messages: ChatMessage[]) => ({
      model: 'claude-opus-5-5',
      system: 'S',
      messages,
      tools: [READ_PAGE],
      maxTokens: 8000,
      effort: null,
      cache: false,
      session: 'chat-1',
    });
    const user: ChatMessage = { role: 'user', content: [{ type: 'text', text: 'Read x.md' }] };
    const first = bridge.stream(req([user]), new AbortController().signal, (e) => events.push(e));
    await waitFor(() => h.children[0]?.userMessages().length === 1);
    const c = h.claude();
    c.respond({ tools: [{ id: 'toolu_9', name: 'mcp__gitedit__read_page', input: { path: 'x.md' } }], stop: 'tool_use' });
    await first;
    const done = events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    expect(done.stopReason).toBe('tool_use');
    const asked = c.mcp({
      id: 7,
      method: 'tools/call',
      params: { name: 'read_page', arguments: { path: 'x.md' }, _meta: { 'claudecode/toolUseId': 'toolu_9' } },
    });
    const second: ModelStreamEvent[] = [];
    const answering = bridge.stream(
      req([
        user,
        done.message,
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'toolu_9', content: [{ type: 'text', text: '# X' }], isError: false }] },
      ]),
      new AbortController().signal,
      (e) => second.push(e),
    );
    expect((await asked).result.content).toEqual([{ type: 'text', text: '# X' }]);
    c.respond({ text: 'It says X.', stop: 'end_turn' });
    c.result();
    await answering;
    const end = second.find((e) => e.type === 'done');
    expect(end?.type === 'done' && end.stopReason).toBe('end');
    expect(end?.type === 'done' && end.message.content).toEqual([{ type: 'text', text: 'It says X.' }]);
  });
});

/**
 * The real Claude Code (`GITEDIT_CLAUDE_BINARY=/path/to/claude`), against a fake Anthropic API on this computer: an API
 * key in the environment makes Claude Code use it instead of a login, so this needs no account and costs nothing. It
 * checks the protocol GitEdit relies on: initialize with our system prompt, our MCP tools, the tool use id in `_meta`.
 */
describe.skipIf(!process.env['GITEDIT_CLAUDE_BINARY'])('the real Claude Code (GITEDIT_CLAUDE_BINARY)', () => {
  it('runs a turn with a tool call through our MCP server', { timeout: 60_000 }, async () => {
    const seen: any[] = [];
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        const b = JSON.parse(body || '{}');
        seen.push(b);
        const last = b.messages?.at(-1);
        const answered = Array.isArray(last?.content) && last.content.some((c: any) => c.type === 'tool_result');
        const blocks: any[] = answered
          ? [{ type: 'text', text: 'It says X.' }]
          : [{ type: 'tool_use', id: 'toolu_real', name: 'mcp__gitedit__read_page', input: { path: 'x.md' } }];
        const out: string[] = [];
        const ev = (name: string, data: unknown) => out.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        ev('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: b.model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        });
        blocks.forEach((blk, i) => {
          if (blk.type === 'text') {
            ev('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
            ev('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: blk.text } });
          } else {
            ev('content_block_start', { type: 'content_block_start', index: i, content_block: { ...blk, input: {} } });
            ev('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(blk.input) } });
          }
          ev('content_block_stop', { type: 'content_block_stop', index: i });
        });
        ev('message_delta', { type: 'message_delta', delta: { stop_reason: answered ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 5 } });
        ev('message_stop', { type: 'message_stop' });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(out.join(''));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const work = await tempDir('ged-claude-');
    cleanups.push(work.cleanup);
    const binary = process.env['GITEDIT_CLAUDE_BINARY']!;
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC)/i.test(k)) env[k] = v;
    env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${port}`;
    env['ANTHROPIC_API_KEY'] = 'sk-ant-test-not-a-key';
    // findClaude looks on PATH: put the binary's folder first.
    const bridge = createRuntimeBridge(
      createClaudeAdapter({
        workDir: work.dir,
        home: work.dir,
        clientVersion: '1.0.0',
        env: { ...env, PATH: `${binary.replace(/[\\/][^\\/]+$/, '')}${process.platform === 'win32' ? ';' : ':'}${env['PATH'] ?? ''}` },
      }),
    );
    cleanups.push(() => bridge.dispose());
    const req = (messages: ChatMessage[]) => ({
      model: 'claude-sonnet-5-5',
      system: 'You are the GitEdit.md test.',
      messages,
      tools: [READ_PAGE],
      maxTokens: 8000,
      effort: 'low' as const,
      cache: false,
      session: 'real-1',
    });
    const user: ChatMessage = { role: 'user', content: [{ type: 'text', text: 'Read x.md' }] };
    const first: ModelStreamEvent[] = [];
    await bridge.stream(req([user]), new AbortController().signal, (e) => first.push(e));
    const done = first.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    expect(done.message.content).toEqual([{ type: 'tool_use', id: 'toolu_real', name: 'read_page', input: { path: 'x.md' } }]);
    const second: ModelStreamEvent[] = [];
    await bridge.stream(
      req([
        user,
        done.message,
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'toolu_real', content: [{ type: 'text', text: '# X' }], isError: false }] },
      ]),
      new AbortController().signal,
      (e) => second.push(e),
    );
    const end = second.find((e) => e.type === 'done');
    expect(end?.type === 'done' && end.message.content).toEqual([{ type: 'text', text: 'It says X.' }]);
    const main = seen.filter((b) => Array.isArray(b.tools) && b.tools.some((t: any) => t.name === 'mcp__gitedit__read_page'));
    expect(main.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(main[0].system)).toContain('You are the GitEdit.md test.');
    // Only our tool: no Bash, Read or Edit of Claude Code's own.
    expect(main[0].tools.map((t: any) => t.name).filter((n: string) => !n.startsWith('mcp__gitedit__') && n !== 'DeferredToolPlaceholder')).toEqual([]);
    const toolResult = main[1].messages.at(-1).content.find((c: any) => c.type === 'tool_result');
    expect(JSON.stringify(toolResult.content)).toContain('# X');
  });
});
