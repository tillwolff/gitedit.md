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
import { fail, gitState, pnpm, root, runMain, stepper } from './lib/run.mjs';
import { DEFAULT_RELAY_URL, nginxSecurityHeaders, sandboxFrameSource } from './lib/web-deploy.mjs';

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
  // Printed as JSON: the values come from the server.
  console.log(
    `[verify:web] GitEdit.md ${JSON.stringify(info.version)}, commit ${info.commit}, relay ${JSON.stringify(info.relayUrl)}, channel ${JSON.stringify(info.channel)}, sandbox ${JSON.stringify(info.sandboxOrigin ?? null)}`,
  );
  // A build from before the sandbox origin has no `sandboxOrigin`: as `null`.
  info.sandboxOrigin ??= null;
  for (const name of ['relayUrl', 'channel', 'sandboxOrigin'])
    if (info[name] !== null && typeof info[name] !== 'string') fail(`${origin}/build.json: ${name} is not a string.`);

  const state = await gitState();
  if (state.commit !== info.commit || state.dirty)
    fail(
      `This checkout is at ${state.short}${state.dirty ? ' with uncommitted changes' : ''}. Check out the deployed commit first:\n` +
        `  git fetch origin && git checkout ${info.commit} && pnpm install --frozen-lockfile`,
    );

  step('Building that commit with the same inputs');
  const out = await mkdtemp(join(tmpdir(), 'gitedit-verify-web-'));
  try {
    // As the deploy built it: the variables it had, and no other VITE_ variable of this machine.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITE_')));
    env.GITEDIT_SOURCE_COMMIT = info.commit;
    if (info.relayUrl !== null) env.VITE_RELAY_URL = info.relayUrl;
    if (info.channel !== null) env.VITE_CHANNEL = info.channel;
    if (info.sandboxOrigin !== null) env.VITE_SANDBOX_ORIGIN = info.sandboxOrigin;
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
    // The security headers too: the same files under a weaker CSP would not be the same app.
    const relayOrigin = new URL(info.relayUrl || DEFAULT_RELAY_URL).origin;
    const expected = nginxSecurityHeaders(await readFile(join(root, 'apps', 'web', 'nginx.conf'), 'utf8'), {
      RELAY_ORIGIN: relayOrigin,
      SANDBOX_ORIGIN: sandboxFrameSource(info.sandboxOrigin),
    });
    const page = await fetch(`${origin}/`, { cache: 'no-store' });
    await page.body?.cancel();
    for (const [name, value] of expected)
      if (page.headers.get(name) !== value)
        differ.push(`/: the ${name} header is ${JSON.stringify(page.headers.get(name))}, not ${JSON.stringify(value)} (apps/web/nginx.conf)`);
    if (differ.length > 0) fail(`${differ.length} differences (${files.length} files and the security headers compared):\n  ${differ.join('\n  ')}`);
    console.log(
      `\n[verify:web] ${origin} serves exactly what commit ${info.commit.slice(0, 12)} builds: ${files.length} files and ${expected.length} security headers.`,
    );
  } finally {
    if (values.keep) console.log(`[verify:web] the build is in ${out}`);
    else await rm(out, { recursive: true, force: true });
  }
}

runMain('verify:web', main);
