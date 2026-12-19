// Builds the installers for this OS into release/ with electron-builder (`--publish never`), for a release channel
// (D-41): electron-builder.yml plus the channel's settings from release-channels.mjs. Runs after scripts/build.mjs and
// scripts/stage-native.mjs (`pnpm --filter @gitedit/desktop package`, or `pnpm build:installer` from the root).
//
//   node scripts/package.mjs                                         production, version from package.json
//   node scripts/package.mjs --channel beta --version 0.11.0-beta.1  GitEdit.md Beta
//   node scripts/package.mjs --dir                                   unpacked app only (release/<os>-unpacked)
//   node scripts/package.mjs --store                                 the Microsoft Store packages (D-53; Windows only)
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Arch, build, Platform } from 'electron-builder';
import { builderConfig, PRODUCT_NAMES, storeConfig } from './release-channels.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    channel: { type: 'string', default: 'production' },
    version: { type: 'string' },
    dir: { type: 'boolean', default: false },
    store: { type: 'boolean', default: false },
  },
});
const { version: packageVersion } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
if (values.store) {
  // AppX packages for x64 and arm64 (makeappx from electron-builder's Windows toolset): GitEdit.md only, unsigned (the
  // Store signs them).
  if (values.channel !== 'production' || values.version !== undefined || values.dir)
    throw new Error('--store builds GitEdit.md at the version in package.json, alone.');
  if (process.platform !== 'win32') throw new Error('The Microsoft Store packages can only be built on Windows (makeappx).');
  console.log(`[package] ${PRODUCT_NAMES.production} ${packageVersion} (Microsoft Store)`);
  await build({ projectDir: root, config: storeConfig(), publish: 'never', targets: Platform.WINDOWS.createTarget(['appx'], Arch.x64, Arch.arm64) });
  process.exit(0);
}
// The installer's app packages (.nsis.7z): with 7-Zip's own choice of filters, the installer's 7-Zip (electron-builder's
// Nsis7z plugin) skipped every .exe and .dll of the arm64 package without an error, so the install on Windows on ARM had
// no GitEdit.md.exe (live AI checks, T15). The x86 filter (BCJ), set for every file of both packages, unpacks
// everywhere; it only compresses ARM64 code a little less. `||=`: an empty value would mean 7-Zip's choice again.
process.env['ELECTRON_BUILDER_7Z_FILTER'] ||= 'BCJ';
const config = builderConfig(values.channel, values.version, packageVersion);
console.log(`[package] ${PRODUCT_NAMES[values.channel]} ${values.version ?? packageVersion} (${values.channel})`);
// electron-builder loads electron-builder.yml from the project folder and merges `config` over it.
await build({ projectDir: root, config, publish: 'never', ...(values.dir ? { dir: true } : {}) });
