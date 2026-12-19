#!/usr/bin/env node
// `pnpm check:web-reproducible` (F58): builds the web app twice from the same commit, once in this checkout and once in
// a temporary second checkout in another folder (its own `pnpm install --frozen-lockfile`), and fails when any built
// file differs. That is what makes `pnpm verify:web` possible: anyone can rebuild a deployed version from its commit and
// get the same bytes. The sandbox origin (apps/web-sandbox), which `pnpm verify:web` rebuilds too, is built and compared
// the same way. The Tests workflow runs it on Ubuntu 24.04, where the deploys build.
//
// Needs a clean working tree (the second checkout has only what is committed).

import { createHash } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fail, git, gitState, pnpm, root, runMain, stepper } from './lib/run.mjs';

const step = stepper('check:web-reproducible');

/** Every file below `dir` with its SHA-256, by its path relative to `dir` (POSIX separators). */
async function hashes(dir) {
  const out = new Map();
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    out.set(
      relative(dir, path).split(sep).join('/'),
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
    );
  }
  return out;
}

/** The web app origin the sandbox is built for here: any origin builds the same way. */
const SANDBOX_APP_ORIGINS = 'https://web.example';

/**
 * Builds apps/web of the checkout at `checkout` into `out/web` and apps/web-sandbox into `out/sandbox`, as a deploy
 * does (no test-only TLS roots).
 */
async function build(checkout, out) {
  // No VITE_ variable of this machine (a deploy sets only its own) and the commit from the checkout.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITE_') && name !== 'GITEDIT_SOURCE_COMMIT'));
  await pnpm(['--filter', '@gitedit/web', 'exec', 'vite', 'build', '--outDir', join(out, 'web'), '--emptyOutDir'], { env, cwd: checkout });
  await pnpm(['--filter', '@gitedit/web-sandbox', 'exec', 'node', 'build.mjs', '--out-dir', join(out, 'sandbox')], {
    env: { ...env, GITEDIT_SANDBOX_APP_ORIGINS: SANDBOX_APP_ORIGINS },
    cwd: checkout,
  });
}

async function main() {
  const state = await gitState();
  if (state.dirty) fail('Commit or stash your changes first: the second checkout has only what is committed.');
  const temp = await mkdtemp(join(tmpdir(), 'gitedit-web-repro-'));
  const other = join(temp, 'checkout');
  try {
    step(`First build: this checkout at ${state.short}`);
    await build(root, join(temp, 'first'));

    step(`Second build: ${state.short} checked out again in ${other}`);
    await git(['worktree', 'add', '--detach', other, state.commit]);
    // The spelling dictionaries are git-ignored downloads (packages/spell/vendor): bring them along instead of fetching
    // them again; they are checked against their pinned hashes either way.
    const dictionaries = join(root, 'packages', 'spell', 'vendor');
    if (existsSync(dictionaries)) await cp(dictionaries, join(other, 'packages', 'spell', 'vendor'), { recursive: true });
    // draw.io's pinned webapp for the sandbox likewise (packages/drawio/vendor, checked against its pinned manifest),
    // without its download cache.
    const drawio = join(root, 'packages', 'drawio', 'vendor');
    if (existsSync(drawio))
      await cp(drawio, join(other, 'packages', 'drawio', 'vendor'), { recursive: true, filter: (src) => relative(drawio, src).split(sep)[0] !== '.cache' });
    await pnpm(['install', '--frozen-lockfile'], { cwd: other });
    await build(other, join(temp, 'second'));

    step('Comparing');
    const [a, b] = await Promise.all([hashes(join(temp, 'first')), hashes(join(temp, 'second'))]);
    const differ = [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f)).sort();
    if (differ.length > 0) fail(`The two builds differ in ${differ.length} of ${a.size} files:\n  ${differ.slice(0, 50).join('\n  ')}`);
    console.log(`\n[check:web-reproducible] both builds are the same: ${a.size} files.`);
  } finally {
    await git(['worktree', 'remove', '--force', other]).catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
}

runMain('check:web-reproducible', main);
