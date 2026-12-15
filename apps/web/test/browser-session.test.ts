import { describe, expect, it } from 'vitest';
import { memoryLocks } from '@gitedit/platform-web/testing';
import { BROWSER_SESSION_KEY, continuesBrowserSession, firstTabOfBrowserSession } from '../src/browser-session';

/** Whether a tab starts a new browser session (F58 security review, T1: "Stay signed in" off ends with the browser). */
describe('browser session', () => {
  it('a tab continues the session from its second load on (a reload), and marks the first', () => {
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    expect(continuesBrowserSession(storage)).toBe(false);
    expect(map.get(BROWSER_SESSION_KEY)).toBe('1');
    expect(continuesBrowserSession(storage)).toBe(true);
  });

  it('counts as continuing where the storage is blocked or missing, so a sign-in is never lost on every reload', () => {
    const blocked = {
      getItem: (): string | null => {
        throw new DOMException('blocked', 'SecurityError');
      },
      setItem: () => undefined,
    };
    expect(continuesBrowserSession(blocked)).toBe(true);
    expect(continuesBrowserSession(null)).toBe(true);
  });

  it('the first worker finds no other tab; the ones after it do, while it runs', async () => {
    const locks = memoryLocks();
    expect(await firstTabOfBrowserSession(locks)).toBe(true);
    expect(await firstTabOfBrowserSession(locks)).toBe(false);
    expect(await firstTabOfBrowserSession(null)).toBe(false);
  });
});
