// Builds the installers for this OS into release/ with electron-builder (`--publish never`), for a release channel
// (D-41): electron-builder.yml plus the channel's settings from release-channels.mjs. Runs after scripts/build.mjs and
// scripts/stage-native.mjs (`pnpm --filter @gitedit/desktop package`, or `pnpm build:installer` from the root).
//
//   node scripts/package.mjs                                         production, version from package.json
//   node scripts/package.mjs --channel beta --version 0.11.0-beta.1  GitEdit.md Beta
//   node scripts/package.mjs --dir                                   unpacked app only (release/<os>-unpacked)
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'electron-builder';
import { builderConfig, PRODUCT_NAMES } from './release-channels.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: { channel: { type: 'string', default: 'production' }, version: { type: 'string' }, dir: { type: 'boolean', default: false } },
});
const { version: packageVersion } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const config = builderConfig(values.channel, values.version, packageVersion);
console.log(`[package] ${PRODUCT_NAMES[values.channel]} ${values.version ?? packageVersion} (${values.channel})`);
// electron-builder loads electron-builder.yml from the project folder and merges `config` over it.
await build({ projectDir: root, config, publish: 'never', ...(values.dir ? { dir: true } : {}) });
