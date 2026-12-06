// The desktop installers of a release channel (D-41), for `pnpm build:installer` and `pnpm ship`.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { updateInfoFiles } from '../../apps/desktop/scripts/release-channels.mjs';
import download from '../../apps/website/nginx/download.js';
import { fail, root, run } from './run.mjs';
import { updateInfoWithFile } from './update-info.mjs';

/** electron-builder's output folder (`directories.output` in apps/desktop/electron-builder.yml). */
export const RELEASE_DIR = join(root, 'apps/desktop/release');

/**
 * Builds the installers of `channel` for this OS: the desktop build (apps/desktop/scripts/build.mjs), the native
 * modules (stage-native.mjs), then electron-builder with the channel's settings (package.mjs). `version` is the beta's
 * `x.y.z-beta.n`; production takes its version from apps/desktop/package.json.
 *
 * `env` is the builds' environment (`pnpm ship` leaves the Railway token out).
 *
 * Returns what this build wrote to apps/desktop/release (older files there are ignored): `installers`, one
 * `{ id, path, blockmap }` per download id (`blockmap`: the `.blockmap` electron-updater's differential downloads use,
 * or `null`), and `updateInfo`, electron-builder's update info files of the channel (`latest.yml`, `beta.yml`, ...) by
 * name.
 */
export async function buildInstaller({ channel, version, env = process.env }) {
  const started = Date.now();
  await run(process.execPath, ['apps/desktop/scripts/build.mjs'], { env });
  await run(process.execPath, ['apps/desktop/scripts/stage-native.mjs'], { env });
  await run(process.execPath, ['apps/desktop/scripts/package.mjs', '--channel', channel, ...(version ? ['--version', version] : [])], { env });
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

/** What `pnpm ship --build-only` writes next to the files of a build (D-47), so `pnpm ship --from` can check it. */
const BUILD_FILE = 'build.json';

/**
 * Copies a build's installers, blockmaps and update info into `dir` with a `build.json` naming its channel, version and
 * commit (`pnpm ship --build-only`). On GitHub the folder is the workflow artifact the publish job (and later code
 * signing) takes.
 */
export async function saveBuild({ installers, updateInfo }, { channel, version, commit }, dir) {
  await mkdir(dir, { recursive: true });
  const record = { channel, version, commit, installers: [], updateInfo: [] };
  for (const { id, path, blockmap } of installers) {
    await copyFile(path, join(dir, basename(path)));
    if (blockmap) await copyFile(blockmap, join(dir, basename(blockmap)));
    record.installers.push({ id, file: basename(path), blockmap: blockmap ? basename(blockmap) : null });
  }
  for (const [name, path] of updateInfo) {
    await copyFile(path, join(dir, name));
    record.updateInfo.push(name);
  }
  await writeFile(join(dir, BUILD_FILE), JSON.stringify(record, null, 2) + '\n');
  return record;
}

/** A build `saveBuild()` wrote (or a copy of it, its installers signed), in the shape `buildInstaller()` returns plus its record. */
export async function loadBuild(dir) {
  const file = join(dir, BUILD_FILE);
  if (!existsSync(file)) fail(`${dir} holds no ${BUILD_FILE}; build it with pnpm ship --build-only --out <dir>.`);
  const record = JSON.parse(await readFile(file, 'utf8'));
  const installers = record.installers.map(({ id, file: name, blockmap }) => ({ id, path: join(dir, name), blockmap: blockmap ? join(dir, blockmap) : null }));
  const updateInfo = new Map(record.updateInfo.map((name) => [name, join(dir, name)]));
  const files = [...installers.flatMap(({ path, blockmap }) => (blockmap ? [path, blockmap] : [path])), ...updateInfo.values()];
  for (const path of files) if (!existsSync(path)) fail(`${path} is missing (named in ${BUILD_FILE}).`);
  return { record, installers, updateInfo };
}

async function sha512(path) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('base64');
}

/** electron-builder's blockmap writer (app-builder-lib, a dependency of electron-builder in apps/desktop). */
function blockMapBuilder() {
  const desktop = createRequire(join(root, 'apps/desktop/package.json'));
  const builder = createRequire(desktop.resolve('electron-builder/package.json'));
  return builder('app-builder-lib/out/targets/blockmap/blockmap.js').buildBlockMap;
}

/**
 * Makes a build's blockmaps and update info describe its installers as they are now (D-47): code signing changes an
 * installer after electron-builder wrote both, and electron-updater rejects an installer whose checksum differs from
 * the update info. Without signing this rewrites them unchanged. Returns the names of the update info files it changed.
 */
export async function finalizeBuild({ installers, updateInfo }) {
  const buildBlockMap = blockMapBuilder();
  const changed = [];
  for (const { path, blockmap } of installers) {
    if (blockmap) await buildBlockMap(path, 'gzip', blockmap);
    const facts = { sha512: await sha512(path), size: (await stat(path)).size };
    for (const [name, infoPath] of updateInfo) {
      const before = await readFile(infoPath, 'utf8');
      if (!before.includes(basename(path))) continue;
      const after = updateInfoWithFile(before, basename(path), facts);
      if (after !== before) {
        await writeFile(infoPath, after);
        changed.push(name);
      }
    }
  }
  return changed;
}
