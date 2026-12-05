// `pnpm release:version` (D-41): the version the next release of a channel gets, and its release branch, from what is
// published in the installers bucket (read-only; needs `railway login` and `railway link`, like `pnpm ship`).
//
//   pnpm release:version beta         the next beta: <minor after the production version>.0-beta.<n>
//   pnpm release:version production   the version in apps/desktop/package.json and the newest published one
//
// Prints the version on the last line, so `$(pnpm -s release:version beta | tail -1)` is just the version.

import { bucketCredentials, hasBucket, railwayProject, readManifest } from './lib/railway.mjs';
import { CHANNELS, compareVersions, nextBetaVersion, releaseBranch } from './lib/release.mjs';
import { checkNode, desktopVersion, git, runMain } from './lib/run.mjs';

runMain('release:version', async () => {
  const channel = process.argv[2] ?? '';
  if (!CHANNELS.includes(channel)) throw new Error(`Usage: pnpm release:version ${CHANNELS.join('|')}`);
  await checkNode();
  const production = await desktopVersion();
  await railwayProject();
  const credentials = (await hasBucket()) ? await bucketCredentials() : null;
  const published = Object.keys((await readManifest(credentials, channel)).versions).sort(compareVersions);
  if (channel === 'beta') {
    // Tags of betas shipped from other machines count too (`pnpm ship` tags every release).
    const tags = (await git(['tag', '--list', 'v*-beta.*'])).split('\n').map((tag) => tag.replace(/^v/, ''));
    const version = nextBetaVersion(production, [...published, ...tags]);
    console.log(`[release:version] newest published beta: ${published.at(-1) ?? 'none'}; next: ${version} on ${releaseBranch('beta', version)}`);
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
