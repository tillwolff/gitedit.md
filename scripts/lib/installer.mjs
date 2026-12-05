// The desktop installers of a release channel (D-41), for `pnpm build:installer` and `pnpm ship`.

import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { updateInfoFiles } from '../../apps/desktop/scripts/release-channels.mjs';
import download from '../../apps/website/nginx/download.js';
import { fail, root, run } from './run.mjs';

/** electron-builder's output folder (`directories.output` in apps/desktop/electron-builder.yml). */
export const RELEASE_DIR = join(root, 'apps/desktop/release');

/**
 * Builds the installers of `channel` for this OS: the desktop build (apps/desktop/scripts/build.mjs), the native
 * modules (stage-native.mjs), then electron-builder with the channel's settings (package.mjs). `version` is the beta's
 * `x.y.z-beta.n`; production takes its version from apps/desktop/package.json.
 *
 * Returns what this build wrote to apps/desktop/release (older files there are ignored): `installers`, one
 * `{ id, path, blockmap }` per download id (`blockmap`: the `.blockmap` electron-updater's differential downloads use,
 * or `null`), and `updateInfo`, electron-builder's update info files of the channel (`latest.yml`, `beta.yml`, ...) by
 * name.
 */
export async function buildInstaller({ channel, version }) {
  const started = Date.now();
  await run(process.execPath, ['apps/desktop/scripts/build.mjs']);
  await run(process.execPath, ['apps/desktop/scripts/stage-native.mjs']);
  await run(process.execPath, ['apps/desktop/scripts/package.mjs', '--channel', channel, ...(version ? ['--version', version] : [])]);
  const fresh = async (path) => existsSync(path) && (await stat(path)).mtimeMs >= started;
  const { objects } = download.CHANNELS[channel];
  const installers = [];
  for (const [id, name] of Object.entries(objects)) {
    const path = join(RELEASE_DIR, name);
    if (await fresh(path)) installers.push({ id, path, blockmap: (await fresh(`${path}.blockmap`)) ? `${path}.blockmap` : null });
  }
  if (installers.length === 0) fail(`electron-builder wrote none of ${Object.values(objects).join(', ')} to ${RELEASE_DIR}.`);
  const updateInfo = new Map();
  for (const name of updateInfoFiles(channel)) if (await fresh(join(RELEASE_DIR, name))) updateInfo.set(name, join(RELEASE_DIR, name));
  return { installers, updateInfo };
}
