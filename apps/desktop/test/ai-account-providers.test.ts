import { join, win32 } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelRequest } from '@gitedit/ai';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { aiRuntimesDir, createAccountProviders, runtimeCacheDir, runtimeKind } from '../src/host/ai-account-providers';
import { SIGNED_OUT, type RuntimeAdapter, type RuntimeEvent, type RuntimeKind, type RuntimeSession } from '../src/host/ai-runtime-types';

/** The host's account providers (D-42): where the runtimes go, and how the adapters and their bridges are put together. */
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('aiRuntimesDir', () => {
  const env = { APPDATA: 'C:\\Users\\ada\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' };

  it('keeps the runtimes out of the roaming profile on Windows', () => {
    expect(aiRuntimesDir({ platform: 'win32', env, userDataDir: 'C:\\Users\\ada\\AppData\\Roaming\\GitEdit.md' })).toBe(
      win32.join('C:\\Users\\ada\\AppData\\Local', 'GitEdit.md', 'ai', 'runtimes'),
    );
    // Windows paths compare without case.
    expect(aiRuntimesDir({ platform: 'win32', env, userDataDir: 'c:\\users\\ada\\appdata\\roaming\\GitEdit.md Beta' })).toBe(
      win32.join('C:\\Users\\ada\\AppData\\Local', 'GitEdit.md Beta', 'ai', 'runtimes'),
    );
  });

  it('keeps them next to a userData folder elsewhere, and on other systems', () => {
    expect(aiRuntimesDir({ platform: 'win32', env, userDataDir: 'D:\\portable\\data' })).toBe(join('D:\\portable\\data', 'ai', 'runtimes'));
    expect(aiRuntimesDir({ platform: 'win32', env: { APPDATA: env.APPDATA }, userDataDir: `${env.APPDATA}\\GitEdit.md` })).toBe(
      join(`${env.APPDATA}\\GitEdit.md`, 'ai', 'runtimes'),
    );
    expect(aiRuntimesDir({ platform: 'win32', env, userDataDir: env.APPDATA })).toBe(join(env.APPDATA, 'ai', 'runtimes'));
    expect(aiRuntimesDir({ platform: 'darwin', env, userDataDir: '/Users/ada/Library/Application Support/GitEdit.md' })).toBe(
      join('/Users/ada/Library/Application Support/GitEdit.md', 'ai', 'runtimes'),
    );
  });
});

describe('runtimeCacheDir', () => {
  it('puts the caches next to the downloads (ai/cache beside ai/runtimes), so out of the roaming profile with them on Windows', () => {
    expect(runtimeCacheDir(join('/home/ada/.config/GitEdit', 'ai', 'runtimes'))).toBe(join('/home/ada/.config/GitEdit', 'ai', 'cache'));
    expect(runtimeCacheDir(join('/data', 'ai', 'runtimes'))).toBe(join('/data', 'ai', 'cache'));
  });

  it.runIf(process.platform === 'win32')('puts the cache next to the folder aiRuntimesDir picks on Windows', () => {
    expect(runtimeCacheDir('C:\\Users\\ada\\AppData\\Local\\GitEdit.md\\ai\\runtimes')).toBe('C:\\Users\\ada\\AppData\\Local\\GitEdit.md\\ai\\cache');
  });
});

describe('createAccountProviders', () => {
  /** A runtime that answers every message with "ok" and records what happens to its sessions. */
  function fakeAdapter(kind: RuntimeKind, log: string[]): RuntimeAdapter {
    return {
      kind,
      account: async () => ({ ...SIGNED_OUT, status: 'signed-in', name: `${kind}-user` }),
      signIn: async () => ({ ...SIGNED_OUT, status: 'signed-in', name: `${kind}-user` }),
      async signOut() {
        log.push(`${kind}:sign-out`);
        return SIGNED_OUT;
      },
      models: async () => [{ id: `${kind}-model`, name: `${kind} model`, efforts: [], images: kind === 'copilot', contextWindow: 100_000, maxOutput: null }],
      async createSession(): Promise<RuntimeSession> {
        let listener: ((event: RuntimeEvent) => void) | null = null;
        log.push(`${kind}:session`);
        return {
          async send() {
            queueMicrotask(() => {
              listener?.({ type: 'text', text: 'ok' });
              listener?.({ type: 'turn-end', stop: 'end' });
            });
          },
          async answer() {},
          onEvent(l) {
            listener = l;
            return () => (listener = null);
          },
          async interrupt() {},
          async dispose() {
            log.push(`${kind}:dispose`);
          },
        };
      },
      async dispose() {
        log.push(`${kind}:stop`);
      },
    };
  }

  async function providers() {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: fakeAdapter('copilot', log), codex: fakeAdapter('codex', log) },
    });
    return { accounts, log };
  }

  const ask = (session: string): ModelRequest => ({
    model: 'copilot-model',
    system: 'You help.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    tools: [],
    effort: null,
    maxTokens: 1000,
    cache: false,
    session,
  });

  it('keeps a session per chat, ends it when the chat is forgotten, and ends every session on sign-out', async () => {
    const { accounts, log } = await providers();
    const events: string[] = [];
    await accounts.stream('copilot', ask('chat-1'), new AbortController().signal, (e) => events.push(e.type));
    expect(events).toContain('done');
    await accounts.forget('chat-1');
    expect(log).toEqual(['copilot:session', 'copilot:dispose']);
    await accounts.stream('copilot', ask('chat-2'), new AbortController().signal, () => {});
    await accounts.signOut('copilot');
    expect(log.slice(2)).toEqual(['copilot:session', 'copilot:dispose', 'copilot:sign-out']);
    await accounts.dispose();
    expect(log).toContain('codex:stop');
  });

  it("hands GitHub Copilot the user's token after ending the sessions of the old identity; Codex takes none (D-42)", async () => {
    const { accounts, log } = await providers();
    const tokens: (string | null)[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const adapter: RuntimeAdapter = {
      ...fakeAdapter('copilot', log),
      async useToken(token) {
        log.push('copilot:use-token');
        tokens.push(token);
      },
    };
    const withToken = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
    });
    await withToken.stream('copilot', ask('chat-1'), new AbortController().signal, () => {});
    log.length = 0;
    await withToken.useToken('copilot', 'github_pat_x');
    expect(log).toEqual(['copilot:dispose', 'copilot:use-token']);
    await withToken.useToken('copilot', null);
    expect(tokens).toEqual(['github_pat_x', null]);
    await expect(withToken.useToken('codex', 'k')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    // An adapter that takes no token refuses one, whatever the kind.
    await expect(accounts.useToken('copilot', 'k')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await withToken.dispose();
  });

  it('starts no session while GitHub Copilot switches to the token: requests wait for the new sign-in (D-42)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    let release = () => {};
    const adapter: RuntimeAdapter = {
      ...fakeAdapter('copilot', log),
      async useToken() {
        log.push('copilot:use-token-begins');
        // The runtime of the old sign-in stops, and one with the token starts.
        await new Promise<void>((r) => (release = r));
        log.push('copilot:use-token');
      },
    };
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
    });
    const swap = accounts.useToken('copilot', 'github_pat_x');
    await vi.waitFor(() => expect(log).toContain('copilot:use-token-begins'));
    // Regression: a request that came now got a session of the old sign-in, billed to it until the runtime was replaced.
    const request = accounts.stream('copilot', ask('chat-1'), new AbortController().signal, () => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(['copilot:use-token-begins']);
    release();
    await swap;
    await request;
    expect(log).toEqual(['copilot:use-token-begins', 'copilot:use-token', 'copilot:session']);
    await accounts.dispose();
  });

  it('shuts down even when a runtime stopped answering: the adapter ends what still waits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    const stuck = fakeAdapter('copilot', log);
    // A runtime that never answers an interrupt until its adapter ends it.
    let endRuntime!: (err: Error) => void;
    const ended = new Promise<never>((_, reject) => (endRuntime = reject));
    ended.catch(() => {});
    const adapter: typeof stuck = {
      ...stuck,
      async createSession(config, history, signal) {
        const s = await stuck.createSession(config, history, signal);
        return { ...s, send: async () => {}, interrupt: () => ended };
      },
      async dispose() {
        endRuntime(new Error('the runtime was ended'));
        log.push('copilot:stop');
      },
    };
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
    });
    const running = accounts.stream('copilot', ask('chat-1'), new AbortController().signal, () => {});
    running.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    await accounts.dispose();
    expect(log).toEqual(expect.arrayContaining(['copilot:session', 'copilot:stop', 'copilot:dispose', 'codex:stop']));
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('starts no session of the account that signs out: requests wait for the sign-out, which ends the sessions again after the logout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    const base = fakeAdapter('copilot', log);
    let signedIn = true;
    let logout = () => {};
    const adapter: RuntimeAdapter = {
      ...base,
      // As the real adapters: a session needs a signed-in runtime, which the logout ends.
      async createSession(config, history, signal) {
        if (!signedIn) throw new GitEditError('AUTH_REQUIRED', 'Sign in to GitHub Copilot in Settings › AI.');
        return base.createSession(config, history, signal);
      },
      async models() {
        if (!signedIn) throw new GitEditError('AUTH_REQUIRED', 'Sign in to GitHub Copilot in Settings › AI.');
        return [];
      },
      async signOut() {
        log.push('copilot:logout-begins');
        await new Promise<void>((r) => (logout = r));
        signedIn = false;
        log.push('copilot:sign-out');
        return SIGNED_OUT;
      },
    };
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
    });
    const out = accounts.signOut('copilot');
    await vi.waitFor(() => expect(log).toContain('copilot:logout-begins'));
    // A chat whose tools were running sends its next request, and Settings lists the models, while the logout runs.
    const request = accounts.stream('copilot', ask('chat-1'), new AbortController().signal, () => {});
    const models = accounts.models('copilot');
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(['copilot:logout-begins']);
    logout();
    expect(await out).toEqual(SIGNED_OUT);
    await expect(request).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(models).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(log).toEqual(['copilot:logout-begins', 'copilot:sign-out']);
    await accounts.dispose();
  });

  it('ends, once the logout is over, the session of a request that came just before the sign-out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    const base = fakeAdapter('copilot', log);
    let logout = () => {};
    const adapter: RuntimeAdapter = {
      ...base,
      async signOut() {
        await new Promise<void>((r) => (logout = r));
        log.push('copilot:sign-out');
        return SIGNED_OUT;
      },
    };
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
    });
    await accounts.models('copilot');
    // In one go: whether the request reaches the bridge before the sign-out ends the sessions or after, its session
    // (made while the old login still works) must not outlive the logout.
    const request = accounts.stream('copilot', ask('chat-1'), new AbortController().signal, () => {});
    request.catch(() => {});
    const out = accounts.signOut('copilot');
    await new Promise((r) => setTimeout(r, 20));
    logout();
    await out;
    const count = (what: string) => log.filter((l) => l === what).length;
    await vi.waitFor(() => expect(count('copilot:dispose')).toBe(count('copilot:session')));
    expect(count('copilot:session')).toBe(1);
    await accounts.dispose();
  });

  it('ends a session the runtime was still creating when the sign-out began', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    const base = fakeAdapter('copilot', log);
    let logout = () => {};
    let creating = () => {};
    const adapter: RuntimeAdapter = {
      ...base,
      // The runtime is still creating the session when the sign-out starts, and answers after the first teardown.
      async createSession(config, history, signal) {
        await new Promise<void>((r) => (creating = r));
        return base.createSession(config, history, signal);
      },
      async signOut() {
        await new Promise<void>((r) => (logout = r));
        log.push('copilot:sign-out');
        return SIGNED_OUT;
      },
    };
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
    });
    const request = accounts.stream('copilot', ask('chat-1'), new AbortController().signal, () => {});
    request.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    const out = accounts.signOut('copilot');
    await expect(request).rejects.toMatchObject({ code: 'CANCELLED' });
    creating();
    // The session the runtime made for the stopped request is ended as soon as it arrives.
    await vi.waitFor(() => expect(log).toEqual(['copilot:session', 'copilot:dispose']));
    logout();
    await out;
    expect(log).toEqual(['copilot:session', 'copilot:dispose', 'copilot:sign-out']);
    await accounts.dispose();
  });

  it('signs out within its time limit when a runtime stopped answering, and fails what waits for a sign-out that hangs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    const base = fakeAdapter('copilot', log);
    let hangLogout = false;
    const adapter: RuntimeAdapter = {
      ...base,
      // A session whose runtime never answers its interrupt.
      async createSession(config, history, signal) {
        const s = await base.createSession(config, history, signal);
        return { ...s, send: async () => {}, interrupt: () => new Promise<never>(() => {}) };
      },
      async signOut() {
        if (hangLogout) return new Promise<never>(() => {});
        log.push('copilot:sign-out');
        return SIGNED_OUT;
      },
    };
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
      endSessionsMs: 20,
      signOutMs: 100,
    });
    const running = accounts.stream('copilot', ask('chat-1'), new AbortController().signal, () => {});
    running.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    // The interrupt that never ends does not hold the logout.
    expect(await accounts.signOut('copilot')).toEqual(SIGNED_OUT);
    expect(log).toContain('copilot:sign-out');
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });

    // A logout that never answers: the sign-out fails with TIMEOUT, and so does a request that waited for it.
    hangLogout = true;
    const out = accounts.signOut('copilot');
    const request = accounts.stream('copilot', ask('chat-2'), new AbortController().signal, () => {});
    // It fails at the same deadline as the sign-out, maybe first: handled now, checked below.
    request.catch(() => {});
    await expect(out).rejects.toMatchObject({
      code: 'TIMEOUT',
      message: 'GitHub Copilot did not finish signing out. Try again, or restart GitEdit.md if it keeps happening.',
    });
    await expect(request).rejects.toMatchObject({ code: 'TIMEOUT' });
    // Past its time the provider stays closed (the logout may still land), and says why.
    await expect(accounts.stream('copilot', ask('chat-4'), new AbortController().signal, () => {})).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(await accounts.test('copilot', 'copilot-model')).toMatchObject({ ok: false, message: expect.stringMatching(/did not finish signing out/) });
    expect(log.filter((l) => l === 'copilot:session')).toHaveLength(1);
    // The other provider is not held up.
    const events: string[] = [];
    await accounts.stream('codex', ask('chat-3'), new AbortController().signal, (e) => events.push(e.type));
    expect(events).toContain('done');
  });

  it('stops waiting for a sign-out as soon as the request or sign-in is cancelled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-accounts-'));
    dirs.push(dir);
    const log: string[] = [];
    const base = fakeAdapter('copilot', log);
    let finishLogout!: () => void;
    const adapter: RuntimeAdapter = {
      ...base,
      // A logout that takes long (a runtime that must start first, or one that stopped answering).
      async signOut() {
        await new Promise<void>((r) => (finishLogout = r));
        log.push('copilot:sign-out');
        return SIGNED_OUT;
      },
      async signIn() {
        log.push('copilot:sign-in');
        return { ...SIGNED_OUT, status: 'signed-in', name: 'copilot-user' };
      },
    };
    const accounts = createAccountProviders({
      dir,
      fetch: () => Promise.reject(new Error('no network in tests')),
      clientVersion: '0.0.0-test',
      adapters: { copilot: adapter, codex: fakeAdapter('codex', log) },
      endSessionsMs: 20,
      signOutMs: 10_000,
    });
    const out = accounts.signOut('copilot');
    await vi.waitFor(() => expect(finishLogout).toBeTypeOf('function'));
    const started = Date.now();
    // Stop in the chat while the request waits for the sign-out: it ends now, not when the sign-out does.
    const stop = new AbortController();
    const request = accounts.stream('copilot', ask('chat-1'), stop.signal, () => {});
    const models = new AbortController();
    const listing = accounts.models('copilot', models.signal);
    const cancel = new AbortController();
    const signIn = accounts.signIn('copilot', { signal: cancel.signal, onProgress: () => {} });
    await new Promise((r) => setTimeout(r, 10));
    stop.abort();
    models.abort();
    cancel.abort();
    await expect(request).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(listing).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(signIn).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(Date.now() - started).toBeLessThan(2000);
    // An already aborted signal does not wait either.
    await expect(accounts.stream('copilot', ask('chat-2'), AbortSignal.abort(), () => {})).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(log).toEqual([]);
    finishLogout();
    expect(await out).toEqual(SIGNED_OUT);
    // Nothing that was cancelled went on after the sign-out.
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(['copilot:sign-out']);
    // A request without a sign-out is not affected.
    const events: string[] = [];
    await accounts.stream('copilot', ask('chat-3'), new AbortController().signal, (e) => events.push(e.type));
    expect(events).toContain('done');
    await accounts.dispose();
  });

  it('takes "reads images" from the model list in the connection test', async () => {
    const { accounts } = await providers();
    expect(await accounts.test('copilot', '')).toMatchObject({ ok: false, message: 'Choose a model first.' });
    await accounts.models('copilot');
    expect(await accounts.test('copilot', 'copilot-model')).toMatchObject({ ok: true, images: true });
    await accounts.dispose();
  });

  it('accepts only the account providers', () => {
    expect(runtimeKind('codex')).toBe('codex');
    let err: unknown = null;
    try {
      runtimeKind('anthropic');
    } catch (e) {
      err = e;
    }
    expect(isGitEditError(err) && err.code).toBe('INVALID_ARGUMENT');
  });
});
