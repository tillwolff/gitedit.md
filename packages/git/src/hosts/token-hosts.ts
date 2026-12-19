import { GitEditError } from '@gitedit/platform';
import type { GitHubFetch, GitHubResponse } from './github-device-flow';

/**
 * The git hosts the web app signs in to (D-60, FR-REPO-03; WebSignIn board): GitHub by code (device flow) or a personal
 * access token, the others by token. Each entry says what the sign-in dialog shows (name, which token, where to make
 * one) and how git presents the token (HTTP Basic auth with the user name the host expects).
 */
export type TokenHostId = 'github' | 'gitlab' | 'bitbucket' | 'azure' | 'codeberg';

export interface TokenHost {
  readonly id: TokenHostId;
  /** What the dialog calls it (`GitLab.com`). */
  readonly name: string;
  /** The git host's name in clone URLs (`gitlab.com`). */
  readonly host: string;
  /** Which token the user makes, and its rights (the token field's hint). */
  readonly tokenHint: string;
  /** Where the user makes one ("Create a token"). */
  readonly tokenUrl: string;
  /**
   * Whether GitEdit.md checks a token and learns its account before keeping it: GitHub (`api.github.com`), GitLab.com
   * and Codeberg (their APIs on the git host, through the relay). Bitbucket's API and Azure DevOps' per-organization API
   * are not reachable that way, so their tokens are kept as given and the first pull or push tells.
   */
  readonly checked: boolean;
}

export const TOKEN_HOSTS: readonly TokenHost[] = [
  {
    id: 'github',
    name: 'GitHub',
    host: 'github.com',
    tokenHint: 'A fine-grained token with read and write access to the repository contents.',
    tokenUrl: 'https://github.com/settings/personal-access-tokens/new',
    checked: true,
  },
  {
    id: 'gitlab',
    name: 'GitLab.com',
    host: 'gitlab.com',
    tokenHint: 'A token with the read_repository, write_repository and read_user scopes.',
    tokenUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    checked: true,
  },
  {
    id: 'bitbucket',
    name: 'Bitbucket',
    host: 'bitbucket.org',
    tokenHint: 'An API token with read and write access to repositories.',
    tokenUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens',
    checked: false,
  },
  {
    id: 'azure',
    name: 'Azure DevOps',
    host: 'dev.azure.com',
    tokenHint: 'A token with the Code (Read and write) scope.',
    tokenUrl: 'https://dev.azure.com/',
    checked: false,
  },
  {
    id: 'codeberg',
    name: 'Codeberg',
    host: 'codeberg.org',
    tokenHint: 'An access token with read and write access to repositories and read access to your user.',
    tokenUrl: 'https://codeberg.org/user/settings/applications',
    checked: true,
  },
];

export function isTokenHostId(v: unknown): v is TokenHostId {
  return typeof v === 'string' && TOKEN_HOSTS.some((h) => h.id === v);
}

export function tokenHost(id: TokenHostId): TokenHost {
  const h = TOKEN_HOSTS.find((t) => t.id === id);
  if (!h) throw new GitEditError('INVALID_ARGUMENT', `Unknown git host: ${String(id)}`);
  return h;
}

/**
 * The host a git URL belongs to: `https:` only, matched by the exact host name (case-insensitive) and the default port.
 * `hosts` maps ids to other host names (tests: a local GitHub). `null` for every other URL, so a token is never sent to
 * a host it was not made for.
 *
 * The address must also name that host as it is written, right after `https://` and up to the first `/`, `?` or `#`,
 * and hold no `\`, space or control character (round 3 review, R3-7). Readers of an address disagree on those: to
 * `new URL`, `https://github.com\@gitlab.com/x` is github.com with a path, to isomorphic-git's own reading it is
 * gitlab.com with a user name, and a token for the one would go to the other. What every reader agrees on gets a
 * token; anything else gets none.
 */
export function tokenHostOfUrl(url: string, hosts: Readonly<Partial<Record<TokenHostId, string>>> = {}): TokenHostId | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what this refuses
  if (/[\\\s\u0000-\u001f\u007f]/.test(url)) return null;
  const written = /^https:\/\/([^/?#]*)/i.exec(url)?.[1]?.toLowerCase();
  if (written === undefined) return null;
  for (const h of TOKEN_HOSTS) {
    const host = (hosts[h.id] ?? h.host).toLowerCase();
    if (u.host.toLowerCase() === host && (written === host || written === `${host}:443`)) return h.id;
  }
  return null;
}

/** Tokens are short printable ASCII (GitHub's about 40 to 100 characters). */
const TOKEN_RE = /^[\x21-\x7e]{1,1024}$/;

/** A pasted token, trimmed; `INVALID_ARGUMENT` when it cannot be one. */
export function cleanToken(input: unknown, hostName: string): string {
  const token = typeof input === 'string' ? input.trim() : '';
  if (!TOKEN_RE.test(token)) throw new GitEditError('INVALID_ARGUMENT', `Paste a ${hostName} personal access token.`);
  return token;
}

/**
 * The user name git sends with a token (HTTP Basic auth, the token as password): GitHub takes any name with a token
 * (the login, else `x-access-token`), GitLab and Codeberg the account's name (GitLab also any), Bitbucket's API tokens
 * the fixed `x-bitbucket-api-token-auth`, Azure DevOps any name.
 */
export function gitUserName(id: TokenHostId, login: string | undefined): string {
  switch (id) {
    case 'github':
      return login || 'x-access-token';
    case 'gitlab':
      return login || 'oauth2';
    case 'codeberg':
      return login || 'token';
    case 'bitbucket':
      return 'x-bitbucket-api-token-auth';
    case 'azure':
      return 'gitedit';
  }
}

/** `Authorization: Basic …` for git's smart HTTP. */
export function basicAuthHeaders(user: string, token: string): Readonly<Record<string, string>> {
  const bytes = new TextEncoder().encode(`${user}:${token}`);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return { Authorization: `Basic ${btoa(binary)}` };
}

/** Whose token it is on a host other than GitHub (`checked` hosts only). */
export interface HostProfile {
  readonly login: string;
}

const CHECK_MS = 20_000;

/**
 * Checks a GitLab.com or Codeberg token with the host's API on the git host itself (`/api/v4/user`, `/api/v1/user`),
 * which the web app reaches through the relay. `AUTH_FAILED` when the host refuses it, `NETWORK` otherwise;
 * `INVALID_ARGUMENT` for a host that is not checked.
 */
export async function checkHostToken(o: {
  readonly fetch: GitHubFetch;
  readonly id: TokenHostId;
  readonly token: string;
  /** The host's origin (default `https://<host>`; tests: a local one). */
  readonly origin?: string;
  readonly signal?: AbortSignal;
}): Promise<HostProfile> {
  const h = tokenHost(o.id);
  const origin = o.origin ?? `https://${h.host}`;
  let url: string;
  let headers: Record<string, string>;
  switch (o.id) {
    case 'gitlab':
      url = `${origin}/api/v4/user`;
      headers = { 'PRIVATE-TOKEN': o.token };
      break;
    case 'codeberg':
      url = `${origin}/api/v1/user`;
      headers = { Authorization: `token ${o.token}` };
      break;
    default:
      throw new GitEditError('INVALID_ARGUMENT', `GitEdit.md does not check ${h.name} tokens.`);
  }
  let res: GitHubResponse;
  try {
    res = await o.fetch(url, {
      headers: { ...headers, Accept: 'application/json', 'User-Agent': 'GitEdit.md' },
      signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(CHECK_MS)]) : AbortSignal.timeout(CHECK_MS),
    });
  } catch (err) {
    if (o.signal?.aborted) throw new GitEditError('CANCELLED', `Signing in to ${h.name} was cancelled.`);
    throw new GitEditError('NETWORK', `${h.name} can’t be reached. Check your connection and try again.`, { cause: err });
  }
  if (res.status === 401 || res.status === 403)
    throw new GitEditError('AUTH_FAILED', `${h.name} did not accept this token. It may have expired, been revoked or lack a scope; create a new one.`);
  if (!res.ok) throw new GitEditError('NETWORK', `${h.name} answered ${res.status}. Try again later.`);
  const user = (await res.json().catch(() => null)) as { username?: unknown; login?: unknown } | null;
  const login = o.id === 'gitlab' ? user?.username : user?.login;
  if (typeof login !== 'string' || !login) throw new GitEditError('AUTH_FAILED', `${h.name} did not say whose token this is.`);
  return { login: login.slice(0, 200) };
}
