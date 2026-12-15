// The notices of the Rust crates compiled into the WebAssembly build (wasm/THIRD-PARTY-NOTICES.txt, F58): rustls, ring,
// webpki-roots and what they use. MIT, BSD, ISC and Apache-2.0 ask for their notice in every copy, and the web app serves
// this file with its own notices (apps/web/third-party.ts). Only the crates of the wasm32 build's normal dependencies
// count: build scripts' and macros' crates run at build time and leave no code in the binary.
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { licenceFiles } from '../../../scripts/lib/third-party.mjs';

/** Licence files cargo crates use that `licenceFiles` does not look for. */
const CRATE_EXTRA = /^COPYRIGHT(\.(txt|md))?$/i;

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
  const crates = [...used].map((id) => packages.get(id)).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const sections = [];
  const missing = [];
  for (const c of crates) {
    const dir = dirname(c.manifest_path);
    const files = [...(await licenceFiles(dir))];
    for (const f of await readdir(dir)) if (CRATE_EXTRA.test(f) && !files.includes(f)) files.push(f);
    if (c.license_file && !files.includes(c.license_file)) files.push(c.license_file);
    if (files.length === 0) {
      missing.push(`${c.name} ${c.version} (${c.license})`);
      continue;
    }
    const texts = await Promise.all(files.sort().map((f) => readFile(join(dir, f), 'utf8')));
    sections.push(`${'='.repeat(100)}\n${c.name} ${c.version} (Rust crate, ${c.license})\n${'='.repeat(100)}\n\n${texts.map((t) => t.trim()).join('\n\n')}\n`);
  }
  if (missing.length > 0) throw new Error(`Crates in the WebAssembly build without a licence text: ${missing.join(', ')}`);
  return sections.join('\n');
}
