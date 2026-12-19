/**
 * Sign-in on the web (F56, D-60, FR-REPO-03; WebSignIn board): the repo worker's accounts over a fake github.com,
 * api.github.com and gitlab.com, with the real encrypted store on `fake-indexeddb`, and the in-memory Web Locks and
 * BroadcastChannel for several tabs.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { GitEditError, type AccountStatus } from '@gitedit/platform';
import { defaultSleep, gitHubAppConfig, type GitHubFetch } from '@gitedit/git/hosts';
import { openSecretStore, openTabChannel, type BroadcastChannelLike, type SecretStore } from '@gitedit/platform-web';
import { memoryBroadcast, memoryLocks } from '@gitedit/platform-web/testing';
import { createWebAccounts, REFRESH_LOCK, SECRETS_LOCK, type WebAccounts } from '../src/repo/accounts';

const HOUR = 3_600_000;
const APP = gitHubAppConfig('Iv23liTEST', 'gitedit-md');

/** A fake GitHub (device flow, rotating refresh tokens, `/user`) and GitLab.com (`/api/v4/user`). */
function fakeHosts(clock: { t: number }) {
  const state = {
    calls: [] as string[],
    pendingPolls: 1,
    decline: false,
    access: new Set<string>(),
    refresh: new Set<string>(),
    n: 0,
    gitlabTokens: new Map([['glpat-good', 'maria.gl']]),
    codebergTokens: new Map([['cb-good', 'maria-cb']]),
  };
  const issue = () => {
    state.n++;
    const access = `ghu_access${state.n}`;
    const refresh = `ghr_refresh${state.n}`;
    state.access.add(access);
    state.refresh.add(refresh);
    return { access_token: access, expires_in: 28_800, refresh_token: refresh, refresh_token_expires_in: 15_897_600, token_type: 'bearer' };
  };
  const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetch: GitHubFetch = async (url, init) => {
    const u = new URL(url);
    state.calls.push(`${init.method ?? 'GET'} ${u.host}${u.pathname}`);
    const form = new URLSearchParams(init.body ?? '');
    if (u.host === 'github.com' && u.pathname === '/login/device/code') {
      expect(form.get('client_id')).toBe('Iv23liTEST');
      return json(200, {
        device_code: 'dev-code-1',
        user_code: 'WDJB-MJHT',
        verification_uri: 'https://github.com/login/device',
        interval: 5,
        expires_in: 900,
      });
    }
    if (u.host === 'github.com' && u.pathname === '/login/oauth/access_token') {
      if (form.get('grant_type') === 'refresh_token') {
        const r = form.get('refresh_token') ?? '';
        if (!state.refresh.has(r)) return json(200, { error: 'bad_refresh_token' });
        state.refresh.delete(r);
        return json(200, issue());
      }
      if (state.decline) return json(200, { error: 'access_denied' });
      if (state.pendingPolls-- > 0) return json(200, { error: 'authorization_pending' });
      return json(200, issue());
    }
    if (u.host === 'api.github.com' && u.pathname === '/user') {
      const token = (init.headers['Authorization'] ?? '').replace(/^Bearer /, '');
      if (!state.access.has(token) && token !== 'github_pat_good') return json(401, { message: 'Bad credentials' });
      return json(200, { login: 'maria-keller', id: 4242, name: 'Maria Keller', avatar_url: 'https://avatars.githubusercontent.com/u/4242' });
    }
    if (u.host === 'gitlab.com' && u.pathname === '/api/v4/user') {
      const login = state.gitlabTokens.get(init.headers['PRIVATE-TOKEN'] ?? '');
      return login ? json(200, { username: login }) : json(401, { message: '401 Unauthorized' });
    }
    if (u.host === 'codeberg.org' && u.pathname === '/api/v1/user') {
      const login = state.codebergTokens.get((init.headers['Authorization'] ?? '').replace(/^token /, ''));
      return login ? json(200, { login }) : json(401, { message: 'unauthorized' });
    }
    return json(404, { message: 'Not Found' });
  };
  void clock;
  return { state, fetch };
}

/** Timers run when the test moves the clock past them. */
function manualTimers(clock: { t: number }) {
  const timers = new Set<{ at: number; fn: () => void }>();
  return {
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: clock.t + ms, fn };
      timers.add(t);
      return () => timers.delete(t);
    },
    async advance(ms: number) {
      clock.t += ms;
      for (const t of [...timers].sort((a, b) => a.at - b.at)) {
        if (t.at > clock.t) continue;
        timers.delete(t);
        t.fn();
      }
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const opened: WebAccounts[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) a.dispose();
});

function world() {
  const clock = { t: Date.UTC(2026, 11, 14, 9, 0) };
  const hosts = fakeHosts(clock);
  const timers = manualTimers(clock);
  const idb = new IDBFactory();
  const locks = memoryLocks();
  const broadcast: (name: string) => BroadcastChannelLike = memoryBroadcast();
  /**
   * A tab's repo worker: its own accounts over the shared browser storage. `deaf`: it does not hear the other tabs yet
   * (their message is still on its way); `failReads`: its first reads of the store fail.
   */
  async function tab(opts: { deaf?: boolean; failReads?: number; newSession?: boolean; sessionStartedAt?: number } = {}) {
    const store = await openSecretStore({ indexedDB: idb });
    let failReads = opts.failReads ?? 0;
    const secrets: SecretStore = {
      ...store,
      get: async (name) => {
        if (failReads > 0) {
          failReads--;
          throw new GitEditError('IO_ERROR', 'The store could not be read.');
        }
        return store.get(name);
      },
    };
    const accounts = createWebAccounts({
      secrets,
      // `newSession`: the first tab of a new browser session; `sessionStartedAt`: a tab whose page found the session new then.
      newBrowserSession: async () =>
        opts.sessionStartedAt !== undefined ? { before: opts.sessionStartedAt } : opts.newSession === true ? { before: Number.POSITIVE_INFINITY } : false,
      ...(opts.deaf ? {} : { tabs: openTabChannel(broadcast) }),
      locks,
      relayFetch: async () => hosts.fetch,
      apiFetch: hosts.fetch,
      app: APP,
      now: () => clock.t,
      // GitHub's poll interval, shortened: long enough for the test to act while the code shows.
      sleep: (_ms: number, signal?: AbortSignal) => defaultSleep(3, signal),
      setTimer: timers.setTimer,
    });
    opened.push(accounts);
    const changes: AccountStatus[] = [];
    accounts.onChange((s) => changes.push(s));
    return { accounts, api: accounts.api, changes, secrets };
  }
  /** What is stored for GitHub, decrypted (to check what is kept, never shown anywhere). */
  const stored = async () => {
    const s = await openSecretStore({ indexedDB: idb });
    const raw = await s.get('account:github');
    s.close();
    return raw ? (JSON.parse(raw) as { tokens: Record<string, unknown>; stay: boolean; method: string }) : null;
  };
  /** The names of the browser's databases (whether the sign-in storage is still there). */
  const databases = async () => (await idb.databases()).map((d) => d.name);
  return { clock, hosts, timers, tab, stored, databases, locks };
}

/** Waits until `ok()` holds (the sign-in shows its code, another tab heard of a change). */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(ok()).toBe(true);
}
async function untilAsync(ok: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 500 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 2));
  expect(await ok()).toBe(true);
}
const showsCode = (changes: AccountStatus[]) => () => changes.some((s) => s.state === 'signing-in' && s.userCode !== undefined);

const basic = (user: string, token: string) => ({ Authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` });

describe('GitHub sign-in by code through the relay (F56, D-60)', () => {
  it('shows the code, then keeps the access token only (no "Stay signed in"), which ends after 8 hours', async () => {
    const w = world();
    const t = await w.tab();
    expect(await t.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    const signedIn = await t.api.signIn('github', { method: 'device' });
    expect(t.changes.some((s) => s.state === 'signing-in' && s.userCode === 'WDJB-MJHT' && s.verificationUri === 'https://github.com/login/device')).toBe(true);
    expect(signedIn).toEqual({
      provider: 'github',
      state: 'signed-in',
      login: 'maria-keller',
      avatarUrl: 'https://avatars.githubusercontent.com/u/4242',
      method: 'device',
      accessUrl: 'https://github.com/apps/gitedit-md/installations/new',
      staySignedIn: false,
      expiresAt: w.clock.t + 8 * HOUR,
    });
    const kept = await w.stored();
    expect(kept?.tokens).toEqual({ accessToken: 'ghu_access1', expiresAt: w.clock.t + 8 * HOUR });
    expect(JSON.stringify(kept)).not.toContain('ghr_');
    expect(await t.accounts.auth('https://github.com/acme/private.git')).toEqual(basic('maria-keller', 'ghu_access1'));
    expect(await t.accounts.identity()).toEqual({ name: 'Maria Keller', email: '4242+maria-keller@users.noreply.github.com' });

    // A tab opened later reads it; after 8 hours it is gone, and nothing renews it.
    const later = await w.tab();
    expect(await later.api.status('github')).toMatchObject({ state: 'signed-in', login: 'maria-keller' });
    await w.timers.advance(8 * HOUR);
    expect(t.changes.at(-1)).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await t.accounts.auth('https://github.com/acme/private.git')).toBeNull();
    expect(w.hosts.state.calls.filter((c) => c.includes('access_token')).length).toBe(2);
    expect(await (await w.tab()).api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await w.stored()).toBeNull();
  });

  it('with "Stay signed in" keeps the refresh token and renews the token before it ends', async () => {
    const w = world();
    const t = await w.tab();
    const running = t.api.signIn('github', { method: 'device' });
    await until(showsCode(t.changes));
    await t.api.setStaySignedIn(true);
    expect(t.changes.at(-1)).toMatchObject({ state: 'signing-in', staySignedIn: true });
    expect(await running).toMatchObject({ state: 'signed-in', staySignedIn: true });
    expect((await t.api.status('github')) as { expiresAt?: number }).not.toHaveProperty('expiresAt');
    expect((await w.stored())?.tokens).toMatchObject({ accessToken: 'ghu_access1', refreshToken: 'ghr_refresh1' });
    await w.timers.advance(8 * HOUR - 5 * 60_000);
    await untilAsync(async () => (await w.stored())?.tokens['accessToken'] === 'ghu_access2');
    expect((await w.stored())?.tokens).toMatchObject({ accessToken: 'ghu_access2', refreshToken: 'ghr_refresh2' });
    expect(await t.accounts.auth('https://github.com/acme/private.git')).toEqual(basic('maria-keller', 'ghu_access2'));
  });

  it('renews once for every tab: a tab that comes second uses what the first one stored', async () => {
    const w = world();
    const a = await w.tab();
    const run = a.api.signIn('github', { method: 'device' });
    await until(showsCode(a.changes));
    await a.api.setStaySignedIn(true);
    await run;
    const b = await w.tab();
    expect(await b.api.status('github')).toMatchObject({ state: 'signed-in', staySignedIn: true });
    await w.timers.advance(8 * HOUR - 5 * 60_000);
    await untilAsync(async () => (await w.stored())?.tokens['accessToken'] === 'ghu_access2');
    // Both tabs' timers fired; GitHub saw one renewal (a second with the used refresh token would sign out).
    expect(w.hosts.state.calls.filter((c) => c === 'POST github.com/login/oauth/access_token').length).toBe(3);
    expect(await a.accounts.auth('https://github.com/x/y')).toEqual(basic('maria-keller', 'ghu_access2'));
    expect(await b.accounts.auth('https://github.com/x/y')).toEqual(basic('maria-keller', 'ghu_access2'));
    expect(await a.api.status('github')).toMatchObject({ state: 'signed-in' });
  });

  it('says why a code was declined, and Cancel ends the wait', async () => {
    const w = world();
    const t = await w.tab();
    w.hosts.state.decline = true;
    w.hosts.state.pendingPolls = 0;
    await expect(t.api.signIn('github', { method: 'device' })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(t.changes.at(-1)).toEqual({ provider: 'github', state: 'signed-out' });
    w.hosts.state.decline = false;
    w.hosts.state.pendingPolls = 1000;
    const ac = new AbortController();
    const before = t.changes.length;
    const waiting = t.api.signIn('github', { method: 'device' }, ac.signal);
    await until(() => showsCode(t.changes.slice(before))());
    ac.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(await t.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
  });

  it('is unsupported in a build without the GitHub App', async () => {
    const w = world();
    const secrets = await openSecretStore({ indexedDB: new IDBFactory() });
    const accounts = createWebAccounts({ secrets, relayFetch: async () => w.hosts.fetch, apiFetch: w.hosts.fetch, app: { clientId: '' }, locks: null });
    opened.push(accounts);
    await expect(accounts.api.signIn('github', { method: 'device' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});

describe('personal access tokens (F56, WebSignIn "Use a token")', () => {
  it('checks a GitHub token with api.github.com before it keeps it', async () => {
    const w = world();
    const t = await w.tab();
    await expect(t.api.signIn('github', { method: 'pat', token: 'github_pat_bad' })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(t.api.signIn('github', { method: 'pat', token: 'two words' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await w.stored()).toBeNull();
    expect(await t.api.signIn('github', { method: 'pat', token: ' github_pat_good ' })).toEqual({
      provider: 'github',
      state: 'signed-in',
      login: 'maria-keller',
      avatarUrl: 'https://avatars.githubusercontent.com/u/4242',
      method: 'pat',
    });
    expect(await t.accounts.auth('https://github.com/acme/docs')).toEqual(basic('maria-keller', 'github_pat_good'));
  });

  it('signs in to GitLab.com and Codeberg (checked) and Bitbucket and Azure DevOps (kept as given), each for its own host only', async () => {
    const w = world();
    const t = await w.tab();
    await expect(t.api.signIn('gitlab', { method: 'pat', token: 'glpat-bad' })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(t.api.signIn('gitlab', { method: 'device' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(await t.api.signIn('gitlab', { method: 'pat', token: 'glpat-good' })).toEqual({
      provider: 'gitlab',
      state: 'signed-in',
      login: 'maria.gl',
      method: 'pat',
    });
    expect(await t.api.signIn('codeberg', { method: 'pat', token: 'cb-good' })).toMatchObject({ login: 'maria-cb' });
    expect(await t.api.signIn('bitbucket', { method: 'pat', token: 'ATATT-bb' })).toEqual({
      provider: 'bitbucket',
      state: 'signed-in',
      login: '',
      method: 'pat',
    });
    expect(await t.api.signIn('azure', { method: 'pat', token: 'azure-pat' })).toMatchObject({ state: 'signed-in' });
    await expect(t.api.signIn('sourceforge', { method: 'pat', token: 'x' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(await t.accounts.auth('https://gitlab.com/acme/docs.git')).toEqual(basic('maria.gl', 'glpat-good'));
    expect(await t.accounts.auth('https://codeberg.org/acme/docs.git')).toEqual(basic('maria-cb', 'cb-good'));
    expect(await t.accounts.auth('https://bitbucket.org/acme/docs.git')).toEqual(basic('x-bitbucket-api-token-auth', 'ATATT-bb'));
    expect(await t.accounts.auth('https://dev.azure.com/acme/docs/_git/docs')).toEqual(basic('gitedit', 'azure-pat'));
    // Never to another host, a look-alike, another port or plain http.
    for (const url of [
      'https://gitlab.example.com/acme/docs.git',
      'https://gitlab.com.evil.example/acme/docs.git',
      'https://gitlab.com:8443/acme/docs.git',
      'http://gitlab.com/acme/docs.git',
      'https://user@gitlab.com/acme/docs.git',
      'https://github.com/acme/docs.git',
      'not a url',
    ])
      expect(await t.accounts.auth(url)).toBeNull();

    // Another tab hears of it; signing out there removes it here too.
    const other = await w.tab();
    expect(await other.api.status('gitlab')).toMatchObject({ state: 'signed-in', login: 'maria.gl' });
    await other.api.signOut('gitlab');
    await until(() => t.changes.at(-1)?.provider === 'gitlab' && t.changes.at(-1)?.state === 'signed-out');
    expect(await t.accounts.auth('https://gitlab.com/acme/docs.git')).toBeNull();
  });

  it('a renewal in a tab that has not heard of a sign-out yet does not undo it (review)', async () => {
    const w = world();
    const a = await w.tab({ deaf: true });
    const run = a.api.signIn('github', { method: 'device' });
    await until(showsCode(a.changes));
    await a.api.setStaySignedIn(true);
    await run;
    const b = await w.tab();
    expect(await b.api.status('github')).toMatchObject({ state: 'signed-in' });
    await b.api.signOut('github');
    expect(await w.stored()).toBeNull();
    const renewals = () => w.hosts.state.calls.filter((c) => c === 'POST github.com/login/oauth/access_token').length;
    const before = renewals();
    await w.timers.advance(8 * HOUR - 5 * 60_000);
    await until(() => a.changes.at(-1)?.state === 'signed-out');
    expect(renewals()).toBe(before);
    expect(await w.stored()).toBeNull();
    expect(await a.accounts.auth('https://github.com/acme/private.git')).toBeNull();
  });

  it('a renewal adopts a new sign-in made in another tab instead of renewing the old one (review)', async () => {
    const w = world();
    const a = await w.tab({ deaf: true });
    const run = a.api.signIn('github', { method: 'device' });
    await until(showsCode(a.changes));
    await a.api.setStaySignedIn(true);
    await run;
    const b = await w.tab();
    await b.api.signIn('github', { method: 'pat', token: 'github_pat_good' });
    await w.timers.advance(8 * HOUR - 5 * 60_000);
    await until(() => (a.changes.at(-1) as { method?: string } | undefined)?.method === 'pat');
    expect(await w.stored()).toMatchObject({ method: 'pat', tokens: { accessToken: 'github_pat_good' } });
    expect(await a.accounts.auth('https://github.com/x/y')).toEqual(basic('maria-keller', 'github_pat_good'));
  });

  it('a sign-in that ends in one tab does not remove a newer sign-in from another tab (review)', async () => {
    const w = world();
    const a = await w.tab({ deaf: true });
    await a.api.signIn('github', { method: 'device' });
    await w.timers.advance(HOUR);
    const b = await w.tab();
    w.hosts.state.pendingPolls = 1;
    await b.api.signIn('github', { method: 'device' });
    expect((await w.stored())?.tokens['accessToken']).toBe('ghu_access2');
    await w.timers.advance(7 * HOUR);
    // Its own sign-in ended; the newer one stays stored and becomes this tab's too.
    expect(a.changes.some((c) => c.state === 'signed-out')).toBe(true);
    await until(() => a.changes.at(-1)?.state === 'signed-in');
    expect((await w.stored())?.tokens['accessToken']).toBe('ghu_access2');
    expect(await a.accounts.auth('https://github.com/x/y')).toEqual(basic('maria-keller', 'ghu_access2'));
    expect(await (await w.tab()).api.status('github')).toMatchObject({ state: 'signed-in', login: 'maria-keller' });
  });

  it('reads the sign-ins again when the first read failed (review)', async () => {
    const w = world();
    await (await w.tab()).api.signIn('github', { method: 'pat', token: 'github_pat_good' });
    const t = await w.tab({ failReads: 1 });
    expect(await t.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await t.api.status('github')).toMatchObject({ state: 'signed-in', method: 'pat' });
  });

  it('a GitHub sign-in in one tab reaches the others', async () => {
    const w = world();
    const a = await w.tab();
    const b = await w.tab();
    expect(await b.api.status('github')).toMatchObject({ state: 'signed-out' });
    await a.api.signIn('github', { method: 'pat', token: 'github_pat_good' });
    await until(() => b.changes.at(-1)?.state === 'signed-in');
    expect(b.changes.at(-1)).toMatchObject({ provider: 'github', state: 'signed-in', login: 'maria-keller', method: 'pat' });
    await b.api.signOut('github');
    await until(() => a.changes.at(-1)?.state === 'signed-out');
  });
});

describe('the end of a sign-in (F58 security review)', () => {
  it('a sign-in by code without "Stay signed in" ends with the browser session; one that stays, and tokens, do not (T1)', async () => {
    const w = world();
    const t = await w.tab();
    await t.api.signIn('github', { method: 'device' });
    // A reload, or another tab while this one runs: the same session.
    expect(await (await w.tab({ newSession: false })).api.status('github')).toMatchObject({ state: 'signed-in' });
    // The first tab after the browser restarted.
    expect(await (await w.tab({ newSession: true })).api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await w.stored()).toBeNull();

    const stay = await w.tab();
    const run = stay.api.signIn('github', { method: 'device' });
    await until(showsCode(stay.changes));
    await stay.api.setStaySignedIn(true);
    await run;
    await stay.api.signIn('gitlab', { method: 'pat', token: 'glpat-good' });
    const restarted = await w.tab({ newSession: true });
    expect(await restarted.api.status('github')).toMatchObject({ state: 'signed-in', staySignedIn: true });
    expect(await restarted.api.status('gitlab')).toMatchObject({ state: 'signed-in' });
  });

  it('a tab that found the browser session new ends only a sign-in saved before that moment (round 3 review, R3-5)', async () => {
    const w = world();
    const t = await w.tab();
    await t.api.signIn('github', { method: 'device' });
    const signedInAt = w.clock.t;
    // Regression: two tabs opened together after a restart. The tab whose page found the session new was not the first
    // (the other tab's worker held the lock), the first one was told "continuing", and the sign-in outlived the
    // browser. Now the tab that knows ends it, first or not.
    w.clock.t += 60_000;
    const late = await w.tab({ sessionStartedAt: w.clock.t });
    expect(await late.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    expect(await w.stored()).toBeNull();

    // A sign-in another tab made in the new session, before this tab first read the sign-ins, is not the last session's.
    const other = await w.tab();
    await other.api.signIn('github', { method: 'device' });
    const slow = await w.tab({ sessionStartedAt: signedInAt + 1 });
    expect(await slow.api.status('github')).toMatchObject({ state: 'signed-in', staySignedIn: false });
    expect(await w.stored()).not.toBeNull();
  });

  it('removes the sign-in storage, key included, once the last account signs out (T2)', async () => {
    const w = world();
    const t = await w.tab();
    await t.api.signIn('github', { method: 'device' });
    await t.api.signIn('gitlab', { method: 'pat', token: 'glpat-good' });
    await t.api.signOut('github');
    expect(await w.databases()).toContain('gitedit-secrets');
    await t.api.signOut('gitlab');
    expect(await w.databases()).not.toContain('gitedit-secrets');
    // Signing in again opens a new one.
    await t.api.signIn('gitlab', { method: 'pat', token: 'glpat-good' });
    expect(await (await w.tab()).api.status('gitlab')).toMatchObject({ state: 'signed-in' });
  });

  it('signs out of GitHub only while no tab renews the token (T3)', async () => {
    const w = world();
    const t = await w.tab();
    await t.api.signIn('github', { method: 'device' });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let taken!: () => void;
    const lockTaken = new Promise<void>((r) => (taken = r));
    void w.locks.request(REFRESH_LOCK, { mode: 'exclusive' }, async () => {
      taken();
      await held;
    });
    await lockTaken;
    let done = false;
    const out = t.api.signOut('github').then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    release();
    await out;
    expect(await w.stored()).toBeNull();
  });

  it('a sign-in that ended with the browser session tells the open tabs and removes the emptied storage (T1, T2)', async () => {
    const w = world();
    const t = await w.tab();
    await t.api.signIn('github', { method: 'device' });
    // A tab of the earlier session that the browser restored, still running.
    const restored = await w.tab();
    expect(await restored.api.status('github')).toMatchObject({ state: 'signed-in' });
    const fresh = await w.tab({ newSession: true });
    expect(await fresh.api.status('github')).toEqual({ provider: 'github', state: 'signed-out' });
    await until(() => restored.changes.at(-1)?.state === 'signed-out');
    expect(await w.databases()).not.toContain('gitedit-secrets');
  });

  it('writes a sign-in only while no tab removes the storage (T2)', async () => {
    const w = world();
    const t = await w.tab();
    await t.api.status('github');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let taken!: () => void;
    const lockTaken = new Promise<void>((r) => (taken = r));
    void w.locks.request(SECRETS_LOCK, { mode: 'exclusive' }, async () => {
      taken();
      await held;
    });
    await lockTaken;
    let done = false;
    const signIn = t.api.signIn('gitlab', { method: 'pat', token: 'glpat-good' }).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    release();
    await signIn;
    expect(await (await w.tab()).api.status('gitlab')).toMatchObject({ state: 'signed-in' });
  });
});
