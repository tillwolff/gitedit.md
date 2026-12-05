import { describe, expect, it } from 'vitest';
import type { ProcessHandle, ProcessResult, ProcessRunner, SpawnOptions } from '@gitedit/platform';
import { ASKPASS_TOKEN_VAR, createCredentialRunner, type ChildAskpass } from '../src/host/credential-runner';
import type { GitCredential } from '../src/shared/github-credentials';

/**
 * The host's runner keeps the GitHub token out of git's credential helpers (FR-REPO-03, NFR-07): each git child with
 * the askpass bridge gets a token of its own, and the credentials the host handed that child are rejected with the same
 * git, folder and environment when it has ended, before the call reports its end. Every later reject runs only where
 * `git credential fill` still gives the token (Git Credential Manager erases by host and user name), and every reject is
 * followed by that fill: git's reject exits 0 also when a helper could not erase.
 */
const TOKEN = 'github_pat_11AAAAAAA0123456789_abcdefghijklmnopqrstuvwxyz';
const CRED: GitCredential = { protocol: 'https', host: 'github.com', username: 'octocat', password: TOKEN };
/** The input of `git credential reject` for {@link CRED}, and for it with the path git names with `credential.useHttpPath`. */
const REJECTED = `protocol=https\nhost=github.com\nusername=octocat\npassword=${TOKEN}\n\n`;
const REJECTED_PATH = `protocol=https\nhost=github.com\npath=octo/docs.git\nusername=octocat\npassword=${TOKEN}\n\n`;
/** The input of `git credential fill` asking for them (no password). */
const QUERY = 'protocol=https\nhost=github.com\nusername=octocat\n\n';
const QUERY_PATH = 'protocol=https\nhost=github.com\npath=octo/docs.git\nusername=octocat\n\n';
/** The user's own credential for the same login (Git Credential Manager's browser sign-in). */
const OWN = 'gho_users_own_oauth_token';

interface Call {
  readonly kind: 'run' | 'spawn';
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
}

/**
 * Records every call; spawned children run until `exit(n)` (`n`: the spawn's index, the last by default). `held` is the
 * password git's helpers give a `git credential fill` for its input (`null`: none, git fails; `'throw'`: git cannot
 * run); by default the token. A `git credential reject` that exits 0 erases that password for its input in that folder,
 * like `store` (unless `eraseFails`: a helper that could not erase, git exits 0 all the same); `keep()` stores every
 * erased one again (another git that took a copy before keeps it again).
 */
function fakeRunner(o: { rejectExit?: number; eraseFails?: boolean; held?: (stdin: string, cwd: string) => string | null | 'throw' } = {}) {
  const calls: Call[] = [];
  const exits: ((e: { exitCode: number; signal: string | null }) => void)[] = [];
  const erased = new Set<string>();
  const result = (exitCode = 0, stdout = ''): ProcessResult => ({
    exitCode,
    signal: null,
    stdout: new TextEncoder().encode(stdout),
    stderr: '',
    durationMs: 1,
  });
  const runner: ProcessRunner = {
    async run(command, args, options) {
      calls.push({ kind: 'run', command, args, options });
      const stdin = String(options.stdin);
      if (args.join(' ') === 'credential fill') {
        const password = (o.held ?? (() => TOKEN))(stdin, options.cwd);
        if (password === 'throw') throw new Error('git could not run');
        // The query with this password is the input of the reject that would have erased it.
        const gone = password !== null && erased.has(`${options.cwd}\0${stdin.slice(0, -1)}password=${password}\n\n`);
        return password === null || gone ? result(128) : result(0, `${stdin.trimEnd()}\npassword=${password}\n`);
      }
      if (args.join(' ') === 'credential reject') {
        const exitCode = o.rejectExit ?? 0;
        if (exitCode === 0 && !o.eraseFails) erased.add(`${options.cwd}\0${stdin}`);
        return result(exitCode);
      }
      return result(0);
    },
    spawn(command, args, options) {
      calls.push({ kind: 'spawn', command, args, options });
      const exited = new Promise<{ exitCode: number; signal: string | null }>((r) => exits.push(r));
      return { pid: 7, write() {}, endInput() {}, onStdout() {}, onStderr() {}, exited, kill() {} } satisfies ProcessHandle;
    },
    which: async () => null,
  };
  const of = (cmd: string) => calls.filter((c) => c.args.join(' ') === cmd).map((c) => [c.options.cwd, c.options.stdin]);
  return {
    runner,
    calls,
    rejects: () => of('credential reject'),
    fills: () => of('credential fill'),
    /** The git calls in order, with their folders. */
    order: () => calls.map((c) => [c.args.join(' '), c.options.cwd]),
    keep: () => erased.clear(),
    exit: (n = exits.length - 1, exitCode = 0) => exits[n]!({ exitCode, signal: null }),
  };
}

/** Lets the runner's follow-ups (promise callbacks) run. */
const settled = () => new Promise((r) => setTimeout(r, 0));

/** Children of the engine token `engine-token` get `child-<n>`; `hand` lists what the host answers each of them with. */
function children(hand: (n: number) => readonly GitCredential[]) {
  const disposed: string[] = [];
  let n = 0;
  const child = (env: Readonly<Record<string, string | undefined>> | undefined): ChildAskpass | null => {
    if (env?.[ASKPASS_TOKEN_VAR] !== 'engine-token') return null;
    const token = `child-${++n}`;
    return { token, handed: hand(n), dispose: () => void disposed.push(token) };
  };
  return { child, disposed };
}

const ENV = { [ASKPASS_TOKEN_VAR]: 'engine-token', GIT_ASKPASS: '/askpass.sh', SSH_ASKPASS: '/askpass.sh', GIT_CONFIG_GLOBAL: '/home/me/.gitconfig' };

describe('the host runner and git’s credential helpers (FR-REPO-03)', () => {
  it('gives each child its own askpass token, and rejects what it was handed when it has ended', async () => {
    const base = fakeRunner();
    const c = children(() => [CRED, CRED]);
    const runner = createCredentialRunner(base.runner, { child: c.child });
    await runner.run('/usr/bin/git', ['fetch', 'origin'], { cwd: '/repo', env: ENV });
    // Then whether the helpers still give it (a helper that could not erase: git's reject exits 0 all the same).
    expect(base.calls.map((x) => [x.kind, x.args.join(' '), x.options.cwd])).toEqual([
      ['run', 'fetch origin', '/repo'],
      ['run', 'credential reject', '/repo'],
      ['run', 'credential fill', '/repo'],
    ]);
    expect(base.calls[0]!.options.env?.[ASKPASS_TOKEN_VAR]).toBe('child-1');
    const reject = base.calls[1]!;
    expect(reject.command).toBe('/usr/bin/git');
    expect(reject.options.stdin).toBe(`protocol=https\nhost=github.com\nusername=octocat\npassword=${TOKEN}\n\n`);
    // The child's own environment (its helpers and config), without the askpass: erasing never prompts.
    expect(reject.options.env).toMatchObject({ GIT_CONFIG_GLOBAL: '/home/me/.gitconfig', GIT_TERMINAL_PROMPT: '0' });
    expect(reject.options.env?.['GIT_ASKPASS']).toBeUndefined();
    expect(reject.options.env?.[ASKPASS_TOKEN_VAR]).toBeUndefined();
    expect(c.disposed).toEqual(['child-1']);
  });

  it('reports a streaming child’s end only after its credentials were rejected', async () => {
    const base = fakeRunner();
    const c = children(() => [CRED]);
    const runner = createCredentialRunner(base.runner, { child: c.child });
    const h = runner.spawn('git', ['push', '--progress'], { cwd: '/repo', env: ENV });
    expect(base.calls.map((x) => x.args.join(' '))).toEqual(['push --progress']);
    base.exit();
    expect(await h.exited).toEqual({ exitCode: 0, signal: null });
    expect(base.calls.map((x) => x.args.join(' '))).toEqual(['push --progress', 'credential reject', 'credential fill']);
    expect(h.pid).toBe(7);
  });

  it('runs nothing more for a child that was handed nothing, or that has no askpass bridge', async () => {
    const base = fakeRunner();
    const c = children(() => []);
    const runner = createCredentialRunner(base.runner, { child: c.child });
    await runner.run('git', ['status'], { cwd: '/repo', env: ENV });
    await runner.run('git', ['-C', '/repo', 'ls-files'], { cwd: '/repo', env: { GIT_TERMINAL_PROMPT: '0' } });
    expect(base.calls.map((x) => x.args.join(' '))).toEqual(['status', '-C /repo ls-files']);
    expect(base.calls[1]!.options.env).toEqual({ GIT_TERMINAL_PROMPT: '0' });
    expect(c.disposed).toEqual(['child-1']);
  });

  it('rejects once more in the same place when the children that ran meanwhile have ended', async () => {
    // Another git (another window's fetch) may take the copy from a helper before the reject and keep it again later.
    const base = fakeRunner();
    const c = children((n) => (n === 2 ? [CRED] : []));
    const runner = createCredentialRunner(base.runner, { child: c.child });
    const other = runner.spawn('git', ['fetch', 'origin'], { cwd: '/other', env: ENV });
    await runner.run('git', ['push', 'origin'], { cwd: '/repo', env: ENV });
    expect(base.rejects()).toEqual([['/repo', REJECTED]]);
    // The fetch took the copy from the helper before the reject and keeps it again.
    base.keep();
    base.exit(0);
    await other.exited;
    await settled();
    expect(base.rejects()).toEqual([
      ['/repo', REJECTED],
      ['/repo', REJECTED],
    ]);
  });

  it('forgets a token in the places it is given and where children got it, and again when the running children ended', async () => {
    // The helpers give each login its token.
    const base = fakeRunner({ held: (stdin) => (stdin.includes('username=hubot') ? 'github_pat_other' : TOKEN) });
    const withPath: GitCredential = { ...CRED, path: 'octo/docs.git' };
    const c = children((n) => (n === 1 ? [withPath] : []));
    const runner = createCredentialRunner(base.runner, { child: c.child });
    await runner.run('/usr/bin/git', ['push', 'origin'], { cwd: '/repo', env: ENV });
    const running = runner.spawn('/usr/bin/git', ['fetch', 'origin'], { cwd: '/other', env: ENV });
    // A git outside GitEdit.md took the copy from the helper before the reject and keeps it again.
    base.keep();
    base.calls.length = 0;
    const userData = { command: '/usr/bin/git', cwd: '/user-data', env: { GIT_CONFIG_GLOBAL: '/home/me/.gitconfig', [ASKPASS_TOKEN_VAR]: 'engine-token' } };
    expect((await runner.forget(TOKEN, [CRED], [userData])).ok).toBe(true);
    const once = [
      ['/repo', REJECTED],
      ['/repo', REJECTED_PATH],
      ['/user-data', REJECTED],
      ['/user-data', REJECTED_PATH],
    ];
    expect(base.rejects().sort()).toEqual([...once].sort());
    // The user-data folder's environment, without the askpass.
    const atUserData = base.calls.find((x) => x.options.cwd === '/user-data')!;
    expect(atUserData.options.env).toMatchObject({ GIT_CONFIG_GLOBAL: '/home/me/.gitconfig', GIT_TERMINAL_PROMPT: '0' });
    expect(atUserData.options.env?.[ASKPASS_TOKEN_VAR]).toBeUndefined();
    // Another token: only the places given, nothing the children got.
    const other: GitCredential = { ...CRED, username: 'hubot', password: 'github_pat_other' };
    base.calls.length = 0;
    await runner.forget(other.password, [other], [userData]);
    expect(base.rejects()).toEqual([['/user-data', 'protocol=https\nhost=github.com\nusername=hubot\npassword=github_pat_other\n\n']]);
    // Once more when the fetch that ran meanwhile has ended (it took a copy before and keeps it again).
    base.calls.length = 0;
    base.keep();
    base.exit(0);
    await running.exited;
    await settled();
    expect(
      base
        .rejects()
        .filter(([, stdin]) => stdin !== undefined && String(stdin).includes(TOKEN))
        .sort(),
    ).toEqual([...once].sort());
  });

  it('erases later only where git’s helpers still give the token for that login, never the user’s own credential', async () => {
    // Git Credential Manager erases by host and user name whatever the password: a reject after the user signed in there
    // for the same login would erase the user's own credential.
    let held: string | null = TOKEN;
    const base = fakeRunner({ held: () => held });
    const withPath: GitCredential = { ...CRED, path: 'octo/docs.git' };
    const c = children((n) => (n === 2 ? [withPath] : []));
    const runner = createCredentialRunner(base.runner, { child: c.child, log: () => {} });
    const other = runner.spawn('git', ['fetch', 'origin'], { cwd: '/other', env: ENV });
    await runner.run('git', ['push', 'origin'], { cwd: '/repo', env: ENV });
    // Right after the push, unchecked: git has just stored the token there. The fill after it only checks that it took.
    expect(base.order()).toEqual([
      ['fetch origin', '/other'],
      ['push origin', '/repo'],
      ['credential reject', '/repo'],
      ['credential fill', '/repo'],
    ]);
    expect(base.rejects()).toEqual([['/repo', REJECTED_PATH]]);
    // The user signs in with their own credential for that login before the fetch has ended.
    held = OWN;
    base.exit(0);
    await other.exited;
    await settled();
    expect(base.fills()).toEqual([
      ['/repo', QUERY_PATH],
      ['/repo', QUERY_PATH],
    ]);
    expect(base.rejects()).toEqual([['/repo', REJECTED_PATH]]);
    // The query has no password (git would not ask the helpers) and cannot prompt: no askpass, terminal or GCM window.
    const fill = base.calls.find((x) => x.args.join(' ') === 'credential fill')!;
    expect(fill.options.env).toMatchObject({
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_CONFIG_GLOBAL: '/home/me/.gitconfig',
    });
    expect(fill.options.env?.[ASKPASS_TOKEN_VAR]).toBeUndefined();

    // forget: the user's own credential, none (git fails at the prompt), git that cannot run, then the token.
    const userData = { command: 'git', cwd: '/user-data', env: {} };
    expect((await runner.forget(TOKEN, [CRED], [userData])).ok).toBe(true);
    held = null;
    expect((await runner.forget(TOKEN, [CRED], [userData])).ok).toBe(true);
    held = 'throw';
    expect((await runner.forget(TOKEN, [CRED], [userData])).ok).toBe(false);
    expect(base.rejects()).toEqual([['/repo', REJECTED_PATH]]);
    held = TOKEN;
    expect((await runner.forget(TOKEN, [CRED], [userData])).ok).toBe(true);
    expect(base.rejects()).toEqual([
      ['/repo', REJECTED_PATH],
      ['/user-data', REJECTED],
    ]);
  });

  it('tells after the children running at a forget have ended whether the erase after them took, in their folders too', async () => {
    // Sign out while a push the host handed the token to still uploads: git stores the token only when it has succeeded,
    // so the erase now finds nothing; whether the token is gone is known only after the erase once the push has ended.
    for (const eraseFails of [false, true]) {
      let stored = false;
      const base = fakeRunner({ eraseFails, held: () => (stored ? TOKEN : null) });
      const runner = createCredentialRunner(base.runner, { child: children(() => [CRED]).child, log: () => {} });
      const pushing = runner.spawn('git', ['push', 'origin'], { cwd: '/clone', env: ENV });
      const userData = { command: 'git', cwd: '/user-data', env: {} };
      const forgot = await runner.forget(TOKEN, [CRED], [userData]);
      expect(forgot.ok).toBe(true);
      // Asked in the user-data folder and where the push runs; nothing to erase yet.
      expect(base.fills().map(([cwd]) => cwd)).toEqual(['/user-data', '/clone']);
      expect(base.rejects()).toEqual([]);
      // The same Sign out once more before the push has ended: one erase after it, both hear its outcome.
      const again = await runner.forget(TOKEN, [CRED], [userData]);
      let told: boolean | undefined;
      void forgot.after?.then((ok) => (told = ok));
      await settled();
      expect(told).toBeUndefined();
      // The push succeeds and stores the token, then ends (its own reject; with `eraseFails`, another git holds the lock).
      stored = true;
      base.calls.length = 0;
      base.exit(0, 0);
      await pushing.exited;
      expect(await forgot.after).toBe(!eraseFails);
      expect(await again.after).toBe(!eraseFails);
      // The push's own reject, then the one after it where the helpers still give the token: in its folder only when that did not take.
      expect(base.rejects().map(([cwd]) => cwd)).toEqual(eraseFails ? ['/clone', '/user-data', '/clone'] : ['/clone', '/user-data']);
    }
    // Nothing running: nothing after it.
    const idle = createCredentialRunner(fakeRunner().runner, { child: children(() => []).child });
    expect(await idle.forget(TOKEN, [CRED], [{ command: 'git', cwd: '/user-data', env: {} }])).toEqual({ ok: true, after: null });
  });

  it('erases after a forget also when a child running at the call ended during its erase and no other child runs', async () => {
    // Sign out asks the helpers in every noted folder, which takes seconds with Git Credential Manager. The push it found
    // running stores the token and ends meanwhile, after Sign out asked its folder; its own erase may not take (another
    // git holds the `store` lock). No other child runs when Sign out's erase ends: the erase after the push must still
    // run, or the host would drop its note while git's helpers keep the token.
    for (const eraseFails of [true, false]) {
      let stored = false;
      // A helper of the clone's repository: the user-data folder's helpers never hold the token.
      const base = fakeRunner({ eraseFails, held: (_, cwd) => (stored && cwd === '/clone' ? TOKEN : null) });
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      // Sign out's erase in the user-data folder is slow.
      const slow: ProcessRunner = {
        ...base.runner,
        run: async (command, args, options) => {
          if (options.cwd === '/user-data' && args.join(' ') === 'credential fill') await gate;
          return base.runner.run(command, args, options);
        },
      };
      const runner = createCredentialRunner(slow, { child: children(() => [CRED]).child, log: () => {} });
      const pushing = runner.spawn('git', ['push', 'origin'], { cwd: '/clone', env: ENV });
      const forgetting = runner.forget(TOKEN, [CRED], [{ command: 'git', cwd: '/user-data', env: {} }]);
      await settled();
      // Sign out asked where the push runs: nothing there yet (git stores the token when it has succeeded).
      expect(base.fills().map(([cwd]) => cwd)).toEqual(['/clone']);
      // The push stores the token and ends: its own erase (with `eraseFails` it does not take). No child runs now.
      stored = true;
      base.exit(0);
      await pushing.exited;
      expect(base.rejects().map(([cwd]) => cwd)).toEqual(['/clone']);
      open();
      const forgot = await forgetting;
      expect(forgot.ok).toBe(true);
      expect(forgot.after).not.toBeNull();
      expect(await forgot.after).toBe(!eraseFails);
      // The erase after the push, where the helpers still give the token: in its folder only when its own did not take.
      expect(base.rejects().map(([cwd]) => cwd)).toEqual(eraseFails ? ['/clone', '/clone'] : ['/clone']);
    }
  });

  it('settles also the erase after a forget whose own erase ends while the host stops', async () => {
    // The app quits while Sign out still erases. A git child that ran at the Sign out (cat-file, kept for blob reads) has
    // been stopped and ended meanwhile; when Sign out's erase ends inside the settle, the erase after it is due then. It
    // must run within the settle too, or the host would keep the forgotten token noted and log that git still holds it.
    const base = fakeRunner();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    // Sign out's erase in the user-data folder is slow.
    const slow: ProcessRunner = {
      ...base.runner,
      run: async (command, args, options) => {
        if (options.cwd === '/user-data' && args.join(' ') === 'credential fill') await gate;
        return base.runner.run(command, args, options);
      },
    };
    const runner = createCredentialRunner(slow, { child: children(() => []).child, log: () => {} });
    const catFile = runner.spawn('git', ['cat-file', '--batch-command'], { cwd: '/repo', env: ENV });
    const forgetting = runner.forget(TOKEN, [CRED], [{ command: 'git', cwd: '/user-data', env: {} }]);
    await settled();
    // The host stops: cat-file ends, then the settle starts while Sign out's erase still runs.
    base.exit(0);
    await catFile.exited;
    const settling = runner.settle(2_000);
    open();
    let told: boolean | undefined;
    void forgetting.then((f) => f.after?.then((ok) => (told = ok)));
    expect(await settling).toBe(true);
    // The erase after cat-file ran within the settle (it found nothing left to erase), and Sign out heard its outcome.
    expect(base.order().slice(1)).toEqual([
      ['credential fill', '/user-data'],
      ['credential reject', '/user-data'],
      ['credential fill', '/user-data'],
      ['credential fill', '/user-data'],
    ]);
    expect(told).toBe(true);
    const forgot = await forgetting;
    expect(forgot.ok).toBe(true);
    expect(await forgot.after).toBe(true);
  });

  it('counts a reject git reports as done as failed while the helpers still give the token', async () => {
    // git's `store` helper cannot erase while another git holds its lock; `git credential reject` exits 0 all the same.
    const base = fakeRunner({ eraseFails: true });
    const logged: string[] = [];
    const runner = createCredentialRunner(base.runner, { child: children(() => [CRED]).child, log: (m) => void logged.push(m) });
    await runner.run('git', ['push', 'origin'], { cwd: '/repo', env: ENV });
    expect(base.order().slice(1)).toEqual([
      ['credential reject', '/repo'],
      ['credential fill', '/repo'],
    ]);
    expect(logged).toEqual(["git's credential helpers still give the GitHub sign-in after `git credential reject`"]);
    // Not settled: the host keeps its note, and the next start with this sign-in erases the token.
    expect(await runner.settle(5_000)).toBe(false);
    // Sign out: the erase ran and git exited 0, but the token is still there.
    const userData = { command: 'git', cwd: '/user-data', env: {} };
    expect((await runner.forget(TOKEN, [CRED], [userData])).ok).toBe(false);
    // Once the helper can erase again, the same Sign out succeeds.
    const working = fakeRunner();
    const runner2 = createCredentialRunner(working.runner, { child: children(() => []).child });
    expect((await runner2.forget(TOKEN, [CRED], [userData])).ok).toBe(true);
    expect(working.order()).toEqual([
      ['credential fill', '/user-data'],
      ['credential reject', '/user-data'],
      ['credential fill', '/user-data'],
    ]);
    // Both ask for the login without the password.
    expect(working.fills()).toEqual([
      ['/user-data', QUERY],
      ['/user-data', QUERY],
    ]);
  });

  it('settles before the host stops: waits for a stopped child’s rejects, runs the due ones at once, and says whether all succeeded', async () => {
    const base = fakeRunner();
    const c = children((n) => (n === 1 ? [CRED] : []));
    const runner = createCredentialRunner(base.runner, { child: c.child });
    const pushing = runner.spawn('git', ['push', 'origin'], { cwd: '/repo', env: ENV });
    runner.spawn('git', ['cat-file', '--batch-command'], { cwd: '/repo', env: ENV });
    const settling = runner.settle(5_000);
    base.exit(0);
    await pushing.exited;
    // The second reject is due when cat-file has ended; settling runs it at once (the helpers no longer give the token).
    expect(await settling).toBe(true);
    expect(base.order().slice(2)).toEqual([
      ['credential reject', '/repo'],
      ['credential fill', '/repo'],
      ['credential fill', '/repo'],
    ]);

    // A reject that failed (or a host stopping before it ran): not settled, the next start erases it.
    const failing = fakeRunner({ rejectExit: 1 });
    const runner2 = createCredentialRunner(failing.runner, { child: children(() => [CRED]).child, log: () => {} });
    await runner2.run('git', ['push'], { cwd: '/repo', env: ENV });
    expect(await runner2.settle(5_000)).toBe(false);

    // A child the host handed the token to that does not end in time.
    const stuck = fakeRunner();
    const runner3 = createCredentialRunner(stuck.runner, { child: children(() => [CRED]).child });
    runner3.spawn('git', ['push'], { cwd: '/repo', env: ENV });
    expect(await runner3.settle(20)).toBe(false);
  });
});
