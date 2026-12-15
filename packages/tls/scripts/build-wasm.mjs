#!/usr/bin/env node
// Builds the TLS client (rust/) to WebAssembly and writes wasm/gitedit_tls.{wasm,js,d.ts} (D-60), and the licence texts
// of the crates inside it to wasm/THIRD-PARTY-NOTICES.txt (crate-notices.mjs), which the web app serves.
// Needs Rust (rust/rust-toolchain.toml pins the version and installs the wasm32 target), clang (ring compiles a few C
// and assembly files for wasm32) and wasm-bindgen-cli at the version in rust/Cargo.toml:
//   cargo install wasm-bindgen-cli --version 0.2.130 --locked
// The output is committed, so building the app needs no Rust; `--check` rebuilds into a temporary folder and fails when
// the committed files differ (the build is reproducible with the pinned toolchain; the Tests workflow checks it, F58).
//
// Reproducible on any Linux machine (the committed build and the Tests workflow use Ubuntu 24.04 with its clang 18):
// panic messages carry source paths, so the build maps the cargo registry and this crate to fixed folders
// (`--remap-path-prefix`) and the build no longer depends on who builds it where. Windows writes some of those paths
// with backslashes: build there in WSL.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crateNotices } from './crate-notices.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const crate = join(root, 'rust');
const check = process.argv.includes('--check');
const out = check ? mkdtempSync(join(tmpdir(), 'gitedit-tls-')) : join(root, 'wasm');

const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
// One flag per entry, separated as cargo wants them (paths may have spaces); replaces any RUSTFLAGS of the environment.
const rustflags = [`--remap-path-prefix=${join(cargoHome, 'registry', 'src')}=/cargo/registry/src`, `--remap-path-prefix=${crate}=/gitedit-tls`].join('\x1f');
const env = { ...process.env, CARGO_TERM_COLOR: 'never', CARGO_ENCODED_RUSTFLAGS: rustflags };
delete env.RUSTFLAGS;
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env });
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
writeFileSync(
  join(out, 'THIRD-PARTY-NOTICES.txt'),
  `The Rust crates compiled into GitEdit.md's TLS client (gitedit_tls_bg.wasm) and their licence texts.\n\n${await crateNotices(crate)}`,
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
