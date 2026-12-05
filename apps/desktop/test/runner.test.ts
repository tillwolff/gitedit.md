import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCliGitEngine } from '@gitedit/git';
import { createNodeFileSystem, createNodeProcessRunner } from '@gitedit/platform-node';
import { tempDir, waitFor } from './helpers';

/**
 * platform-node's real ProcessRunner against the contract `@gitedit/git` relies on (packages/git/README.md
 * "ProcessRunner contract details"): `run` resolves with any exit code, spawn failures reject `NOT_FOUND`
 * (→ `GIT_NOT_FOUND` in the engine), aborting kills the whole process tree and rejects `CANCELLED`, `spawn` streams
 * stdout bytes and stderr text.
 */
const runner = createNodeProcessRunner();
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

describe('platform-node ProcessRunner meets the git driver contract', () => {
  it('resolves (does not reject) on non-zero exit codes', async () => {
    const git = (await runner.which('git'))!;
    const r = await runner.run(git, ['definitely-not-a-git-command'], { cwd: process.cwd() });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/not a git command/);
    const n = await runner.run(process.execPath, ['-e', 'process.exit(3)'], { cwd: process.cwd() });
    expect(n.exitCode).toBe(3);
  });

  it('rejects NOT_FOUND when the program cannot be spawned, and the engine maps it to GIT_NOT_FOUND', async () => {
    await expect(runner.run(join(process.cwd(), 'no-such-program.exe'), [], { cwd: process.cwd() })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const t = await tempDir('gdn-');
    try {
      const fakeRunner = { ...runner, run: runner.run.bind(runner), spawn: runner.spawn.bind(runner), which: async () => null };
      const engine = createCliGitEngine({
        runner: fakeRunner,
        gitPath: join(t.dir, 'git.exe'),
        wellKnownPaths: [],
        os: 'linux',
        cwd: t.dir,
        openFileSystem: (root) => createNodeFileSystem({ root }),
      });
      await expect(engine.probe()).rejects.toMatchObject({ code: 'GIT_NOT_FOUND' });
    } finally {
      await t.cleanup();
    }
  });

  it('kills the whole process tree on abort and rejects CANCELLED', async () => {
    // The child starts a grandchild that would live for a minute and prints its pid.
    const script = `const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); console.log(g.pid); setTimeout(() => {}, 60000);`;
    const ac = new AbortController();
    let grandchild = 0;
    const p = runner.run(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      signal: ac.signal,
      onStdoutLine: (line) => {
        grandchild = Number(line.trim());
      },
    });
    await waitFor(() => grandchild > 0, 10_000);
    expect(alive(grandchild)).toBe(true);
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    await waitFor(() => !alive(grandchild), 10_000);
  }, 30_000);

  it('streams stdout bytes and stderr text from long-lived children', async () => {
    const h = runner.spawn(
      process.execPath,
      ['-e', "process.stdin.on('data', (d) => { process.stdout.write(d); process.stderr.write('e'); }); process.stdin.on('end', () => process.exit(0));"],
      { cwd: process.cwd() },
    );
    const out: number[] = [];
    let err = '';
    h.onStdout((c) => out.push(...c));
    h.onStderr((t) => (err += t));
    h.write(new Uint8Array([0, 255, 10]));
    h.endInput();
    expect((await h.exited).exitCode).toBe(0);
    expect(out).toEqual([0, 255, 10]);
    expect(err).toBe('e');
  });
});
