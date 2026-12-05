/**
 * git and the GitHub sign-in (FR-REPO-03, IMPLEMENTATION 3.7): git's own credential helpers (Git Credential Manager,
 * osxkeychain) run first; when git still prompts for github.com while the user is signed in to GitHub in GitEdit.md,
 * the host's askpass answers with the account's login and token. After a request that succeeded, git hands that
 * credential to every helper to keep (`store`); the host erases it from them again when the git command has ended and
 * on Sign out ({@link gitHubApprovedCredential}, `git credential reject`), so the token stays only in GitEdit.md's
 * encrypted store (NFR-07) and Sign out signs git out too. Any later erase first asks the helpers what they keep
 * ({@link gitCredentialQuery}, `git credential fill`): Git Credential Manager erases by host and user name, whatever the
 * password, so it would also erase the user's own sign-in for that login. Shared by main and the host; no Electron or
 * Node APIs.
 */

/**
 * The answer to an HTTPS prompt of github.com while signed in (`null`: not github.com, or not signed in). Decided from
 * the whole URL git wrote in its prompt ({@link gitHubPromptUrl}), never from a host parsed out of it elsewhere.
 */
export function gitHubCredential(
  account: { readonly token: string; readonly login: string } | null,
  request: { readonly field: 'username' | 'password'; readonly url: string },
): string | null {
  if (!account || !gitHubPromptUrl(request.url)) return null;
  return request.field === 'username' ? account.login : account.token;
}

/**
 * The parts of the URL in a git prompt (`Password for '<url>':`) when it can only mean HTTPS github.com, else `null`.
 *
 * git before its January 2025 releases (CVE-2024-50349; GitEdit.md accepts git 2.39) writes the URL-decoded user name
 * into the prompt as it is, so the remote `https://github.com%2F@evil.example/x.git` prompts with
 * `https://github.com/@evil.example`: a URL that reads as github.com but is evil.example. A host name never holds `@`
 * and GitHub's paths never do, so any `@` after the host, and any user name holding `/` or `@`, makes the prompt
 * ambiguous and it is not answered with the token (the user is asked instead).
 */
export function gitHubPromptUrl(url: string): { protocol: string; username?: string; host: string; path?: string } | null {
  const m = /^(https):\/\/(?:([^@/]*)@)?([^@/]*)(?:\/([^@]*))?$/is.exec(url);
  if (!m || !isGitHubHost(m[3]!) || m[3] !== m[3]!.trim()) return null;
  return { protocol: m[1]!, ...(m[2] !== undefined ? { username: m[2] } : {}), host: m[3]!, ...(m[4] ? { path: m[4] } : {}) };
}

/** `github.com` (any letter case, with or without a port). */
export function isGitHubHost(host: string): boolean {
  return /^github\.com(:\d+)?$/i.test(host.trim());
}

/** A credential as git's credential helpers keep it (the attributes of `git credential`). */
export interface GitCredential {
  readonly protocol: string;
  readonly host: string;
  /** Only with `credential.useHttpPath`, when git names the path in its prompt. */
  readonly path?: string;
  readonly username: string;
  readonly password: string;
}

/**
 * The credential git hands its helpers to keep when a request succeeded after the host answered this password prompt
 * with the account's token (FR-REPO-03): protocol, host, path and user name as git wrote them in the prompt (letter case
 * kept, so the helpers find the same entry), with the token. Without a user name in the prompt, the login the askpass
 * gave. `null` when the prompt is not answered with the token (a user name prompt, plain http, another host, signed out).
 */
export function gitHubApprovedCredential(
  account: { readonly token: string; readonly login: string } | null,
  request: { readonly field: 'username' | 'password'; readonly protocol: string; readonly host: string; readonly url: string },
): GitCredential | null {
  if (request.field !== 'password' || request.protocol !== 'https' || !account || gitHubCredential(account, request) === null) return null;
  const u = gitHubPromptUrl(request.url);
  if (!u) return null;
  return { protocol: u.protocol, host: u.host, ...(u.path ? { path: u.path } : {}), username: u.username || account.login, password: account.token };
}

/**
 * The input of `git credential approve` / `reject` for `c`: one `key=value` line per attribute, then a blank line.
 * `null` when a value holds a line break or NUL, which would end the attribute early (git refuses those values).
 */
export function gitCredentialInput(c: GitCredential): string | null {
  return credentialLines([...lookupLines(c), ['password', c.password]]);
}

/**
 * The input of `git credential fill` asking git's helpers which password they keep for `c`'s protocol, host, path and
 * user name: {@link gitCredentialInput} without the password (with one, git would not ask the helpers at all).
 */
export function gitCredentialQuery(c: Omit<GitCredential, 'password'>): string | null {
  return credentialLines(lookupLines(c));
}

function lookupLines(c: Omit<GitCredential, 'password'>): [string, string][] {
  return [['protocol', c.protocol], ['host', c.host], ...(c.path !== undefined ? [['path', c.path] as [string, string]] : []), ['username', c.username]];
}

function credentialLines(lines: readonly [string, string][]): string | null {
  if (lines.some(([, v]) => /[\r\n\0]/.test(v))) return null;
  return `${lines.map(([k, v]) => `${k}=${v}`).join('\n')}\n\n`;
}

/** The password in the output of `git credential fill` (`null`: none). */
export function filledPassword(output: string): string | null {
  const m = /^password=(.*?)\r?$/m.exec(output);
  return m ? m[1]! : null;
}
