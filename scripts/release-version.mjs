// `pnpm release:version` (D-41): the version the next release of a channel gets, and its release branch, from what is
// published in the installers bucket (read-only; needs `railway login` and `railway link`, like `pnpm ship`).
//
//   pnpm release:version beta         the next beta: <release target>-beta.<n>
//   pnpm release:version production   the version in apps/desktop/package.json and the newest published one
//
// Prints the version on the last line, so `$(pnpm -s release:version beta | tail -1)` is just the version.

import { readChanges } from './lib/changes.mjs';
import { releaseTarget } from './lib/release-commit.mjs';
import { bucketCredentials, hasBucket, railwayProject, readManifest } from './lib/railway.mjs';
import { betaForCommit, CHANNELS, compareVersions, nextBetaVersion } from './lib/release.mjs';
import { checkNode, desktopVersion, git, runMain } from './lib/run.mjs';

runMain('release:version', async () => {
  const channel = process.argv[2] ?? '';
  if (!CHANNELS.includes(channel)) throw new Error(`Usage: pnpm release:version ${CHANNELS.join('|')}`);
  await checkNode();
  const production = await desktopVersion();
  await railwayProject();
  const credentials = (await hasBucket()) ? await bucketCredentials() : null;
  const manifest = await readManifest(credentials, channel);
  const published = Object.keys(manifest.versions).sort(compareVersions);
  if (channel === 'beta') {
    // Tags of betas shipped from other machines count too (`pnpm ship` tags every release).
    const tags = (await git(['tag', '--list', 'v*-beta.*'])).split('\n').map((tag) => tag.replace(/^v/, ''));
    const { version: target } = releaseTarget(production, (await readChanges()).groups, process.env.RELEASE_MAJOR);
    // A rerun after upload must keep this commit's version (including when tagging failed).
    const head = await git(['rev-parse', 'HEAD']);
    const atHead = (await git(['tag', '--points-at', head, '--list', 'v*-beta.*'])).split('\n').map((tag) => tag.slice(1));
    const version = betaForCommit(head, atHead, manifest) ?? nextBetaVersion(target, [...published, ...tags]);
    console.log(`[release:version] newest published beta: ${published.at(-1) ?? 'none'}; next: ${version}`);
    console.log(version);
    return;
  }
  const newest = published.at(-1) ?? 'none';
  console.log(`[release:version] newest published: ${newest}; apps/desktop/package.json: ${production}`);
  if (newest !== 'none' && compareVersions(production, newest) <= 0) {
    console.log(`[release:version] ${production} is published already: the release commit sets the new version (docs/RELEASING.md).`);
  }
  console.log(production);
});
