import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { MAIN_ONLY_METHODS, validateHostCall } from '../src/host/validate';
import { createMainApi, type MainApiDeps } from '../src/main/main-api';
import type { AiKeyStore } from '../src/main/ai-key';

// `main-api.ts` runs in Electron's main process; the AI key calls tested here touch none of these.
vi.mock('electron', () => ({ app: {}, dialog: {}, nativeTheme: {}, shell: {}, protocol: {}, Menu: {} }));

/**
 * The AI calls across processes (FR-AI-29, NFR-07, D-42): the host's schemas of HostApi v6 (key providers, account
 * providers, the provider kinds of a request) and main's MainApi v8 key methods. A renderer names a provider; anything
 * outside the list is refused before it reaches a store or an adapter, and only main hands keys to the host.
 */
const invalid = expect.objectContaining({ code: 'INVALID_ARGUMENT' });
const denied = expect.objectContaining({ code: 'PERMISSION_DENIED' });

describe('host call validation of the AI calls (HostApi v6, D-42)', () => {
  it('takes the account providers (GitHub Copilot, Codex) for the account calls, and nothing else', () => {
    const signal = new AbortController().signal;
    expect(() => validateHostCall('aiAccount', ['copilot'])).not.toThrow();
    expect(() => validateHostCall('aiAccount', ['codex'])).not.toThrow();
    expect(() => validateHostCall('aiSignIn', ['s1', 'copilot'])).not.toThrow();
    expect(() => validateHostCall('aiSignIn', ['s1', 'codex', signal])).not.toThrow();
    expect(() => validateHostCall('aiSignOut', ['codex'])).not.toThrow();
    // Key providers have no account; a name the adapters do not know would otherwise reach `adapters[kind]`.
    for (const bad of ['anthropic', 'openai', 'COPILOT', 'constructor', '__proto__', '', null, 42, undefined]) {
      expect(() => validateHostCall('aiAccount', [bad])).toThrowError(invalid);
      expect(() => validateHostCall('aiSignIn', ['s1', bad])).toThrowError(invalid);
      expect(() => validateHostCall('aiSignOut', [bad])).toThrowError(invalid);
    }
    expect(() => validateHostCall('aiSignIn', ['', 'copilot'])).toThrowError(invalid);
    expect(() => validateHostCall('aiSignIn', ['x'.repeat(257), 'copilot'])).toThrowError(invalid);
    expect(() => validateHostCall('aiSignIn', ['s1', 'copilot', 'not a signal'])).toThrowError(invalid);
    expect(() => validateHostCall('aiAccount', ['copilot', 'extra'])).toThrowError(invalid);
    expect(() => validateHostCall('aiSignOut', [])).toThrowError(invalid);
  });

  it('forgets the runtime sessions of a chat named by a non-empty string', () => {
    expect(() => validateHostCall('aiForgetSession', ['chat-1'])).not.toThrow();
    for (const bad of [[''], [42], [null], [], ['a\0b'], ['chat-1', 'extra']]) expect(() => validateHostCall('aiForgetSession', bad)).toThrowError(invalid);
  });

  it("asks for the key state per key provider (Anthropic, OpenAI-compatible, GitHub Copilot's token), never without one", () => {
    expect(() => validateHostCall('aiKeyState', ['anthropic'])).not.toThrow();
    expect(() => validateHostCall('aiKeyState', ['openai'])).not.toThrow();
    expect(() => validateHostCall('aiKeyState', ['copilot'])).not.toThrow();
    // `aiKeyState()` of HostApi v5 is refused: the provider comes first now.
    for (const bad of [[], ['codex'], ['Anthropic'], [null], ['anthropic', 'extra']]) {
      expect(() => validateHostCall('aiKeyState', bad)).toThrowError(invalid);
    }
  });

  it('lets only main hand a key to the host, for a key provider', () => {
    expect(MAIN_ONLY_METHODS.has('aiUseKey')).toBe(true);
    // A renderer or worker could otherwise replace the key the host sends requests with.
    expect(() => validateHostCall('aiUseKey', ['anthropic', 'sk-ant-k', 'stored'])).toThrowError(denied);
    expect(() => validateHostCall('aiUseKey', ['openai', null, 'session'])).toThrowError(denied);
    const fromMain = { fromMain: true };
    expect(() => validateHostCall('aiUseKey', ['anthropic', 'sk-ant-k', 'stored'], fromMain)).not.toThrow();
    expect(() => validateHostCall('aiUseKey', ['openai', 'sk-proj-k', 'session'], fromMain)).not.toThrow();
    expect(() => validateHostCall('aiUseKey', ['openai', null, 'stored'], fromMain)).not.toThrow();
    // GitHub Copilot's token, which the user can enter instead of signing in (D-42).
    expect(() => validateHostCall('aiUseKey', ['copilot', 'github_pat_k', 'stored'], fromMain)).not.toThrow();
    expect(() => validateHostCall('aiUseKey', ['copilot', null, 'stored'], fromMain)).not.toThrow();
    expect(() => validateHostCall('aiUseKey', ['copilot', 'github_pat_k', 'stored'])).toThrowError(denied);
    for (const bad of [
      ['codex', 'k', 'stored'],
      ['codex', null, 'stored'],
      // The form of HostApi v5, `aiUseKey(key, status)`.
      ['sk-ant-k', 'stored'],
      ['anthropic', '', 'stored'],
      ['anthropic', 'x'.repeat(513), 'stored'],
      ['anthropic', 'k', 'forever'],
      ['anthropic', 'k'],
    ]) {
      expect(() => validateHostCall('aiUseKey', bad, fromMain)).toThrowError(invalid);
    }
  });

  it('takes every provider kind in a request configuration, and only those', () => {
    for (const kind of ['anthropic', 'openai', 'copilot', 'codex']) {
      const config = { kind, endpoint: kind === 'openai' ? 'http://localhost:11434/v1/' : null, model: 'm' };
      expect(() => validateHostCall('aiModels', [config])).not.toThrow();
      expect(() => validateHostCall('aiTest', [config])).not.toThrow();
      expect(() => validateHostCall('aiStream', ['t1', config, { messages: [] }])).not.toThrow();
    }
    for (const config of [
      { kind: 'gemini', endpoint: null, model: 'm' },
      { kind: 'copilot', model: 'm' },
      { kind: 'codex', endpoint: null },
      { kind: 'codex', endpoint: 42, model: 'm' },
      { kind: 'copilot', endpoint: null, model: 'm', key: 'k' },
      'copilot',
    ]) {
      expect(() => validateHostCall('aiModels', [config])).toThrowError(invalid);
      expect(() => validateHostCall('aiStream', ['t1', config, {}])).toThrowError(invalid);
    }
  });
});

describe('MainApi AI key methods (MainApi v8, D-42)', () => {
  function setup() {
    const calls: string[] = [];
    const state = { status: 'none', hint: null } as const;
    const aiKey: AiKeyStore = {
      load: async () => {},
      state: async (p) => (calls.push(`state ${p}`), state),
      set: async (p, k, origin) => (calls.push(origin === undefined ? `set ${p} ${k}` : `set ${p} ${k} ${origin}`), state),
      remove: async (p) => (calls.push(`remove ${p}`), state),
    };
    const api = createMainApi({} as BrowserWindow, { aiKey } as unknown as MainApiDeps);
    return { api, calls };
  }

  it("keeps keys for the key providers and GitHub Copilot's token, and refuses one for Codex", async () => {
    const { api, calls } = setup();
    await api.setAiKey('openai', 'sk-proj-k');
    await api.aiKey('anthropic');
    await api.removeAiKey('anthropic');
    // GitHub Copilot's key is the fine-grained token a user can enter instead of signing in (D-42).
    await api.setAiKey('copilot', 'github_pat_k');
    await api.removeAiKey('copilot');
    expect(calls).toEqual(['set openai sk-proj-k null', 'state anthropic', 'remove anthropic', 'set copilot github_pat_k', 'remove copilot']);
    // The OpenAI-compatible key goes to the host with the origin of its endpoint (MainApi v10); other keys without one.
    await api.setAiKey('openai', 'sk-proj-k', { endpoint: 'https://api.openai.com/v1' });
    await api.setAiKey('openai', 'sk-proj-k', { endpoint: 'not a url' });
    await api.setAiKey('anthropic', 'sk-ant-k', { endpoint: 'https://api.openai.com/v1' });
    expect(calls.slice(5)).toEqual(['set openai sk-proj-k https://api.openai.com', 'set openai sk-proj-k null', 'set anthropic sk-ant-k']);
    // Codex signs in with the user's account: no key is stored for it.
    const loose = api as unknown as Record<'setAiKey' | 'aiKey' | 'removeAiKey', (...a: unknown[]) => Promise<unknown>>;
    for (const provider of ['codex', 'Anthropic', '', undefined, null]) {
      await expect(loose.setAiKey(provider, 'k')).rejects.toEqual(invalid);
      await expect(loose.aiKey(provider)).rejects.toEqual(invalid);
      await expect(loose.removeAiKey(provider)).rejects.toEqual(invalid);
    }
    // The forms of MainApi v6 (`setAiKey(key)`, `aiKey()`, `removeAiKey()`) are refused too.
    await expect(loose.setAiKey('sk-ant-old')).rejects.toEqual(invalid);
    await expect(loose.aiKey()).rejects.toEqual(invalid);
    await expect(loose.removeAiKey()).rejects.toEqual(invalid);
    await expect(loose.setAiKey('anthropic', 42)).rejects.toEqual(invalid);
    for (const o of [42, null, 'https://api.openai.com/v1', { endpoint: 42 }])
      await expect(loose.setAiKey('openai', 'sk-proj-k', o)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toHaveLength(8);
  });
});
