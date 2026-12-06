// Where the pinned, pruned draw.io webapp lives and how it gets there (D-17, IMPLEMENTATION 3.9 "Bundling and
// updates"). Plain Node (no TypeScript) so build scripts can import it before anything is compiled.
//
// - `packages/drawio/drawio.json` pins the release (tag + commit) and records the manifest of the pruned files
//   (count, bytes, one SHA-256 over every path and file hash). The webapp itself is never committed.
// - `ensureWebapp()` fetches the pinned commit with a sparse, blob-filtered git clone (only `src/main/webapp`), prunes
//   it, checks the manifest and the size budget, and installs it into `packages/drawio/vendor/<version>/`. An installed
//   folder is checked against the manifest on every call (CI restores it from a cache), and fetched again unless it
//   matches file for file. Our own entry page and shim (`packages/drawio/webapp/`) are copied over it on every call,
//   so edits to them take effect.
// - The checkout is the commit's blobs byte for byte on every machine ({@link RAW_GIT} and {@link RAW_ATTRIBUTES}):
//   whatever the user's git configuration says about line endings, filters or attributes, so the manifest is the same
//   on Windows, macOS and Linux.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pinFile = join(pkgRoot, 'drawio.json');

/** The pin: `{ version, repository, tag, commit, license, budgetBytes, manifest }`. */
export function drawioPin() {
  return JSON.parse(readFileSync(pinFile, 'utf8'));
}

/** `packages/drawio/vendor/<version>` — what `gitedit-drawio://app/<version>/` serves. */
export function webappDir() {
  return join(pkgRoot, 'vendor', drawioPin().version);
}

/** How to run `scripts/fetch.mjs`. `run` is required: `pnpm fetch` is a built-in pnpm command. */
export const FETCH_COMMAND = 'pnpm --filter @gitedit/drawio run fetch';

/** Our entry page and shim, copied over the vendored webapp. */
export const overlayDir = join(pkgRoot, 'webapp');

/**
 * Prune rules (IMPLEMENTATION 3.9 "What gets pruned"): nothing here is loaded by the embedded editor. Paths are
 * relative to `src/main/webapp`, POSIX separators.
 */
export const PRUNE = [
  /^WEB-INF\//, // Java servlets (also the source of past SSRF advisories)
  /^META-INF\//,
  /^connect\//, // Atlassian Connect
  /^plugins\//, // plugins stay off (plugins=0)
  /^shapes\//, // bundled into js/shapes-14-6-5.min.js
  /^stencils\/.*\.xml$/, // bundled into js/stencils.min.js
  /^js\/diagramly\//, // unminified sources
  /^js\/grapheditor\//,
  /^mxgraph\/src\//,
  /^js\/integrate\.min\.js$/, // Atlassian bundle
  /^js\/viewer(-static)?\.min\.js$/, // viewer bundles
  /^js\/embed\.dev\.js$/,
  /^js\/(dropbox|onedrive|simplepeer|jquery)\//, // cloud and realtime libraries
  /\.map$/,
  /^(index|clear|dropbox|export3|github|gitlab|onedrive3|open|teams|vsdxImporter)\.html$/, // integration pages
  /^service-worker\.js$/, // draw.io's own service worker (pwa=0)
  /^workbox-[^/]*\.js$/,
  /^monday-app-association\.json$/,
];

const isPruned = (rel) => PRUNE.some((re) => re.test(rel));

/**
 * Settings for every git call in the cache: no end-of-line conversion from `core.autocrlf` / `core.eol`. The manifest
 * was once recorded from a CRLF checkout (`core.autocrlf=true` on Windows) and failed on every other machine.
 */
export const RAW_GIT = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.safecrlf=false'];

/**
 * The cache's `.git/info/attributes`: no text conversion, filters, ident expansion or working-tree encoding for any
 * file. These attributes win over `.gitattributes` files and the user's `core.attributesFile`.
 */
export const RAW_ATTRIBUTES = '* -text -filter -ident -working-tree-encoding\n';

/** Written into the cache's `.git` once its files were checked out with {@link RAW_GIT} and {@link RAW_ATTRIBUTES}. */
const RAW_MARKER = 'gitedit-checkout';
const RAW_KIND = 'raw-v1\n';

function git(args, cwd) {
  const r = spawnSync('git', [...RAW_GIT, ...args], { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status ?? r.signal})`);
}

/** Whether `ref` names a commit in the repository at `cwd`. */
function hasRef(ref, cwd) {
  return spawnSync('git', [...RAW_GIT, 'rev-parse', '-q', '--verify', `${ref}^{commit}`], { cwd, stdio: 'ignore' }).status === 0;
}

async function writeRawAttributes(cache) {
  await mkdir(join(cache, '.git', 'info'), { recursive: true });
  await writeFile(join(cache, '.git', 'info', 'attributes'), RAW_ATTRIBUTES);
}

const checkedOutRaw = (cache) => {
  try {
    return readFileSync(join(cache, '.git', RAW_MARKER), 'utf8') === RAW_KIND;
  } catch {
    return false;
  }
};

/**
 * Checks out `commit` of `repository` into `cache` (a sparse, blob-filtered clone of `src/main/webapp` and `LICENSE`),
 * byte for byte whatever the user's git configuration: a fresh clone, a repair of an interrupted or damaged one, or,
 * for a cache from before {@link RAW_GIT}, every file written again from the local objects (a CRLF checkout looks clean
 * to `git status` while the index's stat data matches, so it cannot be repaired by checking for differences).
 * Throws when the checkout misses files or differs from the commit.
 */
export async function checkoutCommit({ repository, commit, tag }, cache, log = () => {}) {
  const src = join(cache, 'src', 'main', 'webapp');
  const complete = () => existsSync(join(src, 'js', 'app.min.js')) && existsSync(join(cache, 'LICENSE'));
  const clean = () => checkoutProblem(checkoutGapsIn(cache), cache) === null;
  if (existsSync(join(cache, '.git'))) {
    await writeRawAttributes(cache);
    if (!checkedOutRaw(cache)) {
      if (hasRef('HEAD', cache)) {
        log('writing the cached draw.io checkout again, byte for byte …');
        await rm(join(cache, '.git', 'index'), { force: true });
        await rm(join(cache, 'src'), { recursive: true, force: true });
        await rm(join(cache, 'LICENSE'), { force: true });
        git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '-f', 'HEAD'], cache);
      } else await rm(cache, { recursive: true, force: true });
    } else if (!complete() || !clean()) {
      // An interrupted, partial or damaged checkout: restore it, fetching the missing blobs only.
      git(['sparse-checkout', 'set', '--no-cone', '/src/main/webapp/', '/LICENSE'], cache);
      git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '-f', 'FETCH_HEAD'], cache);
      git(['clean', '-q', '-f', '-d'], cache);
    }
  }
  if (!existsSync(join(cache, '.git')) || !complete()) {
    log(`fetching draw.io ${tag ? `${tag} (${commit.slice(0, 10)})` : commit.slice(0, 10)} from ${repository} …`);
    await rm(cache, { recursive: true, force: true });
    await mkdir(cache, { recursive: true });
    git(['init', '-q'], cache);
    await writeRawAttributes(cache);
    git(['config', 'core.longpaths', 'true'], cache);
    git(['remote', 'add', 'origin', repository], cache);
    git(['sparse-checkout', 'set', '--no-cone', '/src/main/webapp/', '/LICENSE'], cache);
    git(['-c', 'advice.detachedHead=false', 'fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', commit], cache);
    git(['-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD'], cache);
  }
  // git checkout can exit 0 with files unwritten (the longest paths of a deep Windows checkout), and complete() looks at
  // two files only. Pruning such a tree fails the manifest check everywhere else, or records a wrong manifest here.
  const problem = checkoutProblem(checkoutGapsIn(cache), cache);
  if (problem) throw new Error(problem);
  await writeFile(join(cache, '.git', RAW_MARKER), RAW_KIND);
}

/**
 * Splits `git status --porcelain -z` output into tracked paths missing from the work tree and every other difference
 * (modified, added, untracked). Paths are repo-relative with POSIX separators.
 */
export function checkoutGaps(statusZ) {
  const missing = [];
  const changed = [];
  const entries = statusZ.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    const xy = e.slice(0, 2);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // the original path follows as its own entry
    (xy.includes('D') ? missing : changed).push(e.slice(3));
  }
  return { missing, changed };
}

/** The error for a checkout in `cache` with these {@link checkoutGaps}, or `null` when it matches its commit. */
export function checkoutProblem(gaps, cache) {
  const list = (paths) => `${paths.slice(0, 10).join(', ')}${paths.length > 10 ? `, and ${paths.length - 10} more` : ''}`;
  if (gaps.missing.length > 0) {
    const longest = Math.max(...gaps.missing.map((p) => join(cache, ...p.split('/')).length));
    return (
      `draw.io checkout in ${cache} is incomplete: git left ${gaps.missing.length} tracked file(s) unwritten (${list(gaps.missing)}). ` +
      `This usually means the paths are too long (the longest is ${longest} characters as an absolute path; Windows limits paths to 260 ` +
      'characters unless long paths are enabled). Move the repository to a shorter path, or enable long paths (registry value LongPathsEnabled = 1 under ' +
      `HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem, plus "git config --global core.longpaths true"), then run "${FETCH_COMMAND}" again.`
    );
  }
  if (gaps.changed.length > 0) {
    return `draw.io checkout in ${cache} differs from the pinned commit (${list(gaps.changed)}). Delete ${cache} and run "${FETCH_COMMAND}" again.`;
  }
  return null;
}

/** The {@link checkoutGaps} of the git work tree in `cache`. */
export function checkoutGapsIn(cache) {
  const r = spawnSync('git', [...RAW_GIT, 'status', '--porcelain', '-z', '--untracked-files=all'], {
    cwd: cache,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git status in ${cache} failed (${r.status ?? r.signal})`);
  return checkoutGaps(r.stdout);
}

/** A file inside an installed webapp that is not a regular file or folder (a symlink, FIFO, socket…). */
class NotRegularFile extends Error {}

/** Every regular file under `dir` (relative, `/`). `strict` throws on any other entry, such as a symlink, instead of skipping it. */
async function* walk(dir, root = dir, strict = false) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, root, strict);
    else if (e.isFile()) yield relative(root, p).split(sep).join('/');
    else if (strict) throw new NotRegularFile(`${relative(root, p).split(sep).join('/')} is not a regular file`);
  }
}

/** Count, bytes and one SHA-256 over `path NUL sha256 LF` of every file, sorted by path. */
export async function manifestOf(dir, o = {}) {
  const files = [];
  for await (const rel of walk(dir, dir, o.strict === true)) if (!o.exclude?.(rel)) files.push(rel);
  files.sort();
  const all = createHash('sha256');
  let bytes = 0;
  for (const rel of files) {
    const data = await readFile(join(dir, rel));
    bytes += data.length;
    all.update(`${rel}\0${createHash('sha256').update(data).digest('hex')}\n`);
  }
  return { files: files.length, bytes, sha256: all.digest('hex') };
}

/**
 * Makes sure `webappDir()` holds the pinned, pruned webapp plus our entry page; fetches it when missing. With
 * `updateManifest`, a manifest mismatch rewrites `drawio.json` instead of failing (after a deliberate bump).
 */
export async function ensureWebapp(o = {}) {
  const log = o.log ?? ((m) => console.log(`[drawio] ${m}`));
  const pin = drawioPin();
  const dir = webappDir();
  const stampFile = join(dir, '.gitedit-manifest.json');
  const stamp = existsSync(stampFile) ? JSON.parse(readFileSync(stampFile, 'utf8')) : null;
  let fresh = !stamp || stamp.commit !== pin.commit || (pin.manifest && stamp.sha256 !== pin.manifest.sha256);
  // A folder from elsewhere (CI restores vendor/ from the Actions cache) is trusted for its files, not for its stamp.
  if (!fresh && pin.manifest && !(await installedMatches(dir, pin.manifest))) {
    log('the installed webapp does not match its pinned manifest; fetching it again');
    fresh = true;
  }
  if (fresh) await fetchWebapp(pin, dir, { log, updateManifest: o.updateManifest === true });
  await cp(overlayDir, dir, { recursive: true, force: true });
  return dir;
}

/** Paths (relative, `/`) of our own files that {@link ensureWebapp} copies over the webapp. */
async function overlayFiles() {
  const files = new Set();
  for await (const rel of walk(overlayDir)) files.add(rel);
  return files;
}

/**
 * Whether the installed webapp in `dir` is exactly the pinned one: the manifest of its files, leaving out the stamp and
 * our overlay files (which are copied fresh on every call), equals `manifest`. Any changed, missing or added file of the
 * webapp fails it, and so does any entry that is not a regular file or folder (a symlink could point the build at
 * files outside the folder).
 */
export async function installedMatches(dir, manifest) {
  const overlay = await overlayFiles();
  let installed;
  try {
    installed = await manifestOf(dir, { strict: true, exclude: (rel) => rel === '.gitedit-manifest.json' || overlay.has(rel) });
  } catch (err) {
    if (err instanceof NotRegularFile) return false;
    throw err;
  }
  return installed.sha256 === manifest.sha256 && installed.files === manifest.files && installed.bytes === manifest.bytes;
}

async function fetchWebapp(pin, dir, o) {
  const cache = join(pkgRoot, 'vendor', '.cache', pin.commit);
  const src = join(cache, 'src', 'main', 'webapp');
  await checkoutCommit(pin, cache, o.log);
  const tmp = `${dir}.tmp`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  let kept = 0;
  for await (const rel of walk(src)) {
    if (isPruned(rel)) continue;
    const to = join(tmp, ...rel.split('/'));
    await mkdir(dirname(to), { recursive: true });
    await cp(join(src, ...rel.split('/')), to);
    kept++;
  }
  await cp(join(cache, 'LICENSE'), join(tmp, 'LICENSE.drawio.txt'));
  // Our overlay must add files, never replace one of draw.io's: installedMatches leaves overlay paths out.
  const overlay = await overlayFiles();
  for await (const rel of walk(tmp)) {
    if (overlay.has(rel)) throw new Error(`draw.io ${pin.version} has its own ${rel}, which packages/drawio/webapp/ would replace. Rename our file.`);
  }
  const manifest = await manifestOf(tmp);
  o.log(`pruned to ${kept} files, ${(manifest.bytes / 1e6).toFixed(1)} MB`);
  if (manifest.bytes > pin.budgetBytes) throw new Error(`draw.io webapp is ${manifest.bytes} bytes, over the budget of ${pin.budgetBytes}.`);
  if (pin.manifest && pin.manifest.sha256 !== manifest.sha256 && !o.updateManifest) {
    throw new Error(
      `draw.io webapp manifest mismatch: expected ${pin.manifest.sha256}, got ${manifest.sha256}. Run "${FETCH_COMMAND} --update-manifest" after a deliberate change.`,
    );
  }
  // Only reached from a checkout that matches its commit, so a manifest is never recorded from a partial tree.
  if (!pin.manifest || o.updateManifest) {
    await writeFile(pinFile, `${JSON.stringify({ ...pin, manifest }, null, 2)}\n`);
    o.log(`manifest recorded in drawio.json (${manifest.sha256.slice(0, 12)}…)`);
  }
  await writeFile(join(tmp, '.gitedit-manifest.json'), `${JSON.stringify({ version: pin.version, commit: pin.commit, ...manifest }, null, 2)}\n`);
  await rm(dir, { recursive: true, force: true });
  await rename(tmp, dir);
  await stat(dir);
}

/**
 * libavoid (Adaptagrams, LGPL-2.1), draw.io's orthogonal edge router, as JGraph builds it: one script that sets
 * `window.Avoid`. draw.io loads it from {@link LIBAVOID_BUNDLE}, which holds this file byte for byte; the file itself
 * ships too but is not loaded. Paths are relative to the webapp folder.
 */
export const LIBAVOID_FILE = 'js/libavoid-js/libavoid.min.js';
/** The bundle draw.io loads, with libavoid concatenated into it (draw.io's `etc/build/github-build.xml`). */
export const LIBAVOID_BUNDLE = 'js/extensions.min.js';

/**
 * The licence files of the bundled webapp, relative to its folder: they also ship as plain files next to the
 * installed app (resources/licenses/drawio), because the webapp itself is packed into app.asar.
 */
export const WEBAPP_LICENCE_FILES = [
  'LICENSE.drawio.txt',
  'js/libavoid-js/LICENSE',
  'js/libavoid-js/README.md',
  'templates/LICENSE',
  'stencils/LICENSE',
  'img/LICENSE',
];

/**
 * Puts the user's own build of libavoid in place of the bundled one in a copy of the webapp (`dir`, e.g. the desktop
 * build's dist/drawio), so the app can be built with a changed libavoid (LGPL-2.1 section 6; the build's
 * `GITEDIT_LIBAVOID`). `script` is the replacement for {@link LIBAVOID_FILE}: a plain script that sets `window.Avoid`
 * the way JGraph's build does. Replaces the file and its copy inside {@link LIBAVOID_BUNDLE}; fails when the bundle
 * does not hold the file exactly once (another draw.io build), so a changed libavoid is never silently left out.
 */
export async function replaceLibavoid(dir, script) {
  const original = (await readFile(join(dir, ...LIBAVOID_FILE.split('/')), 'utf8')).trim();
  const bundleFile = join(dir, ...LIBAVOID_BUNDLE.split('/'));
  const bundle = await readFile(bundleFile, 'utf8');
  const at = original ? bundle.indexOf(original) : -1;
  if (at < 0 || bundle.indexOf(original, at + 1) >= 0) {
    throw new Error(`${LIBAVOID_BUNDLE} does not hold ${LIBAVOID_FILE} exactly once; replace libavoid by hand in this draw.io version.`);
  }
  const own = script.trim();
  if (!own) throw new Error('The replacement libavoid script is empty.');
  // `;` keeps a script that ends without one from running into the next part of the bundle; the newline before it ends
  // a last line that is a `//` comment.
  const replacement = own.endsWith(';') ? own : `${own}\n;`;
  await writeFile(bundleFile, bundle.slice(0, at) + replacement + bundle.slice(at + original.length));
  await writeFile(join(dir, ...LIBAVOID_FILE.split('/')), `${replacement}\n`);
}
