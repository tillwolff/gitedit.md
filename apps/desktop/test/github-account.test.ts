import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccountStatus } from '@gitedit/platform';
import type { SafeStorageLike } from '../src/main/ai-key';
import { createGitHubAccountStore, type GitHubAccountOptions } from '../src/main/github-account';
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
