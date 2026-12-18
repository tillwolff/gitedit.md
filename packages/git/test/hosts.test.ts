import { spawnSync } from 'node:child_process';
import fc from 'fast-check';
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
  MAX_SHOWN_ADDRESS,
  withoutUrlCredentials,
  type GitHubFetch,
} from '../src/hosts';
import { isolatedGitEnv } from './helpers/node';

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

  /** A remote helper in front and its scheme, as git's `is_url` and `transport_get` take them. */
  const GIT_URL = /^\s*(?:[a-z0-9][a-z0-9+.-]*::)*([a-z0-9][a-z0-9+.-]*):\/\/(.*)$/is;
  type Found = { username?: string; password?: string };

  /**
   * git's own reading of an address (`credential_from_url` of git 2.43, the code behind `git credential fill`): the user
   * info ends at the first `@` before the first `/`, `?` or `#`. The test below holds this model against real git.
   * `slashes` 3 is curl's reading, which git connects with for http(s) and ftp(s): a third slash is skipped.
   */
  function gitReads(url: string, slashes: 2 | 3 = 2): Found {
    const m = GIT_URL.exec(url);
    if (!m) return {};
    let rest = m[2] ?? '';
    if (slashes === 3) {
      if (!/^(https?|ftps?)$/i.test(m[1] ?? '') || !rest.startsWith('/')) return {};
      rest = rest.slice(1);
    }
    const end = rest.search(/[/?#]/);
    const at = rest.indexOf('@');
    const colon = rest.indexOf(':');
    if (at === -1 || (end !== -1 && end <= at)) return {};
    if (colon === -1 || at <= colon) return { username: rest.slice(0, at) };
    return { username: rest.slice(0, colon), password: rest.slice(colon + 1, at) };
  }

  /**
   * What real git finds in an address (`git credential fill`), with no prompt and no settings of this computer. A helper
   * answers for a password the address does not give (`ASKED`, left out here); without a user name git has to ask, may
   * not, and gives up: `{}`.
   */
  function gitFinds(url: string): Found {
    const env = { ...process.env, ...isolatedGitEnv(), GIT_TERMINAL_PROMPT: '0' };
    const helper = 'credential.helper=!f() { cat; echo password=ASKED; }; f';
    const r = spawnSync('git', ['-c', 'credential.helper=', '-c', helper, '-c', 'core.askPass=', 'credential', 'fill'], {
      input: `url=${url}\n\n`,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    if (r.status !== 0) return {};
    const found: Found = {};
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('username=')) found.username = line.slice('username='.length);
      if (line.startsWith('password=') && line !== 'password=ASKED') found.password = line.slice('password='.length);
    }
    return found;
  }

  it('takes out a user name or password with a backslash in it, wherever git finds one (P1 of the review of the follow-up commits)', () => {
    // A Windows domain account (`DOMAIN\user`, as an on-premises Azure DevOps Server takes it), or a `\` in a password:
    // git connects with these, and the helper of the first follow-up read the `\` as the end of the user info.
    const cases: [address: string, shown: string][] = [
      ['https://CORP\\maria:SECRET@tfs.example/r.git', 'https://tfs.example/r.git'],
      ['https://maria:pa\\SECRET@host.example/r.git', 'https://host.example/r.git'],
      ['https://maria:SECRET\\@host.example/r.git', 'https://host.example/r.git'],
      ['http://CORP\\maria:SECRET@host.example:8080/tfs/r', 'http://host.example:8080/tfs/r'],
      ['http://\\maria:SECRET@host.example/r.git', 'http://host.example/r.git'],
      ['ssh://CORP\\maria:SECRET@host.example/r.git', 'ssh://CORP\\maria@host.example/r.git'],
      ['ssh://\\maria:SECRET@host.example/r.git', 'ssh://\\maria@host.example/r.git'],
      ['hg::https://CORP\\maria:SECRET@host.example/r', 'hg::https://host.example/r'],
      // Without a backslash, for the comparison with git: a scheme that starts with a digit, a user name only.
      ['9p://maria:SECRET@host.example/r.git', '9p://maria@host.example/r.git'],
      ['https://SECRET@host.example/r.git', 'https://host.example/r.git'],
      ['https://maria%40corp.example:SECRET@host.example/r.git', 'https://host.example/r.git'],
    ];
    for (const [address, shown] of cases) {
      // Real git finds the secret in the address, as the model of it above does (git also decodes `%40`).
      const real = gitFinds(address);
      const model = gitReads(address);
      expect({ address, found: JSON.stringify(real).includes('SECRET') }).toEqual({ address, found: true });
      expect({ address, ...model, username: model.username?.replace(/%40/g, '@') }).toEqual({ address, ...real });
      // What is shown has no password for git, and no user name either where that may be a token.
      expect({ address, shown: withoutUrlCredentials(address) }).toEqual({ address, shown });
      expect({ shown, ...gitFinds(shown) }).toEqual(/^(hg::)?https?:/.test(shown) ? { shown } : { shown, username: real.username });
    }
  });

  it('takes them out where git connects with an address or a browser reads one, although `git credential fill` finds none', () => {
    // curl, which git connects with for http(s) and ftp(s), skips a third slash: `git ls-remote` sends this user name
    // and password to the host (tried against a local server).
    expect(withoutUrlCredentials('http:///maria:SECRET@host.example/r.git')).toBe('http:///host.example/r.git');
    expect(withoutUrlCredentials('http:///CORP\\maria:SECRET@host.example/r.git')).toBe('http:///host.example/r.git');
    expect(withoutUrlCredentials('ftp:///maria:SECRET@host.example/r.git')).toBe('ftp:///maria@host.example/r.git');
    expect(withoutUrlCredentials('ftp://CORP\\maria:SECRET@host.example/r.git')).toBe('ftp://CORP\\maria@host.example/r.git');
    // No slash at all: an SSH host named `https` to git, `https://maria:SECRET@host.example/r.git` to a browser.
    expect(withoutUrlCredentials('https:maria:SECRET@host.example/r.git')).toBe('https:host.example/r.git');
    expect(withoutUrlCredentials('hg::http:SECRET@host.example/r.git')).toBe('hg::http:host.example/r.git');
    expect(new URL('https:maria:SECRET@host.example/r.git').password).toBe('SECRET');
    expect(new URL(withoutUrlCredentials('https:maria:SECRET@host.example/r.git')).href).toBe('https://host.example/r.git');
    // What is left must not read as user info either: one round would leave `SECRET@` behind three slashes.
    expect(withoutUrlCredentials('https://a@/SECRET@host.example/r.git')).toBe('https:///host.example/r.git');
    // Other schemes only as `scheme://` (and curl's `ftp:///`): a path or an SSH address is not touched.
    for (const plain of [
      'C:/maria@work/handbook',
      'C:\\maria:x@work\\handbook',
      'file:///a:b@c.git',
      'ssh:///a:b@c.git',
      'ssh:a:b@host.example/r.git',
      'https:host.example/a@b',
      'https:\\host.example?a@b',
    ])
      expect(withoutUrlCredentials(plain)).toBe(plain);
  });

  // The pattern tries every split of a run of `\` between the slashes and the user info, and each user info taken out
  // is one more round: the time grows with the square of the length. A megabyte as a remote's address in a folder's
  // git settings held the process that reads them for minutes (32,000 characters: half a second).
  it('hands on nothing of an address longer than 4,096 characters, and reads one of that length at once', () => {
    const shapes = (n: number): string[] =>
      [
        `https:${'\\'.repeat(n)}`,
        `https:${'\\'.repeat(n)}/x@`,
        `https://${'a@/'.repeat(Math.ceil(n / 3))}`,
        `ssh://${'a:b@/'.repeat(Math.ceil(n / 5))}`,
        'a::'.repeat(Math.ceil(n / 3)),
        `https://${'@'.repeat(n)}`,
        `https://maria:SECRET@host.example/${'a'.repeat(n)}`,
      ].map((s) => s.slice(0, n));
    // First an address that is read at once with or without the bound, so that this test fails and does not hang
    // when the bound is gone.
    expect(withoutUrlCredentials(`https://host.example/${'a'.repeat(MAX_SHOWN_ADDRESS)}`)).toBe('');
    const started = performance.now();
    for (const address of shapes(MAX_SHOWN_ADDRESS)) {
      expect(address).toHaveLength(MAX_SHOWN_ADDRESS);
      const shown = withoutUrlCredentials(address);
      expect(shown).not.toContain('SECRET');
      expect(withoutUrlCredentials(shown)).toBe(shown);
    }
    for (const n of [MAX_SHOWN_ADDRESS + 1, 1024 * 1024]) for (const address of shapes(n)) expect(withoutUrlCredentials(address)).toBe('');
    expect(withoutUrlCredentials(`https://maria:SECRET@host.example/${'a'.repeat(MAX_SHOWN_ADDRESS - 34)}`)).toHaveLength(MAX_SHOWN_ADDRESS - 13);
    // Each address of the longest length takes a few milliseconds; a megabyte of any of the first five took minutes.
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("hands back an address without user info by git's, curl's and a browser's reading, whatever the address (property)", () => {
    const HTTP = /^\s*(?:[a-z0-9][a-z0-9+.-]*::)*https?:/i;
    /** What is wrong with the address shown for `a`: nothing, for every address. */
    const faults = (a: string): string[] => {
      const shown = withoutUrlCredentials(a);
      const wrong: string[] = [];
      // Nothing is added, an address without an `@` is not touched, and a second pass finds nothing more.
      if (shown.length > a.length) wrong.push('longer');
      if (!a.includes('@') && shown !== a) wrong.push('changed without an @');
      if (withoutUrlCredentials(shown) !== shown) wrong.push('a second pass changes it');
      for (const slashes of [2, 3] as const) {
        const git = gitReads(shown, slashes);
        if (git.password !== undefined) wrong.push(`a password with ${slashes} slashes`);
        if (HTTP.test(shown) && git.username !== undefined) wrong.push(`a user name with ${slashes} slashes`);
      }
      const browser = URL.canParse(shown) ? new URL(shown) : null;
      if (browser && /^https?:$/.test(browser.protocol) && `${browser.username}${browser.password}` !== '') wrong.push('user info for a browser');
      // Another scheme keeps its user name: without a `:` before the last `@` of the host part, the address stays.
      const [, gitScheme = '', rest = ''] = GIT_URL.exec(a) ?? [];
      const hostPart = rest.split(/[/?#]/)[0] ?? '';
      const curlSkipsSlash = /^ftps?$/i.test(gitScheme) && rest.startsWith('/');
      if (gitScheme !== '' && !HTTP.test(a) && !curlSkipsSlash && !hostPart.slice(0, hostPart.lastIndexOf('@') + 1).includes(':') && shown !== a)
        wrong.push('changed without a password');
      return wrong.map((w) => `${JSON.stringify(a)} -> ${JSON.stringify(shown)}: ${w}`);
    };
    const front = fc.constantFrom('', '', '', ' ', 'hg::', 'ext::');
    const scheme = fc.constantFrom('https:', 'https:', 'http:', 'HTTPS:', 'ssh:', 'ftp:', 'ftps:', 'git:', 'file:', 'C:', '9p:');
    const slashes = fc.constantFrom('//', '//', '//', '///', '/', '', '\\\\', '\\', '//\\', '/\\', '////');
    const part = fc.constantFrom('maria', 'SECRET', 'host.example', 'CORP', ':', ':', '@', '@', '/', '\\', '?', '#', '%40', '.', ' ', '::');
    const address = fc.tuple(front, scheme, slashes, fc.array(part, { maxLength: 9 })).map(([f, s, sl, parts]) => `${f}${s}${sl}${parts.join('')}`);
    fc.assert(
      fc.property(address, (a) => {
        expect(faults(a)).toEqual([]);
      }),
      { numRuns: 3000 },
    );
  });
});
