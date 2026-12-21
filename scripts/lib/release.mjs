// Release channels for the release scripts (D-41): which branch ships which channel, the beta's version, the bucket
// manifest of each channel, and the stamp `pnpm test:all` leaves so `pnpm ship` need not run the same tests twice.
// docs/RELEASING.md describes the process.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { compareVersions } from '../../packages/markdown/src/release-notes.ts';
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

/** The branch each channel ships from (D-47): beta for the beta, stable for production. */
export const BASE_BRANCHES = { production: 'stable', beta: 'beta' };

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
 * Why `branch` must not ship `version` to `channel`, or `null`: production ships from `stable` (or `release/<version>`),
 * the beta from `beta` (or `beta/<version>`), never from a feature branch.
 */
export function branchProblem(channel, branch, version) {
  if (branch === releaseBranch(channel, version) || branch === BASE_BRANCHES[channel]) return null;
  const named = versionOfBranch(channel, branch);
  if (named) return `${branch} is the release branch of ${named}, not of ${version}.`;
  return `${channel === 'beta' ? 'A beta' : 'Production'} ships from ${releaseBranch(channel, version)} or ${BASE_BRANCHES[channel]}, not from ${branch || 'a detached HEAD'} (docs/RELEASING.md).`;
}

/** Count up on the planned production target (#187). Never go backwards after a revert or a hotfix (D-41). */
export function nextBetaVersion(target, published) {
  if (!RELEASE.test(target)) throw new Error(`Not a production version: ${target}`);
  const betas = published.filter((version) => BETA.test(version)).sort(compareVersions);
  let base = target;
  const newest = betas.at(-1);
  const newestBase = newest?.split('-beta.')[0];
  if (newestBase && compareVersions(newestBase, base) > 0) base = newestBase;
  const numbers = betas.filter((version) => version.startsWith(`${base}-beta.`)).map((version) => Number(version.split('-beta.')[1]));
  return `${base}-beta.${Math.max(0, ...numbers) + 1}`;
}

/** Only reuse the version of this exact build on a rerun, including a failed publish before tagging (#187). */
export function betaForCommit(commit, tagsAtCommit, manifest) {
  const tagged = tagsAtCommit
    .filter((version) => BETA.test(version))
    .sort(compareVersions)
    .at(-1);
  const uploaded = newestFirst(manifest).find(
    (version) => BETA.test(version) && Object.values(manifest.versions[version]).some((entry) => entry.commit === commit),
  );
  if (tagged && uploaded && tagged !== uploaded) throw new Error('The beta tag and upload for this commit disagree.');
  return tagged ?? uploaded;
}

/** Never expose an unfinished upload during an independent website deployment (#187).
 * Only the releasing workflow may refresh its own channel before its tag exists.
 */
export function websiteNotesRef(manifests, tags, releaseSha, betaVersion) {
  const latest = newestFirst(manifests.production)[0];
  const beta = newestFirst(manifests.beta)[0];
  if (!RELEASE.test(latest)) throw new Error('Missing or invalid production download version.');
  if (releaseSha && !/^[0-9a-f]{40}$/.test(releaseSha)) throw new Error('Invalid production release commit.');
  if (betaVersion && betaVersion !== beta) throw new Error('The beta release and newest download disagree.');
  if (beta && (!BETA.test(beta) || (!betaVersion && !tags.includes(`v${beta}`))))
    throw new Error('Finish tagging the latest beta before deploying the website.');
  if (!releaseSha && !tags.includes(`v${latest}`)) throw new Error('Finish tagging the production release before deploying the website.');
  return releaseSha || `refs/tags/v${latest}`;
}

/** Local installers precede the first published beta of their target. */
export function localBetaVersion(target) {
  return nextBetaVersion(target, []).replace(/-beta\.1$/, '-beta.0');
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
