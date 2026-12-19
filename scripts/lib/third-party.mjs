// The third-party packages inside the desktop and web apps' bundles and their licence texts, for
// dist/licenses/THIRD-PARTY-NOTICES.txt (`scripts/build.mjs`). MIT, BSD, ISC and Apache-2.0 ask for their notice in every
// copy, OFL-1.1 for the licence with the fonts; minified bundles drop most of the headers, so the build collects them:
// every module of every bundle (the Vite results' `moduleIds`, and the `sources` of every source map, which also covers
// the workers that Vite builds on their own) is mapped to its package under node_modules.
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

// A licence file: LICENSE, LICENSE-MIT, NOTICE.md, THIRD-PARTY-LICENSE, OFL.txt…, with no extension or a text one, so that
// source files such as `notice.js` or `third-party.d.ts` are never taken for one.
const LICENCE_FILE = /^(licen[cs]e|notice|copying|third[-_]party|ofl|mit-licen[cs]e)([-_][\w-]*)?(\.(txt|md|markdown|html?))?$/i;

/** Plain code-unit order: the same on every machine, whatever its locale (the web build must be reproducible). */
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The package folder of a module path under node_modules (`…/node_modules/@scope/name/…` → `…/node_modules/@scope/name`), or `null`. */
export function packageDirOf(path) {
  const clean = path.replace(/^\0+/, '').split('?')[0].split(sep).join('/');
  const at = clean.lastIndexOf('/node_modules/');
  if (at < 0) return null;
  const rest = clean.slice(at + '/node_modules/'.length).split('/');
  const name = rest[0]?.startsWith('@') ? `${rest[0]}/${rest[1] ?? ''}` : rest[0];
  if (!name || name.startsWith('.') || name.endsWith('/')) return null;
  return `${clean.slice(0, at)}/node_modules/${name}`;
}

/** The module paths of Vite/Rolldown build results (`chunk.moduleIds`). */
export function moduleIdsOf(results) {
  return (Array.isArray(results) ? results : [results]).flatMap((r) => r?.output ?? []).flatMap((o) => (o.type === 'chunk' ? (o.moduleIds ?? []) : []));
}

/**
 * The absolute source paths of every `*.map` under `dir` (skipping `skip` folders). Paths under node_modules that do
 * not exist where the map says (the maps of Vite's workers are one folder off) are resolved from `base`, the
 * workspace root.
 */
export async function sourceMapSources(dir, skip = [], base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.map')) continue;
    const at = join(entry.parentPath, entry.name);
    if (skip.some((s) => at.startsWith(resolve(dir, s) + sep))) continue;
    const map = JSON.parse(await readFile(at, 'utf8'));
    for (const source of map.sources ?? []) {
      const path = resolve(dirname(at), map.sourceRoot ?? '', source);
      const nm = source.indexOf('node_modules/');
      out.push(existsSync(path) || nm < 0 ? path : resolve(base, source.slice(nm)));
    }
  }
  return out;
}

/** The package.json of the package folder `dir`: its root (as {@link packageDirOf} gives it), not a folder inside it. */
async function manifest(dir) {
  return JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
}

/** The licence files of a package: LICENSE, NOTICE, COPYING, MIT-License, third-party notices, OFL.txt and a `licenses/` folder. */
export async function licenceFiles(dir) {
  const files = (await readdir(dir, { withFileTypes: true })).filter((f) => f.isFile() && LICENCE_FILE.test(f.name)).map((f) => f.name);
  const nested = await readdir(join(dir, 'licenses'), { withFileTypes: true }).catch(() => []);
  files.push(...nested.filter((f) => f.isFile()).map((f) => `licenses/${f.name}`));
  return files.sort();
}

/**
 * The notices file: one section per package (name, version, SPDX licence, then its licence files), sorted by name.
 * `extra` packages (folders) are added, e.g. fonts that CSS brings in. `own` names are ours and skipped. Packages with
 * no licence file get the text of `fallback[name]` (a notice written by hand, e.g. from the package's README), or end
 * up in `missing`: the build fails on those. `only[name]` replaces a package's licence files, for a package whose files
 * also cover much that the app does not include (Vite's LICENSE.md lists every dependency of its dev server).
 */
export async function thirdPartyNotices(paths, { extra = [], own = (name) => name.startsWith('@gitedit/'), fallback = {}, only = {} } = {}) {
  const dirs = new Set([...paths.map(packageDirOf).filter(Boolean), ...extra]);
  const packages = new Map();
  const missing = [];
  for (const dir of dirs) {
    let pkg;
    try {
      pkg = await manifest(dir);
    } catch {
      missing.push(`${dir} (no package.json)`);
      continue;
    }
    if (!pkg.name || own(pkg.name)) continue;
    const key = `${pkg.name}@${pkg.version}`;
    if (!packages.has(key)) packages.set(key, { name: pkg.name, version: pkg.version, license: licenceOf(pkg), dir });
  }
  const sections = [];
  for (const p of [...packages.values()].sort((a, b) => byCode(a.name, b.name) || byCode(a.version, b.version))) {
    const files = only[p.name] ? [] : await licenceFiles(p.dir);
    const texts = only[p.name]
      ? [only[p.name]]
      : files.length
        ? await Promise.all(files.map((f) => readFile(join(p.dir, f), 'utf8')))
        : fallback[p.name]
          ? [fallback[p.name]]
          : [];
    if (!texts.length) {
      missing.push(`${p.name}@${p.version} (${p.license})`);
      continue;
    }
    sections.push(`${'='.repeat(100)}\n${p.name} ${p.version} (${p.license})\n${'='.repeat(100)}\n\n${texts.map((t) => t.trim()).join('\n\n')}\n`);
  }
  return { text: sections.join('\n'), packages: [...packages.values()].map((p) => `${p.name}@${p.version}`).sort(), missing };
}

function licenceOf(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license?.type) return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(' OR ');
  return 'UNKNOWN';
}

/** The MIT licence with a copyright line: the notice of packages that say "MIT" but ship no licence file. */
export function mitNotice(copyright) {
  return `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
}
