import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitEditError, isGitEditError, type AccountStatus } from '@gitedit/platform';
import type { SafeStorageLike } from './ai-key';
import { defaultSleep, refreshGitHubToken, runDeviceFlow, type GitHubAppConfig, type GitHubFetch, type GitHubTokens } from './github-device-flow';

/**
 * The GitHub account (FR-REPO-03). Two ways in:
 * - **Browser sign-in** (F3, D-14, IMPLEMENTATION 3.10): the device flow of the GitEdit.md GitHub App
 *   (`github-device-flow.ts`). While it runs the account is `signing-in` with the code the user enters on GitHub. Its
 *   access token expires after 8 hours; main refreshes it 5 minutes before that (and at start and on wake from sleep
 *   when it is due) and hands the new one to the host. When GitHub no longer takes the refresh token, the account is
 *   signed out.
 * - **Personal access token** the user pastes into "Sign in to GitHub".
 *
 * Main checks the token with GitHub (`GET /user`, which also names the login), keeps it encrypted with the OS keychain
 * (Electron `safeStorage`) in `<dir>/github.bin` (a PAT as it is, browser sign-in tokens as JSON) with the login, avatar
 * and method in `<dir>/github.json`, and hands it to the host, which answers git's username and password prompts for
 * github.com with it (and erases it from git's credential helpers after that git command and on sign-out, so it is
 * kept nowhere else). Renderers see the account state only, never a token; every window gets each change (`onChange`,
 * main's `account-changed`). Where the keychain is not usable (Linux without a secret service), the token is kept in
 * memory for this run only.
 */
export interface GitHubAccountStore {
  /** Reads the stored token, refreshes it when it is due and hands it to the host (app start, host restart). */
  load(): Promise<void>;
  status(): Promise<AccountStatus>;
  /** `INVALID_ARGUMENT` (not a token), `AUTH_FAILED` (GitHub refused it), `NETWORK`. Nothing is kept on failure. */
  signIn(token: string): Promise<AccountStatus>;
  /**
   * Browser sign-in (device flow): reports `signing-in` with the user code to every window, and resolves once the user
   * entered it on GitHub. One at a time: a new one cancels the one before. `UNSUPPORTED` when this build has no GitHub
   * App; `AUTH_FAILED` (declined on GitHub, the code expired), `CONFIG_INVALID`, `NETWORK`, `CANCELLED` (the signal).
   */
  signInWithBrowser(signal?: AbortSignal): Promise<AccountStatus>;
  signOut(): Promise<void>;
  /** The computer woke from sleep: a refresh that came due meanwhile runs now. */
  wake(): void;
  /** Stops the refresh timer (app quit, tests). */
  dispose(): void;
}

export interface GitHubAccountOptions {
  /** `<userData>/accounts`. */
  readonly dir: string;
  readonly safeStorage: SafeStorageLike;
  /** Electron's `net.fetch` (the system proxy settings apply); a plain `fetch` in tests. */
  readonly fetch: GitHubFetch;
  readonly toHost: (account: { readonly token: string; readonly login: string } | null) => Promise<void>;
  /** A sign-in or sign-out changed the account (main tells every window: `account-changed`). */
  readonly onChange?: (status: AccountStatus) => void;
  readonly log?: (message: string, err?: unknown) => void;
  /** The GitEdit.md GitHub App (`github-app.ts`); without a client ID only tokens can sign in. */
  readonly app?: GitHubAppConfig;
  /** Base of the GitHub API (tests). */
  readonly apiBase?: string;
  /** Base of github.com for the device flow (tests). */
  readonly webBase?: string;
  /** Clock and timers (tests). */
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
}

/** Tokens are at most a few hundred characters (fine-grained ones about 93). */
const MAX_TOKEN = 512;
const PROVIDER = 'github';
const CHECK_MS = 20_000;
/** Refresh this long before the access token expires (IMPLEMENTATION 3.10: ~5 min). */
const REFRESH_EARLY_MS = 5 * 60_000;
/** After a refresh that could not reach GitHub, doubling up to {@link RETRY_MAX_MS}. */
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;

type Method = 'pat' | 'device';

interface Profile {
  readonly login: string;
  readonly avatarUrl?: string;
}

interface Account {
  readonly tokens: GitHubTokens;
  readonly profile: Profile;
  readonly method: Method;
}

const defaultTimer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, Math.min(ms, 2 ** 31 - 1));
  return () => clearTimeout(t);
};

export function createGitHubAccountStore(o: GitHubAccountOptions): GitHubAccountStore {
  const tokenFile = join(o.dir, 'github.bin');
  const profileFile = join(o.dir, 'github.json');
  const now = o.now ?? Date.now;
  const setTimer = o.setTimer ?? defaultTimer;
  const app: GitHubAppConfig = o.app ?? { clientId: '' };
  let account: Account | null = null;
  let loaded: Promise<void> | null = null;
  /** The browser sign-in running now and the code it shows. */
  let pending: { readonly controller: AbortController; code?: { userCode: string; verificationUri: string } } | null = null;
  let cancelTimer: (() => void) | null = null;
  let refreshing: Promise<void> | null = null;
  let disposed = false;

  const secure = () => o.safeStorage.isEncryptionAvailable() && o.safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
  const view = (): AccountStatus => {
    if (pending)
      return {
        provider: PROVIDER,
        state: 'signing-in',
        ...(pending.code ? { userCode: pending.code.userCode, verificationUri: pending.code.verificationUri } : {}),
      };
    return account
      ? {
          provider: PROVIDER,
          state: 'signed-in',
          login: account.profile.login,
          ...(account.profile.avatarUrl ? { avatarUrl: account.profile.avatarUrl } : {}),
          method: account.method,
          ...(account.method === 'device' && app.installUrl ? { accessUrl: app.installUrl } : {}),
        }
      : { provider: PROVIDER, state: 'signed-out' };
  };
  const toHost = () => o.toHost(account ? { token: account.tokens.accessToken, login: account.profile.login } : null);
  /** The new state to `onChange`, which never fails the sign-in or sign-out. */
  const changed = (s: AccountStatus) => {
    try {
      o.onChange?.(s);
    } catch (err) {
      o.log?.('the windows could not be told about the GitHub sign-in', err);
    }
    return s;
  };

  async function save(a: Account): Promise<void> {
    if (!secure()) return;
    await mkdir(o.dir, { recursive: true, mode: 0o700 });
    // A token as it is (personal access tokens, and every file before browser sign-in); browser sign-in keeps its
    // refresh token and expiry times with it, as JSON (no token starts with `{`).
    const secret = a.method === 'pat' ? a.tokens.accessToken : JSON.stringify(a.tokens);
    await writeFile(tokenFile, o.safeStorage.encryptString(secret), { mode: 0o600 });
    await writeFile(profileFile, JSON.stringify({ ...a.profile, method: a.method }), { mode: 0o600 });
  }

  /**
   * Every change of the account runs here, one at a time (a sign-in, a sign-out, a refresh), so a sign-out can never
   * land between a save's file writes and be undone by them, and the two files always belong to one account.
   */
  let changes: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = changes.then(fn, fn);
    changes = run.catch(() => {});
    return run;
  }

  /** Makes `next` the account (`null`: signed out): kept or removed, handed to the host, refreshed when due, told. */
  async function commit(next: Account | null): Promise<AccountStatus> {
    if (next) await save(next);
    else {
      await rm(tokenFile, { force: true });
      await rm(profileFile, { force: true });
    }
    account = next;
    retryMs = RETRY_MS;
    await toHost();
    schedule();
    return changed(view());
  }

  function stopTimer() {
    cancelTimer?.();
    cancelTimer = null;
  }

  /** When the access token should be refreshed: `null` when it does not expire or cannot be refreshed. */
  const refreshDue = (a: Account | null): number | null =>
    a && a.method === 'device' && a.tokens.expiresAt !== undefined && a.tokens.refreshToken ? a.tokens.expiresAt - REFRESH_EARLY_MS : null;

  function schedule(delay?: number) {
    stopTimer();
    if (disposed) return;
    const due = refreshDue(account);
    if (due === null) return;
    cancelTimer = setTimer(() => void refresh(), Math.max(0, delay ?? due - now()));
  }

  /** The wait before the next try after a refresh failed (doubles up to {@link RETRY_MAX_MS}). */
  let retryMs = RETRY_MS;

  /** Refreshes the access token (one at a time). Never rejects: a failure is logged and handled here. */
  function refresh(): Promise<void> {
    refreshing ??= (async () => {
      const a = account;
      if (!a?.tokens.refreshToken || disposed) return;
      try {
        if (a.tokens.refreshExpiresAt !== undefined && a.tokens.refreshExpiresAt <= now())
          throw new GitEditError('AUTH_FAILED', 'Your GitHub sign-in has expired.', { details: { reason: 'refresh' } });
        const tokens = await refreshGitHubToken({
          fetch: o.fetch,
          app,
          refreshToken: a.tokens.refreshToken,
          now,
          ...(o.webBase ? { base: o.webBase } : {}),
        });
        await serial(async () => {
          // Signed out or in again meanwhile, or the app quits: that stays.
          if (account !== a || disposed) return;
          await commit({ ...a, tokens });
        });
      } catch (err) {
        if (account !== a || disposed) return;
        if (isGitEditError(err, 'AUTH_FAILED')) {
          // GitHub no longer takes the refresh token (6 months passed, or the app was revoked): sign in again.
          o.log?.('the GitHub sign-in expired; signed out', err);
          await serial(async () => {
            if (account === a && !disposed) await commit(null);
          }).catch((e: unknown) => o.log?.('the expired GitHub sign-in could not be removed', e));
          return;
        }
        // Offline, GitHub having trouble, or an answer we do not know: the token is good until it expires, and the
        // refresh token may still be; try again later.
        o.log?.('the GitHub sign-in could not be refreshed; trying again', err);
        schedule(retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      }
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  /** Reads the stored account (once); never refreshes. */
  const read = (): Promise<void> => {
    loaded ??= (async () => {
      try {
        if (secure()) {
          const secret = o.safeStorage.decryptString(await readFile(tokenFile));
          const profile = JSON.parse(await readFile(profileFile, 'utf8')) as Partial<Profile> & { method?: unknown };
          const method: Method = profile.method === 'device' ? 'device' : 'pat';
          const tokens = method === 'device' ? storedTokens(secret) : secret ? { accessToken: secret } : null;
          if (tokens && typeof profile.login === 'string')
            account = {
              tokens,
              method,
              profile: { login: profile.login, ...(typeof profile.avatarUrl === 'string' ? { avatarUrl: profile.avatarUrl } : {}) },
            };
        }
      } catch (err) {
        // None stored yet, or unreadable (another user's keychain): signed out.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') o.log?.('the GitHub sign-in could not be read', err);
      }
    })();
    return loaded;
  };

  const load = async (): Promise<void> => {
    await read();
    // An access token that expired while the app was closed is refreshed before git gets it (the windows already see
    // the account: `status` does not wait for this).
    const due = refreshDue(account);
    if (due !== null && due <= now()) await refresh();
    else if (!cancelTimer) schedule();
    await toHost();
  };

  async function check(token: string): Promise<Profile> {
    let res: Awaited<ReturnType<GitHubFetch>>;
    try {
      res = await o.fetch(`${o.apiBase ?? 'https://api.github.com'}/user`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'GitEdit.md',
        },
        signal: AbortSignal.timeout(CHECK_MS),
      });
    } catch {
      throw new GitEditError('NETWORK', 'GitHub can’t be reached. Check your connection and try again.');
    }
    if (res.status === 401) throw new GitEditError('AUTH_FAILED', 'GitHub did not accept this token. It may have expired or been revoked; create a new one.');
    if (res.status === 403)
      throw new GitEditError('AUTH_FAILED', 'GitHub refused this token right now (a rate limit or an organization policy). Try again later.');
    if (!res.ok) throw new GitEditError('NETWORK', `GitHub answered ${res.status}. Try again later.`);
    const user = (await res.json().catch(() => null)) as { login?: unknown; avatar_url?: unknown } | null;
    if (!user || typeof user.login !== 'string' || !user.login) throw new GitEditError('AUTH_FAILED', 'GitHub did not say whose token this is.');
    return { login: user.login, ...(typeof user.avatar_url === 'string' && user.avatar_url.startsWith('https://') ? { avatarUrl: user.avatar_url } : {}) };
  }

  /** Makes `next` the account, after any change already running. */
  const use = (next: Account): Promise<AccountStatus> => serial(() => commit(next));

  return {
    load,
    async status() {
      await read();
      return view();
    },
    async signIn(input) {
      await read();
      const token = typeof input === 'string' ? input.trim() : '';
      if (!token || token.length > MAX_TOKEN || /\s/.test(token)) throw new GitEditError('INVALID_ARGUMENT', 'Paste a GitHub personal access token.');
      const profile = await check(token);
      // A browser sign-in still running ends: the token is the account now.
      pending?.controller.abort();
      pending = null;
      return use({ tokens: { accessToken: token }, profile, method: 'pat' });
    },
    async signInWithBrowser(signal) {
      await read();
      if (!app.clientId) throw new GitEditError('UNSUPPORTED', 'Signing in to GitHub in the browser is not set up in this build. Use a personal access token.');
      pending?.controller.abort();
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) controller.abort();
      const mine: NonNullable<typeof pending> = { controller };
      pending = mine;
      try {
        const tokens = await runDeviceFlow({
          fetch: o.fetch,
          app,
          signal: controller.signal,
          now,
          sleep: o.sleep ?? defaultSleep,
          ...(o.webBase ? { base: o.webBase } : {}),
          onCode: (code) => {
            if (pending !== mine) return;
            mine.code = code;
            changed(view());
          },
        });
        if (controller.signal.aborted) throw new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.');
        const profile = await check(tokens.accessToken);
        // In line with the other changes: a sign-out (or a token) that came first cancels this one.
        return await serial(async () => {
          if (controller.signal.aborted || disposed) throw new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.');
          if (pending === mine) pending = null;
          return commit({ tokens, profile, method: 'device' });
        });
      } catch (err) {
        // A newer sign-in took over: it reports its own state.
        if (pending === mine) {
          pending = null;
          changed(view());
        }
        throw err;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
    async signOut() {
      await read();
      pending?.controller.abort();
      pending = null;
      await serial(() => commit(null));
    },
    wake() {
      if (!loaded || disposed) return;
      const due = refreshDue(account);
      if (due !== null && due <= now()) void refresh();
      else schedule();
    },
    dispose() {
      disposed = true;
      stopTimer();
      pending?.controller.abort();
    },
  };
}

/** The browser sign-in's tokens as {@link save} wrote them; `null` when they cannot be read. */
function storedTokens(secret: string): GitHubTokens | null {
  try {
    const v = JSON.parse(secret) as Partial<Record<keyof GitHubTokens, unknown>>;
    if (typeof v.accessToken !== 'string' || !v.accessToken) return null;
    return {
      accessToken: v.accessToken,
      ...(typeof v.expiresAt === 'number' ? { expiresAt: v.expiresAt } : {}),
      ...(typeof v.refreshToken === 'string' && v.refreshToken ? { refreshToken: v.refreshToken } : {}),
      ...(typeof v.refreshExpiresAt === 'number' ? { refreshExpiresAt: v.refreshExpiresAt } : {}),
    };
  } catch {
    return null;
  }
}
