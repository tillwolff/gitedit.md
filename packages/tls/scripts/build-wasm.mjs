#!/usr/bin/env node
// Builds the TLS client (rust/) to WebAssembly and writes wasm/gitedit_tls.{wasm,js,d.ts} (D-60).
// Needs Rust (rust/rust-toolchain.toml pins the version and installs the wasm32 target), clang (ring compiles a few C
// and assembly files for wasm32) and wasm-bindgen-cli at the version in rust/Cargo.toml:
//   cargo install wasm-bindgen-cli --version 0.2.130 --locked
// The output is committed, so building the app needs no Rust; `--check` rebuilds into a temporary folder and fails when
// the committed files differ (the build is reproducible with the pinned toolchain).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const crate = join(root, 'rust');
const check = process.argv.includes('--check');
const out = check ? mkdtempSync(join(tmpdir(), 'gitedit-tls-')) : join(root, 'wasm');

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, CARGO_TERM_COLOR: 'never' } });
run('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown'], crate);
run(
  'wasm-bindgen',
  [
    '--target',
    'web',
    '--remove-name-section',
    '--remove-producers-section',
    '--out-dir',
    out,
    '--out-name',
    'gitedit_tls',
    join(crate, 'target/wasm32-unknown-unknown/release/gitedit_tls.wasm'),
  ],
  crate,
);

if (check) {
  const committed = join(root, 'wasm');
  const differ = readdirSync(out).filter((name) => !readFileSync(join(out, name)).equals(readFileSync(join(committed, name))));
  rmSync(out, { recursive: true, force: true });
  if (differ.length > 0) {
    console.error(`The committed WebAssembly build differs from a fresh build: ${differ.join(', ')}. Run: pnpm --filter @gitedit/tls build:wasm`);
    process.exit(1);
  }
  console.log('The committed WebAssembly build matches a fresh build.');
}
