import { afterAll, describe, expect, it } from 'vitest';
import type { ProcessRunner } from '@gitedit/platform';
import { bundledGitLayout, isBundledGit, type BundledGit } from '../src/index';
import { cleanupTempDirs, createTestRunner, initRepo, makeEngine, tempDir } from './helpers/node';

afterAll(cleanupTempDirs);

describe('bundledGitLayout: where dugite-native keeps git and what it needs (Q-02)', () => {
  it('Windows: cmd\\git.exe, with the exec path and templates of the MSYS2 folder of each architecture', () => {
    expect(bundledGitLayout('C:\\Program Files\\GitEdit.md\\resources\\git', 'win', 'x64')).toEqual({
      path: 'C:\\Program Files\\GitEdit.md\\resources\\git\\cmd\\git.exe',
      env: {
        GIT_EXEC_PATH: 'C:\\Program Files\\GitEdit.md\\resources\\git\\ucrt64\\libexec\\git-core',
        GIT_TEMPLATE_DIR: 'C:\\Program Files\\GitEdit.md\\resources\\git\\ucrt64\\share\\git-core\\templates',
      },
    });
    expect(bundledGitLayout('C:\\g\\', 'win', 'arm64')?.env['GIT_EXEC_PATH']).toBe('C:\\g\\clangarm64\\libexec\\git-core');
    expect(bundledGitLayout('C:\\g', 'win', 'ppc64')).toBeNull();
    expect(bundledGitLayout('C:\\g\\//\\', 'win', 'x64')?.path).toBe('C:\\g\\cmd\\git.exe');
    // A long run of separators is trimmed in linear time (no regular expression backtracking).
    expect(bundledGitLayout(`/g${'/'.repeat(100_000)}x`, 'linux', 'x64')?.path).toBe(`/g${'/'.repeat(100_000)}x/bin/git`);
  });

  it('macOS: bin/git with its own exec path, templates and system config (which includes /etc/gitconfig)', () => {
    expect(bundledGitLayout('/Applications/GitEdit.md.app/Contents/Resources/git/', 'mac', 'arm64')).toEqual({
      path: '/Applications/GitEdit.md.app/Contents/Resources/git/bin/git',
      env: {
        GIT_EXEC_PATH: '/Applications/GitEdit.md.app/Contents/Resources/git/libexec/git-core',
        GIT_TEMPLATE_DIR: '/Applications/GitEdit.md.app/Contents/Resources/git/share/git-core/templates',
        GIT_CONFIG_SYSTEM: '/Applications/GitEdit.md.app/Contents/Resources/git/etc/gitconfig',
      },
    });
  });

  it('Linux: also PREFIX and its certificates, unless the user set GIT_SSL_CAINFO', () => {
    const g = bundledGitLayout('/opt/GitEdit.md/resources/git', 'linux', 'x64');
    expect(g?.env).toMatchObject({ PREFIX: '/opt/GitEdit.md/resources/git', GIT_SSL_CAINFO: '/opt/GitEdit.md/resources/git/ssl/cacert.pem' });
    expect(bundledGitLayout('/opt/g', 'linux', 'x64', { GIT_SSL_CAINFO: '/etc/ssl/mine.pem' })?.env).not.toHaveProperty('GIT_SSL_CAINFO');
    expect(bundledGitLayout('/opt/g', 'other', 'x64')).toBeNull();
  });

  it('recognises its executable by path, without case on Windows', () => {
    const g: BundledGit = { path: 'C:\\Apps\\GitEdit\\resources\\git\\cmd\\git.exe', env: {} };
    expect(isBundledGit('c:\\apps\\gitedit\\RESOURCES\\git\\cmd\\GIT.EXE', g)).toBe(true);
    expect(isBundledGit('C:\\Program Files\\Git\\cmd\\git.exe', g)).toBe(false);
    expect(isBundledGit('/opt/g/bin/git', { path: '/opt/g/bin/git', env: {} })).toBe(true);
    expect(isBundledGit('/opt/G/bin/git', { path: '/opt/g/bin/git', env: {} })).toBe(false);
    expect(isBundledGit('/opt/g/bin/git', undefined)).toBe(false);
  });
});

/** A runner over real git that records the environment of every call and finds no git on the PATH. */
function recordingRunner(): {
  runner: ProcessRunner;
  calls: { command: string; args: readonly string[]; env: Readonly<Record<string, string | undefined>> }[];
} {
  const base = createTestRunner();
  const calls: { command: string; args: readonly string[]; env: Readonly<Record<string, string | undefined>> }[] = [];
  return {
    calls,
    runner: {
      run: (command, args, o) => {
        calls.push({ command, args, env: o.env ?? {} });
        return base.run(command, args, o);
      },
      spawn: (command, args, o) => {
        calls.push({ command, args, env: o.env ?? {} });
        return base.spawn(command, args, o);
      },
      which: async () => null,
    },
  };
}

describe('the git that ships with the app as the fallback (Q-02, F6)', () => {
  // The system git stands in for the bundled one: what matters is where it is tried and that its calls get its environment.
  const realGit = async () => (await makeEngine().engine.probe()).path;

  it('is used when no installed git is found, reported as bundled, and every call gets its environment', async () => {
    const bundledGit: BundledGit = { path: await realGit(), env: { GITEDIT_TEST_BUNDLED: 'yes' } };
    const { runner, calls } = recordingRunner();
    const { engine } = makeEngine({ runner, wellKnownPaths: [], bundledGit });
    const g = await engine.probe();
    expect(g).toMatchObject({ path: bundledGit.path, source: 'bundled', supported: true, bundledFallback: 'available' });
    expect(g.display).toBe(`git ${g.version} (bundled)`);
    const repo = await engine.open((await engine.discover(initRepo()))!);
    try {
      expect(await repo.status()).toEqual([]);
    } finally {
      repo.dispose();
    }
    const gitCalls = calls.filter((c) => c.command === bundledGit.path);
    expect(gitCalls.length).toBeGreaterThan(2);
    for (const c of gitCalls) expect(c.env['GITEDIT_TEST_BUNDLED']).toBe('yes');
  });

  it('comes after an installed git: then it is neither used nor is its environment applied', async () => {
    const real = await realGit();
    const bundledGit: BundledGit = { path: `${tempDir()}/git`, env: { GITEDIT_TEST_BUNDLED: 'yes' } };
    const { runner, calls } = recordingRunner();
    const { engine } = makeEngine({ runner, wellKnownPaths: [real], bundledGit });
    expect(await engine.probe()).toMatchObject({ path: real, source: 'well-known', bundledFallback: 'available' });
    await engine.discover(initRepo());
    expect(calls.some((c) => c.command === bundledGit.path)).toBe(false);
    for (const c of calls) expect(c.env['GITEDIT_TEST_BUNDLED']).toBeUndefined();
  });

  it('keeps its environment and its name when an engine for one repository gets its path as gitPath', async () => {
    const bundledGit: BundledGit = { path: await realGit(), env: { GITEDIT_TEST_BUNDLED: 'yes' } };
    const { runner, calls } = recordingRunner();
    const { engine } = makeEngine({ runner, gitPath: bundledGit.path, bundledGit });
    expect(await engine.probe()).toMatchObject({ source: 'bundled', display: expect.stringMatching(/\(bundled\)$/) });
    await engine.discover(initRepo());
    for (const c of calls.filter((x) => x.command === bundledGit.path)) expect(c.env['GITEDIT_TEST_BUNDLED']).toBe('yes');
  });

  it('without one, a computer with no git still fails with GIT_NOT_FOUND', async () => {
    const { runner } = recordingRunner();
    await expect(makeEngine({ runner, wellKnownPaths: [], bundledGit: { path: `${tempDir()}/git`, env: {} } }).engine.probe()).rejects.toMatchObject({
      code: 'GIT_NOT_FOUND',
      details: expect.objectContaining({ bundledFallback: 'available' }),
    });
  });
});
