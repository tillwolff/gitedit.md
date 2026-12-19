// The notices of the Rust code compiled into the WebAssembly build (wasm/THIRD-PARTY-NOTICES.txt, F58): rustls, ring,
// webpki-roots and what they use, and the Rust standard library (core, alloc, std and what they bring, such as dlmalloc
// and hashbrown), whose notices the pinned toolchain ships. MIT, BSD, ISC and Apache-2.0 ask for their notice in every copy, and the web app serves
// this file with its own notices (apps/web/third-party.ts). Only the crates of the wasm32 build's normal dependencies
// count: build scripts' and macros' crates run at build time and leave no code in the binary.
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { licenceFiles } from '../../../scripts/lib/third-party.mjs';

/** Licence files cargo crates use that `licenceFiles` does not look for. */
const CRATE_EXTRA = /^COPYRIGHT(\.(txt|md))?$/i;
/** A licence file in a crate's subfolder (ring's `third_party/fiat/LICENSE`, its once_cell polyfill's `LICENSE-MIT`). */
const NESTED_LICENCE = /^(licen[cs]e|copying|notice)([-_][\w-]*)?(\.(txt|md))?$/i;

/** Plain code-unit order: the same on every machine, whatever its locale. */
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Elements whose content is no text of the page. */
const SKIPPED = new Set(['head', 'script', 'style']);
/** Elements that end a line. */
const LINE_ENDS = new Set(['br', '/p', '/h1', '/h2', '/h3', '/h4', '/h5', '/h6', '/li', '/pre', '/div', '/tr']);
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', '#39': "'", nbsp: ' ' };

/**
 * The text of the toolchain's own HTML notice, for a plain-text file (never HTML again): one pass over the tags, the
 * content of `head`, `script` and `style` left out, a line break after block ends, then the few entities it uses.
 */
function htmlToText(html) {
  const lower = html.toLowerCase();
  let out = '';
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) {
      out += html.slice(at);
      break;
    }
    out += html.slice(at, open);
    const close = html.indexOf('>', open);
    if (close < 0) break;
    const name = /^\/?[a-z0-9]+/.exec(lower.slice(open + 1, close))?.[0] ?? '';
    at = close + 1;
    if (SKIPPED.has(name)) {
      const end = lower.indexOf(`</${name}`, at);
      at = end < 0 ? html.length : lower.indexOf('>', end) + 1 || html.length;
    } else if (LINE_ENDS.has(name)) out += '\n';
  }
  return out.replace(/&(lt|gt|amp|quot|#39|nbsp);/g, (_, e) => ENTITIES[e]);
}

/**
 * The Rust standard library's notices as the toolchain pinned for `crateDir` ships them (`share/doc/rust`: its
 * COPYRIGHT-library.html as text, and the MIT and Apache-2.0 texts it names). Every toolchain has them (rustc's
 * component, also in the minimal profile).
 */
export async function rustLibraryNotice(crateDir) {
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: crateDir, encoding: 'utf8' }).trim();
  const version = run('rustc', ['--version']).split(' ')[1];
  const doc = join(run('rustc', ['--print', 'sysroot']), 'share', 'doc', 'rust');
  const html = await readFile(join(doc, 'COPYRIGHT-library.html'), 'utf8');
  const text = htmlToText(html)
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const licences = await Promise.all(['MIT.txt', 'Apache-2.0.txt'].map((f) => readFile(join(doc, 'licenses', f), 'utf8')));
  return `${'='.repeat(100)}\nThe Rust Standard Library ${version} (core, alloc, std and their dependencies; MIT OR Apache-2.0)\n${'='.repeat(100)}\n\n${text}\n\n${licences.map((t) => t.trim()).join('\n\n')}\n`;
}

/**
 * The notices text of the crate at `crateDir` (the crates its `Cargo.lock` pins):
 * one section per crate, sorted by name, or an error naming the crates without a licence text.
 */
export async function crateNotices(crateDir) {
  const meta = JSON.parse(
    execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', 'wasm32-unknown-unknown'], {
      cwd: crateDir,
      maxBuffer: 1 << 28,
      encoding: 'utf8',
    }),
  );
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const used = new Set();
  const walk = (id) => {
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (used.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null)) continue;
      if (packages.get(dep.pkg)?.targets.some((t) => t.kind.includes('proc-macro'))) continue;
      used.add(dep.pkg);
      walk(dep.pkg);
    }
  };
  walk(meta.resolve.root);
  const crates = [...used].map((id) => packages.get(id)).sort((a, b) => byCode(a.name, b.name) || byCode(a.version, b.version));
  const sections = [];
  const missing = [];
  for (const c of crates) {
    const dir = dirname(c.manifest_path);
    const files = [...(await licenceFiles(dir))];
    for (const f of await readdir(dir)) if (CRATE_EXTRA.test(f) && !files.includes(f)) files.push(f);
    for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
      const rel = join(e.parentPath, e.name)
        .slice(dir.length + 1)
        .split('\\')
        .join('/');
      if (e.isFile() && rel.includes('/') && NESTED_LICENCE.test(e.name)) files.push(rel);
    }
    if (c.license_file && !files.includes(c.license_file)) files.push(c.license_file);
    if (files.length === 0) {
      missing.push(`${c.name} ${c.version} (${c.license})`);
      continue;
    }
    const texts = await Promise.all(files.sort(byCode).map(async (f) => `${f.includes('/') ? `${f}:\n\n` : ''}${await readFile(join(dir, f), 'utf8')}`));
    sections.push(`${'='.repeat(100)}\n${c.name} ${c.version} (Rust crate, ${c.license})\n${'='.repeat(100)}\n\n${texts.map((t) => t.trim()).join('\n\n')}\n`);
  }
  if (missing.length > 0) throw new Error(`Crates in the WebAssembly build without a licence text: ${missing.join(', ')}`);
  return `${sections.join('\n')}\n${await rustLibraryNotice(crateDir)}`;
}
