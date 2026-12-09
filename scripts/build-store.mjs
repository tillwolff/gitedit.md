// `pnpm build:store` (D-53, D-59): builds GitEdit.md's Microsoft Store packages (AppX, x64 and arm64) into
// apps/desktop/release, on Windows, and bundles them into one .msixbundle with the Windows SDK's makeappx. Everything is
// unsigned: the Store signs it when it is submitted. The Release workflow runs this after a production release and
// submits the bundle to the Store (docs/RELEASING.md "Microsoft Store").
//
//   pnpm build:store                     GitEdit.md at the version in apps/desktop/package.json
//   pnpm build:store --out <dir>         also copies the packages and the bundle into <dir>

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { STORE_ARTIFACT_NAME, STORE_BUNDLE_NAME, storeBundleVersion } from '../apps/desktop/scripts/release-channels.mjs';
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

/**
 * The Windows SDK's makeappx.exe (newest SDK first, the host's processor first), which bundles the packages. GitHub's
 * Windows runners have the SDK; on another PC, install the Windows SDK.
 */
async function findMakeAppx() {
  const bin = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  const versions = existsSync(bin) ? (await readdir(bin)).filter((name) => /^10\.\d+\.\d+\.\d+$/.test(name)) : [];
  versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  const hosts = process.arch === 'arm64' ? ['arm64', 'x64'] : ['x64'];
  for (const version of versions) {
    for (const host of hosts) {
      const path = join(bin, version, host, 'makeappx.exe');
      if (existsSync(path)) return path;
    }
  }
  throw new Error(`No makeappx.exe in ${bin}: install the Windows SDK to bundle the Store packages.`);
}

/** Bundles `packages` into `bundle` at the release's `version` (makeappx bundle; the bundle is unsigned). */
async function bundlePackages(packages, bundle, version) {
  const staging = join(RELEASE_DIR, 'store-bundle');
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  for (const path of packages) await copyFile(path, join(staging, basename(path)));
  await rm(bundle, { force: true });
  await run(await findMakeAppx(), ['bundle', '/d', staging, '/p', bundle, '/bv', storeBundleVersion(version), '/o']);
  await rm(staging, { recursive: true, force: true });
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
  const bundle = join(RELEASE_DIR, STORE_BUNDLE_NAME);
  await bundlePackages(packages, bundle, version);
  if (values.out) await mkdir(values.out, { recursive: true });
  console.log('');
  for (const path of [...packages, bundle]) {
    if (values.out) await copyFile(path, join(values.out, basename(path)));
    console.log(`[build:store] ${values.out ? join(values.out, basename(path)) : path}`);
  }
});
