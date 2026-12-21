// `pnpm build:installer` (D-41): builds the desktop installers of a release channel for this OS into
// apps/desktop/release, without deploying anything. `pnpm ship` builds them the same way.
//
//   pnpm build:installer                                  GitEdit.md, the version in apps/desktop/package.json
//   pnpm build:installer --channel beta                   GitEdit.md Beta, version <planned release>-beta.0 (a local build:
//                                                         any published beta is newer, so it updates to the next one)
//   pnpm build:installer --channel beta --version 0.12.0-beta.3

import { parseArgs } from 'node:util';
import { PRODUCT_NAMES } from '../apps/desktop/scripts/release-channels.mjs';
import { buildInstaller } from './lib/installer.mjs';
import { readChanges } from './lib/changes.mjs';
import { releaseTarget } from './lib/release-commit.mjs';
import { CHANNELS, isChannelVersion, localBetaVersion } from './lib/release.mjs';
import { checkNode, desktopVersion, runMain } from './lib/run.mjs';

runMain('build:installer', async () => {
  const { values } = parseArgs({ options: { channel: { type: 'string', default: 'production' }, version: { type: 'string' } } });
  const { channel } = values;
  if (!CHANNELS.includes(channel)) throw new Error(`Unknown channel ${channel}; use --channel ${CHANNELS.join(' or --channel ')}.`);
  await checkNode();
  const production = await desktopVersion();
  const version =
    values.version ??
    (channel === 'beta' ? localBetaVersion(releaseTarget(production, (await readChanges()).groups, process.env.RELEASE_MAJOR).version) : production);
  if (!isChannelVersion(channel, version)) throw new Error(`${version} is not a ${channel} version.`);
  if (channel === 'production' && version !== production) throw new Error(`Production builds are version ${production} (apps/desktop/package.json).`);
  console.log(`[build:installer] ${PRODUCT_NAMES[channel]} ${version}`);
  const { installers, updateInfo } = await buildInstaller({ channel, version: channel === 'beta' ? version : undefined });
  console.log('');
  for (const { path, blockmap } of installers) console.log(`[build:installer] ${path}${blockmap ? ' (+ .blockmap)' : ''}`);
  for (const path of updateInfo.values()) console.log(`[build:installer] ${path}`);
});
