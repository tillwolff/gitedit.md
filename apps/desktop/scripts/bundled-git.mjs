// The git that ships with the app (Q-02, F6): dugite-native, the relocatable git builds GitHub Desktop ships (on
// Windows Git for Windows' MinGit with Git LFS and Git Credential Manager; GPL-2.0). The host uses it only when no
// installed git >= 2.39 is found (IMPLEMENTATION 3.7 "Finding git").
//
// - `bundled-git.json` pins the release and the SHA-256 of each archive (the checksums dugite publishes on npm in
//   `script/embedded-git.json`, so an archive swapped on GitHub fails the build).
// - `ensureBundledGit(target)` downloads and checks one archive and unpacks it into `vendor/git/<release>/<target>/`
//   (not committed); a folder unpacked from the same archive before is reused.
// - `stageBundledGit()` puts the builds this OS's installers need into `dist/git/<target>` (`win-x64`, `win-arm64`,
//   `mac-x64`, `mac-arm64`, `linux-x64`), where electron-builder.yml takes each app's own (`${os}-${arch}`) into
//   `resources/git`. scripts/stage-native.mjs calls it before every package build.
//
//   node scripts/bundled-git.mjs            stage this OS's builds into dist/git (what stage-native.mjs does)
//   node scripts/bundled-git.mjs win-x64    fetch one build into vendor/ only
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The pin: `{ git, release, build, license, releaseUrl, targets: { <target>: { url, sha256 } } }`. */
export function bundledGitPin() {
  return JSON.parse(readFileSync(join(root, 'bundled-git.json'), 'utf8'));
}

/**
 * The builds the installers of each OS hold (electron-builder.yml): one app per architecture, each with its own git. The
 * names are electron-builder's `${os}-${arch}`.
 */
export const BUNDLED_GIT_TARGETS = { win32: ['win-x64', 'win-arm64'], darwin: ['mac-x64', 'mac-arm64'], linux: ['linux-x64'] };

/** Where `target` is unpacked: `vendor/git/<release>/<target>`. */
export function vendorDir(target, pin = bundledGitPin()) {
  return join(root, 'vendor', 'git', pin.release, target);
}

/** Written into an unpacked folder: the SHA-256 of the archive it came from. */
const MARKER = '.gitedit-archive-sha256';

/** The executable inside an unpacked build of `target`. */
export function gitExecutable(target) {
  return target.startsWith('win-') ? join('cmd', 'git.exe') : join('bin', 'git');
}

/**
 * Downloads, checks and unpacks the pinned build for `target` into {@link vendorDir} unless it is there already
 * (unpacked from the archive with the pinned SHA-256). Returns the folder.
 */
export async function ensureBundledGit(target, { log = console.log, fetchImpl = fetch } = {}) {
  const pin = bundledGitPin();
  const entry = pin.targets[target];
  if (!entry) throw new Error(`[git] bundled-git.json pins no build for ${target}.`);
  const dir = vendorDir(target, pin);
  if (existsSync(join(dir, MARKER)) && (await readFile(join(dir, MARKER), 'utf8')).trim() === entry.sha256 && existsSync(join(dir, gitExecutable(target)))) {
    return dir;
  }
  log(`[git] downloading git ${pin.git} for ${target} (dugite-native ${pin.release}) from ${entry.url}`);
  const res = await fetchImpl(entry.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`[git] ${entry.url} answered ${res.status}. Check the network and run "node apps/desktop/scripts/bundled-git.mjs ${target}".`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== entry.sha256) throw new Error(`[git] ${entry.url} has SHA-256 ${sha256}, but bundled-git.json pins ${entry.sha256}. Nothing was unpacked.`);
  const partial = `${dir}.partial`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true });
  const archive = 'archive.tar.gz';
  await writeFile(join(partial, archive), bytes);
  untar(partial, archive);
  await rm(join(partial, archive));
  if (!existsSync(join(partial, gitExecutable(target)))) throw new Error(`[git] the ${target} archive has no ${gitExecutable(target)}.`);
  await writeFile(join(partial, MARKER), `${entry.sha256}\n`);
  await rm(dir, { recursive: true, force: true });
  await renameWithRetry(partial, dir);
  log(`[git] ${target} ok (${(bytes.length / 1e6).toFixed(1)} MB archive)`);
  return dir;
}

/**
 * `rename` that waits out a virus scanner: on Windows, Defender holds the `.exe` files it is scanning right after they
 * were unpacked, and the rename fails with EPERM, EACCES or EBUSY for a moment.
 */
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
      await new Promise((r) => setTimeout(r, 250 * Math.min(attempt + 1, 8)));
    }
  }
}

/**
 * Unpacks `archive` (a name relative to `cwd`, so no drive letter reaches tar) in `cwd`. On Windows Windows' own tar
 * (bsdtar, System32): the tar of Git Bash or MSYS2 earlier on the PATH would read `C:` as a remote host.
 */
function untar(cwd, archive) {
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = spawnSync(tar, ['-xzf', archive], { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.error) throw new Error(`[git] could not run ${tar}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`[git] ${tar} -xzf ${archive} failed with exit code ${r.status}.`);
}

/**
 * Puts the builds this OS's installers need ({@link BUNDLED_GIT_TARGETS}) into `<distDir>/git/<target>`, fetching them
 * first where needed, and removes any other build from there.
 */
export async function stageBundledGit({ distDir = join(root, 'dist'), platform = process.platform, log = console.log } = {}) {
  const targets = BUNDLED_GIT_TARGETS[platform];
  if (!targets) throw new Error(`[git] no bundled git for ${platform}.`);
  const out = join(distDir, 'git');
  await rm(out, { recursive: true, force: true });
  for (const target of targets) {
    const dir = await ensureBundledGit(target, { log });
    await cp(dir, join(out, target), { recursive: true, verbatimSymlinks: true, filter: (src) => !src.endsWith(MARKER) });
  }
  return targets;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const target = process.argv[2];
  if (target) console.log(`[git] ${await ensureBundledGit(target)}`);
  else console.log(`[git] staged ${(await stageBundledGit()).join(', ')}`);
}
