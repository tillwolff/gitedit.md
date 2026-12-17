import * as iso from 'isomorphic-git';
import { describe, expect, it } from 'vitest';
import {
  basicAuthHeaders,
  checkGitHubToken,
  checkHostToken,
  cleanToken,
  gitHubAppConfig,
  GITHUB_APP_CLIENT_ID,
  gitUserName,
  runDeviceFlow,
  TOKEN_HOSTS,
  tokenHostOfUrl,
  withoutUrlCredentials,
  type GitHubFetch,
} from '../src/hosts';

/**
 * Signing in to git hosts (`@gitedit/git/hosts`, FR-REPO-03, D-60): shared by the desktop's main process and the web
 * app's repo worker. The desktop's sign-in tests (apps/desktop/test/github-account.test.ts) run the device flow end to
 * end; these cover what the web adds: the token hosts, their git user names and checks.
 */
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('the GitHub App and the device flow', () => {
  it('builds the app config, without a client id for malformed ones', () => {
    expect(gitHubAppConfig()).toEqual({ clientId: GITHUB_APP_CLIENT_ID, installUrl: 'https://github.com/apps/gitedit-md/installations/new' });
    expect(gitHubAppConfig(' Iv23liDEV ', 'GitEdit-MD-Dev')).toEqual({
      clientId: 'Iv23liDEV',
      installUrl: 'https://github.com/apps/gitedit-md-dev/installations/new',
    });
    expect(gitHubAppConfig('bad id!', 'gitedit-md')).toEqual({ clientId: '' });
    expect(gitHubAppConfig('Iv23li', '-bad-')).toEqual({ clientId: 'Iv23li' });
  });

  it('runs against any base, as the web app does through the relay (a local GitHub in its tests)', async () => {
    const calls: string[] = [];
    let polls = 0;
    const fetch: GitHubFetch = async (url) => {
      calls.push(url);
      if (url.endsWith('/login/device/code'))
        return json(200, { device_code: 'd', user_code: 'ABCD-1234', verification_uri: 'https://evil.example/login/device', interval: 1 });
      return polls++ === 0 ? json(200, { error: 'authorization_pending' }) : json(200, { access_token: 'ghu_x', expires_in: 28800 });
    };
    const codes: unknown[] = [];
    const tokens = await runDeviceFlow({
      fetch,
      app: { clientId: 'Iv23li' },
      base: 'https://valid.test:4443',
      onCode: (c) => codes.push(c),
      sleep: async () => {},
      now: () => 1000,
    });
    expect(tokens).toEqual({ accessToken: 'ghu_x', expiresAt: 1000 + 28_800_000 });
    // Only GitHub's own page (here: the base's) opens, whatever the answer names.
    expect(codes).toEqual([{ userCode: 'ABCD-1234', verificationUri: 'https://valid.test:4443/login/device' }]);
    expect(calls.every((u) => u.startsWith('https://valid.test:4443/login/'))).toBe(true);
  });

  it('checks a token with GitHub and names its account', async () => {
    const fetch: GitHubFetch = async (_url, init) =>
      init.headers['Authorization'] === 'Bearer good'
        ? json(200, { login: 'octocat', id: 1, name: ' The Octocat ', avatar_url: 'http://insecure.example/a.png' })
        : json(401, {});
    expect(await checkGitHubToken({ fetch, token: 'good' })).toEqual({ login: 'octocat', id: 1, name: 'The Octocat' });
    await expect(checkGitHubToken({ fetch, token: 'bad' })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(checkGitHubToken({ fetch: async () => json(502, {}), token: 'good' })).rejects.toMatchObject({ code: 'NETWORK' });
    await expect(
      checkGitHubToken({
        fetch: async () => {
          throw new TypeError('offline');
        },
        token: 'good',
      }),
    ).rejects.toMatchObject({ code: 'NETWORK' });
  });
});

describe('token hosts (WebSignIn)', () => {
  it('lists the five hosts in the board’s order, each with its hint and token page', () => {
    expect(TOKEN_HOSTS.map((h) => h.name)).toEqual(['GitHub', 'GitLab.com', 'Bitbucket', 'Azure DevOps', 'Codeberg']);
    for (const h of TOKEN_HOSTS) {
      expect(h.tokenUrl.startsWith('https://')).toBe(true);
      expect(h.tokenHint.length).toBeGreaterThan(10);
    }
  });

  it('matches a URL to its host exactly: https, the default port, no credentials, no look-alikes', () => {
    expect(tokenHostOfUrl('https://github.com/acme/docs.git')).toBe('github');
    expect(tokenHostOfUrl('https://GitLab.com/acme/docs')).toBe('gitlab');
    expect(tokenHostOfUrl('https://bitbucket.org/acme/docs.git')).toBe('bitbucket');
    expect(tokenHostOfUrl('https://dev.azure.com/acme/docs/_git/docs')).toBe('azure');
    expect(tokenHostOfUrl('https://codeberg.org/acme/docs.git')).toBe('codeberg');
    for (const url of [
      'http://github.com/acme/docs',
      'https://github.com:444/acme/docs',
      'https://api.github.com/repos/acme/docs',
      'https://github.com.evil.example/acme/docs',
      'https://x@github.com/acme/docs',
      'https://git.example.com/acme/docs',
      '',
    ])
      expect(tokenHostOfUrl(url)).toBeNull();
    expect(tokenHostOfUrl('https://github.com:443/acme/docs')).toBe('github');
    expect(tokenHostOfUrl('https://github.com')).toBe('github');
    expect(tokenHostOfUrl('https://github.com/acme/docs?x=@evil.example#@evil.example')).toBe('github');
    // A test build's local GitHub takes GitHub's place.
    expect(tokenHostOfUrl('https://valid.test:4443/acme/private.git', { github: 'valid.test:4443' })).toBe('github');
    expect(tokenHostOfUrl('https://github.com/acme/private.git', { github: 'valid.test:4443' })).toBeNull();
  });

  it('gives no token to an address that two readers could take for different hosts (round 3 review, R3-7)', async () => {
    // `new URL` reads a backslash as a slash: github.com with the path /@gitlab.com/...
    const twoHosts = 'https://github.com\\@gitlab.com/somebody/repo';
    expect(new URL(twoHosts).host).toBe('github.com');
    // isomorphic-git cuts "github.com\@" out as a user name and asks gitlab.com, keeping an Authorization header it was
    // given: with the GitHub sign-in's header, the GitHub token would go to gitlab.com.
    const seen: { url: string; authorization: string | undefined }[] = [];
    const http: iso.HttpClient = {
      async request(req) {
        seen.push({ url: req.url, authorization: req.headers?.['Authorization'] });
        return { url: req.url, method: req.method, statusCode: 404, statusMessage: 'Not Found', headers: {}, body: (async function* () {})() };
      },
    };
    const headers = basicAuthHeaders('maria', 'token');
    await iso.getRemoteInfo({ http, url: twoHosts, headers: { ...headers } }).catch(() => {});
    expect(seen.map((r) => [new URL(r.url).hostname, r.authorization])).toEqual([['gitlab.com', headers.Authorization]]);
    // So the sign-in gives such an address nothing.
    expect(tokenHostOfUrl(twoHosts)).toBeNull();
    for (const url of [
      'https://gitlab.com\\@github.com/a/b',
      'https:\\\\github.com\\a\\b',
      'https:///github.com/a/b',
      ' https://github.com/a/b',
      'https://github.com/a/b\n',
      'https://github.com/a\tb',
      'https://github.com./a/b',
      'https://ｇｉｔｈｕｂ.com/a/b',
      'https://github.com%2eevil.example/a/b',
      'https://:pw@github.com/a/b',
      'https://github.com@evil.example/a/b',
      '//github.com/a/b',
      'github.com/a/b',
    ])
      expect([url, tokenHostOfUrl(url)]).toEqual([url, null]);
  });

  it('sends the user name each host expects with a token', () => {
    expect(gitUserName('github', 'octocat')).toBe('octocat');
    expect(gitUserName('github', undefined)).toBe('x-access-token');
    expect(gitUserName('gitlab', 'maria')).toBe('maria');
    expect(gitUserName('bitbucket', 'maria')).toBe('x-bitbucket-api-token-auth');
    expect(gitUserName('azure', '')).toBe('gitedit');
    expect(basicAuthHeaders('maria', 'tök€n')).toEqual({ Authorization: `Basic ${Buffer.from('maria:tök€n').toString('base64')}` });
  });

  it('takes a pasted token trimmed, and refuses what cannot be one', () => {
    expect(cleanToken('  glpat-abc \n', 'GitLab.com')).toBe('glpat-abc');
    for (const bad of ['', '   ', 'two words', 'x'.repeat(1025), 42, null])
      expect(() => cleanToken(bad, 'GitLab.com')).toThrow(/GitLab\.com personal access token/);
  });

  it('checks GitLab.com and Codeberg tokens with their APIs, and checks no others', async () => {
    const seen: string[] = [];
    const fetch: GitHubFetch = async (url, init) => {
      seen.push(`${url} ${JSON.stringify(init.headers)}`);
      if (url === 'https://gitlab.com/api/v4/user') return init.headers['PRIVATE-TOKEN'] === 'gl' ? json(200, { username: 'maria' }) : json(401, {});
      if (url === 'https://codeberg.org/api/v1/user') return init.headers['Authorization'] === 'token cb' ? json(200, { login: 'maria-cb' }) : json(403, {});
      return json(404, {});
    };
    expect(await checkHostToken({ fetch, id: 'gitlab', token: 'gl' })).toEqual({ login: 'maria' });
    expect(await checkHostToken({ fetch, id: 'codeberg', token: 'cb' })).toEqual({ login: 'maria-cb' });
    await expect(checkHostToken({ fetch, id: 'gitlab', token: 'nope' })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(checkHostToken({ fetch, id: 'codeberg', token: 'nope' })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(checkHostToken({ fetch, id: 'bitbucket', token: 'x' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(checkHostToken({ fetch: async () => json(500, {}), id: 'gitlab', token: 'gl' })).rejects.toMatchObject({ code: 'NETWORK' });
    expect(seen.some((s) => s.includes('User-Agent'))).toBe(true);
  });
});

describe('a remote address for the window or page that shows it (NFR-07)', () => {
  it('leaves passwords and tokens out of http(s) remote URLs and SSH addresses as they are', () => {
    expect(withoutUrlCredentials('https://user:ghp_secret@github.com/acme/docs.git')).toBe('https://github.com/acme/docs.git');
    expect(withoutUrlCredentials('https://ghp_secret@github.com/acme/docs.git')).toBe('https://github.com/acme/docs.git');
    expect(withoutUrlCredentials('HTTP://a:b@host:8080/x')).toBe('HTTP://host:8080/x');
    expect(withoutUrlCredentials('HTTP://u:p@git.example:8080/a/b.git?x=1#y')).toBe('HTTP://git.example:8080/a/b.git?x=1#y');
    expect(withoutUrlCredentials('https://github.com/acme/docs.git')).toBe('https://github.com/acme/docs.git');
    expect(withoutUrlCredentials('git@github.com:acme/docs.git')).toBe('git@github.com:acme/docs.git');
    expect(withoutUrlCredentials('ssh://git@github.com/acme/docs.git')).toBe('ssh://git@github.com/acme/docs.git');
    // The last @ before the path ends the user info; an @ in the path is none.
    expect(withoutUrlCredentials('https://a@b:secret@host.example/r.git')).toBe('https://host.example/r.git');
    expect(withoutUrlCredentials('https://host/a@b')).toBe('https://host/a@b');
  });

  it('keeps the user name but not the password of other URL schemes', () => {
    expect(withoutUrlCredentials('ssh://git:secret@host/acme/docs.git')).toBe('ssh://git@host/acme/docs.git');
    expect(withoutUrlCredentials('ftps://me:pw@host/docs.git')).toBe('ftps://me@host/docs.git');
    expect(withoutUrlCredentials('git+ssh://git@host/docs.git')).toBe('git+ssh://git@host/docs.git');
  });

  it('reads an address as git and a browser would, whichever finds credentials (review of the round 3 fixes)', () => {
    // A remote helper in front, and space before the address.
    expect(withoutUrlCredentials('hg::https://maria:secret@host.example/repo')).toBe('hg::https://host.example/repo');
    expect(withoutUrlCredentials('  https://maria:secret@host.example/repo')).toBe('  https://host.example/repo');
    // A browser reads these as https://host.example/…; git would not connect with them.
    expect(withoutUrlCredentials('https:\\\\maria:secret@host.example\\r.git')).toBe('https:\\\\host.example\\r.git');
    expect(withoutUrlCredentials('https:/maria:secret@host.example/r.git')).toBe('https:/host.example/r.git');
    // git ends the host at the first `/`, `?` or `#`: what follows is no user info, and the host shown stays the host.
    for (const plain of [
      'https://host.example?x=maria:secret@other.example/r.git',
      'https://host.example#maria:secret@other.example/r.git',
      '../other.git',
      '/srv/git/handbook.git',
      'C:\\Users\\maria@work\\handbook',
      'C:\\maria@work\\handbook',
      'file:///srv/git/a@b.git',
      'user:secret@host.example:path/repo.git',
      'ext::ssh -i key git@host.example %S repo',
    ])
      expect(withoutUrlCredentials(plain)).toBe(plain);
  });
});
