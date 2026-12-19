import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prepareSandboxOffline,
  resetSandboxOfflineForTests,
  SANDBOX_OFFLINE_DELAY_MS,
  SANDBOX_OFFLINE_TIMEOUT_MS,
  sandboxOfflineAnswer,
  type SandboxOfflineEnv,
  whenSandboxIdle,
} from '../src/sandbox-offline';

const SANDBOX = 'https://sandbox.example';

/** A page with just what `prepareSandboxOffline` uses: one iframe, message listeners and one timer. */
function fakePage(online = true) {
  const frameWindow = {};
  const frame = { hidden: false, title: '', tabIndex: 0, src: '', attrs: {} as Record<string, string>, removed: false, contentWindow: frameWindow } as {
    hidden: boolean;
    title: string;
    tabIndex: number;
    src: string;
    attrs: Record<string, string>;
    removed: boolean;
    contentWindow: object;
    setAttribute(name: string, value: string): void;
    remove(): void;
  };
  frame.setAttribute = (name, value) => void (frame.attrs[name] = value);
  frame.remove = () => void (frame.removed = true);
  const appended: unknown[] = [];
  const listeners = new Set<(e: MessageEvent) => void>();
  let timer: (() => void) | null = null;
  const dataset: Record<string, string> = {};
  const env = {
    online,
    doc: { createElement: () => frame, body: { append: (el: unknown) => appended.push(el) }, documentElement: { dataset } },
    win: {
      addEventListener: (_type: string, l: (e: MessageEvent) => void) => listeners.add(l),
      removeEventListener: (_type: string, l: (e: MessageEvent) => void) => listeners.delete(l),
      setTimeout: (fn: () => void, ms: number) => {
        expect(ms).toBe(SANDBOX_OFFLINE_TIMEOUT_MS);
        timer = fn;
        return 1;
      },
      clearTimeout: () => void (timer = null),
    },
  } as unknown as SandboxOfflineEnv;
  const post = (origin: string, data: unknown, source: unknown = frameWindow) => {
    for (const l of listeners) l({ origin, data, source } as unknown as MessageEvent);
  };
  return { env, frame, appended, listeners, dataset, post, fireTimer: () => timer?.() };
}

describe('offline support of the sandbox origin (D-60)', () => {
  afterEach(() => resetSandboxOfflineForTests());

  it('frames the offline page, hidden, and removes it once it answers', async () => {
    const page = fakePage();
    const result = prepareSandboxOffline(SANDBOX, page.env);
    expect(page.appended).toEqual([page.frame]);
    expect(page.frame.src).toBe(`${SANDBOX}/offline/index.html`);
    expect(page.frame.hidden).toBe(true);
    expect(page.frame.attrs['aria-hidden']).toBe('true');
    expect(page.frame.tabIndex).toBe(-1);
    expect(page.dataset['sandboxOffline']).toBe('pending');
    page.post(SANDBOX, { type: 'gitedit-sandbox-offline', state: 'ready' });
    expect(await result).toBe('ready');
    expect(page.frame.removed).toBe(true);
    expect(page.listeners.size).toBe(0);
    expect(page.dataset['sandboxOffline']).toBe('ready');
  });

  it('listens only to its own frame on the sandbox origin', async () => {
    const page = fakePage();
    const result = prepareSandboxOffline(SANDBOX, page.env);
    page.post('https://evil.example', { type: 'gitedit-sandbox-offline', state: 'ready' });
    page.post(SANDBOX, { type: 'gitedit-sandbox-offline', state: 'ready' }, {});
    page.post(SANDBOX, { type: 'other', state: 'ready' });
    expect(page.frame.removed).toBe(false);
    page.post(SANDBOX, { type: 'gitedit-sandbox-offline', state: 'unsupported' });
    expect(await result).toBe('unsupported');
  });

  it('gives up after a while', async () => {
    const page = fakePage();
    const result = prepareSandboxOffline(SANDBOX, page.env);
    page.fireTimer();
    expect(await result).toBe('timeout');
    expect(page.frame.removed).toBe(true);
    expect(page.dataset['sandboxOffline']).toBe('timeout');
  });

  it('frames it once per tab, and not without a sandbox origin or offline', async () => {
    const offline = fakePage(false);
    expect(await prepareSandboxOffline(SANDBOX, offline.env)).toBeNull();
    const none = fakePage();
    expect(await prepareSandboxOffline(null, none.env)).toBeNull();
    expect([offline.appended, none.appended]).toEqual([[], []]);
    const first = fakePage();
    void prepareSandboxOffline(SANDBOX, first.env);
    const second = fakePage();
    expect(await prepareSandboxOffline(SANDBOX, second.env)).toBeNull();
    expect(second.appended).toEqual([]);
  });

  it('reads only its own answers', () => {
    expect(sandboxOfflineAnswer({ type: 'gitedit-sandbox-offline', state: 'failed' })).toBe('failed');
    for (const data of [null, 'ready', { type: 'gitedit-sandbox-offline', state: 'done' }, { state: 'ready' }])
      expect({ data, answer: sandboxOfflineAnswer(data) }).toEqual({ data, answer: null });
  });

  it('frames the page only once the tab is idle, a few seconds after a repository opens (Firefox, beta checks)', () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const idle: (() => void)[] = [];
      whenSandboxIdle(() => started.push('idle'), { setTimeout: globalThis.setTimeout.bind(globalThis), requestIdleCallback: (cb) => idle.push(cb) });
      whenSandboxIdle(() => started.push('no idle callback'), { setTimeout: globalThis.setTimeout.bind(globalThis) });
      vi.advanceTimersByTime(SANDBOX_OFFLINE_DELAY_MS - 1);
      expect(started).toEqual([]);
      expect(idle).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(started).toEqual(['no idle callback']);
      idle[0]!();
      expect(started).toEqual(['no idle callback', 'idle']);
    } finally {
      vi.useRealTimers();
    }
  });
});
