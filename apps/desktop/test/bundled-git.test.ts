import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCliGitEngine } from '@gitedit/git';
import { createNodeFileSystem, createNodeProcessRunner } from '@gitedit/platform-node';
import { toRelPath, type OsId, type ProcessRunner } from '@gitedit/platform';
import { findBundledGit } from '../src/host/host-api';
import { bundledGitDir } from '../src/host/host-env';
// @ts-expect-error -- plain Node build script without types
import { BUNDLED_GIT_TARGETS, bundledGitPin, gitExecutable } from '../scripts/bundled-git.mjs';
import { isolateGit, tempDir } from './helpers';

/** The git that ships with the app (Q-02, F6): the pin, the packaging and the host's fallback to it. */

const os: OsId = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
const desktop = resolve(import.meta.dirname, '..');

interface Pin {
  readonly git: string;
  readonly release: string;
  readonly license: string;
  readonly releaseUrl: string;
  readonly targets: Record<string, { readonly url: string; readonly sha256: string }>;
}

describe('bundled-git.json: the pinned dugite-native release', () => {
  const pin = bundledGitPin() as Pin;
  const targets = Object.values(BUNDLED_GIT_TARGETS as Record<string, string[]>).flat();

  it('pins every build the installers hold, by SHA-256, from the one release', () => {
    expect(Object.keys(pin.targets).sort()).toEqual([...targets].sort());
    for (const t of targets) {
      const entry = pin.targets[t]!;
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.url.startsWith(`https://github.com/desktop/dugite-native/releases/download/${pin.release}/dugite-native-${pin.release}-`)).toBe(true);
    }
    expect(pin.release).toBe(`v${pin.git}`);
    expect(pin.releaseUrl).toBe(`https://github.com/desktop/dugite-native/releases/tag/${pin.release}`);
    expect(pin.license).toBe('GPL-2.0-only');
  });

  it('is at least the git the app needs (MIN_GIT_VERSION 2.39)', () => {
    const [major, minor] = pin.git.split('.').map(Number);
    expect(major! > 2 || (major === 2 && minor! >= 39)).toBe(true);
  });

  it('electron-builder puts each architecture’s own build into resources/git', async () => {
    const yml = await readFile(join(desktop, 'electron-builder.yml'), 'utf8');
    expect(yml).toContain('  - from: dist/git/${os}-${arch}\n    to: git\n');
    for (const t of targets) expect(t).toMatch(/^(win|mac|linux)-(x64|arm64)$/);
  });

  it('the notices say where git’s licence and source code are', async () => {
    const header = await readFile(join(desktop, 'build/THIRD-PARTY-NOTICES-HEADER.txt'), 'utf8');
    expect(header).toContain(`git ${pin.git}`);
    expect(header).toContain(pin.releaseUrl);
    expect(header).toContain('GNU General Public License, version 2');
    expect(header).toContain(`tag v${pin.git}.windows.1`);
    expect(await readFile(join(desktop, 'build/LICENSE-git.txt'), 'utf8')).toContain('GNU GENERAL PUBLIC LICENSE\n\t\t       Version 2, June 1991');
    expect(await readFile(join(desktop, 'build/LICENSE-git-lfs.txt'), 'utf8')).toContain('Copyright (c) 2014- GitHub, Inc. and Git LFS contributors');
    const build = await readFile(join(desktop, 'scripts/build.mjs'), 'utf8');
    for (const f of ['git.txt', 'git-lfs.txt']) expect(build).toContain(`dist/licenses/${f}`);
  });

  it('Help > About credits the pinned git', async () => {
    const credits = await readFile(join(desktop, '../../packages/app/src/services/attributions.ts'), 'utf8');
    expect(credits).toContain(`Git ${pin.git} ships with the app`);
    expect(credits).toContain(`https://github.com/git/git/blob/v${pin.git}/COPYING`);
  });
});

describe('findBundledGit: the host uses the bundled git only when it is there', () => {
  let dir: { dir: string; cleanup: () => Promise<void> };
  beforeAll(async () => {
    dir = await tempDir('ged-bg-');
  });
  afterAll(() => dir.cleanup());

  it('has none without a folder, or when the folder holds no git', async () => {
    const logged: string[] = [];
    expect(await findBundledGit(undefined, os, () => {})).toBeNull();
    expect(await findBundledGit(join(dir.dir, 'missing'), os, (m) => logged.push(m))).toBeNull();
    expect(logged.join('\n')).toContain('the git that ships with the app is missing');
  });

  it('finds the executable of this OS and architecture, with its environment', async () => {
    const root = join(dir.dir, 'git');
    const exe = join(root, process.platform === 'win32' ? 'cmd\\git.exe' : 'bin/git');
    await mkdir(dirname(exe), { recursive: true });
    await writeFile(exe, '');
    const g = await findBundledGit(root, os, () => {});
    expect(g?.path.toLowerCase()).toBe(exe.toLowerCase());
    expect(g?.env['GIT_EXEC_PATH']).toBeDefined();
  });
});

/**
 * The staged build of this machine (`node apps/desktop/scripts/stage-native.mjs` or `bundled-git.mjs`); absent in a
 * fresh checkout, where these tests are skipped. Stage it before a release check: `pnpm test:all` does not.
 */
const staged = bundledGitDir({ packaged: false, resourcesPath: '', distDir: join(desktop, 'dist'), platform: process.platform, arch: process.arch });
const target = `${os}-${process.arch}`;
const hasStaged = existsSync(join(staged, gitExecutable(target)));

describe.skipIf(!hasStaged)('the staged bundled git works on its own (run stage-native.mjs first)', () => {
  let dir: { dir: string; cleanup: () => Promise<void> };
  beforeAll(async () => {
    dir = await tempDir('ged-bgr-');
    await isolateGit(dir.dir);
  });
  afterAll(() => dir.cleanup());

  it('a computer without git: probe finds it, and it inits, runs a hook, commits, reads status and runs Git LFS', async () => {
    const bundledGit = (await findBundledGit(staged, os, () => {}))!;
    expect(bundledGit).not.toBeNull();
    const node = createNodeProcessRunner({ loginShellPath: false });
    // No git on the PATH or in the usual places.
    const runner: ProcessRunner = { run: node.run, spawn: node.spawn, which: async () => null };
    const engine = createCliGitEngine({ runner, openFileSystem: (root) => createNodeFileSystem({ root }), os, cwd: dir.dir, wellKnownPaths: [], bundledGit });
    const g = await engine.probe();
    expect(g).toMatchObject({ source: 'bundled', supported: true, version: (bundledGitPin() as Pin).git });
    expect((await engine.capabilities()).lfs).toBe('git-lfs');
    const repoDir = join(dir.dir, 'repo');
    await mkdir(repoDir);
    await engine.init(repoDir);
    await writeFile(join(repoDir, 'README.md'), '# Bundled\n');
    // A hook runs with the bundled sh (on Windows no sh needs to be on the PATH).
    await writeFile(join(repoDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho bundled-hook > hook-ran.txt\n', { mode: 0o755 });
    const repo = await engine.open((await engine.discover(repoDir))!);
    try {
      await repo.stage([toRelPath('README.md')]);
      const r = await repo.commit({ message: 'First page' });
      expect(r.oid).toMatch(/^[0-9a-f]{40}$/);
      expect((await readFile(join(repoDir, 'hook-ran.txt'), 'utf8')).trim()).toBe('bundled-hook');
      expect((await repo.status()).map((e) => e.path)).toEqual(['hook-ran.txt']);
    } finally {
      repo.dispose();
    }
  });
});
