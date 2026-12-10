// Process helpers for the release scripts (`pnpm test:all`, `pnpm build:installer`, `pnpm ship`, D-26, D-41).

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The repository root: the checkout these scripts are in, or `GITEDIT_REPO_ROOT`. The Release workflow runs the released
 * `release-commit.mjs` against a checkout of `develop` that way, so no unreleased code runs in a release (D-50).
 */
export const root = process.env.GITEDIT_REPO_ROOT ? resolve(process.env.GITEDIT_REPO_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function fail(message) {
  throw new Error(message);
}

/** `[<tag>] <title>` on a line of its own, after an empty one. */
export function stepper(tag) {
  return (title) => console.log(`\n[${tag}] ${title}`);
}

/** Runs a command; `capture` returns stdout instead of printing it. Rejects on a non-zero exit unless `okCodes` has it. */
export function run(command, args, { capture = false, env = process.env, okCodes = [0], cwd = root } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['inherit', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => (stdout += chunk));
    child.stderr?.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (okCodes.includes(code)) done({ code, stdout });
      else reject(new Error(`${[command, ...args].join(' ')} exited with ${code}${stderr ? `:\n${stderr.trim()}` : ''}`));
    });
  });
}

/**
 * pnpm through the running pnpm's own entry point (`npm_execpath`), so no shell is needed on Windows: a JS entry runs
 * on this Node, the standalone build (`@pnpm/exe`) sets it to its `pnpm.exe`, which starts directly.
 */
export function pnpm(args, opts) {
  return run(...pnpmCommand(args), opts);
}

/** The command and arguments that run `pnpm <args>` without a shell (see {@link pnpm}). */
export function pnpmCommand(args) {
  const entry = process.env.npm_execpath;
  if (entry && /\.[cm]?js$/.test(entry)) return [process.execPath, [entry, ...args]];
  if (entry && /\.exe$/i.test(entry)) return [entry, args];
  if (process.platform === 'win32') fail('Run this script through pnpm (pnpm ship, pnpm test:all, pnpm build:installer).');
  return ['pnpm', args];
}

/** `git <args>`, its output trimmed. */
export async function git(args) {
  return (await run('git', args, { capture: true })).stdout.trim();
}

/** The commit, branch and whether the working tree has uncommitted changes. */
export async function gitState() {
  const [commit, branch, status] = await Promise.all([git(['rev-parse', 'HEAD']), git(['branch', '--show-current']), git(['status', '--porcelain'])]);
  return { commit, short: commit.slice(0, 7), branch, dirty: status !== '' };
}

/** The desktop app's version in apps/desktop/package.json: the production version (D-29). */
export async function desktopVersion() {
  return JSON.parse(await readFile(join(root, 'apps/desktop/package.json'), 'utf8')).version;
}

/**
 * Fails unless this Node satisfies the root package.json `engines.node` (`>=X.Y`). The desktop build imports `.ts`
 * configs, which needs type stripping on by default (Node 22.18); older Nodes fail late with ERR_UNKNOWN_FILE_EXTENSION.
 */
export async function checkNode() {
  const { engines } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const [, wantMajor, wantMinor] = /^>=(\d+)\.(\d+)$/.exec(engines?.node ?? '') ?? fail(`Unexpected engines.node in package.json: ${engines?.node}`);
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < Number(wantMajor) || (major === Number(wantMajor) && minor < Number(wantMinor))) {
    fail(`Node ${engines.node} is required, this is ${process.version}. Update Node and try again.`);
  }
}

/** Runs `main` and turns a thrown error into `[<tag>] failed: …` and exit code 1. */
export function runMain(tag, main) {
  main().catch((error) => {
    console.error(`\n[${tag}] failed: ${error.message}`);
    process.exitCode = 1;
  });
}
