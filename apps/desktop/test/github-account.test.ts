import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountStatus } from '@gitedit/platform';
import type { SafeStorageLike } from '../src/main/ai-key';
import { createGitHubAccountStore, type GitHubAccountOptions } from '../src/main/github-account';
import {
  GITHUB_APP_CLIENT_ID,
  GITHUB_APP_CLIENT_ID_ENV,
  GITHUB_APP_SLUG,
  GITHUB_APP_SLUG_ENV,
  TEST_GITHUB_ORIGIN_ENV,
  gitHubApp,
  testGitHubOrigin,
} from '../src/main/github-app';
import { answerAskpass, parseAskpassPrompt } from '@gitedit/git';
import { gitCredentialInput, gitHubApprovedCredential, gitHubCredential, gitHubPromptUrl, isGitHubHost } from '../src/shared/github-credentials';

/**
 * The GitHub sign-in with a personal access token (FR-REPO-03). Regression: main refused every sign-in with "GitHub
 * sign-in (device flow) is not part of the MVP yet", also the token the Sign in to GitHub dialog asks for.
 */
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function keychain(backend = 'dpapi'): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from([...plain].toReversed().join(''), 'utf8'),
    decryptString: (enc) => [...enc.toString('utf8')].toReversed().join(''),
    getSelectedStorageBackend: () => backend,
  };
}

/** GitHub's `/user`: the tokens it knows and their user. */
function github(users: Record<string, { login: string; avatar_url?: string }>, o: { status?: number; offline?: boolean } = {}) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const fetch: GitHubAccountOptions['fetch'] = async (url, init) => {
    calls.push({ url, auth: init.headers['Authorization'] });
    if (o.offline) throw new TypeError('fetch failed');
    const token = init.headers['Authorization']?.replace(/^Bearer /, '') ?? '';
    const user = users[token];
    const status = o.status ?? (user ? 200 : 401);
    return { ok: status >= 200 && status < 300, status, json: async () => user ?? { message: 'Bad credentials' } };
  };
  return { fetch, calls };
}

async function store(o: { safeStorage?: SafeStorageLike; fetch?: GitHubAccountOptions['fetch']; dir?: string } = {}) {
  const dir = o.dir ?? join(await mkdtemp(join(tmpdir(), 'gitedit-github-')), 'accounts');
  if (!o.dir) dirs.push(join(dir, '..'));
  const toHost: ({ token: string; login: string } | null)[] = [];
  const changes: AccountStatus[] = [];
  const accounts = createGitHubAccountStore({
    dir,
    safeStorage: o.safeStorage ?? keychain(),
    fetch: o.fetch ?? github({}).fetch,
    toHost: async (a) => void toHost.push(a),
    onChange: (s) => void changes.push(s),
  });
  return { dir, accounts, toHost, changes };
}

const TOKEN = 'github_pat_11AAAAAAA0123456789_abcdefghijklmnopqrstuvwxyz';

describe('GitHub account (FR-REPO-03)', () => {
  it('signs in with a token GitHub accepts, keeps it encrypted and hands it to the host', async () => {
    const gh = github({ [TOKEN]: { login: 'octocat', avatar_url: 'https://avatars.githubusercontent.com/u/1' } });
    const { dir, accounts, toHost } = await store({ fetch: gh.fetch });
    expect(await accounts.status()).toEqual({ provider: 'github', state: 'signed-out' });
    const s = await accounts.signIn(`  ${TOKEN}\n`);
    expect(s).toEqual({ provider: 'github', state: 'signed-in', login: 'octocat', avatarUrl: 'https://avatars.githubusercontent.com/u/1', method: 'pat' });
    expect(gh.calls).toEqual([{ url: 'https://api.github.com/user', auth: `Bearer ${TOKEN}` }]);
    expect(await readFile(join(dir, 'github.bin'), 'utf8')).not.toContain(TOKEN);
    expect(toHost.at(-1)).toEqual({ token: TOKEN, login: 'octocat' });
    // The next start reads it back without asking GitHub again.
    const again = await store({ dir, fetch: gh.fetch });
    expect(await again.accounts.status()).toMatchObject({ state: 'signed-in', login: 'octocat' });
    await again.accounts.load();
    expect(again.toHost.at(-1)).toEqual({ token: TOKEN, login: 'octocat' });
    expect(gh.calls).toHaveLength(1);
  });

  it('keeps nothing when GitHub refuses the token, cannot be reached, or the text is no token', async () => {
    const refused = await store({ fetch: github({}).fetch });
    await expect(refused.accounts.signIn(TOKEN)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(await refused.accounts.status()).toEqual({ provider: 'github', state: 'signed-out' });
    await expect(stat(join(refused.dir, 'github.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
    const offline = await store({ fetch: github({}, { offline: true }).fetch });
    await expect(offline.accounts.signIn(TOKEN)).rejects.toMatchObject({ code: 'NETWORK' });
    const limited = await store({ fetch: github({ [TOKEN]: { login: 'octocat' } }, { status: 403 }).fetch });
    await expect(limited.accounts.signIn(TOKEN)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    for (const bad of ['', '   ', 'two words', 'x'.repeat(600)]) await expect(refused.accounts.signIn(bad)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('signs out: the token goes from the disk and the host', async () => {
    const { dir, accounts, toHost } = await store({ fetch: github({ [TOKEN]: { login: 'octocat' } }).fetch });
    await accounts.signIn(TOKEN);
    await accounts.signOut();
    expect(await accounts.status()).toEqual({ provider: 'github', state: 'signed-out' });
    await expect(stat(join(dir, 'github.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(toHost.at(-1)).toBeNull();
  });

  it('tells every window about a sign-in and a sign-out (main’s `account-changed`), not about a refused token', async () => {
    const { accounts, changes } = await store({ fetch: github({ [TOKEN]: { login: 'octocat' } }).fetch });
    await expect(accounts.signIn('github_pat_unknown')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(changes).toEqual([]);
    await accounts.signIn(TOKEN);
    await accounts.signOut();
    expect(changes).toEqual([
      { provider: 'github', state: 'signed-in', login: 'octocat', method: 'pat' },
      { provider: 'github', state: 'signed-out' },
    ]);
  });

  it('without a keychain, keeps the token for this run only', async () => {
    const { dir, accounts } = await store({ safeStorage: keychain('basic_text'), fetch: github({ [TOKEN]: { login: 'octocat' } }).fetch });
    expect(await accounts.signIn(TOKEN)).toMatchObject({ state: 'signed-in' });
    await expect(stat(join(dir, 'github.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('git with the GitHub sign-in (FR-REPO-03)', () => {
  const account = { token: TOKEN, login: 'octocat' };

  it('answers github.com prompts with the login and the token, nothing else', () => {
    expect(gitHubCredential(account, { field: 'username', url: 'https://github.com' })).toBe('octocat');
    expect(gitHubCredential(account, { field: 'password', url: 'https://GitHub.com:443' })).toBe(TOKEN);
    expect(gitHubCredential(account, { field: 'password', url: 'https://octocat@github.com/acme/docs.git' })).toBe(TOKEN);
    expect(gitHubCredential(account, { field: 'password', url: 'https://gitlab.com' })).toBeNull();
    expect(gitHubCredential(account, { field: 'password', url: 'https://github.com.evil.example' })).toBeNull();
    expect(gitHubCredential(account, { field: 'password', url: 'http://github.com' })).toBeNull();
    expect(gitHubCredential(null, { field: 'password', url: 'https://github.com' })).toBeNull();
    expect(isGitHubHost('api.github.com')).toBe(false);
  });

  // Regression: git before its January 2025 releases (CVE-2024-50349) writes the decoded user name into its prompt, so
  // the remote `https://github.com%2F@evil.example/x.git` prompts with `https://github.com/@evil.example`. The askpass
  // parser reads its host as github.com, and the token went to evil.example without asking.
  it('does not give the token to a prompt URL that only looks like github.com', async () => {
    const spoofs = [
      'https://github.com/@evil.example',
      'https://github.com/@evil.example/acme/docs.git',
      'https://github.com:443/@evil.example',
      'https://octocat@github.com/@evil.example',
      'https://github.com@evil.example',
      'https://a@b@github.com',
      'https://github.com:@evil.example',
      'https:// github.com',
    ];
    expect(spoofs.filter((url) => gitHubPromptUrl(url) !== null)).toEqual([]);
    expect(spoofs.filter((url) => gitHubCredential(account, { field: 'password', url }) !== null)).toEqual([]);
    expect(spoofs.filter((url) => gitHubApprovedCredential(account, { field: 'password', protocol: 'https', host: 'github.com', url }) !== null)).toEqual([]);
    // The whole way from git's prompt: the parser still reads github.com, the host's answer does not follow it.
    const parsed = parseAskpassPrompt("Password for 'https://github.com/@evil.example': ");
    expect(parsed).toMatchObject({ kind: 'password', host: 'github.com' });
    const asked: string[] = [];
    const answer = await answerAskpass("Password for 'https://github.com/@evil.example': ", {
      onCredentialRequest: async (r) => gitHubCredential(account, r) ?? (asked.push(r.url), null),
    });
    expect(answer).toBeNull();
    expect(asked).toEqual(['https://github.com/@evil.example']);
    // git with the fix percent-encodes the user name: that prompt names evil.example and is not answered either.
    expect(gitHubCredential(account, { field: 'password', url: 'https://github.com%2F@evil.example' })).toBeNull();
  });

  it('names the credential git keeps after the token answered its password prompt, as git wrote it', () => {
    const prompt = (url: string, username?: string) => ({
      field: 'password' as const,
      protocol: 'https',
      host: url.replace(/^https:\/\/([^@/]*@)?([^/]*).*$/, '$2'),
      url,
      ...(username ? { username } : {}),
    });
    expect(gitHubApprovedCredential(account, prompt('https://octocat@github.com', 'octocat'))).toEqual({
      protocol: 'https',
      host: 'github.com',
      username: 'octocat',
      password: TOKEN,
    });
    // A user name from the remote URL, the letter case of the host and the path (`credential.useHttpPath`) stay.
    expect(gitHubApprovedCredential(account, prompt('https://someone@GitHub.com:443/acme/docs.git', 'someone'))).toEqual({
      protocol: 'https',
      host: 'GitHub.com:443',
      path: 'acme/docs.git',
      username: 'someone',
      password: TOKEN,
    });
    // Without a user name in the prompt, git keeps the one the askpass gave it: the login.
    expect(gitHubApprovedCredential(account, prompt('https://github.com'))).toMatchObject({ username: 'octocat', password: TOKEN });
    // Not answered with the token: the user name prompt, another host, plain http, signed out.
    expect(gitHubApprovedCredential(account, { ...prompt('https://github.com'), field: 'username' })).toBeNull();
    expect(gitHubApprovedCredential(account, prompt('https://octocat@gitlab.com', 'octocat'))).toBeNull();
    expect(gitHubApprovedCredential(account, { ...prompt('http://octocat@github.com', 'octocat'), protocol: 'http' })).toBeNull();
    expect(gitHubApprovedCredential(null, prompt('https://octocat@github.com', 'octocat'))).toBeNull();
  });

  it('writes the input of `git credential reject`, and refuses values git would split', () => {
    expect(gitCredentialInput({ protocol: 'https', host: 'github.com', path: 'acme/docs.git', username: 'octocat', password: TOKEN })).toBe(
      `protocol=https\nhost=github.com\npath=acme/docs.git\nusername=octocat\npassword=${TOKEN}\n\n`,
    );
    expect(gitCredentialInput({ protocol: 'https', host: 'github.com', username: 'octocat', password: `${TOKEN}\nhost=evil.example` })).toBeNull();
    expect(gitCredentialInput({ protocol: 'https', host: 'github.com', username: 'octo\0cat', password: TOKEN })).toBeNull();
  });
});

/**
 * Browser sign-in (F3, D-14, IMPLEMENTATION 3.10): the GitHub App's device flow, its expiring tokens and their
 * refresh. A fake github.com answers like GitHub's documented device flow.
 */
describe('GitHub browser sign-in (F3)', () => {
  const APP = { clientId: 'Iv23liTEST', installUrl: 'https://github.com/apps/gitedit-md/installations/new' };
  const HOUR = 3_600_000;

  /** github.com and api.github.com: the device flow's answers in order, refreshes, and `/user` for every token it gave. */
  function fakeGitHub(
    o: { polls?: Record<string, unknown>[]; code?: Record<string, unknown>; refresh?: (rt: string) => Record<string, unknown> | 'offline' } = {},
  ) {
    const calls: { url: string; form: Record<string, string> }[] = [];
    const polls = [
      ...(o.polls ?? [
        { error: 'authorization_pending' },
        { access_token: 'ghu_first', expires_in: 28800, refresh_token: 'ghr_first', refresh_token_expires_in: 15897600 },
      ]),
    ];
    let refreshes = 0;
    const fetch: GitHubAccountOptions['fetch'] = async (url, init) => {
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
      calls.push({ url, form });
      const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
      if (url === 'https://api.github.com/user') {
        const token = init.headers['Authorization']?.replace(/^Bearer /, '') ?? '';
        return token.startsWith('ghu_') ? answer(200, { login: 'octocat' }) : answer(401, { message: 'Bad credentials' });
      }
      if (url === 'https://github.com/login/device/code')
        return answer(
          200,
          o.code ?? { device_code: 'd'.repeat(40), user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 },
        );
      if (url === 'https://github.com/login/oauth/access_token' && form['grant_type'] === 'refresh_token') {
        const r = o.refresh?.(form['refresh_token'] ?? '') ?? {
          access_token: `ghu_refreshed${++refreshes}`,
          expires_in: 28800,
          refresh_token: `ghr_refreshed${refreshes}`,
          refresh_token_expires_in: 15897600,
        };
        if (r === 'offline') throw new TypeError('fetch failed');
        return answer(200, r);
      }
      if (url === 'https://github.com/login/oauth/access_token') return answer(200, polls.shift() ?? { error: 'expired_token' });
      return answer(404, {});
    };
    return { fetch, calls };
  }

  /** A clock that the store's sleeps and timers move forward. */
  function clock(start = Date.UTC(2026, 11, 8, 12)) {
    let t = start;
    const timers: { at: number; fn: () => void }[] = [];
    return {
      now: () => t,
      waits: [] as number[],
      sleep(this: { waits: number[] }, ms: number, signal?: AbortSignal) {
        this.waits.push(ms);
        if (signal?.aborted) return Promise.reject(new Error('aborted'));
        t += ms;
        return Promise.resolve();
      },
      setTimer: (fn: () => void, ms: number) => {
        const timer = { at: t + ms, fn };
        timers.push(timer);
        return () => void timers.splice(timers.indexOf(timer) >>> 0, 1);
      },
      /** Moves the clock and runs the timers that came due. */
      advance(ms: number) {
        t += ms;
        for (const timer of timers.filter((x) => x.at <= t)) {
          timers.splice(timers.indexOf(timer), 1);
          timer.fn();
        }
      },
      pending: () => timers.map((x) => x.at - t),
    };
  }

  async function browserStore(gh: ReturnType<typeof fakeGitHub>, c = clock(), dir?: string, app: GitHubAccountOptions['app'] = APP) {
    const d = dir ?? join(await mkdtemp(join(tmpdir(), 'gitedit-github-')), 'accounts');
    if (!dir) dirs.push(join(d, '..'));
    const toHost: ({ token: string; login: string } | null)[] = [];
    const changes: AccountStatus[] = [];
    const sleep = c.sleep.bind(c);
    const accounts = createGitHubAccountStore({
      dir: d,
      safeStorage: keychain(),
      fetch: gh.fetch,
      app,
      now: c.now,
      sleep,
      setTimer: c.setTimer,
      toHost: async (a) => void toHost.push(a),
      onChange: (s) => void changes.push(s),
    });
    return { dir: d, accounts, toHost, changes, clock: c };
  }

  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('shows the code, polls at the interval, and signs in with the token GitHub hands out', async () => {
    const gh = fakeGitHub();
    const { dir, accounts, toHost, changes, clock: c } = await browserStore(gh);
    const s = await accounts.signInWithBrowser();
    expect(s).toEqual({ provider: 'github', state: 'signed-in', login: 'octocat', method: 'device', accessUrl: APP.installUrl });
    expect(changes).toEqual([{ provider: 'github', state: 'signing-in', userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device' }, s]);
    expect(gh.calls[0]).toEqual({ url: 'https://github.com/login/device/code', form: { client_id: APP.clientId } });
    expect(gh.calls[1]?.form).toEqual({ client_id: APP.clientId, device_code: 'd'.repeat(40), grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    expect(c.waits).toEqual([5000, 5000]);
    expect(toHost.at(-1)).toEqual({ token: 'ghu_first', login: 'octocat' });
    // Neither token is on the disk in clear text.
    const stored = await readFile(join(dir, 'github.bin'), 'utf8');
    expect(stored).not.toContain('ghu_first');
    expect(stored).not.toContain('ghr_first');
    // The refresh is planned 5 minutes before the 8 hours run out.
    expect(c.pending()).toEqual([8 * HOUR - 5 * 60_000]);
    accounts.dispose();
  });

  it('slows down when GitHub asks, and fails with a reason when declined or expired', async () => {
    const slow = fakeGitHub({ polls: [{ error: 'slow_down', interval: 10 }, { error: 'authorization_pending' }, { access_token: 'ghu_x' }] });
    const a = await browserStore(slow);
    await expect(a.accounts.signInWithBrowser()).resolves.toMatchObject({ state: 'signed-in', method: 'device' });
    expect(a.clock.waits).toEqual([5000, 10000, 10000]);
    // A token that does not expire (a GitHub App without expiring tokens): nothing to refresh.
    expect(a.clock.pending()).toEqual([]);

    const declined = await browserStore(fakeGitHub({ polls: [{ error: 'access_denied' }] }));
    await expect(declined.accounts.signInWithBrowser()).rejects.toMatchObject({ code: 'AUTH_FAILED', details: { reason: 'access_denied' } });
    expect(await declined.accounts.status()).toEqual({ provider: 'github', state: 'signed-out' });
    expect(declined.changes.at(-1)).toEqual({ provider: 'github', state: 'signed-out' });

    const expired = await browserStore(fakeGitHub({ polls: Array.from({ length: 400 }, () => ({ error: 'authorization_pending' })) }));
    await expect(expired.accounts.signInWithBrowser()).rejects.toMatchObject({ code: 'AUTH_FAILED', details: { reason: 'expired_token' } });

    const disabled = await browserStore(fakeGitHub({ code: { error: 'device_flow_disabled' } }));
    await expect(disabled.accounts.signInWithBrowser()).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('is unavailable without a GitHub App, and opens only github.com pages', async () => {
    const none = await browserStore(fakeGitHub(), clock(), undefined, { clientId: '' });
    await expect(none.accounts.signInWithBrowser()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const elsewhere = await browserStore(
      fakeGitHub({ code: { device_code: 'd'.repeat(40), user_code: 'ABCD-1234', verification_uri: 'https://evil.example/login/device', interval: 5 } }),
    );
    await elsewhere.accounts.signInWithBrowser();
    expect(elsewhere.changes[0]).toMatchObject({ state: 'signing-in', verificationUri: 'https://github.com/login/device' });
  });

  it('cancels: the signal, a sign-out, or a newer sign-in', async () => {
    const gh = fakeGitHub({ polls: Array.from({ length: 50 }, () => ({ error: 'authorization_pending' })) });
    const c = clock();
    // Sleeps that wait until the test moves on, so the flow can be cancelled in the middle.
    let release: (() => void) | null = null;
    c.sleep = function (ms: number, signal?: AbortSignal) {
      this.waits.push(ms);
      return new Promise<void>((resolve, reject) => {
        release = resolve;
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    const { accounts, changes } = await browserStore(gh, c);
    const controller = new AbortController();
    const first = accounts.signInWithBrowser(controller.signal);
    // The code shows once GitHub answered (on a busy machine, later than one tick): wait for it, not for a tick.
    const showsCode = async () => expect(await accounts.status()).toMatchObject({ state: 'signing-in', userCode: 'WDJB-MJHT' });
    await vi.waitFor(showsCode);
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(changes.at(-1)).toEqual({ provider: 'github', state: 'signed-out' });

    const second = accounts.signInWithBrowser();
    const secondEnds = second.then(
      () => null,
      (err: unknown) => err,
    );
    await vi.waitFor(showsCode);
    const third = accounts.signInWithBrowser();
    expect(await secondEnds).toMatchObject({ code: 'CANCELLED' });
    await vi.waitFor(showsCode);
    const thirdEnds = third.then(
      () => null,
      (err: unknown) => err,
    );
    await accounts.signOut();
    expect(await thirdEnds).toMatchObject({ code: 'CANCELLED' });
    expect(await accounts.status()).toEqual({ provider: 'github', state: 'signed-out' });
    void release;
  });

  it('refreshes the token before it expires and hands the new one to the host', async () => {
    const gh = fakeGitHub();
    const { dir, accounts, toHost, clock: c } = await browserStore(gh);
    await accounts.signInWithBrowser();
    c.advance(8 * HOUR - 5 * 60_000);
    await vi.waitFor(() => expect(toHost.at(-1)).toEqual({ token: 'ghu_refreshed1', login: 'octocat' }));
    const refresh = gh.calls.find((x) => x.form['grant_type'] === 'refresh_token');
    // No client secret: device-flow tokens refresh with the client ID alone.
    expect(refresh?.form).toEqual({ client_id: APP.clientId, grant_type: 'refresh_token', refresh_token: 'ghr_first' });
    await vi.waitFor(() => expect(c.pending()).toEqual([8 * HOUR - 5 * 60_000]));
    accounts.dispose();
    // The next start reads the refreshed tokens back.
    const again = await browserStore(gh, c, dir);
    await again.accounts.load();
    expect(again.toHost.at(-1)).toEqual({ token: 'ghu_refreshed1', login: 'octocat' });
    expect(await again.accounts.status()).toMatchObject({ state: 'signed-in', method: 'device' });
    again.accounts.dispose();
  });

  it('refreshes at start when the token expired while the app was closed, and on wake from sleep', async () => {
    const gh = fakeGitHub();
    const c = clock();
    const first = await browserStore(gh, c);
    await first.accounts.signInWithBrowser();
    first.accounts.dispose();
    // A day later: the access token is long gone, the refresh token good.
    c.advance(24 * HOUR);
    const later = await browserStore(gh, c, first.dir);
    await later.accounts.load();
    expect(later.toHost.at(-1)).toEqual({ token: 'ghu_refreshed1', login: 'octocat' });
    later.accounts.dispose();
    // The computer sleeps past the planned refresh (timers stand still): wake refreshes.
    const t = c.now();
    c.setTimer = () => () => {};
    const sleepy = await browserStore(gh, c, first.dir);
    await sleepy.accounts.load();
    c.advance(9 * HOUR);
    expect(c.now() - t).toBe(9 * HOUR);
    sleepy.accounts.wake();
    await vi.waitFor(() => expect(sleepy.toHost.at(-1)).toEqual({ token: 'ghu_refreshed2', login: 'octocat' }));
    sleepy.accounts.dispose();
  });

  it('keeps the token and tries again when GitHub cannot be reached; signs out when the refresh token is refused', async () => {
    let offline = true;
    const gh = fakeGitHub({ refresh: () => (offline ? 'offline' : { error: 'bad_refresh_token' }) });
    const { accounts, toHost, changes, clock: c } = await browserStore(gh);
    await accounts.signInWithBrowser();
    c.advance(8 * HOUR - 5 * 60_000);
    await vi.waitFor(() => expect(c.pending()).toEqual([60_000]));
    expect(toHost.at(-1)).toEqual({ token: 'ghu_first', login: 'octocat' });
    expect(await accounts.status()).toMatchObject({ state: 'signed-in' });
    offline = false;
    c.advance(60_000);
    await vi.waitFor(() => expect(toHost.at(-1)).toBeNull());
    expect(changes.at(-1)).toEqual({ provider: 'github', state: 'signed-out' });
    expect(c.pending()).toEqual([]);
  });

  it('keeps waiting through a dropped connection, and never polls faster than once a second', async () => {
    let calls = 0;
    const base = fakeGitHub({
      code: { device_code: 'd'.repeat(40), user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', interval: 0.001 },
    });
    const flaky: GitHubAccountOptions['fetch'] = async (url, init) => {
      if (url.endsWith('/access_token') && ++calls === 1) throw new TypeError('fetch failed');
      return base.fetch(url, init);
    };
    const { accounts, clock: c } = await browserStore({ ...base, fetch: flaky });
    await expect(accounts.signInWithBrowser()).resolves.toMatchObject({ state: 'signed-in' });
    expect(c.waits).toEqual([1000, 6000, 6000]);
    accounts.dispose();
  });

  it('opens only GitHub’s own code page, whatever the answer names', async () => {
    const other = await browserStore(
      fakeGitHub({ code: { device_code: 'd'.repeat(40), user_code: 'ABCD-1234', verification_uri: 'https://github.com/evil/repo#login', interval: 5 } }),
    );
    await other.accounts.signInWithBrowser();
    expect(other.changes[0]).toMatchObject({ state: 'signing-in', verificationUri: 'https://github.com/login/device' });
    other.accounts.dispose();
  });

  it('a token ends a browser sign-in that is still running', async () => {
    const gh = fakeGitHub({ polls: Array.from({ length: 50 }, () => ({ error: 'authorization_pending' })) });
    const pat = github({ [TOKEN]: { login: 'octocat' } });
    const fetch: GitHubAccountOptions['fetch'] = (url, init) =>
      url.endsWith('/user') && init.headers['Authorization'] === `Bearer ${TOKEN}` ? pat.fetch(url, init) : gh.fetch(url, init);
    const c = clock();
    c.sleep = function (ms: number, signal?: AbortSignal) {
      this.waits.push(ms);
      return new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    };
    const { accounts } = await browserStore({ ...gh, fetch }, c);
    const browser = accounts.signInWithBrowser().then(
      () => null,
      (err: unknown) => err,
    );
    await vi.waitFor(async () => expect(await accounts.status()).toMatchObject({ state: 'signing-in', userCode: 'WDJB-MJHT' }));
    expect(await accounts.signIn(TOKEN)).toEqual({ provider: 'github', state: 'signed-in', login: 'octocat', method: 'pat' });
    expect(await browser).toMatchObject({ code: 'CANCELLED' });
    expect(await accounts.status()).toMatchObject({ state: 'signed-in', method: 'pat' });
  });

  it('a sign-out during a refresh stays signed out, on disk too', async () => {
    let answer: ((v: Record<string, unknown>) => void) | null = null;
    const gh = fakeGitHub();
    const slow: GitHubAccountOptions['fetch'] = async (url, init) => {
      if (init.body?.includes('grant_type=refresh_token'))
        return { ok: true, status: 200, json: () => new Promise((resolve) => (answer = resolve as (v: Record<string, unknown>) => void)) };
      return gh.fetch(url, init);
    };
    const { dir, accounts, toHost, clock: c } = await browserStore({ ...gh, fetch: slow });
    await accounts.signInWithBrowser();
    c.advance(8 * HOUR);
    await vi.waitFor(() => expect(answer).not.toBeNull());
    await accounts.signOut();
    answer!({ access_token: 'ghu_late', expires_in: 28800, refresh_token: 'ghr_late' });
    await settle();
    await settle();
    expect(await accounts.status()).toEqual({ provider: 'github', state: 'signed-out' });
    expect(toHost.at(-1)).toBeNull();
    await expect(stat(join(dir, 'github.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the tokens when GitHub answers the refresh with an error it does not explain', async () => {
    const gh = fakeGitHub({ refresh: () => ({ error: 'server_error' }) });
    const { accounts, clock: c } = await browserStore(gh);
    await accounts.signInWithBrowser();
    c.advance(8 * HOUR - 5 * 60_000);
    await vi.waitFor(() => expect(c.pending()).toEqual([60_000]));
    expect(await accounts.status()).toMatchObject({ state: 'signed-in' });
    c.advance(60_000);
    // Tried again, then waits twice as long.
    await vi.waitFor(() => expect(c.pending()).toEqual([120_000]));
    accounts.dispose();
  });

  it('still reads a personal access token stored before browser sign-in', async () => {
    const gh = github({ [TOKEN]: { login: 'octocat' } });
    const old = await store({ fetch: gh.fetch });
    await old.accounts.signIn(TOKEN);
    const again = await store({ dir: old.dir, fetch: gh.fetch });
    expect(await again.accounts.status()).toEqual({ provider: 'github', state: 'signed-in', login: 'octocat', method: 'pat' });
  });
});

describe('the GitEdit.md GitHub App (F3)', () => {
  it('takes the app from the environment in development builds, else the built-in one; malformed values count as none', () => {
    expect(gitHubApp({ [GITHUB_APP_CLIENT_ID_ENV]: 'Iv23liDEV', [GITHUB_APP_SLUG_ENV]: 'gitedit-md-dev' }, false)).toEqual({
      clientId: 'Iv23liDEV',
      installUrl: 'https://github.com/apps/gitedit-md-dev/installations/new',
    });
    expect(gitHubApp({ [GITHUB_APP_CLIENT_ID_ENV]: 'Iv23liDEV' }, false)).toEqual({
      clientId: 'Iv23liDEV',
      installUrl: `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new`,
    });
    expect(gitHubApp({ [GITHUB_APP_CLIENT_ID_ENV]: 'bad id&x=1', [GITHUB_APP_SLUG_ENV]: 'gitedit-md' }, false)).toEqual({ clientId: '' });
    expect(gitHubApp({ [GITHUB_APP_CLIENT_ID_ENV]: 'Iv23liDEV', [GITHUB_APP_SLUG_ENV]: '../evil' }, false)).toEqual({ clientId: 'Iv23liDEV' });
    expect(gitHubApp({}, false).clientId).toBe(GITHUB_APP_CLIENT_ID);
    // The installed app ignores the environment: nothing outside it can swap in another GitHub App.
    expect(gitHubApp({ [GITHUB_APP_CLIENT_ID_ENV]: 'Iv23liEVIL', [GITHUB_APP_SLUG_ENV]: 'evil-app' }, true)).toEqual({
      clientId: GITHUB_APP_CLIENT_ID,
      installUrl: `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new`,
    });
  });
});

describe('the e2e fake GitHub (F3)', () => {
  it('only for a development build and a loopback http origin', () => {
    const env = (v: string) => ({ [TEST_GITHUB_ORIGIN_ENV]: v });
    expect(testGitHubOrigin(env('http://127.0.0.1:4100'), false)).toBe('http://127.0.0.1:4100');
    expect(testGitHubOrigin(env('http://127.0.0.1:4100'), true)).toBeNull();
    for (const bad of ['https://evil.example', 'http://127.0.0.1.evil.example:80', 'http://127.0.0.1:4100/path', 'file:///x', 'nonsense'])
      expect(testGitHubOrigin(env(bad), false)).toBeNull();
  });
});
