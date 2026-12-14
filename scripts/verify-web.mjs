#!/usr/bin/env node
// `pnpm verify:web <url>` (F58): checks that a deployed GitEdit.md web app is exactly what its source code builds. The
// web app is AGPL-3.0 software that people trust with their repositories and tokens, so anyone can check that the code
// a server sends them is the code in this repository: its `/build.json` names the commit and the build's inputs, this
// script builds that commit with them and compares every built file with the one the server sends.
//
//   pnpm verify:web https://app.gitedit.md     the deployed app (its /build.json)
//   --keep                                       keep the local build (its folder is printed)
//
// Run it in a clean checkout of the commit /build.json names (the script says which) after `pnpm install
// --frozen-lockfile`, on Linux (or WSL) with Node 22: the deploys build on Ubuntu 24.04 (beta.yml, release.yml), and
// the build is byte-for-byte reproducible there (the Tests workflow builds every pull request into beta and stable in
// two checkouts and compares them).

import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { fail, gitState, pnpm, runMain, stepper } from './lib/run.mjs';

const USAGE = 'pnpm verify:web <url of the web app> [--keep]';
const step = stepper('verify:web');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Every file below `dir`, as URL paths (`/assets/index-abc.js`). */
async function filesBelow(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => `/${relative(dir, join(e.parentPath, e.name)).split(sep).join('/')}`);
}

/** Runs `task` over `items`, `limit` at a time, in order of the results. */
async function eachLimited(items, limit, task) {
  const results = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await task(items[i]);
      }
    }),
  );
  return results;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { keep: { type: 'boolean', default: false } } });
  const [given] = positionals;
  if (!given) fail(`Name the web app. Usage: ${USAGE}`);
  const origin = new URL(given).origin;

  step(`What ${origin} says it is`);
  const response = await fetch(`${origin}/build.json`, { cache: 'no-store' });
  if (!response.ok) fail(`${origin}/build.json answered ${response.status}: not a GitEdit.md web app, or one built before F58.`);
  const info = await response.json();
  if (info?.app !== 'GitEdit.md' || !/^[0-9a-f]{40}$/.test(info.commit ?? '')) fail(`${origin}/build.json names no commit: ${JSON.stringify(info)}`);
  console.log(`[verify:web] GitEdit.md ${info.version}, commit ${info.commit}, relay ${info.relayUrl || '(default)'}, channel ${info.channel || '(none)'}`);

  const state = await gitState();
  if (state.commit !== info.commit || state.dirty)
    fail(
      `This checkout is at ${state.short}${state.dirty ? ' with uncommitted changes' : ''}. Check out the deployed commit first:\n` +
        `  git fetch origin && git checkout ${info.commit} && pnpm install --frozen-lockfile`,
    );

  step('Building that commit with the same inputs');
  const out = await mkdtemp(join(tmpdir(), 'gitedit-verify-web-'));
  try {
    // As the deploy built it: a variable the build had empty or not at all is left out (Vite tells the two apart).
    const env = { ...process.env, GITEDIT_SOURCE_COMMIT: info.commit };
    for (const [name, value] of [
      ['VITE_RELAY_URL', info.relayUrl],
      ['VITE_CHANNEL', info.channel],
    ])
      if (value) env[name] = value;
      else delete env[name];
    delete env.VITE_GITEDIT_TEST_ONLY_TLS_ROOTS;
    await pnpm(['--filter', '@gitedit/web', 'exec', 'vite', 'build', '--outDir', out, '--emptyOutDir'], { env });

    const files = await filesBelow(out);
    step(`Comparing ${files.length} files with ${origin}`);
    const differ = (
      await eachLimited(files, 8, async (path) => {
        const local = sha256(await readFile(join(out, ...path.split('/'))));
        const served = await fetch(origin + path, { cache: 'no-store' });
        if (!served.ok) return `${path}: ${origin} answered ${served.status}`;
        const remote = sha256(new Uint8Array(await served.arrayBuffer()));
        return remote === local ? null : `${path}: the served file differs from the build (${remote.slice(0, 12)} served, ${local.slice(0, 12)} built)`;
      })
    ).filter((d) => d !== null);
    if (differ.length > 0) fail(`${differ.length} of ${files.length} files differ:\n  ${differ.join('\n  ')}`);
    console.log(`\n[verify:web] ${origin} serves exactly what commit ${info.commit.slice(0, 12)} builds: ${files.length} files, all the same.`);
  } finally {
    if (values.keep) console.log(`[verify:web] the build is in ${out}`);
    else await rm(out, { recursive: true, force: true });
  }
}

runMain('verify:web', main);
