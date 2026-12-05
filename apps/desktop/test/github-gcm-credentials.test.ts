import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessRunner } from '@gitedit/platform';
import { createNodeProcessRunner } from '@gitedit/platform-node';
import { connect, connectMain, git, isolateGit, makeCore, tempDir, type Client, type MainClient } from './helpers';

/**
 * The GitHub sign-in and Git Credential Manager (FR-REPO-03, IMPLEMENTATION 3.7, NFR-07). GCM, the default helper of
 * Git for Windows, erases by host and user name only: `git credential reject` with any password removes the entry of
 * that login (`ICredentialStore.Remove(service, account)` takes no password). The host erases GitEdit.md's token from
 * git's helpers; it must never erase the user's own GCM sign-in for the same login, which git (GitEdit.md's, the
 * terminal's, the IDE's) pushes with. Regression: Sign out, a renewed token, the second erase after the git commands
 * that ran meanwhile and the erase at the next start each removed it, also when the host had never handed git the token.
 *
 * Real git and the real GCM with its plain-text store in a temporary folder (never the user's keychain), no prompts.
 */
const TOKEN = 'github_pat_11AAAAAAA0123456789_abcdefghijklmnopqrstuvwxyz';
const RENEWED = 'github_pat_11CCCCCCC5555555555_renewedrenewedrenewedren';
const LOGIN = 'octocat';
/** The user's own GCM browser sign-in for the same login. */
const OWN = 'gho_users_own_oauth_token_from_gcm_browser_sign_in';

/** Git Credential Manager can run here (Git for Windows ships it; elsewhere it may be missing). */
const hasGcm = (() => {
  try {
    execFileSync('git', ['credential-manager', '--version'], { stdio: 'ignore', timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
})();

/** What this file sets in the environment the host's git children inherit. */
const ENV_NAMES = [
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
  'GCM_CREDENTIAL_STORE',
  'GCM_PLAINTEXT_STORE_PATH',
  'GCM_INTERACTIVE',
] as const;

let cleanup: () => Promise<void>;
let root: string;
let store: string;
let saved: (string | undefined)[] = [];

/** git's shell (hooks) takes forward slashes on Windows too. */
const posix = (p: string) => p.replace(/\\/g, '/');

/** Runs git in `root` with `stdin`, like the user's command line (no askpass: nothing answers its prompts). */
function gitWithInput(args: readonly string[], stdin: string): string {
  return execFileSync('git', ['-c', 'core.askPass=', ...args], {
    cwd: root,
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, LANGUAGE: 'C', LC_ALL: 'C', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 60_000,
  });
}

/** git stores `token` for the login in GCM (the user's browser sign-in, or the user's git keeping a copy it got). */
function gcmKeeps(token: string): void {
  gitWithInput(['credential', 'approve'], `protocol=https\nhost=github.com\nusername=${LOGIN}\npassword=${token}\n\n`);
}

/** What git's helpers (GCM) give for the login (`''`: nothing, git would have to ask). */
function gcmGives(): string {
  try {
    return gitWithInput(['credential', 'fill'], `protocol=https\nhost=github.com\nusername=${LOGIN}\n\n`);
  } catch {
    return '';
  }
}

/** A repository with one commit, granted to `m`; git's helper is GCM (from the environment). */
async function makeRepo(m: MainClient, dir: string): Promise<string> {
  await mkdir(dir);
  git(dir, ['init', '--quiet']);
  await writeFile(join(dir, 'README.md'), '# Docs\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '--quiet', '-m', 'docs: start']);
  await m.remote.allowRepositoryFolders([dir]);
  return dir;
}

/** A shell loop that waits (at most about 30 s) until `cond` holds. */
const until = (cond: string) => `n=0; until ${cond}; do n=$((n+1)); [ $n -gt 300 ] && exit 1; sleep 0.1; done`;

/** A pre-commit hook doing what git does around an authenticated request: `git credential fill`, then `approve`. */
async function authHook(dir: string, filled: string, before?: string): Promise<void> {
  const lines = [
    '#!/bin/sh',
    ...(before ? [before] : []),
    `printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill > "${posix(filled)}" || exit 1`,
    `git credential approve < "${posix(filled)}"`,
    '',
  ];
  await writeFile(join(dir, '.git', 'hooks', 'pre-commit'), lines.join('\n'), { mode: 0o755 });
}

/** Commits a new page through the host (the hooks run). */
async function commit(c: Client, id: string, dir: string, name: string): Promise<void> {
  await writeFile(join(dir, `${name}.md`), `# ${name}\n`);
  await c.remote.gitStage(id, [`${name}.md`]);
  await c.remote.gitCommit(id, `commit-${name}`, { message: `docs: add ${name}`, only: [`${name}.md`] });
}

/** A host with main and one window connected. */
async function host(ud: string, runner?: ProcessRunner) {
  const core = makeCore(join(root, ud), runner ? { runner } : {});
  const main = connectMain(core, { async trashItem() {} });
  const win = connect(core, { purpose: 'host', windowId: 1 });
  await core.ready;
  return {
    core,
    main,
    win,
    /** What host/index.ts does when the app quits: every pending `git credential reject` has run when it resolves. */
    async stop() {
      win.close();
      main.close();
      await core.dispose();
    },
  };
}

beforeAll(async () => {
  const t = await tempDir('gcm-');
  cleanup = t.cleanup;
  root = t.dir;
  store = join(root, 'gcm-store');
  await isolateGit(root);
  saved = ENV_NAMES.map((k) => process.env[k]);
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: 'manager',
    GCM_CREDENTIAL_STORE: 'plaintext',
    GCM_PLAINTEXT_STORE_PATH: store,
    GCM_INTERACTIVE: 'never',
  });
}, 60_000);

afterAll(async () => {
  ENV_NAMES.forEach((k, i) => {
    const v = saved[i];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  await cleanup?.();
}, 60_000);

beforeEach(async () => {
  await rm(store, { recursive: true, force: true });
});

describe.skipIf(!hasGcm)('the GitHub token and the user’s own Git Credential Manager sign-in (FR-REPO-03)', () => {
  it('keeps the user’s GCM sign-in for the same login on a renewed token and on Sign out, when git was never handed the token', async () => {
    gcmKeeps(OWN);
    expect(gcmGives()).toContain(`password=${OWN}`);
    const h = await host('ud-never');
    try {
      await h.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      // The fine-grained token expires; the user signs in with a new one for the same account.
      await h.main.remote.githubUseAccount({ token: RENEWED, login: LOGIN });
      expect(gcmGives()).toContain(`password=${OWN}`);
      await h.main.remote.githubUseAccount(null);
      expect(gcmGives()).toContain(`password=${OWN}`);
    } finally {
      await h.stop();
    }
    expect(gcmGives()).toContain(`password=${OWN}`);
  }, 90_000);

  it('keeps the GCM sign-in the user made after git was handed the token, through the second erase and Sign out', async () => {
    const h = await host('ud-later');
    const x = await makeRepo(h.main, join(root, 'later-x'));
    const y = await makeRepo(h.main, join(root, 'later-y'));
    const started = join(root, 'later-started');
    const go = join(root, 'later-go');
    const filled = join(root, 'later-filled.txt');
    // y's commit (another window) runs while x's ends, so the host erases x's copy once more when y has ended.
    await writeFile(join(y, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch "${posix(started)}"\n${until(`[ -f "${posix(go)}" ]`)}\n`, { mode: 0o755 });
    await authHook(x, filled, until(`[ -f "${posix(started)}" ]`));
    const xId = (await h.win.remote.openRepository(x)).repoId;
    const win2 = connect(h.core, { purpose: 'host', windowId: 2 });
    const yId = (await win2.remote.openRepository(y)).repoId;
    try {
      await h.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      const yCommit = commit(win2, yId, y, 'other');
      await commit(h.win, xId, x, 'page');
      // GCM had nothing for github.com, so the askpass answered with the token; git stored it, the host erased it.
      expect(await readFile(filled, 'utf8')).toContain(`password=${TOKEN}`);
      expect(gcmGives()).toBe('');
      // Meanwhile the user signs in to GitHub through GCM's browser sign-in in a terminal.
      gcmKeeps(OWN);
      await writeFile(go, '');
      await yCommit;
      await h.main.remote.githubUseAccount(null);
    } finally {
      win2.close();
      await h.stop();
    }
    expect(gcmGives()).toContain(`password=${OWN}`);
  }, 120_000);

  it('keeps the GCM sign-in the user made after a host ended before it erased the token, at the next start', async () => {
    const ud = 'ud-crash';
    const node = createNodeProcessRunner({ loginShellPath: false });
    const isReject = (args: readonly string[]) => args.includes('credential') && args.includes('reject');
    // A host that ends before it erased git's copy (a crash, the kill on quit): its `git credential reject` never runs.
    const dying: ProcessRunner = {
      ...node,
      run: (command, args, options) => (isReject(args) ? Promise.reject(new Error('the host has ended')) : node.run(command, args, options)),
    };
    const h = await host(ud, dying);
    try {
      const dir = await makeRepo(h.main, join(root, 'crash'));
      await authHook(dir, join(root, 'crash-filled.txt'));
      const id = (await h.win.remote.openRepository(dir)).repoId;
      await h.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await commit(h.win, id, dir, 'page');
      expect(gcmGives()).toContain(`password=${TOKEN}`);
    } finally {
      await h.stop();
    }
    // Before the next start, the user signs in through GCM: their own credential replaces the token there.
    gcmKeeps(OWN);
    const next = await host(ud);
    try {
      // main hands the host the account it keeps; the host's note says git was handed this token.
      await next.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      expect(gcmGives()).toContain(`password=${OWN}`);
    } finally {
      await next.stop();
    }
    expect(gcmGives()).toContain(`password=${OWN}`);
  }, 120_000);

  /**
   * A first run of the host in `ud`: git is handed the token in a repository; after the host erased it, the user's git
   * (which took it from GCM while GitEdit.md's command had it there) keeps a copy again. Then the app quits cleanly.
   */
  async function handedThenQuit(ud: string): Promise<void> {
    const h = await host(ud);
    try {
      const dir = await makeRepo(h.main, join(root, `${ud}-repo`));
      await authHook(dir, join(root, `${ud}-filled.txt`));
      const id = (await h.win.remote.openRepository(dir)).repoId;
      await h.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await commit(h.win, id, dir, 'page');
      expect(gcmGives()).toBe('');
      gcmKeeps(TOKEN);
    } finally {
      await h.stop();
    }
    expect(gcmGives()).toContain(`password=${TOKEN}`);
  }

  it('erases a copy of the token git kept in GCM on Sign out after the app quit cleanly and started again', async () => {
    await handedThenQuit('ud-quit-out');
    const next = await host('ud-quit-out');
    try {
      // main hands the next start the account it keeps; the user signs out.
      await next.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await next.main.remote.githubUseAccount(null);
      expect(gcmGives()).toBe('');
    } finally {
      await next.stop();
    }
  }, 120_000);

  it('erases it on a renewed token after a clean quit, and the next Sign out keeps the user’s own GCM sign-in', async () => {
    await handedThenQuit('ud-quit-renew');
    const next = await host('ud-quit-renew');
    try {
      await next.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await next.main.remote.githubUseAccount({ token: RENEWED, login: LOGIN });
      expect(gcmGives()).toBe('');
      // The user then signs in through GCM; Sign out of a token git was never handed leaves that alone.
      gcmKeeps(OWN);
      await next.main.remote.githubUseAccount(null);
      expect(gcmGives()).toContain(`password=${OWN}`);
    } finally {
      await next.stop();
    }
    expect(gcmGives()).toContain(`password=${OWN}`);
  }, 120_000);

  it('still erases a copy of GitEdit.md’s token that git keeps in GCM', async () => {
    const h = await host('ud-copy');
    try {
      const dir = await makeRepo(h.main, join(root, 'copy'));
      await authHook(dir, join(root, 'copy-filled.txt'));
      const id = (await h.win.remote.openRepository(dir)).repoId;
      await h.main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await commit(h.win, id, dir, 'page');
      expect(gcmGives()).toBe('');
      // The user's git took the token from GCM while GitEdit.md's command had it there, and kept it again.
      gcmKeeps(TOKEN);
      // A renewed token: git must not go on sending the old one.
      await h.main.remote.githubUseAccount({ token: RENEWED, login: LOGIN });
      expect(gcmGives()).toBe('');
      // The user then signs in through GCM; Sign out of a token git was never handed leaves that alone.
      gcmKeeps(OWN);
      await h.main.remote.githubUseAccount(null);
      expect(gcmGives()).toContain(`password=${OWN}`);
    } finally {
      await h.stop();
    }
  }, 120_000);
});
