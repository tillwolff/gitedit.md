// `pnpm build:store` (D-53): builds GitEdit.md's Microsoft Store packages (AppX, x64 and arm64) into
// apps/desktop/release, on Windows. The packages are unsigned: the Store signs them when they are submitted. The
// Release workflow runs this after a production release and keeps the packages as a workflow artifact for the upload in
// Partner Center (docs/RELEASING.md "Microsoft Store").
//
//   pnpm build:store                     GitEdit.md at the version in apps/desktop/package.json
//   pnpm build:store --out <dir>         also copies the packages into <dir>

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { STORE_ARTIFACT_NAME } from '../apps/desktop/scripts/release-channels.mjs';
import { RELEASE_DIR } from './lib/installer.mjs';
import { checkNode, desktopVersion, root, run, runMain } from './lib/run.mjs';

/** Where stage-native.mjs puts @parcel/watcher's binaries for electron-builder (dist/native/node_modules/@parcel). */
const STAGED_PARCEL = join(root, 'apps/desktop/dist/native/node_modules/@parcel');

/** The Store packages a build writes, by electron-builder's arch names. */
const STORE_ARCHES = ['x64', 'arm64'];

/** The file name of the Store package for `arch`. */
function storePackageName(arch) {
  return STORE_ARTIFACT_NAME.replace('${arch}', arch).replace('${ext}', 'appx');
}

runMain('build:store', async () => {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  if (process.platform !== 'win32') throw new Error('The Microsoft Store packages can only be built on Windows (makeappx).');
  await checkNode();
  const version = await desktopVersion();
  console.log(`[build:store] GitEdit.md ${version} for the Microsoft Store`);
  const started = Date.now();
  await run(process.execPath, ['apps/desktop/scripts/build.mjs']);
  await run(process.execPath, ['apps/desktop/scripts/stage-native.mjs']);
  // Without @parcel/watcher's prebuilt binaries: the app watches folders with Node's fs.watch on Windows (D-49) and never
  // loads them, and an x64 package with an Arm64 binary (or the other way round) fails the Store's "platform
  // appropriate files" test.
  for (const name of await readdir(STAGED_PARCEL)) if (name.startsWith('watcher-')) await rm(join(STAGED_PARCEL, name), { recursive: true });
  await run(process.execPath, ['apps/desktop/scripts/package.mjs', '--store']);
  const packages = [];
  for (const arch of STORE_ARCHES) {
    const path = join(RELEASE_DIR, storePackageName(arch));
    if (!existsSync(path) || (await stat(path)).mtimeMs < started) throw new Error(`electron-builder wrote no ${basename(path)} to ${RELEASE_DIR}.`);
    packages.push(path);
  }
  if (values.out) await mkdir(values.out, { recursive: true });
  console.log('');
  for (const path of packages) {
    if (values.out) await copyFile(path, join(values.out, basename(path)));
    console.log(`[build:store] ${values.out ? join(values.out, basename(path)) : path}`);
  }
});
