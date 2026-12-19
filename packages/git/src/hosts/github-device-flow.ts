import { GitEditError, isGitEditError, throwIfAborted } from '@gitedit/platform';

/**
 * GitHub's OAuth device flow for the GitEdit.md GitHub App (FR-REPO-03, D-14, D-60, IMPLEMENTATION 3.10): no server and
 * no client secret. The app asks `github.com/login/device/code` for a user code, the user enters it at
 * `github.com/login/device`, and the app polls `github.com/login/oauth/access_token` until GitHub hands out the token,
 * honouring `interval` and `slow_down`. The desktop runs it in Electron's main process over `net.fetch`, the web app in
 * its repo worker over the relay with TLS in the browser (`@gitedit/tls` `createRelayHttp().fetch`), since github.com
 * sends no CORS headers. A GitHub App with expiring user tokens answers with an 8 h access token and a
 * 6 month refresh token; refreshing a device-flow token needs no secret either ({@link refreshGitHubToken}).
 *
 * Every function rejects `GitEditError`s: `NETWORK` (GitHub could not be reached or answered an unexpected status),
 * `AUTH_FAILED` (the user declined, the code expired, the refresh token is no longer valid), `CONFIG_INVALID` (the app
 * is not set up for the device flow), `CANCELLED` (the signal).
 */

/** The response shape of {@link GitHubFetch}: what `net.fetch`, `fetch` and the relay's `fetch` all give. */
export interface GitHubResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/**
 * Electron's `net.fetch` on the desktop (the system proxy settings apply), the relay's `fetch` in the web app's repo
 * worker (`@gitedit/tls`), a fake in tests.
 */
export type GitHubFetch = (
  url: string,
  init: {
    readonly method?: 'GET' | 'POST';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<GitHubResponse>;

/** The registered GitHub App (`GITHUB_APP_CLIENT_ID` in `./github-app.ts`). */
export interface GitHubAppConfig {
  /** The app's public client ID (`Iv…`); `''` when this build has none (browser sign-in is then unavailable). */
  readonly clientId: string;
  /** Where the user chooses the repositories the app may reach (`https://github.com/apps/<slug>/installations/new`). */
  readonly installUrl?: string;
}

/** What the user enters on GitHub. */
export interface DeviceCode {
  readonly userCode: string;
  /** `https://github.com/login/device` (only https URLs on github.com are accepted). */
  readonly verificationUri: string;
}

/** A user access token with its refresh token (both absent for an app without expiring tokens). */
export interface GitHubTokens {
  readonly accessToken: string;
  /** When the access token expires (ms since the epoch); absent: it does not expire. */
  readonly expiresAt?: number;
  readonly refreshToken?: string;
  /** When the refresh token expires (ms since the epoch). */
  readonly refreshExpiresAt?: number;
}

export interface DeviceFlowOptions {
  readonly fetch: GitHubFetch;
  readonly app: GitHubAppConfig;
  /** Shown to the user as soon as GitHub gave it (the caller reports the `signing-in` state). */
  readonly onCode: (code: DeviceCode) => void;
  readonly signal?: AbortSignal;
  /** `https://github.com` (tests). */
  readonly base?: string;
  /** Waits between polls; rejects when the signal aborts (tests pass one that does not really wait). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

const REQUEST_MS = 20_000;
/** RFC 8628: 5 s when the server names no interval, and 5 s more on every `slow_down`. */
const DEFAULT_INTERVAL_S = 5;
const SLOW_DOWN_S = 5;
/** Never poll faster than this, whatever the answer says. */
const MIN_INTERVAL_S = 1;
/** A `slow_down` asking for more than this is GitHub having trouble: keep to it. */
const MAX_INTERVAL_S = 60;
/** GitHub's codes last 15 minutes. */
const DEFAULT_EXPIRES_S = 900;
/** Token and code values are short ASCII (GitHub's tokens about 40–100 characters). */
const TOKEN_RE = /^[\x21-\x7e]{1,512}$/;
const USER_CODE_RE = /^[A-Z0-9-]{4,32}$/i;

export const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(cancelled());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const cancelled = () => new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.');

/**
 * Runs the device flow to the end: resolves with the tokens once the user entered the code on GitHub. Rejects
 * `AUTH_FAILED` when the user declined or the code expired (a new sign-in asks for a new code).
 */
export async function runDeviceFlow(o: DeviceFlowOptions): Promise<GitHubTokens> {
  if (!o.app.clientId) throw new GitEditError('UNSUPPORTED', 'Signing in to GitHub in the browser is not set up in this build. Use a personal access token.');
  const base = o.base ?? 'https://github.com';
  const sleep = o.sleep ?? defaultSleep;
  const now = o.now ?? Date.now;
  throwIfAbortedAsCancel(o.signal);

  const code = await post(o.fetch, `${base}/login/device/code`, { client_id: o.app.clientId }, o.signal);
  if (typeof code['error'] === 'string') throw flowError(code['error'], code);
  const deviceCode = code['device_code'];
  const userCode = code['user_code'];
  const verificationUri = code['verification_uri'];
  if (typeof deviceCode !== 'string' || !TOKEN_RE.test(deviceCode) || typeof userCode !== 'string' || !USER_CODE_RE.test(userCode))
    throw new GitEditError('NETWORK', 'GitHub did not answer with a sign-in code. Try again later.');
  // Only GitHub's own page opens in the browser, whatever the answer names.
  const page = typeof verificationUri === 'string' && isGitHubPage(verificationUri, base) ? verificationUri : `${base}/login/device`;
  let interval = Math.max(MIN_INTERVAL_S, positive(code['interval'], DEFAULT_INTERVAL_S));
  const deadline = now() + positive(code['expires_in'], DEFAULT_EXPIRES_S) * 1000;
  o.onCode({ userCode, verificationUri: page });

  for (;;) {
    try {
      await sleep(interval * 1000, o.signal);
    } catch (err) {
      throwIfAbortedAsCancel(o.signal);
      throw err;
    }
    throwIfAbortedAsCancel(o.signal);
    if (now() >= deadline) throw expired();
    let r: Record<string, unknown>;
    try {
      r = await post(
        o.fetch,
        `${base}/login/oauth/access_token`,
        { client_id: o.app.clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
        o.signal,
      );
    } catch (err) {
      // A connection that drops for a moment does not end the sign-in: the code stays good until it expires, so poll
      // again, a little slower (RFC 8628 3.5).
      if (!isGitEditError(err, 'NETWORK')) throw err;
      interval += SLOW_DOWN_S;
      continue;
    }
    const error = r['error'];
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') {
      // GitHub names the new interval; at least 5 s more than before (RFC 8628 3.5).
      interval = Math.max(interval + SLOW_DOWN_S, Math.min(positive(r['interval'], 0), MAX_INTERVAL_S));
      continue;
    }
    if (typeof error === 'string') throw flowError(error, r);
    return tokensFrom(r, now());
  }
}

/**
 * Exchanges the refresh token for new tokens (`grant_type=refresh_token`; device-flow tokens need no client secret).
 * `AUTH_FAILED`: GitHub no longer accepts the refresh token (expired after 6 months, or the user revoked the app), so
 * the user has to sign in again; `NETWORK`: try again later.
 */
export async function refreshGitHubToken(o: {
  readonly fetch: GitHubFetch;
  readonly app: GitHubAppConfig;
  readonly refreshToken: string;
  readonly signal?: AbortSignal;
  readonly base?: string;
  readonly now?: () => number;
}): Promise<GitHubTokens> {
  if (!o.app.clientId) throw new GitEditError('UNSUPPORTED', 'Signing in to GitHub in the browser is not set up in this build.');
  const r = await post(
    o.fetch,
    `${o.base ?? 'https://github.com'}/login/oauth/access_token`,
    { client_id: o.app.clientId, grant_type: 'refresh_token', refresh_token: o.refreshToken },
    o.signal,
  );
  if (typeof r['error'] === 'string') {
    // Only an answer that says the refresh token is no longer good signs the user out; anything else (GitHub having
    // trouble, an answer we do not know) keeps the tokens and is tried again later.
    if (r['error'] === 'bad_refresh_token')
      throw new GitEditError('AUTH_FAILED', 'Your GitHub sign-in has expired. Sign in to GitHub again.', { details: { reason: 'refresh' } });
    throw new GitEditError('NETWORK', 'GitHub did not renew the sign-in right now. Try again later.', { details: { reason: r['error'].slice(0, 60) } });
  }
  return tokensFrom(r, (o.now ?? Date.now)());
}

function tokensFrom(r: Record<string, unknown>, at: number): GitHubTokens {
  const access = r['access_token'];
  if (typeof access !== 'string' || !TOKEN_RE.test(access)) throw new GitEditError('NETWORK', 'GitHub did not answer with a token. Try again later.');
  const refresh = r['refresh_token'];
  const expiresIn = positive(r['expires_in'], 0);
  const refreshIn = positive(r['refresh_token_expires_in'], 0);
  return {
    accessToken: access,
    ...(expiresIn > 0 ? { expiresAt: at + expiresIn * 1000 } : {}),
    ...(typeof refresh === 'string' && TOKEN_RE.test(refresh) ? { refreshToken: refresh } : {}),
    ...(typeof refresh === 'string' && TOKEN_RE.test(refresh) && refreshIn > 0 ? { refreshExpiresAt: at + refreshIn * 1000 } : {}),
  };
}

/** A form POST that asks for JSON (GitHub answers form-encoded otherwise). Errors come back in the body with 200. */
async function post(fetch: GitHubFetch, url: string, form: Record<string, string>, signal: AbortSignal | undefined): Promise<Record<string, unknown>> {
  let res: GitHubResponse;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'GitEdit.md' },
      body: new URLSearchParams(form).toString(),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]) : AbortSignal.timeout(REQUEST_MS),
    });
  } catch (err) {
    throwIfAbortedAsCancel(signal);
    throw new GitEditError('NETWORK', 'GitHub can’t be reached. Check your connection and try again.', { cause: err });
  }
  const body = (await res.json().catch(() => null)) as unknown;
  const obj = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  // GitHub answers the flow's own errors with 200 (and some with 400/401); anything else is GitHub having trouble.
  if (obj && typeof obj['error'] === 'string') return obj;
  if (!res.ok || !obj) throw new GitEditError('NETWORK', `GitHub answered ${res.status}. Try again later.`);
  return obj;
}

function flowError(error: string, r: Record<string, unknown>): GitEditError {
  switch (error) {
    case 'access_denied':
      return new GitEditError('AUTH_FAILED', 'The sign-in was declined on GitHub. Sign in again to connect GitEdit.md.', { details: { reason: error } });
    case 'expired_token':
      return expired();
    case 'device_flow_disabled':
    case 'incorrect_client_credentials':
    case 'unsupported_grant_type':
    case 'Not Found':
      return new GitEditError('CONFIG_INVALID', 'GitHub does not accept this build’s sign-in. Use a personal access token instead.', {
        details: { reason: error },
      });
    default: {
      const said = typeof r['error_description'] === 'string' ? String(r['error_description']).slice(0, 200) : error.slice(0, 60);
      return new GitEditError('AUTH_FAILED', `GitHub refused the sign-in (${said}). Try again.`, { details: { reason: error.slice(0, 60) } });
    }
  }
}

const expired = () =>
  new GitEditError('AUTH_FAILED', 'The code expired before it was entered on GitHub. Start the sign-in again for a new code.', {
    details: { reason: 'expired_token' },
  });

function positive(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 86_400 * 366) : fallback;
}

function isGitHubPage(url: string, base: string): boolean {
  try {
    const u = new URL(url);
    const b = new URL(base);
    // GitHub's own code page only (not another page on github.com that could imitate it, with the code on the clipboard).
    return u.protocol === b.protocol && u.host === b.host && !u.username && !u.password && u.pathname === '/login/device' && !u.search && !u.hash;
  } catch {
    return false;
  }
}

function throwIfAbortedAsCancel(signal: AbortSignal | undefined): void {
  try {
    throwIfAborted(signal);
  } catch {
    throw cancelled();
  }
}
