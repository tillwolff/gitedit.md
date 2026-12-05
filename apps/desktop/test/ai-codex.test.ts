import { EventEmitter } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import type { ChatMessage, ModelStreamEvent, ModelTool } from '@gitedit/ai';
import {
  CODEX_TOOL_NAMESPACE,
  NOT_RUN_STOPPED,
  codexArgs,
  codexCredentialsStore,
  codexError,
  codexHistoryItems,
  codexModelInfo,
  codexPlanName,
  createCodexAdapter,
  isOpenAiSignInPage,
  type CodexSpawn,
} from '../src/host/ai-codex';
import { createRuntimeBridge } from '../src/host/ai-runtime-bridge';
import { rememberSignedIn, wasSignedIn } from '../src/host/ai-runtime-install';
import {
  SIGNED_OUT,
  type RuntimeAccount,
  type RuntimeEvent,
  type RuntimeInstaller,
  type RuntimeSession,
  type RuntimeSessionConfig,
} from '../src/host/ai-runtime-types';
import type { Account, Model, RequestId } from '../src/host/codex-protocol';
import { createCodexRpc } from '../src/host/codex-rpc';
import { tempDir, waitFor } from './helpers';

/**
 * The Codex adapter (D-42) against an in-process fake of `codex app-server`: the adapter's `spawn` returns a fake child
 * whose stdin and stdout speak the protocol (newline-delimited JSON-RPC without the `"jsonrpc"` field), scripted per
 * test. The checks against the real runtime at the end of this file run only with `GITEDIT_CODEX_BINARY` set.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

// ------------------------------------------------------------------------------------------------ the fake runtime

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(signal: NodeJS.Signals = 'SIGTERM') {
    this.exit(null, signal);
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    setImmediate(() => this.emit('exit', code, signal));
  }
}

interface Message {
  readonly id?: RequestId;
  readonly method?: string;
  readonly params?: any;
  readonly result?: any;
  readonly error?: any;
}
type Handler = (params: any, server: FakeServer) => unknown;

class FakeServer {
  readonly received: Message[] = [];
  private nextId = 1000;
  private readonly answers = new Map<RequestId, (m: Message) => void>();

  constructor(
    readonly child: FakeChild,
    private readonly handlers: Record<string, Handler>,
  ) {
    let buf = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) void this.onMessage(JSON.parse(line) as Message);
      }
    });
    // app-server exits at the end of its input.
    child.stdin.on('end', () => child.exit(0));
  }

  private async onMessage(m: Message) {
    this.received.push(m);
    if (m.method !== undefined && m.id !== undefined) {
      const h = this.handlers[m.method];
      if (!h) return this.send({ id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
      try {
        this.send({ id: m.id, result: await h(m.params, this) });
      } catch (err) {
        this.send({ id: m.id, error: { code: -32600, message: (err as Error).message } });
      }
    } else if (m.id !== undefined && m.method === undefined) {
      this.answers.get(m.id)?.(m);
      this.answers.delete(m.id);
    }
  }

  send(m: Message) {
    this.child.stdout.write(`${JSON.stringify(m)}\n`);
  }
  notify(method: string, params: unknown) {
    this.send({ method, params });
  }
  /** A server → client request; resolves with the client's answer (`result` or `error`). */
  request(method: string, params: unknown): Promise<Message> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.send({ id, method, params });
    });
  }
  sent(method: string): Message[] {
    return this.received.filter((m) => m.method === method);
  }
}

const CHATGPT: Account = { type: 'chatgpt', email: 'ada@example.com', planType: 'plus' };

function model(id: string, o: Partial<Model> = {}): Model {
  return {
    id,
    model: id,
    displayName: id.toUpperCase(),
    description: '',
    hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }],
    defaultReasoningEffort: 'medium',
    inputModalities: ['text', 'image'],
    serviceTiers: [],
    isDefault: false,
    ...o,
  };
}

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** `p`, or `CANCELLED` once the signal aborts (as the installer's `ensure` does). */
function abortable(p: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new GitEditError('CANCELLED', 'Stopped.'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    p.then(resolve, reject);
  });
}

async function setup(
  o: {
    installed?: boolean;
    /** The version of an older install (`RuntimeInstaller.previous`); `undefined`: the installer has no `previous`. */
    previous?: string | null;
    /** `ensure` reports half the download, then waits for this. */
    ensureGate?: Promise<void>;
    /** `ensure` fails with this after half the download. */
    ensureError?: GitEditError;
    account?: Account | null;
    handlers?: Record<string, Handler>;
    quietMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const t = await tempDir('gcodex-');
  cleanups.push(t.cleanup);
  const runtimeDir = join(t.dir, 'runtime');
  const executable = join(runtimeDir, 'bin', 'codex');
  await mkdir(join(runtimeDir, 'bin'), { recursive: true });
  await mkdir(join(runtimeDir, 'codex-path'), { recursive: true });
  let installed = o.installed ?? true;
  const ensured: { received: number; total: number }[] = [];
  const ensureSignals: AbortSignal[] = [];
  const installer: RuntimeInstaller = {
    installed: async () => (installed ? { dir: runtimeDir, executable } : null),
    ensure: async (_kind, { signal, onProgress }) => {
      ensureSignals.push(signal);
      const report = (received: number) => {
        ensured.push({ received, total: 200 });
        onProgress?.(received, 200);
      };
      report(0);
      report(50);
      if (o.ensureGate) await abortable(o.ensureGate, signal);
      if (o.ensureError) throw o.ensureError;
      report(100);
      report(200);
      installed = true;
      return { dir: runtimeDir, executable };
    },
    ...(o.previous === undefined ? {} : { previous: async () => (installed || o.previous === null ? null : { version: o.previous! }) }),
  };
  const state = { account: o.account === undefined ? CHATGPT : o.account, threads: 0, turns: 0 };
  const handlers: Record<string, Handler> = {
    initialize: () => ({ userAgent: 'codex/0.163.0', codexHome: join(t.dir, 'home'), platformFamily: 'unix', platformOs: 'linux' }),
    'account/read': () => ({ account: state.account, requiresOpenaiAuth: true }),
    'account/logout': () => {
      state.account = null;
      return {};
    },
    'account/login/start': () => ({ type: 'chatgpt', loginId: 'login-1', authUrl: 'https://auth.openai.com/oauth/authorize?client_id=app_x' }),
    'account/login/cancel': () => ({ status: 'canceled' }),
    'model/list': () => ({ data: [model('gpt-5.5')], nextCursor: null }),
    'thread/start': (p: { model: string }) => {
      state.threads++;
      return {
        thread: { id: `thread-${state.threads}`, ephemeral: true, modelProvider: 'openai', model: p.model },
        model: p.model,
        modelProvider: 'openai',
        reasoningEffort: null,
      };
    },
    'thread/inject_items': () => ({}),
    'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    'turn/start': () => {
      state.turns++;
      return { turn: { id: `turn-${state.turns}`, status: 'inProgress', error: null } };
    },
    // Codex answers once the turn is aborted, then reports it.
    'turn/interrupt': (p: { threadId: string; turnId: string }, s) => {
      setImmediate(() => s.notify('turn/completed', { threadId: p.threadId, turn: { id: p.turnId, status: 'interrupted', error: null } }));
      return {};
    },
    ...o.handlers,
  };
  const spawns: { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const children: FakeChild[] = [];
  const servers: FakeServer[] = [];
  const spawn: CodexSpawn = (exe, args, options) => {
    const child = new FakeChild();
    spawns.push({ executable: exe, args: [...args], cwd: options.cwd, env: options.env });
    children.push(child);
    servers.push(new FakeServer(child, handlers));
    return child;
  };
  const logs: string[] = [];
  const home = join(t.dir, 'home');
  const workDir = join(t.dir, 'work');
  const adapter = createCodexAdapter({
    installer,
    home,
    workDir,
    clientVersion: '1.2.3',
    spawn,
    env: o.env ?? { PATH: '/usr/bin' },
    log: (m) => logs.push(m),
    quietMs: o.quietMs ?? 20,
  });
  cleanups.push(() => adapter.dispose());
  /** The installed program goes missing (security software removed it); the older install stays. */
  const remove = () => {
    installed = false;
  };
  return {
    adapter,
    state,
    spawns,
    children,
    servers,
    server: () => servers.at(-1)!,
    logs,
    home,
    workDir,
    runtimeDir,
    executable,
    ensured,
    ensureSignals,
    remove,
  };
}

function collect(session: RuntimeSession) {
  const events: RuntimeEvent[] = [];
  const off = session.onEvent((e) => events.push(e));
  return {
    events,
    off,
    types: () => events.map((e) => e.type),
    until: (type: RuntimeEvent['type'], count = 1) => waitFor(() => events.filter((e) => e.type === type).length >= count, 3000),
  };
}

const READ_PAGE: ModelTool = {
  name: 'read_page',
  description: 'Reads a page.',
  inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};
const CONFIG: RuntimeSessionConfig = { model: 'gpt-5.5', effort: 'medium', system: 'You are GitEdit.md.', tools: [READ_PAGE], maxTokens: 8000 };
const PNG = 'iVBORw0KGgo=';
const signal = () => new AbortController().signal;

async function rejection(p: Promise<unknown>): Promise<GitEditError> {
  try {
    await p;
  } catch (err) {
    if (isGitEditError(err)) return err;
    throw err;
  }
  throw new Error('expected a rejection');
}

/** A session with a running turn (`turn-1` of `thread-1`). */
async function running(o: Parameters<typeof setup>[0] = {}) {
  const h = await setup(o);
  const session = await h.adapter.createSession(CONFIG, [], signal());
  const ev = collect(session);
  await session.send({ text: 'Hi', images: [] });
  return { ...h, session, ev, threadId: 'thread-1', turnId: 'turn-1' };
}

// ------------------------------------------------------------------------------------------------ tests

describe('Codex adapter: process and account', () => {
  it('starts the app-server lazily with its flags, home and a clean environment, then shakes hands', async () => {
    const h = await setup({
      env: {
        PATH: '/usr/bin',
        HTTPS_PROXY: 'http://proxy:8080',
        OPENAI_API_KEY: 'sk-x',
        CODEX_API_KEY: 'k',
        OPENAI_BASE_URL: 'http://evil',
        CODEX_HOME: '/elsewhere',
        CODEX_CA_CERTIFICATE: '/etc/company-ca.pem',
        GH_TOKEN: 'gh',
        github_token: 'gh2',
      },
    });
    expect(h.spawns).toHaveLength(0);
    expect(await h.adapter.account()).toEqual({ status: 'signed-in', name: 'ada@example.com', plan: 'ChatGPT Plus', verification: null, message: null });
    expect(h.spawns).toHaveLength(1);
    const s = h.spawns[0]!;
    expect(s.executable).toBe(h.executable);
    expect(s.cwd).toBe(h.workDir);
    // Written out, not computed: a changed name is a change to review against the pinned runtime (it exits on unknown ones).
    const disabled = ['shell_tool', 'unified_exec', 'view_image', 'sleep_tool', 'image_generation', 'browser_use', 'computer_use', 'multi_agent']
      .concat(['apps', 'plugins', 'skill_search', 'memories', 'tool_suggest', 'standalone_web_search', 'hooks'])
      .flatMap((f) => ['--disable', f]);
    const config = [
      'features.goals=false',
      'tools.experimental_request_user_input.enabled=false',
      'web_search="disabled"',
      'skills.include_instructions=false',
      'include_permissions_instructions=false',
      'include_apps_instructions=false',
      'include_collaboration_mode_instructions=false',
      'include_environment_context=false',
      'project_doc_max_bytes=0',
      'history.persistence="none"',
      'features.code_mode={direct_only_tool_namespaces=["gitedit"]}',
      'features.multi_agent_v2={disable_native_tools=true}',
      'analytics.enabled=false',
      'feedback.enabled=false',
      `cli_auth_credentials_store="${process.platform === 'win32' || process.platform === 'darwin' ? 'auto' : 'file'}"`,
    ].flatMap((c) => ['-c', c]);
    expect(s.args).toEqual(['app-server', ...disabled, ...config]);
    expect(s.args).toEqual(codexArgs());
    expect(s.env['CODEX_HOME']).toBe(h.home);
    // The certificate of a company proxy is network configuration, not a secret.
    expect(s.env['CODEX_CA_CERTIFICATE']).toBe('/etc/company-ca.pem');
    expect(s.env['PATH']).toBe(`${join(h.runtimeDir, 'codex-path')}${process.platform === 'win32' ? ';' : ':'}/usr/bin`);
    expect(s.env['HTTPS_PROXY']).toBe('http://proxy:8080');
    for (const k of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'GH_TOKEN', 'github_token']) expect(s.env).not.toHaveProperty(k);

    const [init, initialized] = h.server().received;
    expect(init).toMatchObject({
      method: 'initialize',
      params: { clientInfo: { name: 'gitedit', title: 'GitEdit.md', version: '1.2.3' }, capabilities: { experimentalApi: true } },
    });
    expect(init).not.toHaveProperty('jsonrpc');
    expect(initialized).toEqual({ method: 'initialized' });

    // One process for every later call.
    await h.adapter.account();
    expect(h.spawns).toHaveLength(1);
  });

  it('keeps the login in the OS keychain on Windows and macOS, in Codex’s home elsewhere', () => {
    expect([codexCredentialsStore('win32'), codexCredentialsStore('darwin'), codexCredentialsStore('linux')]).toEqual(['auto', 'auto', 'file']);
    expect(codexArgs('win32')).toContain('cli_auth_credentials_store="auto"');
    expect(codexArgs('linux')).toContain('cli_auth_credentials_store="file"');
    expect(codexArgs('linux').filter((a) => a.startsWith('cli_auth_credentials_store'))).toHaveLength(1);
  });

  it('starts one process for calls that come at once', async () => {
    const h = await setup();
    const [a, b, models] = await Promise.all([h.adapter.account(), h.adapter.account(), h.adapter.models()]);
    expect([a.status, b.status, models.map((m) => m.id)]).toEqual(['signed-in', 'signed-in', ['gpt-5.5']]);
    expect(h.spawns).toHaveLength(1);
    expect(h.server().sent('initialize')).toHaveLength(1);
  });

  it('reports signed out and starts nothing while Codex is not installed', async () => {
    const h = await setup({ installed: false });
    expect(await h.adapter.account()).toEqual(SIGNED_OUT);
    expect((await rejection(h.adapter.models())).code).toBe('AUTH_REQUIRED');
    expect((await rejection(h.adapter.createSession(CONFIG, [], signal()))).code).toBe('AUTH_REQUIRED');
    expect(await h.adapter.signOut()).toEqual(SIGNED_OUT);
    expect(h.spawns).toHaveLength(0);
  });

  it('names the plans in ChatGPT words', () => {
    expect(codexPlanName('plus')).toBe('ChatGPT Plus');
    expect(codexPlanName('team')).toBe('ChatGPT Business');
    expect(codexPlanName('enterprise_cbp_usage_based')).toBe('ChatGPT Enterprise');
    expect(codexPlanName('unknown')).toBeNull();
    expect(codexPlanName('newplan2027')).toBeNull();
  });

  it('signs in: downloads the runtime, hands out the sign-in page, and waits for Codex to finish', async () => {
    const h = await setup({
      installed: false,
      account: null,
      handlers: {
        'account/login/start': (_p, s) => {
          setTimeout(() => {
            h.state.account = CHATGPT;
            s.notify('account/login/completed', { loginId: 'login-1', success: true, error: null });
          }, 30);
          return { type: 'chatgpt', loginId: 'login-1', authUrl: 'https://auth.openai.com/oauth/authorize?client_id=app_x' };
        },
      },
    });
    const progress: RuntimeAccount[] = [];
    let during: RuntimeAccount | null = null;
    const account = await h.adapter.signIn({
      signal: signal(),
      onProgress: (a) => {
        progress.push(a);
        if (a.verification) void h.adapter.account().then((x) => (during = x));
      },
    });
    expect(account).toEqual({ status: 'signed-in', name: 'ada@example.com', plan: 'ChatGPT Plus', verification: null, message: null });
    expect(progress.map((p) => p.message ?? p.verification?.url)).toEqual([
      'Downloading Codex…',
      'Downloading Codex… 0%',
      'Downloading Codex… 25%',
      'Downloading Codex… 50%',
      'Installing Codex…',
      'Starting Codex…',
      'https://auth.openai.com/oauth/authorize?client_id=app_x',
    ]);
    expect(progress.every((p) => p.status === 'signing-in')).toBe(true);
    expect(progress.at(-1)!.verification).toEqual({ url: 'https://auth.openai.com/oauth/authorize?client_id=app_x', code: null });
    expect(during).toMatchObject({ status: 'signing-in', verification: { code: null } });
    expect(h.server().sent('account/login/start')[0]!.params).toEqual({ type: 'chatgpt' });
    expect(await h.adapter.account()).toMatchObject({ status: 'signed-in' });
  });

  it('a sign-in Codex reports as failed is AUTH_FAILED with its reason', async () => {
    const h = await setup({
      account: null,
      handlers: {
        'account/login/start': (_p, s) => {
          setTimeout(() => s.notify('account/login/completed', { loginId: 'login-1', success: false, error: 'access_denied' }), 10);
          return { type: 'chatgpt', loginId: 'login-1', authUrl: 'https://auth.openai.com/x' };
        },
      },
    });
    const e = await rejection(h.adapter.signIn({ signal: signal(), onProgress: () => {} }));
    expect(e.code).toBe('AUTH_FAILED');
    expect(e.message).toContain('access_denied');
    expect(await h.adapter.account()).toEqual(SIGNED_OUT);
  });

  it('stopping a sign-in cancels Codex’s login and rejects with CANCELLED', async () => {
    const h = await setup({ account: null });
    const ctrl = new AbortController();
    const p = h.adapter.signIn({ signal: ctrl.signal, onProgress: (a) => a.verification && ctrl.abort() });
    expect((await rejection(p)).code).toBe('CANCELLED');
    await waitFor(() => h.server().sent('account/login/cancel').length === 1);
    expect(h.server().sent('account/login/cancel')[0]!.params).toEqual({ loginId: 'login-1' });
  });

  it('stopping a sign-in during the download installs and starts nothing', async () => {
    const gate = deferred();
    const h = await setup({ installed: false, account: null, ensureGate: gate.promise });
    const ctrl = new AbortController();
    const p = h.adapter.signIn({ signal: ctrl.signal, onProgress: (a) => a.message === 'Downloading Codex… 25%' && ctrl.abort() });
    expect((await rejection(p)).code).toBe('CANCELLED');
    expect(h.ensureSignals[0]!.aborted).toBe(true);
    expect(h.spawns).toHaveLength(0);
    expect(await h.adapter.account()).toEqual(SIGNED_OUT);
  });

  it('a sign-in that ends leaves the progress of one that started after it', async () => {
    const gate = deferred();
    // Codex still has the login (an install that went missing): the sign-in ends once it is installed.
    const h = await setup({ installed: false, ensureGate: gate.promise });
    const first = new AbortController();
    const p1 = h.adapter.signIn({ signal: first.signal, onProgress: () => {} });
    await waitFor(() => h.ensured.length >= 2);
    const shown: string[] = [];
    const p2 = h.adapter.signIn({ signal: signal(), onProgress: (a) => a.message && shown.push(a.message) });
    await waitFor(() => shown.includes('Downloading Codex… 25%'));
    first.abort();
    expect((await rejection(p1)).code).toBe('CANCELLED');
    // Regression: the first sign-in's end cleared what Codex reported, so the second read as signed out meanwhile.
    expect(await h.adapter.account()).toMatchObject({ status: 'signing-in', message: 'Downloading Codex… 25%' });
    gate.resolve();
    expect((await p2).status).toBe('signed-in');
    expect((await h.adapter.account()).status).toBe('signed-in');
  });

  it('stopping a sign-in before Codex answered cancels the login Codex starts anyway', async () => {
    const h = await setup({
      account: null,
      handlers: {
        'account/login/start': async () => {
          await new Promise((r) => setTimeout(r, 50));
          return { type: 'chatgpt', loginId: 'login-late', authUrl: 'https://auth.openai.com/oauth/authorize?x=1' };
        },
      },
    });
    const ctrl = new AbortController();
    const progress: RuntimeAccount[] = [];
    const p = h.adapter.signIn({ signal: ctrl.signal, onProgress: (a) => progress.push(a) });
    await waitFor(() => h.servers[0]?.sent('account/login/start').length === 1);
    ctrl.abort();
    expect((await rejection(p)).code).toBe('CANCELLED');
    // At once, not after Codex's answer; the login it started is cancelled when its id arrives.
    expect(h.server().sent('account/login/cancel')).toHaveLength(0);
    await waitFor(() => h.server().sent('account/login/cancel').length === 1);
    expect(h.server().sent('account/login/cancel')[0]!.params).toEqual({ loginId: 'login-late' });
    expect(progress.some((a) => a.verification)).toBe(false);
  });

  it('opens only OpenAI’s sign-in page', async () => {
    expect(isOpenAiSignInPage('https://auth.openai.com/oauth/authorize?client_id=app_x')).toBe(true);
    for (const url of [
      'http://auth.openai.com/oauth/authorize',
      'https://auth.openai.com.example.com/oauth/authorize',
      'https://auth.openai.com:8443/oauth/authorize',
      'https://user@auth.openai.com/oauth/authorize',
      'https://example.com/?https://auth.openai.com/',
      'file:///etc/passwd',
      'not a url',
    ])
      expect(isOpenAiSignInPage(url)).toBe(false);

    const h = await setup({
      account: null,
      handlers: { 'account/login/start': () => ({ type: 'chatgpt', loginId: 'login-x', authUrl: 'https://login.example.com/oauth/authorize' }) },
    });
    const progress: RuntimeAccount[] = [];
    const e = await rejection(h.adapter.signIn({ signal: signal(), onProgress: (a) => progress.push(a) }));
    expect(e.code).toBe('AUTH_FAILED');
    expect(progress.some((a) => a.verification)).toBe(false);
    await waitFor(() => h.server().sent('account/login/cancel').length === 1);
    expect(h.server().sent('account/login/cancel')[0]!.params).toEqual({ loginId: 'login-x' });
  });

  it('signs out with Codex’s logout, and forgets that the user signed in', async () => {
    const h = await setup();
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.signOut()).toEqual(SIGNED_OUT);
    expect(h.server().sent('account/logout')).toHaveLength(1);
    expect(h.server().sent('account/logout')[0]).not.toHaveProperty('params');
    expect(await h.adapter.account()).toEqual(SIGNED_OUT);
    expect(await wasSignedIn(h.home)).toBe(false);
  });

  it('remembers a sign-in, also one Codex already had', async () => {
    const h = await setup();
    expect(await h.adapter.signIn({ signal: signal(), onProgress: () => {} })).toMatchObject({ status: 'signed-in' });
    expect(h.server().sent('account/login/start')).toHaveLength(0);
    expect(await wasSignedIn(h.home)).toBe(true);
  });

  it('lists the plan’s models over every page, without hidden ones, with every effort they offer (FR-AI-30)', async () => {
    const h = await setup({
      handlers: {
        'model/list': (p: { cursor?: string | null }) =>
          p.cursor === 'page-2'
            ? {
                data: [
                  // A level GitEdit has no words for is left out.
                  model('gpt-6.1-sol', {
                    supportedReasoningEfforts: ['low', 'high', 'xhigh', 'ultra', 'turbo'].map((e) => ({ reasoningEffort: e, description: '' })),
                  }),
                ],
                nextCursor: null,
              }
            : {
                data: [
                  model('gpt-5.5', {
                    displayName: 'GPT-5.5',
                    inputModalities: ['text'],
                    supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'].map((e) => ({ reasoningEffort: e, description: '' })),
                    // Codex names its upgrade: it is outdated (D-42).
                    upgrade: 'gpt-6.1-sol',
                  }),
                  model('codex-auto-review', { hidden: true }),
                ],
                nextCursor: 'page-2',
              },
      },
    });
    expect(await h.adapter.models()).toEqual([
      { id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['minimal', 'low', 'medium', 'high'], images: false, contextWindow: null, maxOutput: null, outdated: true },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1-SOL', efforts: ['low', 'high', 'xhigh', 'ultra'], images: true, contextWindow: null, maxOutput: null },
    ]);
    expect(
      h
        .server()
        .sent('model/list')
        .map((m) => m.params),
    ).toEqual([
      { cursor: null, limit: 100, includeHidden: false },
      { cursor: 'page-2', limit: 100, includeHidden: false },
    ]);
    expect(codexModelInfo(model('x', { displayName: '' })).name).toBe('x');
  });

  it('asks to sign in for models and sessions while signed out', async () => {
    const h = await setup({ account: null });
    const e = await rejection(h.adapter.models());
    expect(e.code).toBe('AUTH_REQUIRED');
    expect(e.message).toBe('Sign in with ChatGPT to use Codex.');
    expect((await rejection(h.adapter.createSession(CONFIG, [], signal()))).code).toBe('AUTH_REQUIRED');
    expect(h.server().sent('model/list')).toHaveLength(0);
    expect(h.server().sent('thread/start')).toHaveLength(0);
  });
});

/** What the account says while a sign-in from GitEdit.md is kept but nothing usable is installed. */
const NEEDS_INSTALL = { ...SIGNED_OUT, message: 'Codex needs to be installed again. Sign in to install it; your sign-in may still be kept.' };

describe('Codex adapter: updates', () => {
  it('an app update that moved Codex’s version updates it in the background instead of signing out', async () => {
    const gate = deferred();
    const h = await setup({ installed: false, previous: '0.162.0', ensureGate: gate.promise });
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.account()).toEqual({ status: 'signing-in', name: null, plan: null, verification: null, message: 'Updating Codex… 25%' });
    // Calls that need Codex wait for the update.
    const models = h.adapter.models();
    expect(await h.adapter.account()).toMatchObject({ status: 'signing-in', message: 'Updating Codex… 25%' });
    expect(h.ensureSignals).toHaveLength(1);
    expect(h.spawns).toHaveLength(0);
    gate.resolve();
    expect((await models).map((m) => m.id)).toEqual(['gpt-5.5']);
    expect(await h.adapter.account()).toEqual({ status: 'signed-in', name: 'ada@example.com', plan: 'ChatGPT Plus', verification: null, message: null });
    expect(h.ensureSignals).toHaveLength(1);
    expect(h.spawns).toHaveLength(1);
    expect(h.logs).toContain('codex: updating from 0.162.0');
  });

  it('a failed update is reported once as signed out with the reason, and not tried again by itself', async () => {
    const failure = new GitEditError('NETWORK', 'Could not download Codex. Check the connection and try again.', { retryable: true });
    const h = await setup({ installed: false, previous: '0.162.0', ensureError: failure });
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.account()).toMatchObject({ status: 'signing-in' });
    await waitFor(() => h.logs.some((l) => l.includes('the update failed')));
    expect(await h.adapter.account()).toEqual({ ...SIGNED_OUT, message: 'Could not download Codex. Check the connection and try again.' });
    // Signing in downloads it again, with its progress; nothing else does.
    expect(await h.adapter.account()).toEqual(NEEDS_INSTALL);
    expect((await rejection(h.adapter.models())).code).toBe('AUTH_REQUIRED');
    expect(h.ensureSignals).toHaveLength(1);
    expect(h.spawns).toHaveLength(0);
  });

  it('updates by itself at most once per process: a program that goes missing again is not downloaded again', async () => {
    const h = await setup({ installed: false, previous: '0.162.0' });
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.account()).toMatchObject({ status: 'signing-in' });
    await waitFor(async () => (await h.adapter.account()).status === 'signed-in');
    // Security software removes the new program (and the app-server ends), the older install could not be removed.
    h.remove();
    h.children[0]!.exit(1);
    await waitFor(() => h.logs.includes('codex: the app-server stopped (exit code 1)'));
    expect(await h.adapter.account()).toEqual(NEEDS_INSTALL);
    expect(h.ensureSignals).toHaveLength(1);
  });

  it('does not update by itself for a user who signed out or never signed in from GitEdit.md', async () => {
    const h = await setup({ installed: false, previous: '0.162.0' });
    expect(await h.adapter.account()).toEqual(SIGNED_OUT);
    expect((await rejection(h.adapter.models())).code).toBe('AUTH_REQUIRED');
    expect(h.ensureSignals).toHaveLength(0);
  });

  it('starts no update after a sign-in that was cancelled', async () => {
    const gate = deferred();
    const h = await setup({ installed: false, previous: '0.162.0', account: null, ensureGate: gate.promise });
    await rememberSignedIn(h.home, true);
    const ctrl = new AbortController();
    const p = h.adapter.signIn({ signal: ctrl.signal, onProgress: (a) => a.message === 'Updating Codex… 25%' && ctrl.abort() });
    expect((await rejection(p)).code).toBe('CANCELLED');
    // The download the user just stopped does not start again behind their back.
    expect(await h.adapter.account()).toEqual(NEEDS_INSTALL);
    expect(h.ensureSignals).toHaveLength(1);
  });

  it('signing in after an app update says it updates Codex', async () => {
    const h = await setup({ installed: false, previous: '0.162.0', account: null });
    const progress: string[] = [];
    const p = h.adapter.signIn({ signal: signal(), onProgress: (a) => a.message && progress.push(a.message) });
    await waitFor(() => h.servers[0]?.sent('account/login/start').length === 1);
    h.state.account = CHATGPT;
    h.server().notify('account/login/completed', { loginId: 'login-1', success: true, error: null });
    expect(await p).toMatchObject({ status: 'signed-in' });
    expect(progress).toEqual([
      'Updating Codex…',
      'Updating Codex… 0%',
      'Updating Codex… 25%',
      'Updating Codex… 50%',
      'Installing the Codex update…',
      'Starting Codex…',
    ]);
  });

  it('signing out does not wait for an update: it says to sign out once the update is done', async () => {
    const h = await setup({ installed: false, previous: '0.162.0', ensureGate: new Promise(() => {}) });
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.account()).toMatchObject({ status: 'signing-in' });
    const e = await rejection(h.adapter.signOut());
    expect(e.code).toBe('UNSUPPORTED');
    expect(e.message).toBe('Codex is being updated. Sign out again once the update is done.');
    expect(await wasSignedIn(h.home)).toBe(true);
    expect(h.spawns).toHaveLength(0);

    // An older install without an update: the login is out of reach until it is updated.
    const later = await setup({ installed: false, previous: '0.162.0' });
    expect((await rejection(later.adapter.signOut())).message).toBe('Codex must be updated before it can sign out. Sign in to update it, then sign out.');
    expect(later.ensureSignals).toHaveLength(0);
  });

  it('does not say it signed out when the program went missing while the login stays', async () => {
    // The user signed in, then security software removed the program; no app-server of it runs any more.
    const h = await setup({ previous: null });
    await rememberSignedIn(h.home, true);
    h.remove();
    const e = await rejection(h.adapter.signOut());
    expect(e.code).toBe('UNSUPPORTED');
    expect(e.message).toBe('Codex is missing from this computer (security software may have removed it). Sign in to install it again, then sign out.');
    expect(h.spawns).toHaveLength(0);
    expect(h.ensureSignals).toHaveLength(0);
    expect(await wasSignedIn(h.home)).toBe(true);

    // Without a sign-in from GitEdit.md there is no login to keep: signed out.
    const never = await setup({ previous: null });
    never.remove();
    expect(await never.adapter.signOut()).toEqual(SIGNED_OUT);
    expect(never.spawns).toHaveLength(0);
  });

  it('signs out through the app-server that still runs when its program went missing', async () => {
    const h = await setup({ previous: null });
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.account()).toMatchObject({ status: 'signed-in' });
    h.remove();
    expect(await h.adapter.signOut()).toEqual(SIGNED_OUT);
    expect(h.server().sent('account/logout')).toHaveLength(1);
    expect(h.spawns).toHaveLength(1);
    expect(await wasSignedIn(h.home)).toBe(false);
  });

  it('after a reinstall that kept the app data, says the sign-in may still be kept', async () => {
    const h = await setup({ installed: false, previous: null });
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.account()).toEqual(NEEDS_INSTALL);
    expect(h.ensureSignals).toHaveLength(0);
  });

  it('a runtime that was never installed is signed out, without an update', async () => {
    const h = await setup({ installed: false, previous: null });
    expect(await h.adapter.account()).toEqual(SIGNED_OUT);
    expect((await rejection(h.adapter.models())).code).toBe('AUTH_REQUIRED');
    expect(h.ensureSignals).toHaveLength(0);
  });

  it('dispose stops a running update', async () => {
    const h = await setup({ installed: false, previous: '0.162.0', ensureGate: new Promise(() => {}) });
    await rememberSignedIn(h.home, true);
    expect(await h.adapter.account()).toMatchObject({ status: 'signing-in' });
    await h.adapter.dispose();
    expect(h.ensureSignals[0]!.aborted).toBe(true);
  });
});

describe('Codex adapter: sessions', () => {
  it('starts an ephemeral thread with our prompt and tools only, and replays the history', async () => {
    const h = await setup();
    const history: ChatMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'What does a.md say?' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Reading', openai: { item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC', summary: [] } } },
          { type: 'tool_use', id: 'call_old', name: 'read_page', input: { path: 'a.md' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'call_old',
            isError: false,
            content: [
              { type: 'text', text: 'Hello' },
              { type: 'image', mediaType: 'image/png', data: PNG },
            ],
          },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'It says hello.' }] },
    ];
    await h.adapter.createSession(CONFIG, history, signal());
    expect(h.server().sent('thread/start')[0]!.params).toEqual({
      model: 'gpt-5.5',
      cwd: h.workDir,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: 'You are GitEdit.md.',
      ephemeral: true,
      environments: [],
      dynamicTools: [
        {
          type: 'namespace',
          name: 'gitedit',
          description: 'GitEdit.md tools for the docs',
          tools: [
            {
              type: 'function',
              name: 'read_page',
              description: 'Reads a page.',
              inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
            },
          ],
        },
      ],
    });
    expect(h.server().sent('thread/inject_items')[0]!.params).toEqual({
      threadId: 'thread-1',
      items: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What does a.md say?' }] },
        { type: 'function_call', call_id: 'call_old', namespace: 'gitedit', name: 'read_page', arguments: '{"path":"a.md"}' },
        {
          type: 'function_call_output',
          call_id: 'call_old',
          output: [
            { type: 'input_text', text: 'Hello' },
            { type: 'input_image', image_url: `data:image/png;base64,${PNG}` },
          ],
        },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It says hello.' }] },
      ],
    });
  });

  it('stopping while Codex starts the thread unloads the thread it starts anyway', async () => {
    const h = await setup({
      handlers: {
        'thread/start': async (p: { model: string }) => {
          await new Promise((r) => setTimeout(r, 50));
          return { thread: { id: 'thread-late', ephemeral: true, modelProvider: 'openai', model: p.model }, model: p.model, modelProvider: 'openai' };
        },
      },
    });
    const ctrl = new AbortController();
    const p = h.adapter.createSession(CONFIG, [], ctrl.signal);
    await waitFor(() => h.servers[0]?.sent('thread/start').length === 1);
    ctrl.abort();
    expect((await rejection(p)).code).toBe('CANCELLED');
    await waitFor(() => h.server().sent('thread/unsubscribe').length === 1);
    expect(h.server().sent('thread/unsubscribe')[0]!.params).toEqual({ threadId: 'thread-late' });
    expect(h.server().sent('thread/inject_items')).toHaveLength(0);
  });

  it('starts without injecting when there is no history, and without tools when there are none', async () => {
    const h = await setup();
    await h.adapter.createSession({ ...CONFIG, tools: [] }, [], signal());
    expect(h.server().sent('thread/start')[0]!.params).not.toHaveProperty('dynamicTools');
    expect(h.server().sent('thread/inject_items')).toHaveLength(0);
  });

  it('runs a turn: text and thinking deltas, a tool call answered in the same turn, usage, the end', async () => {
    const h = await setup();
    const session = await h.adapter.createSession(CONFIG, [], signal());
    const ev = collect(session);
    await session.send({ text: 'Read a.md', images: [{ mediaType: 'image/png', data: PNG }] });
    expect(h.server().sent('turn/start')[0]!.params).toEqual({
      threadId: 'thread-1',
      input: [
        { type: 'text', text: 'Read a.md', text_elements: [] },
        { type: 'image', url: `data:image/png;base64,${PNG}` },
      ],
      effort: 'medium',
    });
    const s = h.server();
    const ids = { threadId: 'thread-1', turnId: 'turn-1' };
    s.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'inProgress', error: null } });
    s.notify('item/reasoning/summaryTextDelta', { ...ids, itemId: 'rs_1', delta: 'Looking ', summaryIndex: 0 });
    s.notify('item/reasoning/summaryTextDelta', { ...ids, itemId: 'rs_1', delta: 'for a.md', summaryIndex: 0 });
    s.notify('item/reasoning/summaryTextDelta', { ...ids, itemId: 'rs_1', delta: 'Next part', summaryIndex: 1 });
    s.notify('item/agentMessage/delta', { ...ids, itemId: 'msg_1', delta: 'Let me ' });
    s.notify('item/agentMessage/delta', { ...ids, itemId: 'msg_1', delta: 'look.' });
    s.notify('item/started', {
      ...ids,
      item: {
        type: 'dynamicToolCall',
        id: 'call_1',
        namespace: 'gitedit',
        tool: 'read_page',
        arguments: { path: 'a.md' },
        status: 'inProgress',
        success: null,
      },
    });
    const answered = s.request('item/tool/call', { ...ids, callId: 'call_1', namespace: 'gitedit', tool: 'read_page', arguments: { path: 'a.md' } });
    await ev.until('waiting');
    expect(ev.events).toEqual([
      { type: 'thinking', text: 'Looking ' },
      { type: 'thinking', text: 'for a.md' },
      { type: 'thinking', text: '\n\n' },
      { type: 'thinking', text: 'Next part' },
      { type: 'text', text: 'Let me ' },
      { type: 'text', text: 'look.' },
      { type: 'tool-call', id: 'call_1', name: 'read_page', input: { path: 'a.md' } },
      { type: 'waiting' },
    ]);
    await session.answer('call_1', { content: [{ type: 'text', text: '# A' }], isError: false });
    expect((await answered).result).toEqual({ contentItems: [{ type: 'inputText', text: '# A' }], success: true });
    const last = { totalTokens: 1250, inputTokens: 1200, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 20 };
    s.notify('thread/tokenUsage/updated', { ...ids, tokenUsage: { total: last, last, modelContextWindow: 400000 } });
    // The same total again is the same model call.
    s.notify('thread/tokenUsage/updated', { ...ids, tokenUsage: { total: last, last, modelContextWindow: 400000 } });
    s.notify('item/agentMessage/delta', { ...ids, itemId: 'msg_2', delta: 'It is A.' });
    s.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null } });
    await ev.until('turn-end');
    expect(ev.events.slice(8)).toEqual([
      { type: 'usage', usage: { inputTokens: 1100, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0 } },
      { type: 'text', text: 'It is A.' },
      { type: 'turn-end', stop: 'end' },
    ]);
    // The next turn on the same thread.
    await session.send({ text: 'Thanks', images: [] });
    expect(h.server().sent('turn/start')[1]!.params).toMatchObject({ threadId: 'thread-1', input: [{ type: 'text', text: 'Thanks' }] });
  });

  it('reports calls of one burst with one waiting, and a later call with its own', async () => {
    const r = await running({ quietMs: 40 });
    const s = r.server();
    const ids = { threadId: r.threadId, turnId: r.turnId };
    const call = (callId: string) =>
      s.request('item/tool/call', { ...ids, callId, namespace: 'gitedit', tool: 'read_page', arguments: { path: `${callId}.md` } });
    const a = call('a');
    const b = call('b');
    // Text after the calls: the model's response is still streaming, so `waiting` waits for quiet again.
    s.notify('item/agentMessage/delta', { ...ids, itemId: 'm', delta: '…' });
    await r.ev.until('waiting');
    expect(r.ev.types()).toEqual(['tool-call', 'tool-call', 'text', 'waiting']);
    await r.session.answer('a', { content: [{ type: 'text', text: 'A' }], isError: false });
    await r.session.answer('b', { content: [{ type: 'text', text: 'B' }], isError: false });
    expect([(await a).result.success, (await b).result.success]).toEqual([true, true]);
    const c = call('c');
    await r.ev.until('waiting', 2);
    expect(r.ev.types()).toEqual(['tool-call', 'tool-call', 'text', 'waiting', 'tool-call', 'waiting']);
    await r.session.answer('c', { content: [], isError: false });
    expect((await c).result).toEqual({ contentItems: [{ type: 'inputText', text: '' }], success: true });
  });

  it('joins a call Codex asks for again while it is open: one tool-call, one waiting, the same answer for both', async () => {
    const r = await running({ quietMs: 20 });
    const s = r.server();
    const params = { threadId: r.threadId, turnId: r.turnId, callId: 'x', namespace: 'gitedit', tool: 'read_page', arguments: { path: 'x.md' } };
    const first = s.request('item/tool/call', params);
    await r.ev.until('waiting');
    // Between requests (the loop runs the tool), Codex asks for the same call again.
    const again = s.request('item/tool/call', params);
    await new Promise((res) => setTimeout(res, 60));
    expect(r.ev.types()).toEqual(['tool-call', 'waiting']);
    await r.session.answer('x', { content: [{ type: 'text', text: 'X' }], isError: false });
    const expected = { contentItems: [{ type: 'inputText', text: 'X' }], success: true };
    expect([(await first).result, (await again).result]).toEqual([expected, expected]);
  });

  it('a repeated call does not break the bridge’s next request', async () => {
    const h = await setup({ quietMs: 20 });
    const bridge = createRuntimeBridge(h.adapter);
    const req = (messages: ChatMessage[]) => ({
      model: 'gpt-5.5',
      system: 'You are GitEdit.md.',
      messages,
      tools: [READ_PAGE],
      maxTokens: 8000,
      effort: null,
      cache: false,
      session: 'chat-1',
    });
    const user: ChatMessage = { role: 'user', content: [{ type: 'text', text: 'Read x.md' }] };
    const events: ModelStreamEvent[] = [];
    const first = bridge.stream(req([user]), signal(), (e) => events.push(e));
    await waitFor(() => h.servers[0]?.sent('turn/start').length === 1);
    const s = h.server();
    const params = { threadId: 'thread-1', turnId: 'turn-1', callId: 'x', namespace: 'gitedit', tool: 'read_page', arguments: { path: 'x.md' } };
    void s.request('item/tool/call', params);
    await first;
    const done = events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('no done');
    expect(done.stopReason).toBe('tool_use');
    void s.request('item/tool/call', params);
    await new Promise((res) => setTimeout(res, 60));
    const second: ModelStreamEvent[] = [];
    const answering = bridge.stream(
      req([user, done.message, { role: 'user', content: [{ type: 'tool_result', toolUseId: 'x', content: [{ type: 'text', text: 'X' }], isError: false }] }]),
      signal(),
      (e) => second.push(e),
    );
    await new Promise((res) => setTimeout(res, 30));
    s.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'm', delta: 'It is X.' });
    s.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null } });
    await answering;
    expect(second.at(-1)).toMatchObject({ type: 'done', stopReason: 'end', message: { role: 'assistant', content: [{ type: 'text', text: 'It is X.' }] } });
    await bridge.dispose();
  });

  it('answers errors and images the way Codex takes them', async () => {
    const r = await running();
    const s = r.server();
    const ids = { threadId: r.threadId, turnId: r.turnId };
    const a = s.request('item/tool/call', { ...ids, callId: 'a', namespace: 'gitedit', tool: 'read_page', arguments: { path: 'x' } });
    const b = s.request('item/tool/call', { ...ids, callId: 'b', namespace: 'gitedit', tool: 'read_asset', arguments: { path: 'y.png' } });
    await r.ev.until('waiting');
    await r.session.answer('a', { content: [{ type: 'text', text: 'No such page.' }], isError: true });
    await r.session.answer('b', {
      content: [
        { type: 'text', text: 'y.png' },
        { type: 'image', mediaType: 'image/webp', data: 'UklG' },
      ],
      isError: false,
    });
    expect((await a).result).toEqual({ contentItems: [{ type: 'inputText', text: 'Error: No such page.' }], success: false });
    expect((await b).result).toEqual({
      contentItems: [
        { type: 'inputText', text: 'y.png' },
        { type: 'inputImage', imageUrl: 'data:image/webp;base64,UklG' },
      ],
      success: true,
    });
    // An answer for a call nobody waits for is dropped.
    await r.session.answer('zzz', { content: [], isError: false });
    expect(r.logs.some((l) => l.includes('zzz'))).toBe(true);
  });

  it('refuses calls outside our namespace without bothering the bridge', async () => {
    const r = await running();
    const res = await r
      .server()
      .request('item/tool/call', { threadId: r.threadId, turnId: r.turnId, callId: 'x', namespace: null, tool: 'exec', arguments: {} });
    expect(res.result.success).toBe(false);
    expect(r.ev.events).toEqual([]);
    expect(CODEX_TOOL_NAMESPACE).toBe('gitedit');
  });

  it('interrupt answers the open calls as not run, stops the turn and reports nothing more', async () => {
    const r = await running();
    const s = r.server();
    const ids = { threadId: r.threadId, turnId: r.turnId };
    const call = s.request('item/tool/call', { ...ids, callId: 'a', namespace: 'gitedit', tool: 'read_page', arguments: { path: 'x' } });
    await r.ev.until('tool-call');
    const before = r.ev.types();
    await r.session.interrupt();
    expect((await call).result).toEqual({ contentItems: [{ type: 'inputText', text: NOT_RUN_STOPPED }], success: false });
    expect(s.sent('turn/interrupt')[0]!.params).toEqual(ids);
    // Late events of the stopped turn are dropped; the interrupted turn ends without a notice.
    s.notify('item/agentMessage/delta', { ...ids, itemId: 'm', delta: 'late' });
    await new Promise((res) => setTimeout(res, 60));
    expect(r.ev.types()).toEqual(before);
    // The session takes the next turn.
    await r.session.send({ text: 'again', images: [] });
    s.notify('item/agentMessage/delta', { threadId: r.threadId, turnId: 'turn-2', itemId: 'm2', delta: 'fresh' });
    await r.ev.until('text');
    expect(r.ev.events.at(-1)).toEqual({ type: 'text', text: 'fresh' });
  });

  it('interrupt without a running turn does nothing', async () => {
    const h = await setup();
    const session = await h.adapter.createSession(CONFIG, [], signal());
    await session.interrupt();
    expect(h.server().sent('turn/interrupt')).toHaveLength(0);
  });

  it('keeps events in order while nobody listens', async () => {
    const h = await setup();
    const session = await h.adapter.createSession(CONFIG, [], signal());
    await session.send({ text: 'Hi', images: [] });
    const s = h.server();
    s.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'm', delta: 'a' });
    s.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'm', delta: 'b' });
    s.notify('item/agentMessage/delta', { threadId: 'thread-2', turnId: 'turn-9', itemId: 'm', delta: 'other thread' });
    await new Promise((r) => setTimeout(r, 30));
    const ev = collect(session);
    s.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'm', delta: 'c' });
    await ev.until('text', 3);
    expect(ev.events.map((e) => (e.type === 'text' ? e.text : e.type))).toEqual(['a', 'b', 'c']);
  });

  it('refuses a second turn while one runs', async () => {
    const r = await running();
    expect((await rejection(r.session.send({ text: 'more', images: [] }))).code).toBe('INVALID_ARGUMENT');
  });

  it('dispose stops the turn and lets the app-server unload the thread', async () => {
    const r = await running();
    await r.session.dispose();
    const s = r.server();
    expect(s.sent('turn/interrupt')).toHaveLength(1);
    expect(s.sent('thread/unsubscribe')[0]!.params).toEqual({ threadId: 'thread-1' });
    expect((await rejection(r.session.send({ text: 'x', images: [] }))).code).toBe('INVALID_ARGUMENT');
  });
});

describe('Codex adapter: errors', () => {
  it('maps Codex’s turn errors to the chat’s notices', () => {
    const e = (codexErrorInfo: unknown, message = 'Something happened.') =>
      codexError({ message, codexErrorInfo: codexErrorInfo as never, additionalDetails: null });
    const usage = e('usageLimitExceeded', 'You’ve hit your usage limit. Try again at 5:00 PM.');
    expect([usage.code, usage.message, usage.retryable]).toEqual(['PERMISSION_DENIED', 'You’ve hit your usage limit. Try again at 5:00 PM.', false]);
    expect([e('unauthorized').code, e('unauthorized').message]).toEqual(['AUTH_REQUIRED', 'Sign in to Codex again.']);
    expect(e('contextWindowExceeded').code).toBe('TOO_LARGE');
    expect(e('rateLimitExceeded', 'Rate limit reached.').code).toBe('RATE_LIMITED');
    expect(e('serverOverloaded').code).toBe('RATE_LIMITED');
    expect(e({ responseStreamDisconnected: { httpStatusCode: null } }).code).toBe('NETWORK');
    expect(e({ httpConnectionFailed: { httpStatusCode: 401 } }).code).toBe('AUTH_REQUIRED');
    expect(e({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }).code).toBe('RATE_LIMITED');
    expect(e('cyberPolicy', 'This request was blocked.').code).toBe('PERMISSION_DENIED');
    expect(e('other', 'You have reached your usage limit.').code).toBe('PERMISSION_DENIED');
    expect(e('badRequest', 'Invalid input.').code).toBe('INVALID_ARGUMENT');
    expect(e(null, 'Weird.')).toMatchObject({ code: 'INTERNAL', message: 'Codex could not answer: Weird.' });
    expect(codexError(null).code).toBe('INTERNAL');
  });

  it('a failed turn is one error event with Codex’s message', async () => {
    const r = await running();
    const s = r.server();
    const error = { message: 'You’ve hit your usage limit.', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null };
    s.notify('error', {
      threadId: r.threadId,
      turnId: r.turnId,
      willRetry: true,
      error: { message: 'Reconnecting… 1/5', codexErrorInfo: null, additionalDetails: null },
    });
    s.notify('error', { threadId: r.threadId, turnId: r.turnId, willRetry: false, error });
    s.notify('turn/completed', { threadId: r.threadId, turn: { id: r.turnId, status: 'failed', error } });
    await r.ev.until('error');
    await new Promise((res) => setTimeout(res, 30));
    expect(r.ev.events).toHaveLength(1);
    const ev = r.ev.events[0] as Extract<RuntimeEvent, { type: 'error' }>;
    expect([ev.error.code, ev.error.message]).toEqual(['PERMISSION_DENIED', 'You’ve hit your usage limit.']);
    expect(r.logs.some((l) => l.includes('Reconnecting'))).toBe(true);
  });

  it('a failed turn without an error notification still reports it', async () => {
    const r = await running();
    r.server().notify('turn/completed', {
      threadId: r.threadId,
      turn: { id: r.turnId, status: 'failed', error: { message: 'Your session expired.', codexErrorInfo: 'unauthorized', additionalDetails: null } },
    });
    await r.ev.until('error');
    expect((r.ev.events[0] as Extract<RuntimeEvent, { type: 'error' }>).error.code).toBe('AUTH_REQUIRED');
  });

  it('a crash fails the running turn and the next call starts Codex again', async () => {
    const r = await running();
    r.children[0]!.exit(101);
    await r.ev.until('error');
    const e = (r.ev.events[0] as Extract<RuntimeEvent, { type: 'error' }>).error;
    expect([e.code, e.message]).toEqual(['NETWORK', 'Codex stopped unexpectedly.']);
    expect((await rejection(r.session.send({ text: 'x', images: [] }))).code).toBe('NETWORK');
    expect(r.logs.some((l) => l.includes('exit code 101'))).toBe(true);
    // A new process for the next call, with its own handshake.
    expect(await r.adapter.account()).toMatchObject({ status: 'signed-in' });
    expect(r.spawns).toHaveLength(2);
    expect(r.servers[1]!.sent('initialize')).toHaveLength(1);
    const again = await r.adapter.createSession(CONFIG, [], signal());
    await again.send({ text: 'Hi', images: [] });
    expect(r.servers[1]!.sent('turn/start')).toHaveLength(1);
  });

  it('a crash between turns ends the session, so the bridge starts a new one for the next message', async () => {
    let turns = 0;
    const h = await setup({
      handlers: {
        // Each turn answers "Hello" and ends.
        'turn/start': (p: { threadId: string }, s) => {
          const id = `turn-${++turns}`;
          setTimeout(() => {
            s.notify('item/agentMessage/delta', { threadId: p.threadId, turnId: id, itemId: `m${id}`, delta: 'Hello' });
            s.notify('turn/completed', { threadId: p.threadId, turn: { id, status: 'completed', error: null } });
          }, 5);
          return { turn: { id, status: 'inProgress', error: null } };
        },
      },
    });
    // An idle session alone: the crash is its last event.
    const idle = await h.adapter.createSession(CONFIG, [], signal());
    const idleEv = collect(idle);

    const bridge = createRuntimeBridge(h.adapter);
    cleanups.push(() => bridge.dispose());
    const ask = async (messages: ChatMessage[]) => {
      const events: ModelStreamEvent[] = [];
      await bridge.stream(
        { model: 'gpt-5.5', system: 'S', messages, tools: [READ_PAGE], maxTokens: 8000, effort: null, cache: false, session: 'chat-1' },
        signal(),
        (e) => events.push(e),
      );
      const done = events.find((e) => e.type === 'done');
      if (done?.type !== 'done') throw new Error('no done event');
      return done.message;
    };
    const first: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }];
    const answer = await ask(first);
    expect(answer.content).toEqual([{ type: 'text', text: 'Hello' }]);

    h.children[0]!.exit(101);
    await idleEv.until('error');
    expect((idleEv.events[0] as Extract<RuntimeEvent, { type: 'error' }>).error.code).toBe('NETWORK');

    // The same chat goes on: a new process, a new thread with the history, the new message.
    const again = await ask([...first, answer, { role: 'user', content: [{ type: 'text', text: 'Again' }] }]);
    expect(again.content).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(h.spawns).toHaveLength(2);
    expect(h.servers[1]!.sent('thread/inject_items')).toHaveLength(1);
    expect(h.servers[1]!.sent('turn/start')[0]!.params).toMatchObject({ input: [{ type: 'text', text: 'Again' }] });
  });

  it('a crash during a request rejects it with NETWORK', async () => {
    const h = await setup({ handlers: { 'model/list': () => new Promise(() => {}) } });
    await h.adapter.account();
    const p = h.adapter.models();
    await waitFor(() => h.server().sent('model/list').length === 1);
    h.children[0]!.exit(1);
    const e = await rejection(p);
    expect([e.code, e.message]).toEqual(['NETWORK', 'Codex stopped unexpectedly.']);
  });

  it('a runtime that does not start is unavailable, not a hang', async () => {
    const h = await setup();
    const spawnFailing = createCodexAdapter({
      installer: {
        installed: async () => ({ dir: h.runtimeDir, executable: h.executable }),
        ensure: async () => ({ dir: h.runtimeDir, executable: h.executable }),
      },
      home: h.home,
      workDir: h.workDir,
      clientVersion: '1',
      env: {},
      spawn: () => {
        const child = new FakeChild();
        setImmediate(() => child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })));
        return child;
      },
    });
    cleanups.push(() => spawnFailing.dispose());
    expect(await spawnFailing.account()).toMatchObject({
      status: 'unavailable',
      message: 'Codex could not start: this computer does not allow the program to run.',
    });
  });

  it('says in plain words why Windows refused to start Codex, without the path in the user’s folder', async () => {
    const h = await setup();
    const refusing = (code: string) =>
      createCodexAdapter({
        installer: {
          installed: async () => ({ dir: h.runtimeDir, executable: h.executable }),
          ensure: async () => ({ dir: h.runtimeDir, executable: h.executable }),
        },
        home: h.home,
        workDir: h.workDir,
        clientVersion: '1',
        env: {},
        // A policy block or a quarantined file: Node throws from spawn itself.
        spawn: () => {
          throw Object.assign(new Error(`spawn C:\\Users\\Ada Lovelace\\AppData\\Local\\codex.exe ${code}`), { code });
        },
      });
    for (const [code, expected] of [
      ['UNKNOWN', 'Codex could not start: this computer does not allow the program to run.'],
      ['EPERM', 'Codex could not start: this computer does not allow the program to run.'],
      ['EFTYPE', 'Codex could not start: this computer does not allow the program to run.'],
      ['ENOENT', 'Codex is missing from this computer (security software may have removed it). Sign in again to install it.'],
    ] as const) {
      const adapter = refusing(code);
      cleanups.push(() => adapter.dispose());
      const account = await adapter.account();
      // Missing: signing in installs it again, so the row offers that; refused: nothing the row can do.
      expect(account).toMatchObject({ status: code === 'ENOENT' ? 'signed-out' : 'unavailable', message: expected });
      expect(account.message).not.toContain('Ada Lovelace');
    }
  });

  it('dispose ends the app-server through its input and refuses later calls', async () => {
    const h = await setup();
    await h.adapter.account();
    await h.adapter.dispose();
    expect(h.children[0]!.exitCode).toBe(0);
    expect((await rejection(h.adapter.models())).code).toBe('CANCELLED');
  });
});

describe('Codex history items', () => {
  it('answers calls left without a result and drops results without a call', () => {
    const items = codexHistoryItems([
      { role: 'user', content: [{ type: 'text', text: 'Q' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'c1', name: 'read_page', input: {} },
          { type: 'tool_use', id: 'c2', name: 'list_pages', input: {} },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'c1', isError: true, content: [{ type: 'text', text: 'Missing' }] }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'gone', isError: false, content: [{ type: 'text', text: 'x' }] }] },
      { role: 'user', content: [{ type: 'text', text: 'Continue' }] },
    ]);
    expect(items).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Q' }] },
      { type: 'function_call', call_id: 'c1', namespace: 'gitedit', name: 'read_page', arguments: '{}' },
      { type: 'function_call', call_id: 'c2', namespace: 'gitedit', name: 'list_pages', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c2', output: NOT_RUN_STOPPED },
      { type: 'function_call_output', call_id: 'c1', output: 'Error: Missing' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue' }] },
    ]);
    expect(codexHistoryItems([])).toEqual([]);
  });
});

describe('codex-rpc', () => {
  function rpcWith(onRequest?: (method: string, params: unknown) => Promise<unknown>) {
    const child = new FakeChild();
    const logs: string[] = [];
    const notes: [string, unknown][] = [];
    let closed: GitEditError | null = null;
    const rpc = createCodexRpc({ child, log: (m) => logs.push(m), onNotification: (m, p) => notes.push([m, p]), onRequest, onClose: (e) => (closed = e) });
    const written: any[] = [];
    let buf = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (c: string) => {
      buf += c;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        written.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    return { child, rpc, logs, notes, written, closed: () => closed };
  }

  it('reads messages split anywhere, also inside a multi-byte character, and keeps stderr in the log', async () => {
    const t = rpcWith();
    const p = t.rpc.request('model/list', {});
    await waitFor(() => t.written.length === 1);
    const bytes = Buffer.from(
      `${JSON.stringify({ method: 'n', params: { text: 'Grüße 🎉' } })}\n${JSON.stringify({ id: t.written[0].id, result: { data: [], nextCursor: null } })}\n`,
    );
    for (let i = 0; i < bytes.length; i += 3) t.child.stdout.write(bytes.subarray(i, i + 3));
    t.child.stderr.write('\u001b[31mERROR\u001b[0m codex_core: something\nsecond ');
    t.child.stderr.write('line\n');
    expect(await p).toEqual({ data: [], nextCursor: null });
    expect(t.notes).toEqual([['n', { text: 'Grüße 🎉' }]]);
    await waitFor(() => t.logs.length >= 2);
    expect(t.logs).toEqual(['codex: ERROR codex_core: something', 'codex: second line']);
  });

  it('turns server errors into GitEditErrors and answers unknown server requests', async () => {
    const t = rpcWith();
    const p = t.rpc.request('thread/start', { model: 'x' });
    await waitFor(() => t.written.length === 1);
    t.child.stdout.write(`${JSON.stringify({ id: t.written[0].id, error: { code: -32600, message: 'unknown model x' } })}\n`);
    const e = await rejection(p);
    expect([e.code, e.message, e.details]).toEqual(['INTERNAL', 'unknown model x', { method: 'thread/start', rpcCode: -32600 }]);
    t.child.stdout.write(`${JSON.stringify({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: {} })}\n`);
    await waitFor(() => t.written.length === 2);
    expect(t.written[1]).toMatchObject({ id: 'srv-1', error: { code: -32601 } });
  });

  it('starts a server request before it reads the messages after it', async () => {
    const order: string[] = [];
    const child = new FakeChild();
    createCodexRpc({
      child,
      onRequest: async (m) => {
        order.push(m);
        return null;
      },
      onNotification: (m) => order.push(m),
    });
    child.stdout.write(
      `${JSON.stringify({ id: 1, method: 'item/tool/call', params: {} })}\n${JSON.stringify({ method: 'item/agentMessage/delta', params: {} })}\n`,
    );
    await waitFor(() => order.length === 2);
    expect(order).toEqual(['item/tool/call', 'item/agentMessage/delta']);
  });

  it('answers server requests when their handler is done', async () => {
    let release: (v: unknown) => void = () => {};
    const t = rpcWith(() => new Promise((r) => (release = r)));
    t.child.stdout.write(`${JSON.stringify({ id: 7, method: 'item/tool/call', params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.written).toEqual([]);
    release({ contentItems: [], success: true });
    await waitFor(() => t.written.length === 1);
    expect(t.written[0]).toEqual({ id: 7, result: { contentItems: [], success: true } });
  });

  it('a stopped request rejects with CANCELLED; the end of the process rejects the rest', async () => {
    const t = rpcWith();
    const ctrl = new AbortController();
    const a = t.rpc.request('model/list', {}, ctrl.signal);
    const b = t.rpc.request('account/read', {});
    ctrl.abort();
    expect((await rejection(a)).code).toBe('CANCELLED');
    t.child.exit(3);
    expect(await rejection(b)).toMatchObject({ code: 'NETWORK', message: 'Codex stopped unexpectedly.' });
    expect(t.closed()?.code).toBe('NETWORK');
    expect(t.rpc.closed).toBe(true);
    expect((await rejection(t.rpc.request('account/read', {}))).code).toBe('NETWORK');
  });

  it('close ends the input, kills a process that does not exit outright, and rejects open requests with CANCELLED', async () => {
    const t = rpcWith();
    const p = t.rpc.request('account/read', {});
    const failed = rejection(p);
    await t.rpc.close(20);
    // Not SIGTERM: app-server takes that as a graceful shutdown with a deadline of 45 seconds.
    expect(t.child.signalCode).toBe('SIGKILL');
    expect((await failed).code).toBe('CANCELLED');
  });

  it('close does not wait forever for a process that never reports its end', async () => {
    const t = rpcWith();
    const kills: (string | undefined)[] = [];
    t.child.kill = (sig?: NodeJS.Signals) => {
      kills.push(sig);
      return true;
    };
    const failed = rejection(t.rpc.request('account/read', {}));
    const started = Date.now();
    await t.rpc.close(20);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(kills).toEqual(['SIGKILL']);
    expect((await failed).code).toBe('CANCELLED');
    expect(t.rpc.closed).toBe(true);
  });

  it('close kills a real process that ignores the end of its input and SIGTERM', async () => {
    const { spawn: nodeSpawn } = await import('node:child_process');
    const child = nodeSpawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); process.stdin.resume(); setInterval(() => {}, 1000); console.error('up')"],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const logs: string[] = [];
    const rpc = createCodexRpc({ child, log: (m) => logs.push(m) });
    await waitFor(() => logs.includes('codex: up'));
    const started = Date.now();
    await rpc.close(100);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it('close of a real process that could not start resolves', async () => {
    const { spawn: nodeSpawn } = await import('node:child_process');
    const t = await tempDir('gcodexrpc-');
    cleanups.push(t.cleanup);
    const rpc = createCodexRpc({ child: nodeSpawn(join(t.dir, 'missing-codex'), [], { stdio: ['pipe', 'pipe', 'pipe'] }) });
    const failed = rejection(rpc.request('account/read', {}));
    await rpc.close(60_000);
    expect((await failed).code).toBe('CANCELLED');
  });

  it('a process that never started ends with its close event (there is no exit event)', async () => {
    const t = rpcWith();
    const failed = rejection(t.rpc.request('account/read', {}));
    const closing = t.rpc.close(60_000);
    // What Node reports for a missing executable: `error`, then `close` with a negative code.
    t.child.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }));
    t.child.emit('close', -2, null);
    await closing;
    expect((await failed).code).toBe('CANCELLED');

    const u = rpcWith();
    const p = rejection(u.rpc.request('account/read', {}));
    u.child.emit('error', Object.assign(new Error('spawn codex EACCES'), { code: 'EACCES' }));
    u.child.emit('close', -13, null);
    expect(await p).toMatchObject({ code: 'PERMISSION_DENIED', message: 'Codex could not start: this computer does not allow the program to run.' });
    await u.rpc.close(60_000);
    expect(u.logs.some((l) => l.includes('stopped (exit code'))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ the real runtime

/**
 * The adapter against the real Codex binary of the pinned version (`GITEDIT_CODEX_BINARY`: the path of `bin/codex` of
 * `@openai/codex@<version>-<platform>`), with a fake Responses endpoint instead of OpenAI: Codex is signed in with an
 * API key and its home's `config.toml` points its model provider at the fake. It checks what Codex really sends: our
 * prompt, our tools in the `gitedit` namespace, the replayed history, tool results with images; and that usage
 * limits, interrupts and the shutdown work.
 */
const LIVE_BINARY = process.env['GITEDIT_CODEX_BINARY'];

describe.skipIf(!LIVE_BINARY)('Codex adapter with the real runtime', () => {
  it('runs a chat turn through our tools and stops cleanly', { timeout: 90_000 }, async () => {
    const { createServer } = await import('node:http');
    const { writeFile } = await import('node:fs/promises');
    const { spawn: nodeSpawn } = await import('node:child_process');
    const { codexEnv } = await import('../src/host/ai-codex');
    const t = await tempDir('gcodexlive-');
    cleanups.push(t.cleanup);
    // On Windows Codex keeps the key of its secrets store in Credential Manager, named after its home
    // (`secrets|<sha256 of the canonical path, 16 hex>.codex`), also after a logout: the temp home's goes with it.
    if (process.platform === 'win32') {
      const { createHash } = await import('node:crypto');
      const { realpathSync } = await import('node:fs');
      const { execFileSync } = await import('node:child_process');
      const entry = () =>
        `secrets|${createHash('sha256')
          .update(`\\\\?\\${realpathSync.native(join(t.dir, 'home'))}`)
          .digest('hex')
          .slice(0, 16)}.codex`;
      cleanups.push(async () => {
        const name = entry();
        try {
          execFileSync('cmdkey', [`/delete:${name}`], { stdio: 'ignore' });
        } catch {
          // Not there: nothing was stored.
        }
      });
    }
    const bodies: any[] = [];
    const auths: string[] = [];
    const usage = {
      input_tokens: 1200,
      input_tokens_details: { cached_tokens: 100 },
      output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 1250,
    };
    const sse = async (res: import('node:http').ServerResponse, events: Record<string, unknown>[], delayMs = 0) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of events) {
        res.write(`event: ${String(e['type'])}\ndata: ${JSON.stringify(e)}\n\n`);
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      }
      res.end();
    };
    const text = (id: string, words: string[]) => {
      const msg = { type: 'message', id: `msg_${id}`, role: 'assistant', content: [{ type: 'output_text', text: words.join(''), annotations: [] }] };
      return [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.added', output_index: 0, item: { ...msg, content: [] } },
        ...words.map((w) => ({ type: 'response.output_text.delta', item_id: msg.id, output_index: 0, content_index: 0, delta: w })),
        { type: 'response.output_item.done', output_index: 0, item: msg },
        { type: 'response.completed', response: { id, usage } },
      ];
    };
    const http = createServer((req, res) => {
      let raw = '';
      req.on('data', (d: Buffer) => (raw += d.toString('utf8')));
      req.on('end', () => {
        if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end('{"error":{"message":"not found"}}');
        }
        const body = JSON.parse(raw) as { input?: any[] };
        bodies.push(body);
        auths.push(String(req.headers.authorization ?? ''));
        const input = body.input ?? [];
        const lastUser = input.toReversed().find((i) => i.type === 'message' && i.role === 'user');
        const said = String(lastUser?.content?.[0]?.text ?? '');
        if (said === 'limit') {
          res.writeHead(429, { 'content-type': 'application/json' });
          return res.end(
            JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_in_seconds: 3600 } }),
          );
        }
        if (said === 'slow') return void sse(res, text('r_slow', 'one two three four five six seven eight nine ten'.split(' ')), 300);
        if (!input.some((i) => i.type === 'function_call_output' && i.call_id === 'call_live')) {
          const reasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Reading the page' }] };
          const call = { type: 'function_call', id: 'fc_1', call_id: 'call_live', namespace: 'gitedit', name: 'read_page', arguments: '{"path":"a.md"}' };
          return void sse(res, [
            { type: 'response.created', response: { id: 'r1' } },
            { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, summary: [] } },
            { type: 'response.reasoning_summary_part.added', item_id: 'rs_1', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } },
            { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Reading the page' },
            { type: 'response.output_item.done', output_index: 0, item: reasoning },
            { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
            { type: 'response.output_item.done', output_index: 1, item: call },
            { type: 'response.completed', response: { id: 'r1', usage } },
          ]);
        }
        return void sse(res, text('r2', ['The page ', 'says hello.']));
      });
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => http.close(() => r())));
    const port = (http.address() as import('node:net').AddressInfo).port;

    const home = join(t.dir, 'home');
    const workDir = join(t.dir, 'work');
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, 'config.toml'),
      `model_provider = "fake"\n[model_providers.fake]\nname = "Fake"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = true\n`,
    );
    const env = { ...process.env, OPENAI_API_KEY: 'sk-must-not-be-used' };
    const children: import('node:child_process').ChildProcess[] = [];
    const spawn: CodexSpawn = (exe, args, options) => {
      const child = nodeSpawn(exe, [...args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(child);
      return child;
    };
    // Signed in with an API key (account/read then reports one; the provider uses it as it would a ChatGPT login),
    // which the adapter itself never offers.
    await mkdir(workDir, { recursive: true });
    const login = createCodexRpc({ child: spawn(LIVE_BINARY!, codexArgs(), { cwd: workDir, env: codexEnv(env, { home, pathDir: null }) }) });
    await login.request('initialize', {
      clientInfo: { name: 'gitedit-test', title: null, version: '0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    login.notify('initialized');
    expect(await login.request('account/login/start', { type: 'apiKey', apiKey: 'sk-test' })).toEqual({ type: 'apiKey' });
    await login.close();

    const logs: string[] = [];
    const executable = LIVE_BINARY!;
    const adapter = createCodexAdapter({
      installer: { installed: async () => ({ dir: dirnameOf(executable), executable }), ensure: async () => ({ dir: dirnameOf(executable), executable }) },
      home,
      workDir,
      clientVersion: '0.0.0-test',
      env,
      spawn,
      log: (m) => logs.push(m),
    });
    cleanups.push(() => adapter.dispose());

    expect(await adapter.account()).toMatchObject({ status: 'signed-in', name: 'API key' });
    const models = await adapter.models();
    expect(models.length).toBeGreaterThan(0);

    const history: ChatMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Earlier question' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'old_1', name: 'read_page', input: { path: 'old.md' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'old_1', isError: false, content: [{ type: 'text', text: 'old page text' }] }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
    ];
    const session = await adapter.createSession({ ...CONFIG, model: 'gpt-5.5', effort: 'low', system: 'BASE PROMPT' }, history, signal());
    const ev = collect(session);
    await session.send({ text: 'Read a.md', images: [] });
    await ev.until('waiting');
    expect(ev.events.filter((e) => e.type === 'tool-call')).toEqual([{ type: 'tool-call', id: 'call_live', name: 'read_page', input: { path: 'a.md' } }]);
    expect(ev.events.some((e) => e.type === 'thinking')).toBe(true);
    await session.answer('call_live', {
      content: [
        { type: 'text', text: 'Hello from a.md' },
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' },
      ],
      isError: false,
    });
    await ev.until('turn-end');
    expect(
      ev.events
        .filter((e) => e.type === 'text')
        .map((e) => (e as { text: string }).text)
        .join(''),
    ).toBe('The page says hello.');
    expect(ev.events.filter((e) => e.type === 'usage')[0]).toEqual({
      type: 'usage',
      usage: { inputTokens: 1100, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0 },
    });

    // What Codex sent: our prompt first, our history, our tools only (in our namespace), the tool result with its image.
    const first = bodies[0];
    const toolNames = JSON.stringify(first.tools ?? []) + JSON.stringify(first.input.filter((i: any) => i.type === 'additional_tools'));
    expect(toolNames).toContain('"name":"gitedit"');
    expect(toolNames).toContain('"name":"read_page"');
    for (const builtIn of ['shell', 'exec_command', 'apply_patch', 'view_image', 'web_search', 'update_plan', 'request_user_input'])
      expect(toolNames).not.toContain(`"name":"${builtIn}"`);
    const devText = first.input.filter((i: any) => i.type === 'message' && i.role === 'developer').map((i: any) => JSON.stringify(i.content));
    expect(devText[0]).toContain('BASE PROMPT');
    const replay = first.input.filter(
      (i: any) => i.type === 'function_call' || i.type === 'function_call_output' || (i.type === 'message' && i.role !== 'developer'),
    );
    expect(replay.map((i: any) => [i.type, i.role ?? i.name ?? null])).toEqual([
      ['message', 'user'],
      ['function_call', 'read_page'],
      ['function_call_output', null],
      ['message', 'assistant'],
      ['message', 'user'],
    ]);
    expect(replay[1].namespace).toBe('gitedit');
    const second = bodies[1];
    const output = second.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_live');
    expect(JSON.stringify(output.output)).toContain('Hello from a.md');
    expect(JSON.stringify(output.output)).toContain('data:image/png;base64,');
    // The signed-in account's key was used, never the API key of the environment.
    expect(new Set(auths)).toEqual(new Set(['Bearer sk-test']));

    // A usage limit is the plan's notice.
    await session.send({ text: 'limit', images: [] });
    await ev.until('error');
    const limit = (ev.events.find((e) => e.type === 'error') as Extract<RuntimeEvent, { type: 'error' }>).error;
    expect(limit.code).toBe('PERMISSION_DENIED');

    // Stop while the answer streams.
    const before = ev.events.length;
    await session.send({ text: 'slow', images: [] });
    await waitFor(() => ev.events.slice(before).some((e) => e.type === 'text'), 20_000);
    await session.interrupt();
    const stopped = ev.events.length;
    await new Promise((r) => setTimeout(r, 1000));
    expect(ev.events.length).toBe(stopped);
    expect(ev.events.slice(before).some((e) => e.type === 'turn-end' || e.type === 'error')).toBe(false);

    // A code-mode model (its catalog entry routes tools through Codex's JavaScript `exec`) gets our namespace directly.
    const coded = await adapter.createSession({ ...CONFIG, model: 'gpt-6.1-sol', effort: 'low', system: 'BASE PROMPT' }, [], signal());
    const codedEv = collect(coded);
    await coded.send({ text: 'Read a.md', images: [] });
    await codedEv.until('waiting');
    expect(codedEv.events.filter((e) => e.type === 'tool-call')).toEqual([{ type: 'tool-call', id: 'call_live', name: 'read_page', input: { path: 'a.md' } }]);
    const offered = [
      ...(bodies.at(-1).tools ?? []),
      ...bodies
        .at(-1)
        .input.filter((i: any) => i.type === 'additional_tools')
        .flatMap((i: any) => i.tools),
    ];
    expect(offered.find((tool: any) => tool.type === 'namespace' && tool.name === 'gitedit')?.tools.map((x: any) => x.name)).toEqual(['read_page']);
    await coded.dispose();

    await session.dispose();
    // Sign out, which takes the login out of the OS keychain again (on Windows and macOS Codex keeps it there; the temp
    // home goes, the keychain entry would stay).
    expect(await adapter.signOut()).toMatchObject({ status: 'signed-out' });
    await adapter.dispose();
    const server = children.at(-1)!;
    // It ended at the end of its input, not killed.
    expect([server.exitCode, server.signalCode]).toEqual([0, null]);
    // Every setting and feature switch is one this runtime knows (Linux without bubblewrap warns about it; we need no sandbox).
    const warnings = logs.filter((l) => /unknown|unrecognized|invalid|deprecated|ignored/i.test(l));
    expect(warnings).toEqual([]);
  });
});

function dirnameOf(p: string): string {
  return join(p, '..', '..');
}
