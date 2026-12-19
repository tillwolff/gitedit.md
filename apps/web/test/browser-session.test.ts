import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { gitHubAppConfig, type GitHubFetch } from '@gitedit/git/hosts';
import { GitEditError } from '@gitedit/platform';
import { openSecretStore, openTabChannel, type SecretStore } from '@gitedit/platform-web';
import { memoryBroadcast, memoryLocks } from '@gitedit/platform-web/testing';
import {
  BROWSER_SESSION_COOKIE,
  BROWSER_SESSION_KEY,
  continuesBrowserSession,
  endsSessionSignIns,
  firstTabOfBrowserSession,
  readBrowserSession,
  type BrowserSession,
} from '../src/browser-session';
import { createWebAccounts, type WebAccounts } from '../src/repo/accounts';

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

  it('says when a page found the session new by its cookie, and which sign-ins that ends (round 3 review, R3-5)', () => {
    const doc = jar();
    // The first page of the session: the cookie works and was not there.
    expect(readBrowserSession({ storage: tabStorage(), doc, secure: true }, () => 5_000)).toEqual({ continuing: false, startedAt: 5_000 });
    expect(readBrowserSession({ storage: tabStorage(), doc, secure: true }, () => 6_000)).toEqual({ continuing: true, startedAt: null });
    // Cookies blocked: a new tab looks new, but only the tabs can tell whether the browser was closed.
    const dropping = {
      get cookie() {
        return '';
      },
      set cookie(_v: string) {},
    };
    expect(readBrowserSession({ storage: tabStorage(), doc: dropping, secure: true }, () => 7_000)).toEqual({ continuing: false, startedAt: null });

    // The page that found the session new ends what was saved before, also when its worker is not the first. As the
    // first tab it ends everything, without comparing times.
    expect(endsSessionSignIns({ continuing: false, startedAt: 5_000 }, false)).toEqual({ before: 5_000 });
    expect(endsSessionSignIns({ continuing: false, startedAt: 5_000 }, true)).toEqual({ before: Number.POSITIVE_INFINITY });
    // Where the cookie cannot tell: everything, but only when no other tab is open.
    expect(endsSessionSignIns({ continuing: false, startedAt: null }, true)).toEqual({ before: Number.POSITIVE_INFINITY });
    expect(endsSessionSignIns({ continuing: false, startedAt: null }, false)).toBe(false);
    expect(endsSessionSignIns({ continuing: true, startedAt: null }, true)).toBe(false);
    // A read tried again after one that failed (begun at 6000) is no longer the tab's start: "everything" becomes what
    // was saved before the session began, or before the first try where the cookie cannot tell (P8).
    expect(endsSessionSignIns({ continuing: false, startedAt: 5_000 }, true, 6_000)).toEqual({ before: 5_000 });
    expect(endsSessionSignIns({ continuing: false, startedAt: null }, true, 6_000)).toEqual({ before: 6_000 });
    expect(endsSessionSignIns({ continuing: false, startedAt: 5_000 }, false, 6_000)).toEqual({ before: 5_000 });
    expect(endsSessionSignIns({ continuing: false, startedAt: null }, false, 6_000)).toBe(false);
    expect(endsSessionSignIns({ continuing: true, startedAt: null }, true, 6_000)).toBe(false);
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

/**
 * The page's part (`readBrowserSession`) and the worker's (`firstTabOfBrowserSession`, `endsSessionSignIns`, the
 * sign-ins of `accounts.ts`) together, as `main.tsx` and `repo.worker.ts` put them: "Stay signed in" off ends the
 * GitHub sign-in when the browser closes (F58 review, T1).
 */
describe('a sign-in without "Stay signed in" and the browser session', () => {
  const APP = gitHubAppConfig('Iv23liTEST', 'gitedit-md');
  const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  /** github.com (the device flow; the code is entered at once) and api.github.com. */
  const fetch: GitHubFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/login/device/code')
      return json(200, { device_code: 'dev', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900 });
    if (u.pathname === '/login/oauth/access_token') return json(200, { access_token: 'ghu_access1', expires_in: 28_800 });
    if (u.pathname === '/user') return json(200, { login: 'maria-keller', id: 4242 });
    return json(404, {});
  };
  const tabStorage = () => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  };
  /** The browser's cookies for the app: session cookies, gone when the browser closes. */
  const cookieJar = () => {
    const cookies = new Map<string, string>();
    return {
      get cookie() {
        return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      },
      set cookie(v: string) {
        const [pair = ''] = v.split(';');
        const [k = '', val = ''] = pair.split('=');
        cookies.set(k.trim(), val.trim());
      },
    };
  };

  const opened: WebAccounts[] = [];
  afterEach(() => {
    for (const a of opened.splice(0)) a.dispose();
  });

  /** Cookies blocked in the browser's settings: read as none, writes dropped. */
  const noCookies = () => ({
    get cookie() {
      return '';
    },
    set cookie(_v: string) {},
  });

  /** One browser profile: its IndexedDB survives a restart; cookies, locks and tabs do not. */
  function browser(kind: { readonly cookiesBlocked?: boolean } = {}) {
    const idb = new IDBFactory();
    const clock = { t: Date.UTC(2026, 11, 17, 9, 0) };
    const jar = kind.cookiesBlocked ? noCookies : cookieJar;
    let doc = jar();
    let locks = memoryLocks();
    let broadcast = memoryBroadcast();
    return {
      clock,
      /** The browser closes and opens again, a minute later by the clock unless the clock was changed (`clock`, in ms). */
      restart(o: { readonly clock?: number } = {}) {
        doc = jar();
        locks = memoryLocks();
        broadcast = memoryBroadcast();
        clock.t += o.clock ?? 60_000;
      },
      /** A tab's page starts (`main.tsx`): it reads and sets the cookie and the tab's mark. */
      page: (): BrowserSession => readBrowserSession({ storage: tabStorage(), doc, secure: true }, () => clock.t),
      /**
       * That tab's repo worker starts (`repo.worker.ts`): the session lock at once, then the sign-ins, without being
       * asked. `trouble.reads`: while `true`, this worker's reads of the stored sign-ins fail (storage trouble).
       */
      async worker(session: BrowserSession, trouble: { reads: boolean } = { reads: false }) {
        const firstTab = firstTabOfBrowserSession(locks);
        const store = await openSecretStore({ indexedDB: idb });
        const secrets: SecretStore = {
          ...store,
          get: async (name) => {
            if (trouble.reads) throw new GitEditError('IO_ERROR', 'The store could not be read.');
            return store.get(name);
          },
        };
        const accounts = createWebAccounts({
          secrets,
          newBrowserSession: async (triedAt) => endsSessionSignIns(session, await firstTab, triedAt),
          tabs: openTabChannel(broadcast),
          locks,
          relayFetch: async () => fetch,
          apiFetch: fetch,
          app: APP,
          now: () => clock.t,
          sleep: async () => {},
        });
        opened.push(accounts);
        await firstTab;
        return accounts;
      },
      async stored() {
        const s = await openSecretStore({ indexedDB: idb });
        const raw = await s.get('account:github');
        s.close();
        return raw;
      },
    };
  }

  it('one tab after a restart ends it; a second tab of the running session does not', async () => {
    const b = browser();
    const first = await b.worker(b.page());
    expect(await first.api.signIn('github', { method: 'device' })).toMatchObject({ state: 'signed-in', staySignedIn: false });
    b.clock.t += 1_000;
    const second = await b.worker(b.page());
    expect(await second.api.status('github')).toMatchObject({ state: 'signed-in' });
    b.restart();
    const next = await b.worker(b.page());
    expect(await next.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await b.stored()).toBeNull();
  });

  it.each(['second tab first', 'first tab first'] as const)(
    'two tabs that open together after a restart end it, whichever worker starts first: %s (round 3 review, R3-5)',
    async (order) => {
      const b = browser();
      await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
      expect(await b.stored()).toContain('ghu_access1');

      b.restart();
      // Two tabs load side by side (two pinned tabs, "open all bookmarks"). Their pages run in turn: A finds no cookie
      // and sets it, B finds A's.
      const pageA = b.page();
      const pageB = b.page();
      expect([pageA.continuing, pageB.continuing]).toEqual([false, true]);
      // Regression: when B's worker started first, it held the lock but was told "continuing", A's was told "new" but
      // was not the first, and neither ended the sign-in of the session before.
      const [workerA, workerB] =
        order === 'second tab first'
          ? (await Promise.all([b.worker(pageB), b.worker(pageA)])).toReversed()
          : await Promise.all([b.worker(pageA), b.worker(pageB)]);
      // Each tab asks for the sign-in when it starts.
      expect(await workerB!.api.status('github')).toMatchObject({ provider: 'github' });
      expect(await workerA!.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
      expect(await b.stored()).toBeNull();
      expect(await workerA!.auth('https://github.com/acme/private.git')).toBeNull();
      expect(await workerB!.auth('https://github.com/acme/private.git')).toBeNull();
    },
  );

  // Regression of the first R3-5 fix: it compared the time the sign-in was saved with the time the new session began,
  // also for a lone first tab. With the clock set back in between (a computer that starts two operating systems, a
  // change by hand) the old sign-in looked younger than the session and stayed.
  // What this test pins is the outcome, which two rules give, each alone: the first tab ends every sign-in without
  // comparing times (`endsSessionSignIns`), and a sign-in whose time has not come yet is not one of this session
  // (`accounts.ts`). It fails only without both; the next test is the one that needs the first rule.
  it('ends it in one tab after a restart although the clock was set back (review of the round 3 fixes)', async () => {
    const b = browser();
    await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
    b.restart({ clock: -10 * 60_000 });
    const only = await b.worker(b.page());
    expect(await only.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await b.stored()).toBeNull();
  });

  // The first tab of a new session asks no clock (P9 of the review of the follow-up commits: this is the case that
  // tells the two rules apart). The clock was set back a little, and it passes the time the sign-in was saved while
  // the app loads: the sign-in is then neither older than the session nor from a time that has not come.
  it('ends it in one tab although the clock was set back and passed the time of the sign-in before the worker started', async () => {
    const b = browser();
    await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
    b.restart({ clock: -2_000 });
    const page = b.page();
    b.clock.t += 5_000;
    const only = await b.worker(page);
    expect(await only.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await b.stored()).toBeNull();
  });

  it('ends it in two tabs after a restart although the clock was set back, the second tab first (review of the round 3 fixes)', async () => {
    const b = browser();
    await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
    b.restart({ clock: -10 * 60_000 });
    const pageA = b.page();
    const pageB = b.page();
    const workerB = await b.worker(pageB);
    const workerA = await b.worker(pageA);
    // A is not the first tab: the sign-in's time has not come yet by the clock, so it is not one of this session.
    expect(await workerB.api.status('github')).toMatchObject({ provider: 'github' });
    expect(await workerA.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await b.stored()).toBeNull();
  });

  it('a sign-in another tab made in the new session stays when the worker of the tab that started the session starts later', async () => {
    const b = browser();
    await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
    b.restart();
    const pageA = b.page();
    const pageB = b.page();
    // B's worker is up first. The sign-in of the session before is still there for it (its page was told
    // "continuing", and A's worker has not looked yet); the user signs out and in again in B.
    const workerB = await b.worker(pageB);
    await workerB.api.signOut('github');
    b.clock.t += 30_000;
    expect(await workerB.api.signIn('github', { method: 'device' })).toMatchObject({ state: 'signed-in' });
    // A's worker starts only now: what it finds was saved after its page found the session new.
    const workerA = await b.worker(pageA);
    expect(await workerA.api.status('github')).toMatchObject({ state: 'signed-in', login: 'maria-keller' });
    expect(await b.stored()).toContain('ghu_access1');
  });

  /** Waits until `ok()` holds (another tab heard of a change), for at most a second. */
  async function until(ok: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 500 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 2));
    expect(await ok()).toBe(true);
  }

  // Regression (P8 of the review of the follow-up commits): the first tab of a new session ends every sign-in made
  // without "Stay signed in", and it read the sign-ins only when first asked. Asked late (here by the other tab's
  // message about its sign-in, the first thing that made it read), "every" took in what that tab had just saved.
  it.each(['no sign-in before', 'a sign-in of the session before'] as const)(
    'a sign-in another tab makes in the new session stays although nobody asked the first tab for the sign-ins: %s',
    async (before) => {
      const b = browser();
      if (before === 'a sign-in of the session before') await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
      b.restart();
      const pageA = b.page();
      const pageB = b.page();
      expect([pageA.continuing, pageB.continuing]).toEqual([false, true]);
      // A's worker is the first by the lock, and nobody asks it for the sign-ins: it reads them itself when it starts,
      // which ends the one of the session before.
      const workerA = await b.worker(pageA);
      const workerB = await b.worker(pageB);
      await until(async () => (await b.stored()) === null);
      b.clock.t += 30_000;
      expect(await workerB.api.signIn('github', { method: 'device' })).toMatchObject({ state: 'signed-in' });
      // A hears of it and is signed in too.
      await until(async () => (await workerA.api.status('github')).state === 'signed-in');
      expect(await b.stored()).toContain('ghu_access1');
      expect(await workerB.api.status('github')).toMatchObject({ state: 'signed-in', login: 'maria-keller' });
    },
  );

  // The same end by another way (P8): the first tab's read failed when it started, and the read that was tried again
  // later answered "every sign-in" once more.
  it.each([
    ['the page found the session new by its cookie', {}],
    ['cookies are blocked', { cookiesBlocked: true }],
  ] as const)('a first read that failed is tried again without ending a sign-in another tab made meanwhile: %s', async (_name, how) => {
    const b = browser(how);
    await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
    b.restart();
    // The first tab of the new session cannot read the sign-ins (storage trouble), so the one of the session before
    // is still there for the next tab, which starts second and ends nothing.
    const trouble = { reads: true };
    const workerA = await b.worker(b.page(), trouble);
    expect(await workerA.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    const workerB = await b.worker(b.page());
    expect(await workerB.api.status('github')).toMatchObject({ state: 'signed-in' });
    await workerB.api.signOut('github');
    b.clock.t += 30_000;
    expect(await workerB.api.signIn('github', { method: 'device' })).toMatchObject({ state: 'signed-in' });
    // The first tab heard of both and tried in vain (asking it waits for a try that is on its way). Then its storage
    // works again: what it finds was saved after its page found the session new (after its own first try, where the
    // cookie cannot tell).
    expect(await workerA.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    trouble.reads = false;
    expect(await workerA.api.status('github')).toMatchObject({ state: 'signed-in', login: 'maria-keller' });
    expect(await b.stored()).toContain('ghu_access1');
  });

  it.each([
    ['the page found the session new by its cookie', {}],
    ['cookies are blocked', { cookiesBlocked: true }],
  ] as const)('a first read that failed is tried again and still ends the sign-in of the session before: %s', async (_name, how) => {
    const b = browser(how);
    await (await b.worker(b.page())).api.signIn('github', { method: 'device' });
    b.restart();
    const trouble = { reads: true };
    const only = await b.worker(b.page(), trouble);
    expect(await only.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await b.stored()).toContain('ghu_access1');
    b.clock.t += 30_000;
    trouble.reads = false;
    expect(await only.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await b.stored()).toBeNull();
  });
});
