// Release channels for the release scripts (D-41): which branch ships which channel, the beta's version, the bucket
// manifest of each channel, and the stamp `pnpm test:all` leaves so `pnpm ship` need not run the same tests twice.
// docs/RELEASING.md describes the process.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { compareVersions } from '../../apps/website/src/release-notes.ts';
import { root } from './run.mjs';

export { compareVersions };

export const CHANNELS = ['production', 'beta'];

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const BETA = /^(\d+)\.(\d+)\.(\d+)-beta\.(\d+)$/;

/** Whether `version` belongs to `channel`: `x.y.z` in production, `x.y.z-beta.n` in the beta. */
export function isChannelVersion(channel, version) {
  return (channel === 'beta' ? BETA : RELEASE).test(version);
}

/**
 * The manifest of each channel in the installers bucket (D-26, D-31): `{ versions: { "<version>": { "<download id>":
 * { version, size, sha256, commit, uploadedAt, updateInfo?, blockmap? } } } }`.
 */
export const MANIFEST_KEYS = { production: 'downloads.json', beta: 'beta/downloads.json' };

/** The branch each channel ships from, besides its release branches: develop for the beta, main for production. */
export const BASE_BRANCHES = { production: 'main', beta: 'develop' };

/** The release branch of a version: `release/0.11.0`, `beta/0.12.0-beta.3` (docs/RELEASING.md). */
export function releaseBranch(channel, version) {
  return `${channel === 'beta' ? 'beta' : 'release'}/${version}`;
}

/** The version a release branch is named after, or `null` for any other branch. */
export function versionOfBranch(channel, branch) {
  const prefix = channel === 'beta' ? 'beta/' : 'release/';
  const version = branch.startsWith(prefix) ? branch.slice(prefix.length) : '';
  return isChannelVersion(channel, version) ? version : null;
}

/**
 * Why `branch` must not ship `version` to `channel`, or `null`: production ships from `release/<version>` (or `main`),
 * the beta from `beta/<version>` (or `develop`), never from a feature branch.
 */
export function branchProblem(channel, branch, version) {
  if (branch === releaseBranch(channel, version) || branch === BASE_BRANCHES[channel]) return null;
  const named = versionOfBranch(channel, branch);
  if (named) return `${branch} is the release branch of ${named}, not of ${version}.`;
  return `${channel === 'beta' ? 'A beta' : 'Production'} ships from ${releaseBranch(channel, version)} or ${BASE_BRANCHES[channel]}, not from ${branch || 'a detached HEAD'} (docs/RELEASING.md).`;
}

/**
 * The next beta version: `<minor after the production version>.0-beta.<n>`, `n` one more than the highest beta of that
 * minor in `published` (1 for the first). After production 0.11.0 the betas go on at 0.12.0-beta.1; a patch release
 * (0.11.1) keeps them at 0.12.0. Never below a beta in `published`, so installed betas always find the next one newer.
 */
export function nextBetaVersion(productionVersion, published) {
  const release = RELEASE.exec(productionVersion);
  if (!release) throw new Error(`Not a production version: ${productionVersion}`);
  const betas = published.filter((version) => BETA.test(version)).sort(compareVersions);
  let base = `${release[1]}.${Number(release[2]) + 1}.0`;
  const newest = betas.at(-1);
  const newestBase = newest?.split('-beta.')[0];
  if (newestBase && compareVersions(newestBase, base) > 0) base = newestBase;
  const numbers = betas.filter((version) => version.startsWith(`${base}-beta.`)).map((version) => Number(version.split('-beta.')[1]));
  return `${base}-beta.${Math.max(0, ...numbers) + 1}`;
}

/**
 * The version of a beta built on this machine without shipping it (`pnpm build:installer --channel beta`): `-beta.0`
 * of the next minor, older than every beta `pnpm ship` publishes, so such a copy updates to the next real beta.
 */
export function localBetaVersion(productionVersion) {
  return nextBetaVersion(productionVersion, []).replace(/-beta\.1$/, '-beta.0');
}

/** Versions of a manifest, newest first. */
export const newestFirst = (manifest) => Object.keys(manifest.versions).sort((a, b) => compareVersions(b, a));

/** `{ "<download id>": ["<version>", ...] }`, newest first: the versions file nginx reads (nginx/download.js). */
export function publishedVersions(manifest) {
  const versions = {};
  for (const version of newestFirst(manifest)) for (const id of Object.keys(manifest.versions[version])) (versions[id] ??= []).push(version);
  return versions;
}

/** Where `pnpm test:all` records the commit it passed on (git-ignored with node_modules). */
export const TEST_STAMP = join(root, 'node_modules/.cache/gitedit/test-all.json');

/** Records that every test passed on `commit` with a clean working tree. */
export async function writeTestStamp(commit) {
  await mkdir(dirname(TEST_STAMP), { recursive: true });
  await writeFile(TEST_STAMP, JSON.stringify({ commit, passedAt: new Date().toISOString() }) + '\n');
}

/** When every test passed on `commit` (clean working tree), or `null`. */
export async function testsPassedOn(commit) {
  try {
    const stamp = JSON.parse(await readFile(TEST_STAMP, 'utf8'));
    return stamp.commit === commit && typeof stamp.passedAt === 'string' ? stamp.passedAt : null;
  } catch {
    return null;
  }
}
