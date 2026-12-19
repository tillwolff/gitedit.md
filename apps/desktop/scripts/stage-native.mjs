// Stages the native runtime pieces electron-builder cannot find in a pnpm workspace: @parcel/watcher loads its
// prebuilt N-API binary from an optional per-platform package (@parcel/watcher-<os>-<arch>[-libc]) that pnpm keeps
// next to @parcel/watcher in its virtual store, not in apps/desktop/node_modules. They are copied to
// dist/native/node_modules, which electron-builder.yml maps into the app's node_modules (unpacked from the asar).
// Then the git that ships with the app (Q-02): the pinned dugite-native builds of this OS's installers into
// dist/git/<os>-<arch> (scripts/bundled-git.mjs), which electron-builder.yml puts into each app's resources/git.
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageBundledGit } from './bundled-git.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const watcherDir = dirname(require.resolve('@parcel/watcher/package.json'));
const scopeDir = dirname(watcherDir);
const out = join(root, 'dist/native/node_modules/@parcel');
await rm(join(root, 'dist/native'), { recursive: true, force: true });
await mkdir(out, { recursive: true });
const staged = [];
for (const name of await readdir(scopeDir)) {
  if (!name.startsWith('watcher-')) continue;
  await cp(join(scopeDir, name), join(out, name), { recursive: true, dereference: true });
  staged.push(`@parcel/${name}`);
}
// The installers for this OS hold an app per architecture (electron-builder.yml), and each app loads
// @parcel/watcher-<os>-<arch>: a missing one would ship an app that cannot watch repositories. pnpm installs the arm64
// and x64 packages on any machine (`supportedArchitectures` in pnpm-workspace.yaml).
const REQUIRED = { win32: ['win32-x64', 'win32-arm64'], darwin: ['darwin-x64', 'darwin-arm64'], linux: ['linux-x64-glibc'] };
const missing = (REQUIRED[process.platform] ?? []).filter((id) => !staged.includes(`@parcel/watcher-${id}`));
if (missing.length) throw new Error(`Missing @parcel/watcher-${missing.join(', @parcel/watcher-')} next to ${watcherDir}; run pnpm install.`);
console.log(`[stage-native] ${staged.join(', ')}`);
console.log(`[stage-native] git ${(await stageBundledGit()).join(', ')}`);
