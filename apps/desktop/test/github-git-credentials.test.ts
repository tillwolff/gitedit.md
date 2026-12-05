import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProcessRunner } from '@gitedit/platform';
import { createJsonAppDataStore, createNodeProcessRunner } from '@gitedit/platform-node';
import { NO_HANDED, readHandedNote } from '../src/host/github-handed';
import type { HostCore } from '../src/host/host-api';
import { connect, connectMain, git, isolateGit, makeCore, tempDir, waitFor, type Client, type MainClient } from './helpers';

/**
 * The GitHub sign-in and git's own credential helpers (FR-REPO-03, IMPLEMENTATION 3.7, NFR-07). git runs its helpers
 * first; when they have nothing, the host's askpass answers github.com with the signed-in account's token. After a
 * request that succeeded, git hands that credential to every helper to keep (`store`), so the token ended up in the
 * user's keychain or, with the `store` helper, in plain text in a file, and git kept using it after Sign out or a
 * sign-in with another account. Regression: the host erases it from the helpers again once that git command ended,
 * once more when the git commands that ran meanwhile have ended, on Sign out and on a sign-in with another token,
 * before it stops, and at the next start when it ended before it could.
 *
 * Real git, the real askpass server and the `store` helper (a plain file to look into). A pre-commit hook does what git
 * does around an authenticated request: `git credential fill` (helpers, then the askpass), then `git credential approve`.
 */
const TOKEN = 'github_pat_11AAAAAAA0123456789_abcdefghijklmnopqrstuvwxyz';
const LOGIN = 'octocat';
const OTHER_TOKEN = 'github_pat_11BBBBBBB9876543210_zyxwvutsrqponmlkjihgfedcba';
const OTHER_LOGIN = 'hubot';
const OWN = 'https://alice:own-secret@gitlab.example.com';
const GITHUB = 'protocol=https\nhost=github.com\n\n';

let cleanup: () => Promise<void>;
let root: string;
let repo: string;
let core: HostCore;
let ui: Client;
let main: MainClient;
let repoId: string;

/** git's shell (the helper command line, hooks) takes forward slashes on Windows too. */
const posix = (p: string) => p.replace(/\\/g, '/');

/** Runs git in `cwd` with `stdin`, like the user's command line (no askpass: nothing answers its prompts). */
function gitWithInput(cwd: string, args: readonly string[], stdin: string): string {
  return execFileSync('git', ['-c', 'core.askPass=', ...args], {
    cwd,
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, LANGUAGE: 'C', LC_ALL: 'C', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** What git's helpers give for github.com in `cwd` (`''`: nothing, git would have to ask). */
function helpersGive(cwd: string): string {
  try {
    return gitWithInput(cwd, ['credential', 'fill'], GITHUB);
  } catch {
    return '';
  }
}

/** A repository with one commit, granted to `m`, whose `credential.helper` is `store` with `creds`. */
async function makeRepo(m: MainClient, dir: string, creds?: string): Promise<string> {
  await mkdir(dir);
  git(dir, ['init', '--quiet']);
  await writeFile(join(dir, 'README.md'), '# Docs\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '--quiet', '-m', 'docs: start']);
  if (creds) git(dir, ['config', 'credential.helper', `store --file="${posix(creds)}"`]);
  await m.remote.allowRepositoryFolders([dir]);
  return dir;
}

/** A shell loop that waits (at most about 30 s) until `cond` holds. */
/** Waits in a hook until `cond` holds, at most 30 s (less than a test's time), then fails the hook with `why`. */
const until = (cond: string, why = `timed out waiting for: ${cond}`) =>
  `n=0; until ${cond}; do n=$((n+1)); [ $n -gt 300 ] && { echo '${why.replace(/'/g, `'\\''`)}' >&2; exit 1; }; sleep 0.1; done`;

/** A pre-commit hook doing what git does around an authenticated request; `before` and `between` (the approve) wait, `after` runs last. */
async function hook(dir: string, filled: string, o: { before?: string; between?: string; after?: string } = {}): Promise<void> {
  const lines = [
    '#!/bin/sh',
    ...(o.before ? [o.before] : []),
    `printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill > "${posix(filled)}" || exit 1`,
    ...(o.between ? [o.between] : []),
    `git credential approve < "${posix(filled)}"`,
    ...(o.after ? [o.after] : []),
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

beforeAll(async () => {
  const t = await tempDir('gdc-');
  cleanup = t.cleanup;
  root = t.dir;
  await isolateGit(root);
  core = makeCore(join(root, 'ud'));
  main = connectMain(core, { async trashItem() {} });
  ui = connect(core, { purpose: 'host', windowId: 1 });
  await core.ready;
  repo = await makeRepo(main, join(root, 'repo'));
  repoId = (await ui.remote.openRepository(repo)).repoId;
}, 120_000);

afterAll(async () => {
  ui?.close();
  main?.close();
  await core?.dispose();
  await cleanup?.();
}, 60_000);

describe('the GitHub token and git’s credential helpers (FR-REPO-03)', () => {
  it('erases the token from git’s credential helpers when the git command it answered has ended', async () => {
    const creds = join(root, 'git-credentials');
    const filled = join(root, 'filled.txt');
    // The user's own credential for another host, kept by the same helper.
    await writeFile(creds, `${OWN}\n`);
    git(repo, ['config', 'credential.helper', `store --file="${posix(creds)}"`]);
    await hook(repo, filled);
    await main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
    try {
      await commit(ui, repoId, repo, 'page');
      // The helper had nothing for github.com, so the askpass answered with the account (git asked it, then stored it).
      const answer = await readFile(filled, 'utf8');
      expect(answer).toContain(`username=${LOGIN}`);
      expect(answer).toContain(`password=${TOKEN}`);
      // git's helper keeps no copy of the token; the user's own credential stays.
      await waitFor(async () => !(await readFile(creds, 'utf8')).includes(TOKEN), 15_000);
      expect(await readFile(creds, 'utf8')).toContain(OWN);
    } finally {
      await main.remote.githubUseAccount(null);
      git(repo, ['config', '--unset', 'credential.helper']);
    }
  }, 60_000);

  it('erases the copy a git command running meanwhile took from the helper, and Sign out leaves none', async () => {
    // Two windows commit at the same time. x's git gets the token from the askpass and stores it; y's git takes that
    // copy from the helper (the askpass is not asked) and stores it again after x's command ended and was cleaned up.
    const creds = join(root, 'shared-credentials');
    await writeFile(creds, `${OWN}\n`);
    const x = await makeRepo(main, join(root, 'x'), creds);
    const y = await makeRepo(main, join(root, 'y'), creds);
    const go = join(root, 'go');
    const filledY = join(root, 'filled-y.txt');
    // x's command goes on until y's git has taken the copy: the host erases it as soon as x's command has ended, which
    // can be sooner than y's hook looks again.
    await hook(x, join(root, 'filled-x.txt'), {
      after: until(`grep -q '${TOKEN}' "${posix(filledY)}"`, "y's git never got the token from the credential helper while x's command ran"),
    });
    await hook(y, filledY, { before: until(`grep -q '${TOKEN}' "${posix(creds)}"`), between: until(`[ -f "${posix(go)}" ]`) });
    const xId = (await ui.remote.openRepository(x)).repoId;
    const win2 = connect(core, { purpose: 'host', windowId: 2 });
    const yId = (await win2.remote.openRepository(y)).repoId;
    await main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
    try {
      const yCommit = commit(win2, yId, y, 'other');
      // A hook that gave up says why (its output), not only that it stopped the commit.
      await commit(ui, xId, x, 'page').catch((e: unknown) => {
        throw new Error(`${(e as Error).message} ${String((e as { details?: { output?: unknown } }).details?.output ?? '')}`.trim(), { cause: e });
      });
      await writeFile(go, '');
      await yCommit;
      // y's git got the token from the helper, not from the askpass, and stored it again after x's had ended.
      expect(await readFile(filledY, 'utf8')).toContain(`password=${TOKEN}`);
      await waitFor(async () => !(await readFile(creds, 'utf8')).includes(TOKEN), 15_000);
      await main.remote.githubUseAccount(null);
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      expect(await readFile(creds, 'utf8')).toContain(OWN);
      expect(helpersGive(y)).not.toContain(TOKEN);
    } finally {
      await main.remote.githubUseAccount(null);
      win2.close();
    }
  }, 90_000);

  it('erases the token from git’s credential helpers on Sign out and on a sign-in with another token', async () => {
    // Helpers of the user's own configuration (the keychain, `~/.git-credentials`), given here as environment config,
    // holding a copy the host did not see being kept: the user's own git, run while a GitEdit push had the token there.
    const creds = join(root, 'global-credentials');
    await writeFile(creds, `${OWN}\n`);
    const names = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'] as const;
    const saved = names.map((k) => process.env[k]);
    process.env['GIT_CONFIG_COUNT'] = '1';
    process.env['GIT_CONFIG_KEY_0'] = 'credential.helper';
    process.env['GIT_CONFIG_VALUE_0'] = `store --file="${posix(creds)}"`;
    const keep = (login: string, token: string) =>
      gitWithInput(root, ['credential', 'approve'], `protocol=https\nhost=github.com\nusername=${login}\npassword=${token}\n\n`);
    /** A GitEdit command the askpass answers with the account's token (the host erases git's copy when it has ended). */
    const handed = async (name: string) => {
      await hook(repo, join(root, `filled-${name}.txt`));
      await commit(ui, repoId, repo, name);
      expect(await readFile(join(root, `filled-${name}.txt`), 'utf8')).toContain('password=github_pat_');
    };
    try {
      await main.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await handed('signout-a');
      keep(LOGIN, TOKEN);
      expect(helpersGive(root)).toContain(TOKEN);
      // A sign-in with another token: git must not go on sending the first one.
      await main.remote.githubUseAccount({ token: OTHER_TOKEN, login: OTHER_LOGIN });
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      await handed('signout-b');
      keep(OTHER_LOGIN, OTHER_TOKEN);
      await main.remote.githubUseAccount(null);
      expect(await readFile(creds, 'utf8')).not.toContain(OTHER_TOKEN);
      expect(await readFile(creds, 'utf8')).toContain(OWN);
      expect(helpersGive(root)).toBe('');
    } finally {
      await main.remote.githubUseAccount(null);
      names.forEach((k, i) => {
        const v = saved[i];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      });
    }
  }, 60_000);
});

describe('the GitHub token when the host stops (FR-REPO-03)', () => {
  it('is erased before the host has stopped, when it stops during a git command git kept the token for', async () => {
    const c = makeCore(join(root, 'ud-stop'));
    const m = connectMain(c, { async trashItem() {} });
    const w = connect(c, { purpose: 'host', windowId: 1 });
    await c.ready;
    const creds = join(root, 'stop-credentials');
    await writeFile(creds, `${OWN}\n`);
    const dir = await makeRepo(m, join(root, 'stop'), creds);
    // Like a push still uploading after git stored the credential.
    await hook(dir, join(root, 'filled-stop.txt'));
    await writeFile(join(dir, '.git', 'hooks', 'post-commit'), '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const id = (await w.remote.openRepository(dir)).repoId;
    await m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
    const running = commit(w, id, dir, 'page').catch(() => {});
    await waitFor(async () => (await readFile(creds, 'utf8')).includes(TOKEN), 20_000);
    // What the host process does when the app quits (host/index.ts `shutdown`), before it exits.
    await c.dispose();
    expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
    expect(await readFile(creds, 'utf8')).toContain(OWN);
    await running;
    w.close();
    m.close();
  }, 60_000);

  it('is erased at the next start when the host ended before it could, and a start after a clean stop runs nothing', async () => {
    const ud = join(root, 'ud-crash');
    const creds = join(root, 'crash-credentials');
    await writeFile(creds, `${OWN}\n`);
    const node = createNodeProcessRunner({ loginShellPath: false });
    const isReject = (args: readonly string[]) => args.includes('credential') && args.includes('reject');
    // A host that ends before it erased the copy (a crash, a kill): its `git credential reject` never runs.
    const dying: ProcessRunner = {
      ...node,
      run: (command, args, options) => (isReject(args) ? Promise.reject(new Error('the host has ended')) : node.run(command, args, options)),
    };
    {
      const c = makeCore(ud, { runner: dying });
      const m = connectMain(c, { async trashItem() {} });
      const w = connect(c, { purpose: 'host', windowId: 1 });
      await c.ready;
      const dir = await makeRepo(m, join(root, 'crash'), creds);
      await hook(dir, join(root, 'filled-crash.txt'));
      const id = (await w.remote.openRepository(dir)).repoId;
      await m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await commit(w, id, dir, 'page');
      expect(await readFile(creds, 'utf8')).toContain(TOKEN);
      w.close();
      m.close();
      await c.dispose();
    }
    // The next starts: main hands the host the account it keeps (`GitHubAccountStore.load`).
    const asked: string[] = [];
    const rejects: string[] = [];
    const recording: ProcessRunner = {
      ...node,
      run: (command, args, options) => {
        if (args.includes('credential') && args.includes('fill')) asked.push(resolve(options.cwd));
        if (isReject(args)) rejects.push(resolve(options.cwd));
        return node.run(command, args, options);
      },
    };
    /** A start of the host that is handed the account, then stops cleanly; the folders git's helpers were asked and erased in. */
    const start = async (): Promise<{ asked: string[]; rejects: string[] }> => {
      asked.length = 0;
      rejects.length = 0;
      const c = makeCore(ud, { runner: recording });
      const m = connectMain(c, { async trashItem() {} });
      await c.ready;
      await m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      m.close();
      await c.dispose();
      return { asked: [...asked], rejects: [...rejects] };
    };
    // After the crash: the user's helpers and the repository's (the folder noted with it) are asked; the repository's
    // still give the token, so it is erased there.
    const first = await start();
    expect(first.asked).toEqual(expect.arrayContaining([join(root, 'ud-crash'), join(root, 'crash')]));
    expect(first.rejects).toEqual([join(root, 'crash')]);
    expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
    expect(await readFile(creds, 'utf8')).toContain(OWN);
    // After a clean stop nothing was left to erase: a regular start does not touch git's helpers.
    expect(await start()).toEqual({ asked: [], rejects: [] });
  }, 90_000);

  /** A host in `ud` with main and one window connected, started; `stop()` is what the host does when the app quits. */
  const started = async (ud: string, runner?: ProcessRunner) => {
    const c = makeCore(join(root, ud), runner ? { runner } : {});
    const m = connectMain(c, { async trashItem() {} });
    const w = connect(c, { purpose: 'host', windowId: 1 });
    await c.ready;
    return {
      m,
      w,
      async stop() {
        w.close();
        m.close();
        await c.dispose();
      },
    };
  };

  it('is erased on Sign out after a clean stop and a new start, when git kept a copy of it', async () => {
    const creds = join(root, 'quit-credentials');
    await writeFile(creds, `${OWN}\n`);
    const first = await started('ud-quit');
    try {
      const dir = await makeRepo(first.m, join(root, 'quit'), creds);
      await hook(dir, join(root, 'filled-quit.txt'));
      const id = (await first.w.remote.openRepository(dir)).repoId;
      await first.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await commit(first.w, id, dir, 'page');
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      // The user's git took the token from the helper while GitEdit.md's command had it there, and kept it again.
      gitWithInput(dir, ['credential', 'approve'], `protocol=https\nhost=github.com\nusername=${LOGIN}\npassword=${TOKEN}\n\n`);
      expect(await readFile(creds, 'utf8')).toContain(TOKEN);
    } finally {
      await first.stop();
    }
    // A run in which git cannot be found (it was uninstalled meanwhile): that Sign out erases nothing, so the note stays.
    const missing = (): never => {
      throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    };
    const noGit: ProcessRunner = { run: async () => missing(), spawn: missing, which: async () => null };
    const broken = await started('ud-quit', noGit);
    try {
      await broken.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await broken.m.remote.githubUseAccount(null);
      expect(await readFile(creds, 'utf8')).toContain(TOKEN);
    } finally {
      await broken.stop();
    }
    const next = await started('ud-quit');
    try {
      await next.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await next.m.remote.githubUseAccount(null);
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      expect(await readFile(creds, 'utf8')).toContain(OWN);
    } finally {
      await next.stop();
    }
  }, 90_000);

  it('is erased at the next start when git’s helper did not erase it although `git credential reject` succeeded', async () => {
    const creds = join(root, 'locked-credentials');
    const lock = `${creds}.lock`;
    await writeFile(creds, `${OWN}\n`);
    const first = await started('ud-locked');
    try {
      const dir = await makeRepo(first.m, join(root, 'locked'), creds);
      // Another git holds the `store` file's lock while the host erases the token: the helper cannot erase it, and
      // `git credential reject` still exits 0.
      await hook(dir, join(root, 'filled-locked.txt'), { after: `: > "${posix(lock)}"` });
      const id = (await first.w.remote.openRepository(dir)).repoId;
      await first.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await commit(first.w, id, dir, 'page');
      expect(await readFile(creds, 'utf8')).toContain(TOKEN);
      await rm(lock);
    } finally {
      await first.stop();
    }
    const next = await started('ud-locked');
    try {
      // The host saw that the token stayed: the next start with this sign-in erases it.
      await next.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      await next.m.remote.githubUseAccount(null);
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      expect(await readFile(creds, 'utf8')).toContain(OWN);
    } finally {
      await next.stop();
    }
  }, 90_000);

  /**
   * Sign out while the git command the host handed the token to still runs (a push still uploading): git has not stored
   * the token yet, so the erase at Sign out finds nothing. The command stores it when it ends, and the erases after it
   * do not take: `lock`, another git holds the `store` file's lock until the host has stopped; `kill`, the host ends
   * before its `git credential reject` can run (a crash, main's kill on quit). The note must keep the token, so a later
   * sign-in with it and Sign out erase it.
   */
  for (const how of ['lock', 'kill'] as const) {
    it(`is erased later when Sign out came while the git command it was handed to still ran and its erase did not take (${how})`, async () => {
      const ud = `ud-during-${how}`;
      const creds = join(root, `during-${how}-credentials`);
      const lock = `${creds}.lock`;
      const go = join(root, `during-${how}-go`);
      const filled = join(root, `filled-during-${how}.txt`);
      await writeFile(creds, `${OWN}\n`);
      const node = createNodeProcessRunner({ loginShellPath: false });
      let dead = false;
      const dying: ProcessRunner = {
        ...node,
        run: (command, args, options) =>
          dead && args.includes('credential') && args.includes('reject') ? Promise.reject(new Error('the host has ended')) : node.run(command, args, options),
      };
      const first = await started(ud, dying);
      try {
        const dir = await makeRepo(first.m, join(root, `during-${how}`), creds);
        // git asks for the credential, uploads until `go`, then stores it; with `lock`, another git then holds the store's lock.
        await hook(dir, filled, { between: until(`[ -f "${posix(go)}" ]`), ...(how === 'lock' ? { after: `: > "${posix(lock)}"` } : {}) });
        const id = (await first.w.remote.openRepository(dir)).repoId;
        await first.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
        const running = commit(first.w, id, dir, 'page');
        await waitFor(async () => (await readFile(filled, 'utf8').catch(() => '')).includes(TOKEN), 20_000);
        await first.m.remote.githubUseAccount(null);
        if (how === 'kill') dead = true;
        await writeFile(go, '');
        await running;
        expect(await readFile(creds, 'utf8')).toContain(TOKEN);
      } finally {
        await first.stop();
        await rm(lock, { force: true });
      }
      expect(await readFile(creds, 'utf8')).toContain(TOKEN);
      const next = await started(ud);
      try {
        // The only way back to that token after a Sign out: the user signs in with it again (the note kept it pending,
        // so that start erases it), and signs out.
        await next.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
        expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
        await next.m.remote.githubUseAccount(null);
        expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
        expect(await readFile(creds, 'utf8')).toContain(OWN);
        expect(helpersGive(join(root, `during-${how}`))).toBe('');
      } finally {
        await next.stop();
      }
    }, 120_000);
  }

  it('is erased later when the git command it was handed to ends while Sign out still erases, and its own erase did not take', async () => {
    // Sign out asks git's helpers in every noted folder (one `git credential fill` each, seconds with Git Credential
    // Manager). The push ends meanwhile, after Sign out asked its folder; its own erase does not take (another git holds
    // the `store` lock), and no other git runs when Sign out's erase ends. The note must keep the token.
    const ud = 'ud-during-end';
    const creds = join(root, 'during-end-credentials');
    const lock = `${creds}.lock`;
    const go = join(root, 'during-end-go');
    const filled = join(root, 'filled-during-end.txt');
    const dir = join(root, 'during-end');
    await writeFile(creds, `${OWN}\n`);
    const node = createNodeProcessRunner({ loginShellPath: false });
    /** git children running now (a `git credential fill` held back at `gate` does not count until it runs), and since when. */
    let running = 0;
    let since = Date.now();
    const begin = () => void ((running += 1), (since = Date.now()));
    const ended = () => void ((running -= 1), (since = Date.now()));
    let gate: Promise<void> | null = null;
    let open = () => {};
    const asked: string[] = [];
    const slow: ProcessRunner = {
      ...node,
      run: async (command, args, options) => {
        const fill = args.includes('credential') && args.includes('fill');
        // Sign out's erase in the user-data folder is slow.
        if (fill && gate && resolve(options.cwd) === join(root, ud)) await gate;
        begin();
        try {
          return await node.run(command, args, options);
        } finally {
          ended();
          if (fill) asked.push(resolve(options.cwd));
        }
      },
      spawn: (command, args, options) => {
        const h = node.spawn(command, args, options);
        begin();
        void h.exited.then(ended, ended);
        return h;
      },
    };
    const first = await started(ud, slow);
    try {
      await makeRepo(first.m, dir, creds);
      // git asks for the credential, uploads until `go`, then stores it; then another git holds the store's lock.
      await hook(dir, filled, { between: until(`[ -f "${posix(go)}" ]`), after: `: > "${posix(lock)}"` });
      const id = (await first.w.remote.openRepository(dir)).repoId;
      await first.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      const committing = commit(first.w, id, dir, 'page');
      await waitFor(async () => (await readFile(filled, 'utf8').catch(() => '')).includes(TOKEN), 20_000);
      gate = new Promise<void>((r) => (open = r));
      asked.length = 0;
      const signingOut = first.m.remote.githubUseAccount(null);
      // Sign out asked the repository's helpers: nothing there yet (git stores the token when it has succeeded).
      await waitFor(() => asked.includes(dir), 20_000);
      await writeFile(go, '');
      await committing;
      // The push stored the token and ended; its own erase did not take. Sign out's erase ends when no git has run for a
      // while (the refresh after the commit is done).
      expect(await readFile(creds, 'utf8')).toContain(TOKEN);
      await waitFor(() => running === 0 && Date.now() - since >= 1_000, 20_000);
      open();
      await signingOut;
    } finally {
      open();
      await first.stop();
      await rm(lock, { force: true });
    }
    expect(await readFile(creds, 'utf8')).toContain(TOKEN);
    const next = await started(ud);
    try {
      // The note kept the token: a sign-in with it erases it, and Sign out leaves none.
      await next.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      await next.m.remote.githubUseAccount(null);
      expect(await readFile(creds, 'utf8')).not.toContain(TOKEN);
      expect(await readFile(creds, 'utf8')).toContain(OWN);
      expect(helpersGive(dir)).toBe('');
    } finally {
      await next.stop();
    }
  }, 120_000);

  it('drops its note when the app quits while Sign out still erases and a git command ran at Sign out', async () => {
    // The app quits right after Sign out, while its erase still asks git's helpers. A git command running at Sign out
    // (cat-file, kept for blob reads) is stopped with the host; the erase after it is due when Sign out's erase ends,
    // inside the host's last wait. It must run there: nothing is left in git's helpers, so the note goes.
    const ud = 'ud-quit-erasing';
    const creds = join(root, 'quit-erasing-credentials');
    await writeFile(creds, `${OWN}\n`);
    const node = createNodeProcessRunner({ loginShellPath: false });
    let gate: Promise<void> | null = null;
    let open = () => {};
    let held = false;
    const slow: ProcessRunner = {
      ...node,
      run: async (command, args, options) => {
        // Sign out's erase in the user-data folder is slow.
        if (gate && args.includes('credential') && args.includes('fill') && resolve(options.cwd) === join(root, ud)) {
          held = true;
          await gate;
        }
        return node.run(command, args, options);
      },
      spawn: (command, args, options) => {
        const h = node.spawn(command, args, options);
        // The host stops cat-file when it stops, then waits for git's helpers: Sign out's erase ends after that.
        if (args.includes('cat-file')) void h.exited.finally(() => setTimeout(() => open(), 100));
        return h;
      },
    };
    const logged: string[] = [];
    const c = makeCore(join(root, ud), { runner: slow, catFileIdleMs: 60_000, log: (m) => void logged.push(m) });
    const m = connectMain(c, { async trashItem() {} });
    const w = connect(c, { purpose: 'host', windowId: 1 });
    const reader = connect(c, { purpose: 'host:workspace-worker', windowId: 1 });
    await c.ready;
    const dir = await makeRepo(m, join(root, 'quit-erasing'), creds);
    await hook(dir, join(root, 'filled-quit-erasing.txt'));
    const id = (await w.remote.openRepository(dir)).repoId;
    await m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
    await commit(w, id, dir, 'page');
    await waitFor(async () => !(await readFile(creds, 'utf8')).includes(TOKEN), 15_000);
    // A blob read leaves cat-file running.
    await reader.remote.gitReadBlob(id, 'HEAD', 'README.md');
    gate = new Promise<void>((r) => (open = r));
    const signingOut = m.remote.githubUseAccount(null).catch(() => {});
    await waitFor(() => held, 20_000);
    // What the host process does when the app quits (host/index.ts `shutdown`), before it exits.
    reader.close();
    w.close();
    m.close();
    await c.dispose();
    // As the host left it when it stopped (the process exits right after).
    const note = await readHandedNote(createJsonAppDataStore(join(root, ud, 'host-data')));
    open();
    await signingOut;
    expect(note).toEqual(NO_HANDED);
    expect(logged.filter((l) => l.includes('credential helpers'))).toEqual([]);
    expect(await readFile(creds, 'utf8')).toBe(`${OWN}\n`);
  }, 120_000);

  it('drops its note once the git command still running at Sign out has ended and the erase after it took', async () => {
    const creds = join(root, 'during-ok-credentials');
    const go = join(root, 'during-ok-go');
    const filled = join(root, 'filled-during-ok.txt');
    await writeFile(creds, `${OWN}\n`);
    const first = await started('ud-during-ok');
    try {
      const dir = await makeRepo(first.m, join(root, 'during-ok'), creds);
      await hook(dir, filled, { between: until(`[ -f "${posix(go)}" ]`) });
      const id = (await first.w.remote.openRepository(dir)).repoId;
      await first.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      const running = commit(first.w, id, dir, 'page');
      await waitFor(async () => (await readFile(filled, 'utf8').catch(() => '')).includes(TOKEN), 20_000);
      await first.m.remote.githubUseAccount(null);
      await writeFile(go, '');
      await running;
      await waitFor(async () => !(await readFile(creds, 'utf8')).includes(TOKEN), 15_000);
    } finally {
      await first.stop();
    }
    // Nothing is left to erase: a sign-in with that token and Sign out in the next run do not touch git's helpers.
    const node = createNodeProcessRunner({ loginShellPath: false });
    const asked: string[] = [];
    const recording: ProcessRunner = {
      ...node,
      run: (command, args, options) => {
        if (args.includes('credential')) asked.push(args.join(' '));
        return node.run(command, args, options);
      },
    };
    const next = await started('ud-during-ok', recording);
    try {
      await next.m.remote.githubUseAccount({ token: TOKEN, login: LOGIN });
      await next.m.remote.githubUseAccount(null);
      expect(asked).toEqual([]);
      expect(await readFile(creds, 'utf8')).toBe(`${OWN}\n`);
    } finally {
      await next.stop();
    }
  }, 120_000);
});
