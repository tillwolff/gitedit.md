import { describe, expect, it } from 'vitest';
import { memoryLocks } from '@gitedit/platform-web/testing';
import { BROWSER_SESSION_COOKIE, BROWSER_SESSION_KEY, continuesBrowserSession, firstTabOfBrowserSession } from '../src/browser-session';

/** Whether a tab starts a new browser session (F58 security review, T1: "Stay signed in" off ends with the browser). */
describe('browser session', () => {
  const tabStorage = () => {
    const map = new Map<string, string>();
    return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  };
  /** A document whose cookie jar keeps what is set, as a browser session does. */
  const jar = () => {
    const cookies = new Map<string, string>();
    const writes: string[] = [];
    return {
      writes,
      get cookie() {
        return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      },
      set cookie(v: string) {
        writes.push(v);
        const [pair = ''] = v.split(';');
        const [k = '', val = ''] = pair.split('=');
        cookies.set(k.trim(), val.trim());
      },
    };
  };

  it('the first page of a session starts it; a reload, a new tab or a bookmark later continue it', () => {
    const doc = jar();
    const first = tabStorage();
    expect(continuesBrowserSession({ storage: first, doc, secure: true })).toBe(false);
    expect(first.map.get(BROWSER_SESSION_KEY)).toBe('1');
    expect(doc.writes[0]).toBe(`${BROWSER_SESSION_COOKIE}=1; Path=/; SameSite=Strict; Secure`);
    // A reload of that tab.
    expect(continuesBrowserSession({ storage: first, doc, secure: true })).toBe(true);
    // A new tab (all of the app's tabs may have been closed meanwhile): the cookie lives as long as the browser.
    expect(continuesBrowserSession({ storage: tabStorage(), doc, secure: true })).toBe(true);
    // The browser restarted: no cookie, a new tab.
    expect(continuesBrowserSession({ storage: tabStorage(), doc: jar(), secure: true })).toBe(false);
  });

  it('cookies blocked in the settings (read as none, writes dropped) tell nothing, as a throwing jar does', () => {
    const dropping = {
      get cookie() {
        return '';
      },
      set cookie(_v: string) {},
    };
    expect(continuesBrowserSession({ storage: null, doc: dropping, secure: true })).toBe(true);
    const storage = tabStorage();
    expect(continuesBrowserSession({ storage, doc: dropping, secure: true })).toBe(false);
    expect(continuesBrowserSession({ storage, doc: dropping, secure: true })).toBe(true);
  });

  it('a tab mark is enough where cookies are blocked; with neither readable, it counts as continuing', () => {
    const blockedDoc = {
      get cookie(): string {
        throw new DOMException('blocked', 'SecurityError');
      },
      set cookie(_v: string) {},
    };
    const storage = tabStorage();
    expect(continuesBrowserSession({ storage, doc: blockedDoc, secure: true })).toBe(false);
    expect(continuesBrowserSession({ storage, doc: blockedDoc, secure: true })).toBe(true);
    const blockedStorage = {
      getItem: (): string | null => {
        throw new DOMException('blocked', 'SecurityError');
      },
      setItem: () => undefined,
    };
    expect(continuesBrowserSession({ storage: blockedStorage, doc: blockedDoc, secure: true })).toBe(true);
    expect(continuesBrowserSession({ storage: null, doc: null, secure: false })).toBe(true);
  });

  it('the first worker finds no other tab; the ones after it do, while it runs, also when they start together', async () => {
    const locks = memoryLocks();
    expect(await firstTabOfBrowserSession(locks)).toBe(true);
    expect(await firstTabOfBrowserSession(locks)).toBe(false);
    expect(await firstTabOfBrowserSession(null)).toBe(false);
    const together = memoryLocks();
    expect((await Promise.all([firstTabOfBrowserSession(together), firstTabOfBrowserSession(together)])).filter(Boolean)).toHaveLength(1);
    // The second probe right after the first one lets go (one tick later): the first one's hold is queued by then.
    for (const ticks of [0, 1, 2, 3]) {
      const l = memoryLocks();
      const first = firstTabOfBrowserSession(l);
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      expect((await Promise.all([first, firstTabOfBrowserSession(l)])).filter(Boolean), `${ticks} ticks`).toHaveLength(1);
    }
  });
});
