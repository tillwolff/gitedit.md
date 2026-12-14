import { GitEditError } from '@gitedit/platform';
import type { GitHubFetch, GitHubResponse } from './github-device-flow';

/** Whose token it is (`GET /user`). */
export interface GitHubProfile {
  readonly login: string;
  /** Only `https:` URLs. */
  readonly avatarUrl?: string;
  /** The account's numeric id (the commit address `<id>+<login>@users.noreply.github.com`). */
  readonly id?: number;
  /** The display name, when the user set one. */
  readonly name?: string;
}

const CHECK_MS = 20_000;

/**
 * Checks a token with GitHub (`GET <apiBase>/user`) and names its account (FR-REPO-03): the desktop before it keeps a
 * token, the web app's repo worker likewise (`api.github.com` allows browsers, so the worker calls it directly).
 * `AUTH_FAILED` when GitHub refuses the token (401, or 403: a rate limit or an organization policy), `NETWORK` when it
 * cannot be reached or answers otherwise.
 */
export async function checkGitHubToken(o: {
  readonly fetch: GitHubFetch;
  readonly token: string;
  /** Default `https://api.github.com`. */
  readonly apiBase?: string;
  readonly signal?: AbortSignal;
}): Promise<GitHubProfile> {
  let res: GitHubResponse;
  try {
    res = await o.fetch(`${o.apiBase ?? 'https://api.github.com'}/user`, {
      headers: {
        Authorization: `Bearer ${o.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'GitEdit.md',
      },
      signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(CHECK_MS)]) : AbortSignal.timeout(CHECK_MS),
    });
  } catch (err) {
    if (o.signal?.aborted) throw new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.');
    throw new GitEditError('NETWORK', 'GitHub can’t be reached. Check your connection and try again.', { cause: err });
  }
  if (res.status === 401) throw new GitEditError('AUTH_FAILED', 'GitHub did not accept this token. It may have expired or been revoked; create a new one.');
  if (res.status === 403)
    throw new GitEditError('AUTH_FAILED', 'GitHub refused this token right now (a rate limit or an organization policy). Try again later.');
  if (!res.ok) throw new GitEditError('NETWORK', `GitHub answered ${res.status}. Try again later.`);
  const user = (await res.json().catch(() => null)) as { login?: unknown; avatar_url?: unknown; id?: unknown; name?: unknown } | null;
  if (!user || typeof user.login !== 'string' || !user.login) throw new GitEditError('AUTH_FAILED', 'GitHub did not say whose token this is.');
  return {
    login: user.login,
    ...(typeof user.avatar_url === 'string' && user.avatar_url.startsWith('https://') ? { avatarUrl: user.avatar_url } : {}),
    ...(typeof user.id === 'number' && Number.isSafeInteger(user.id) && user.id > 0 ? { id: user.id } : {}),
    ...(typeof user.name === 'string' && user.name.trim() ? { name: user.name.trim().slice(0, 200) } : {}),
  };
}
