import { GitEditError, isGitEditError, type AccountStatus } from '@gitedit/platform';
import {
  basicAuthHeaders,
  checkGitHubToken,
  checkHostToken,
  cleanToken,
  defaultSleep,
  gitUserName,
  isTokenHostId,
  refreshGitHubToken,
  runDeviceFlow,
  tokenHost,
  tokenHostOfUrl,
  type GitHubAppConfig,
  type GitHubFetch,
  type GitHubProfile,
  type GitHubTokens,
  type TokenHostId,
} from '@gitedit/git/hosts';
import type { LockManagerLike, SecretStore, TabChannel } from '@gitedit/platform-web';

/**
 * Sign-in on the web (D-60, FR-REPO-03, F56; WebSignIn board), in the repo worker: the only place tokens exist. The
 * page and the other workers see account states, never a token; git requests get the headers from {@link
 * WebAccounts.auth}.
 *
 * - **GitHub by code**: the device flow of the GitEdit.md GitHub App, exactly as on the desktop (`@gitedit/git/hosts`),
 *   reaching github.com through the relay with TLS in this worker (github.com sends no CORS headers), so our servers
 *   never see a token. Its access token lasts 8 hours. With "Stay signed in on this browser" the refresh token is kept
 *   and the access token renewed 5 minutes before it ends (one tab at a time: a Web Lock, and the tab reads what
 *   another one renewed first, since GitHub's refresh tokens work once); without it the refresh token is dropped at
 *   once and the sign-in ends after 8 hours, or when the browser closes (a tab that finds the browser session new
 *   removes what was saved before it, `browser-session.ts`). With GitHub's public client id a refresh token works for anyone who has it,
 *   which is why keeping it is the user's choice. Personal access tokens stay until the user signs out.
 * - **Personal access tokens** for GitHub, GitLab.com, Bitbucket, Azure DevOps and Codeberg. GitHub's, GitLab's and
 *   Codeberg's are checked with the host (and name the account) before they are kept; Bitbucket's and Azure DevOps'
 *   cannot be checked from here and are kept as given.
 * - Everything is kept encrypted with the browser's non-extractable key (`@gitedit/platform-web` `openSecretStore`) and
 *   read again when another tab signs in or out (BroadcastChannel `accounts-changed`).
 */

/** The account calls the page makes (RPC over the accounts connection, `./protocol.ts`). */
export interface WebAccountsApi {
  status(provider: string): Promise<AccountStatus>;
  /** `github` with `device` (code) or `pat`; the other hosts with `pat`. */
  signIn(provider: string, o?: { method: 'device' | 'pat'; token?: string }, signal?: AbortSignal): Promise<AccountStatus>;
  signOut(provider: string): Promise<void>;
  /** "Stay signed in on this browser" for the GitHub sign-in by code that runs now. */
  setStaySignedIn(on: boolean): Promise<void>;
}

export interface WebAccountsEvents extends Record<string, unknown> {
  'account-changed': AccountStatus;
}

export interface WebAccounts {
  readonly api: WebAccountsApi;
  /** Every change of an account, made in this tab or another. Returns the unsubscribe. */
  onChange(listener: (status: AccountStatus) => void): () => void;
  /**
   * The headers git sends to `url` (HTTP Basic auth with the account's token), or `null` when no account is signed in
   * for its host. A GitHub token due for renewal is renewed first. Only for the exact host the token was made for.
   */
  auth(url: string): Promise<Readonly<Record<string, string>> | null>;
  /** The commit author the GitHub account suggests (its name or login, GitHub's no-reply address), or `null`. */
  identity(): Promise<{ readonly name: string; readonly email: string } | null>;
  dispose(): void;
}

export interface WebAccountsOptions {
  readonly secrets: SecretStore;
  readonly tabs?: TabChannel;
  /** Default `navigator.locks`; `null`: none (every renewal runs unguarded). */
  readonly locks?: LockManagerLike | null;
  /** github.com and the other git hosts, through the relay (loads the TLS client on first use). */
  readonly relayFetch: () => Promise<GitHubFetch>;
  /** `api.github.com`, which browsers may call directly. */
  readonly apiFetch: GitHubFetch;
  readonly app: GitHubAppConfig;
  /**
   * Test builds only (`VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN`): a local GitHub at this https origin, reached through the
   * relay for the device flow, its API (`<origin>/api`) and git; the GitHub account is used for that host instead.
   */
  readonly testGitHubOrigin?: string;
  /**
   * Whether this tab starts a new browser session (`browser-session.ts` `endsSessionSignIns`), asked once before the
   * sign-ins are first read: then a GitHub sign-in by code made without "Stay signed in" that was saved before `before`
   * has ended with the last session (F58 review, T1) and is removed. One saved later was made in this session by
   * another tab and stays (round 3 review, R3-5). `false` or absent: nothing is removed.
   *
   * The answer is about the moment the tab started, so with this rule the sign-ins are read at once when the accounts
   * are made, not when first asked: a first tab asked late took a sign-in another tab had made meanwhile for one of
   * the last session. `triedAt` is `null` for that read, and for a read tried again after one that failed (storage
   * trouble) the time the first try began (`now()`): other tabs may have signed in since.
   */
  readonly newBrowserSession?: (triedAt: number | null) => Promise<false | { readonly before: number }>;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  readonly log?: (message: string, err?: unknown) => void;
}

/** Renew this long before the access token ends (IMPLEMENTATION 3.10: ~5 min). */
const REFRESH_EARLY_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
const GITHUB = 'github';
const OTHER_HOSTS = ['gitlab', 'bitbucket', 'azure', 'codeberg'] as const satisfies readonly TokenHostId[];
const secretName = (id: TokenHostId) => `account:${id}`;
export const REFRESH_LOCK = 'gitedit:github-refresh';
/**
 * Web Lock around every write of the stored sign-ins and around "every sign-in gone, so remove the database": a tab
 * signing in must not write into a database another tab is removing (T2). Taken after REFRESH_LOCK, never before.
 */
export const SECRETS_LOCK = 'gitedit:secrets';

type Method = 'device' | 'pat';

interface GitHubAccount {
  readonly method: Method;
  readonly tokens: GitHubTokens;
  readonly profile: GitHubProfile;
  /** Device flow only: the refresh token is kept and used. */
  readonly stay: boolean;
}

/** A stored GitHub sign-in and when it was saved (`0` for a record without the time: older than any session). */
interface StoredGitHubAccount extends GitHubAccount {
  readonly savedAt: number;
}

interface HostAccount {
  readonly token: string;
  /** `''` for hosts whose tokens are not checked. */
  readonly login: string;
}

const defaultTimer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, Math.min(ms, 2 ** 31 - 1));
  return () => clearTimeout(t);
};

export function createWebAccounts(o: WebAccountsOptions): WebAccounts {
  const now = o.now ?? Date.now;
  const setTimer = o.setTimer ?? defaultTimer;
  const locks = o.locks === undefined ? (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks : o.locks;
  const testOrigin = o.testGitHubOrigin ? new URL(o.testGitHubOrigin) : null;
  const webBase = testOrigin ? testOrigin.origin : 'https://github.com';
  const apiBase = testOrigin ? `${testOrigin.origin}/api` : 'https://api.github.com';
  const hostNames: Partial<Record<TokenHostId, string>> = testOrigin ? { github: testOrigin.host } : {};
  const apiFetch = async (): Promise<GitHubFetch> => (testOrigin ? o.relayFetch() : o.apiFetch);
  const listeners = new Set<(s: AccountStatus) => void>();

  let github: GitHubAccount | null = null;
  const hosts = new Map<TokenHostId, HostAccount>();
  let pending: { readonly controller: AbortController; code?: { userCode: string; verificationUri: string }; stay: boolean } | null = null;
  let cancelTimer: (() => void) | null = null;
  let retryMs = RETRY_MS;
  let disposed = false;

  // ---- reading and writing the encrypted records ------------------------------------------------------------------

  async function readGitHub(): Promise<StoredGitHubAccount | null> {
    const raw = await o.secrets.get(secretName('github'));
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as {
        at?: unknown;
        method?: unknown;
        tokens?: Partial<Record<keyof GitHubTokens, unknown>>;
        profile?: Partial<Record<keyof GitHubProfile, unknown>>;
        stay?: unknown;
      };
      const t = v.tokens ?? {};
      const p = v.profile ?? {};
      if (typeof t.accessToken !== 'string' || !t.accessToken || typeof p.login !== 'string' || !p.login) return null;
      const method: Method = v.method === 'device' ? 'device' : 'pat';
      const stay = method === 'device' && v.stay === true;
      return {
        savedAt: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
        method,
        stay,
        tokens: {
          accessToken: t.accessToken,
          ...(typeof t.expiresAt === 'number' ? { expiresAt: t.expiresAt } : {}),
          ...(stay && typeof t.refreshToken === 'string' && t.refreshToken ? { refreshToken: t.refreshToken } : {}),
          ...(stay && typeof t.refreshExpiresAt === 'number' ? { refreshExpiresAt: t.refreshExpiresAt } : {}),
        },
        profile: {
          login: p.login,
          ...(typeof p.avatarUrl === 'string' ? { avatarUrl: p.avatarUrl } : {}),
          ...(typeof p.id === 'number' ? { id: p.id } : {}),
          ...(typeof p.name === 'string' ? { name: p.name } : {}),
        },
      };
    } catch {
      return null;
    }
  }

  async function readHost(id: TokenHostId): Promise<HostAccount | null> {
    const raw = await o.secrets.get(secretName(id));
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { token?: unknown; login?: unknown };
      return typeof v.token === 'string' && v.token ? { token: v.token, login: typeof v.login === 'string' ? v.login : '' } : null;
    } catch {
      return null;
    }
  }

  /**
   * The refresh token is written only when the user chose to stay signed in. `at` is when the record is written: a new
   * browser session ends a sign-in without "Stay signed in" that was saved before it started (`endSessionSignIn`).
   */
  const githubRecord = (a: GitHubAccount) =>
    JSON.stringify({
      at: now(),
      method: a.method,
      stay: a.stay,
      profile: a.profile,
      tokens: a.stay ? a.tokens : { accessToken: a.tokens.accessToken, ...(a.tokens.expiresAt !== undefined ? { expiresAt: a.tokens.expiresAt } : {}) },
    });

  // ---- state, change reports and the other tabs -------------------------------------------------------------------

  const githubView = (): AccountStatus => {
    if (pending)
      return {
        provider: GITHUB,
        state: 'signing-in',
        staySignedIn: pending.stay,
        ...(pending.code ? { userCode: pending.code.userCode, verificationUri: pending.code.verificationUri } : {}),
      };
    if (!github) return { provider: GITHUB, state: 'signed-out' };
    return {
      provider: GITHUB,
      state: 'signed-in',
      login: github.profile.login,
      ...(github.profile.avatarUrl ? { avatarUrl: github.profile.avatarUrl } : {}),
      method: github.method,
      ...(github.method === 'device' && o.app.installUrl ? { accessUrl: o.app.installUrl } : {}),
      ...(github.method === 'device' ? { staySignedIn: github.stay } : {}),
      ...(github.method === 'device' && !github.stay && github.tokens.expiresAt !== undefined ? { expiresAt: github.tokens.expiresAt } : {}),
    };
  };
  const hostView = (id: TokenHostId): AccountStatus => {
    const a = hosts.get(id);
    return a ? { provider: id, state: 'signed-in', login: a.login, method: 'pat' } : { provider: id, state: 'signed-out' };
  };
  const view = (provider: TokenHostId) => (provider === 'github' ? githubView() : hostView(provider));

  const emit = (s: AccountStatus) => {
    for (const l of listeners) {
      try {
        l(s);
      } catch (err) {
        o.log?.('an account listener failed', err);
      }
    }
    return s;
  };
  const tellTabs = () => {
    try {
      o.tabs?.post({ type: 'accounts-changed' });
    } catch (err) {
      o.log?.('the other tabs could not be told about the sign-in', err);
    }
  };

  /** Every change runs here, one at a time, so a sign-out never lands between a sign-in's write and its report. */
  let changes: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = changes.then(fn, fn);
    changes = run.catch(() => {});
    return run;
  }

  /** Runs `fn` holding SECRETS_LOCK in every tab (or unguarded without Web Locks). */
  const withSecretsLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!locks) return fn();
    let result!: T;
    await locks.request(SECRETS_LOCK, { mode: 'exclusive' }, async () => {
      result = await fn();
    });
    return result;
  };

  /** The last sign-in gone: the database goes too, key included, so the browser can drop its files (T2). */
  const wipeIfEmpty = (): Promise<void> =>
    serial(() =>
      withSecretsLock(async () => {
        if (github !== null || hosts.size > 0 || pending) return;
        const stored = await Promise.all([readGitHub(), ...OTHER_HOSTS.map((h) => readHost(h))]);
        if (stored.every((a) => a === null)) await o.secrets.wipe();
      }),
    ).catch((err: unknown) => o.log?.('the sign-in storage could not be removed', err));

  async function commitGitHub(next: GitHubAccount | null, opts: { tell?: boolean } = {}): Promise<AccountStatus> {
    await withSecretsLock(() => (next ? o.secrets.set(secretName('github'), githubRecord(next)) : o.secrets.delete(secretName('github'))));
    github = next;
    retryMs = RETRY_MS;
    schedule();
    if (opts.tell !== false) tellTabs();
    return emit(githubView());
  }

  async function commitHost(id: TokenHostId, next: HostAccount | null): Promise<AccountStatus> {
    await withSecretsLock(() => (next ? o.secrets.set(secretName(id), JSON.stringify(next)) : o.secrets.delete(secretName(id))));
    if (next) hosts.set(id, next);
    else hosts.delete(id);
    tellTabs();
    return emit(hostView(id));
  }

  /** Reads every stored account (once at start; again when another tab changed one). */
  let loaded: Promise<void> | null = null;
  const load = (): Promise<void> => {
    // A first read that failed (storage trouble) is tried again on the next call.
    // In the queue of changes, so a retried read never lands between a sign-in's write and its report.
    loaded ??= serial(() => reload()).then(async (ok) => {
      if (!ok) loaded = null;
      else if (ended) {
        ended = false;
        await wipeIfEmpty();
      }
    });
    return loaded;
  };
  /** Asked once: a sign-in the user chose not to keep ends with the browser session. */
  let sessionChecked = false;
  /** When that was first tried: a try that failed is made again later, and is then no longer the tab's start. */
  let sessionTriedAt: number | null = null;
  /** Whether endSessionSignIn removed a sign-in, so that the start checks for an empty database afterwards. */
  let ended = false;
  async function endSessionSignIn(): Promise<void> {
    if (sessionChecked || !o.newBrowserSession) return;
    const triedAt = sessionTriedAt;
    sessionTriedAt ??= now();
    const ends = await o.newBrowserSession(triedAt);
    if (ends) {
      // Read and delete under the lock: a sign-in another tab writes meanwhile is never the one that goes.
      const removed = await withSecretsLock(async () => {
        const stored = await readGitHub();
        if (stored?.method !== 'device' || stored.stay) return false;
        // Saved in this browser session (by another tab, before this one first looked): not the last session's. A
        // time that has not come yet is no such sign-in: the clock was set back since it was saved.
        if (stored.savedAt >= ends.before && stored.savedAt <= now()) return false;
        await o.secrets.delete(secretName('github'));
        return true;
      });
      if (removed) {
        // Other open tabs (of an earlier session restored by the browser) drop it too; the database may now be empty.
        tellTabs();
        ended = true;
      }
    }
    sessionChecked = true;
  }

  async function reload(report = false): Promise<boolean> {
    try {
      await endSessionSignIn();
      const before = { github: JSON.stringify(githubView()), hosts: OTHER_HOSTS.map((h) => JSON.stringify(hostView(h))) };
      github = await readGitHub();
      for (const id of OTHER_HOSTS) {
        const a = await readHost(id);
        if (a) hosts.set(id, a);
        else hosts.delete(id);
      }
      expireIfDue();
      schedule();
      if (report) {
        if (JSON.stringify(githubView()) !== before.github) emit(githubView());
        OTHER_HOSTS.forEach((h, i) => {
          if (JSON.stringify(hostView(h)) !== before.hosts[i]) emit(hostView(h));
        });
      }
      return true;
    } catch (err) {
      o.log?.('the sign-ins could not be read', err);
      return false;
    }
  }
  const offTabs = o.tabs?.subscribe((m) => {
    if (m.type === 'accounts-changed' && !disposed) void load().then(() => serial(() => reload(true)));
  });

  // ---- expiry and renewal -----------------------------------------------------------------------------------------

  /** A sign-in that cannot renew itself ends with its access token. */
  function expireIfDue(): boolean {
    const a = github;
    if (!a || a.method !== 'device' || a.tokens.expiresAt === undefined || a.tokens.expiresAt > now()) return false;
    if (a.stay && a.tokens.refreshToken) return false;
    github = null;
    stopTimer();
    // Only the expired record: another tab may have signed in again since this one last read it; then that sign-in is
    // this tab's too. Read and delete under the lock, so a sign-in written in between is never the one that goes.
    void serial(async () => {
      if (github !== null || disposed) return;
      const stored = await withSecretsLock(async () => {
        const s = await readGitHub();
        if (s?.tokens.accessToken !== a.tokens.accessToken) return s;
        await o.secrets.delete(secretName('github'));
        return null;
      });
      if (!stored) return;
      github = stored;
      expireIfDue();
      schedule();
      emit(githubView());
    }).catch((err: unknown) => o.log?.('the expired GitHub sign-in could not be removed', err));
    return true;
  }

  const refreshDue = (a: GitHubAccount | null): number | null =>
    a && a.method === 'device' && a.stay && a.tokens.refreshToken && a.tokens.expiresAt !== undefined ? a.tokens.expiresAt - REFRESH_EARLY_MS : null;

  function stopTimer() {
    cancelTimer?.();
    cancelTimer = null;
  }

  function schedule(delay?: number) {
    stopTimer();
    if (disposed || !github) return;
    const due = refreshDue(github);
    if (due !== null) {
      cancelTimer = setTimer(() => void refresh(), Math.max(0, delay ?? due - now()));
      return;
    }
    // Without renewal the sign-in ends with its token: say so when it does.
    const end = github.method === 'device' ? github.tokens.expiresAt : undefined;
    if (end !== undefined)
      cancelTimer = setTimer(
        () => {
          if (expireIfDue()) emit(githubView());
        },
        Math.max(0, end - now()),
      );
  }

  /** Runs `fn` holding the renewal lock of every tab (or unguarded without Web Locks). */
  const withRefreshLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!locks) return fn();
    let result!: T;
    await locks.request(REFRESH_LOCK, { mode: 'exclusive' }, async () => {
      result = await fn();
    });
    return result;
  };

  let refreshing: Promise<void> | null = null;
  /** Renews the access token (one at a time, across tabs). Never rejects. */
  function refresh(): Promise<void> {
    refreshing ??= (async () => {
      const a = github;
      if (!a?.tokens.refreshToken || disposed) return;
      try {
        await withRefreshLock(async () => {
          // Another tab may have changed the sign-in meanwhile: renewed it (GitHub's refresh tokens work once), signed
          // out or signed in again. Then what it stored is the sign-in, and renewing ours would undo its change.
          const stored = await readGitHub();
          if (github !== a || disposed) return;
          if (stored?.tokens.accessToken !== a.tokens.accessToken) {
            github = stored;
            retryMs = RETRY_MS;
            schedule();
            emit(githubView());
            return;
          }
          if (a.tokens.refreshExpiresAt !== undefined && a.tokens.refreshExpiresAt <= now())
            throw new GitEditError('AUTH_FAILED', 'Your GitHub sign-in has expired.', { details: { reason: 'refresh' } });
          const tokens = await refreshGitHubToken({ fetch: await o.relayFetch(), app: o.app, refreshToken: a.tokens.refreshToken!, now, base: webBase });
          await serial(async () => {
            if (github !== a || disposed) return;
            await commitGitHub({ ...a, tokens });
          });
        });
      } catch (err) {
        if (github !== a || disposed) return;
        if (isGitEditError(err, 'AUTH_FAILED')) {
          o.log?.('the GitHub sign-in expired; signed out', err);
          await serial(async () => {
            if (github === a && !disposed) await commitGitHub(null);
          }).catch((e: unknown) => o.log?.('the expired GitHub sign-in could not be removed', e));
          return;
        }
        // Offline or GitHub having trouble: the token is good until it ends; try again later.
        o.log?.('the GitHub sign-in could not be renewed; trying again', err);
        schedule(retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      }
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  // ---- sign-in ----------------------------------------------------------------------------------------------------

  const providerOf = (provider: string): TokenHostId => {
    if (!isTokenHostId(provider)) throw new GitEditError('INVALID_ARGUMENT', `GitEdit.md cannot sign in to "${String(provider).slice(0, 40)}".`);
    return provider;
  };

  async function signInGitHubWithToken(input: unknown): Promise<AccountStatus> {
    const token = cleanToken(input, 'GitHub');
    const profile = await checkGitHubToken({ fetch: await apiFetch(), token, apiBase });
    pending?.controller.abort();
    pending = null;
    return serial(() => commitGitHub({ method: 'pat', tokens: { accessToken: token }, profile, stay: false }));
  }

  async function signInWithCode(signal?: AbortSignal): Promise<AccountStatus> {
    if (!o.app.clientId) throw new GitEditError('UNSUPPORTED', 'Signing in to GitHub by code is not set up in this build. Use a personal access token.');
    const stay = pending?.stay ?? false;
    pending?.controller.abort();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    const mine: NonNullable<typeof pending> = { controller, stay };
    pending = mine;
    emit(githubView());
    try {
      const tokens = await runDeviceFlow({
        fetch: await o.relayFetch(),
        app: o.app,
        signal: controller.signal,
        now,
        sleep: o.sleep ?? defaultSleep,
        base: webBase,
        onCode: (code) => {
          if (pending !== mine) return;
          mine.code = code;
          emit(githubView());
        },
      });
      if (controller.signal.aborted) throw new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.');
      const profile = await checkGitHubToken({ fetch: await apiFetch(), token: tokens.accessToken, apiBase, signal: controller.signal });
      return await serial(async () => {
        if (controller.signal.aborted || disposed) throw new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.');
        if (pending === mine) pending = null;
        // The choice as it stands when the code was entered; without it the refresh token is dropped here.
        return commitGitHub({ method: 'device', tokens, profile, stay: mine.stay });
      });
    } catch (err) {
      if (pending === mine) {
        pending = null;
        emit(githubView());
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function signInToHost(id: TokenHostId, input: unknown): Promise<AccountStatus> {
    const h = tokenHost(id);
    const token = cleanToken(input, h.name);
    const login = h.checked ? (await checkHostToken({ fetch: await o.relayFetch(), id, token })).login : '';
    return serial(() => commitHost(id, { token, login }));
  }

  const api: WebAccountsApi = {
    async status(provider) {
      await load();
      expireIfDue();
      return view(providerOf(provider));
    },
    async signIn(provider, opts, signal) {
      await load();
      const id = providerOf(provider);
      if (id === 'github') return opts?.method === 'pat' ? signInGitHubWithToken(opts.token) : signInWithCode(signal);
      if (opts?.method !== 'pat') throw new GitEditError('UNSUPPORTED', `${tokenHost(id).name} signs in with a personal access token.`);
      return signInToHost(id, opts.token);
    },
    async signOut(provider) {
      await load();
      const id = providerOf(provider);
      if (id !== 'github') {
        await serial(() => commitHost(id, null));
      } else {
        pending?.controller.abort();
        pending = null;
        // Under the renewal lock: a renewal running in another tab must not write the sign-in back afterwards (T3).
        await withRefreshLock(() => serial(() => commitGitHub(null)));
      }
      await wipeIfEmpty();
    },
    async setStaySignedIn(on) {
      await load();
      if (pending) {
        pending.stay = on === true;
        emit(githubView());
      }
    },
  };

  // With the browser session's rule, the first read is the tab's start, not the first question (see the option).
  if (o.newBrowserSession) void load();

  return {
    api,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async auth(url) {
      await load();
      const id = tokenHostOfUrl(url, hostNames);
      if (!id) return null;
      if (id !== 'github') {
        const a = hosts.get(id);
        return a ? basicAuthHeaders(gitUserName(id, a.login), a.token) : null;
      }
      const due = refreshDue(github);
      if (due !== null && due <= now()) await refresh();
      if (expireIfDue()) emit(githubView());
      return github ? basicAuthHeaders(gitUserName('github', github.profile.login), github.tokens.accessToken) : null;
    },
    async identity() {
      await load();
      const p = github?.profile;
      if (!p) return null;
      const email = p.id !== undefined ? `${p.id}+${p.login}@users.noreply.github.com` : `${p.login}@users.noreply.github.com`;
      return { name: p.name ?? p.login, email };
    },
    dispose() {
      disposed = true;
      stopTimer();
      offTabs?.();
      pending?.controller.abort();
      listeners.clear();
    },
  };
}
