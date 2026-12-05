import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitEditError, type AccountStatus } from '@gitedit/platform';
import type { SafeStorageLike } from './ai-key';

/**
 * The GitHub account (FR-REPO-03): a personal access token the user enters in "Sign in to GitHub" (the device flow is
 * not part of the MVP). Main checks it with GitHub (`GET /user`, which also names the login), keeps it encrypted with
 * the OS keychain (Electron `safeStorage`) in `<dir>/github.bin` with the login and avatar in `<dir>/github.json`, and
 * hands it to the host, which answers git's username and password prompts for github.com with it (and erases it from
 * git's credential helpers after that git command and on sign-out, so it is kept nowhere else). Renderers see the
 * account state only, never the token; every window gets each change (`onChange`, main's `account-changed`). Where
 * the keychain is not usable (Linux without a secret service), the token is kept in memory for this run only.
 */
export interface GitHubAccountStore {
  /** Reads the stored token and hands it to the host (app start, host restart). */
  load(): Promise<void>;
  status(): Promise<AccountStatus>;
  /** `INVALID_ARGUMENT` (not a token), `AUTH_FAILED` (GitHub refused it), `NETWORK`. Nothing is kept on failure. */
  signIn(token: string): Promise<AccountStatus>;
  signOut(): Promise<void>;
}

export interface GitHubAccountOptions {
  /** `<userData>/accounts`. */
  readonly dir: string;
  readonly safeStorage: SafeStorageLike;
  /** Electron's `net.fetch` (the system proxy settings apply); a plain `fetch` in tests. */
  readonly fetch: (
    url: string,
    init: { readonly headers: Readonly<Record<string, string>>; readonly signal?: AbortSignal },
  ) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    json(): Promise<unknown>;
  }>;
  readonly toHost: (account: { readonly token: string; readonly login: string } | null) => Promise<void>;
  /** A sign-in or sign-out changed the account (main tells every window: `account-changed`). */
  readonly onChange?: (status: AccountStatus) => void;
  readonly log?: (message: string, err?: unknown) => void;
  /** Base of the GitHub API (tests). */
  readonly apiBase?: string;
}

/** Tokens are at most a few hundred characters (fine-grained ones about 93). */
const MAX_TOKEN = 512;
const PROVIDER = 'github';
const CHECK_MS = 20_000;

interface Profile {
  readonly login: string;
  readonly avatarUrl?: string;
}

export function createGitHubAccountStore(o: GitHubAccountOptions): GitHubAccountStore {
  const tokenFile = join(o.dir, 'github.bin');
  const profileFile = join(o.dir, 'github.json');
  let account: { token: string; profile: Profile } | null = null;
  let loaded: Promise<void> | null = null;

  const secure = () => o.safeStorage.isEncryptionAvailable() && o.safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
  const view = (): AccountStatus =>
    account
      ? {
          provider: PROVIDER,
          state: 'signed-in',
          login: account.profile.login,
          ...(account.profile.avatarUrl ? { avatarUrl: account.profile.avatarUrl } : {}),
          method: 'pat',
        }
      : { provider: PROVIDER, state: 'signed-out' };
  const toHost = () => o.toHost(account ? { token: account.token, login: account.profile.login } : null);
  /** The new state to `onChange`, which never fails the sign-in or sign-out. */
  const changed = (s: AccountStatus) => {
    try {
      o.onChange?.(s);
    } catch (err) {
      o.log?.('the windows could not be told about the GitHub sign-in', err);
    }
    return s;
  };

  const load = (): Promise<void> => {
    loaded ??= (async () => {
      try {
        if (secure()) {
          const token = o.safeStorage.decryptString(await readFile(tokenFile));
          const profile = JSON.parse(await readFile(profileFile, 'utf8')) as Partial<Profile>;
          if (token && typeof profile.login === 'string')
            account = { token, profile: { login: profile.login, ...(typeof profile.avatarUrl === 'string' ? { avatarUrl: profile.avatarUrl } : {}) } };
        }
      } catch (err) {
        // None stored yet, or unreadable (another user's keychain): signed out.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') o.log?.('the GitHub sign-in could not be read', err);
      }
    })();
    return loaded.then(() => toHost());
  };

  async function check(token: string): Promise<Profile> {
    let res: Awaited<ReturnType<GitHubAccountOptions['fetch']>>;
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

  return {
    load,
    async status() {
      await load();
      return view();
    },
    async signIn(input) {
      await load();
      const token = typeof input === 'string' ? input.trim() : '';
      if (!token || token.length > MAX_TOKEN || /\s/.test(token)) throw new GitEditError('INVALID_ARGUMENT', 'Paste a GitHub personal access token.');
      const profile = await check(token);
      if (secure()) {
        await mkdir(o.dir, { recursive: true, mode: 0o700 });
        await writeFile(tokenFile, o.safeStorage.encryptString(token), { mode: 0o600 });
        await writeFile(profileFile, JSON.stringify(profile), { mode: 0o600 });
      }
      account = { token, profile };
      await toHost();
      return changed(view());
    },
    async signOut() {
      await load();
      account = null;
      await rm(tokenFile, { force: true });
      await rm(profileFile, { force: true });
      await toHost();
      changed(view());
    },
  };
}
