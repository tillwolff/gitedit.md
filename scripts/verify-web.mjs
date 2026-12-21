#!/usr/bin/env node
// `pnpm verify:web <url>`: checks that a deployed GitEdit.md web app is exactly what its source code builds. The
// web app is AGPL-3.0 software that people trust with their repositories and tokens, so anyone can check that the code
// a server sends them is the code in this repository: its `/build.json` names the commit and the build's inputs, this
// script builds that commit with them and compares every built file with the one the server sends.
//
//   pnpm verify:web https://app.gitedit.md     the deployed app (its /build.json)
//   --keep                                       keep the local build (its folder is printed)
//   --sandbox-frames <origins>                   the web apps the sandbox origin may be framed by, comma-separated
//                                                (default: only the verified app; .railway/railway.ts SANDBOXES)
//
// Besides every built file it fetches the paths browsers open (/, /demo, /demo/<name>, any other path: the app's
// index.html), checks the security headers and Content-Type of every answer, and, when the build names a sandbox
// origin, rebuilds apps/web-sandbox for the web app origins that origin's pages name and compares its files and headers
// the same way.
//
// Run it in a clean checkout of the commit /build.json names (the script says which) after `pnpm install
// --frozen-lockfile`, on Linux (or WSL) with Node 22: the deploys build on Ubuntu 24.04 (beta.yml, release.yml), and
// the build is byte-for-byte reproducible there (the Tests workflow builds every pull request into beta and stable in
// two checkouts and compares them).

import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { fail, gitState, pnpm, root, runMain, stepper } from './lib/run.mjs';
import { contentTypeProblem, cspSources, DEFAULT_RELAY_URL, headerProblems, SANDBOX_PAGES, sandboxFrameSource, sandboxProblems } from './lib/web-deploy.mjs';
import { nginxSecurityHeaders } from './lib/nginx-headers.mjs';
import { locationFor, locationHeaders, NGINX_CONF_PATH as SANDBOX_NGINX_CONF } from '../apps/web-sandbox/serve.mjs';

const USAGE = 'pnpm verify:web <url of the web app> [--keep] [--sandbox-frames <origin,origin>]';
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

/** Paths that are no file and get the app's index.html (nginx `location /`, src/route.ts): one of each kind. */
const APP_PATHS = ['/', '/demo', '/demo/sample', '/verify-web/no-such-page'];

/**
 * Fetches `path` from `origin` (no redirects followed) and compares its body with `bytes`, its headers with
 * `expected` and its Content-Type with what `typeOf` (the file's name) says. Returns the differences.
 */
async function compareOne(origin, path, bytes, expected, typeOf, source) {
  const served = await fetch(origin + path, { cache: 'no-store', redirect: 'manual' });
  if (served.status !== 200) {
    await served.body?.cancel();
    return [`${path}: ${origin} answered ${served.status}`];
  }
  const remote = sha256(new Uint8Array(await served.arrayBuffer()));
  const local = sha256(bytes);
  const problems = remote === local ? [] : [`${path}: the served file differs from the build (${remote.slice(0, 12)} served, ${local.slice(0, 12)} built)`];
  problems.push(...headerProblems(path, served.headers, expected, source));
  const type = contentTypeProblem(typeOf, served.headers.get('content-type'));
  if (type) problems.push(type.replace(typeOf, path));
  return problems;
}

/** {@link compareOne} for every file of the build in `dir`, except `skip`. */
async function compareFiles(origin, dir, { skip = [], expectedFor, source }) {
  const files = (await filesBelow(dir)).filter((path) => !skip.includes(path));
  const results = await eachLimited(files, 8, async (path) =>
    compareOne(origin, path, await readFile(join(dir, ...path.split('/'))), expectedFor(path), path, source),
  );
  return { count: files.length, differ: results.flat() };
}

/**
 * The sandbox origin (apps/web-sandbox): its pages accept only the web app origins built into them, which its
 * frame-ancestors name too; built for those, compared file by file with the headers of its nginx.conf, and its
 * smoke test (`pnpm ship:web`'s). Returns the number of files and the differences.
 */
async function verifySandbox(sandboxOrigin, expectedOrigins, out) {
  const page = await fetch(sandboxOrigin + SANDBOX_PAGES[0], { cache: 'no-store', redirect: 'manual' });
  await page.body?.cancel();
  const appOrigins = cspSources(page.headers.get('content-security-policy') ?? '', 'frame-ancestors');
  // Exactly the expected web apps, no other site: in the order it was built for them.
  if ([...appOrigins].sort().join(' ') !== [...expectedOrigins].sort().join(' '))
    return {
      count: 0,
      differ: [
        `${sandboxOrigin}${SANDBOX_PAGES[0]} may be framed by "${appOrigins.join(' ')}", not exactly by ${expectedOrigins.join(', ')} (--sandbox-frames names others)`,
      ],
    };
  console.log(`[verify:web] sandbox ${sandboxOrigin} serves the web app${appOrigins.length > 1 ? 's' : ''} ${appOrigins.join(', ')}`);
  // As `pnpm ship:web` built it: no VITE_ variable of this machine.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITE_')));
  env.GITEDIT_SANDBOX_APP_ORIGINS = appOrigins.join(',');
  await pnpm(['--filter', '@gitedit/web-sandbox', 'exec', 'node', 'build.mjs', '--out-dir', out], { env });
  // The headers of each location of its nginx.conf, as its local server (`serve.mjs`) sends them.
  const locations = locationHeaders(await readFile(SANDBOX_NGINX_CONF, 'utf8'), { APP_ORIGINS: appOrigins.join(' ') });
  const r = await compareFiles(sandboxOrigin, out, {
    // What it was built for: served to nobody (a 404, as every other path).
    skip: ['/sandbox.json'],
    expectedFor: (path) => locationFor(locations, path)?.headers ?? [],
    source: 'apps/web-sandbox/nginx.conf',
  });
  for (const problem of await sandboxProblems(sandboxOrigin, appOrigins)) r.differ.push(`sandbox: ${problem}`);
  return r;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { keep: { type: 'boolean', default: false }, 'sandbox-frames': { type: 'string' } },
  });
  const [given] = positionals;
  if (!given) fail(`Name the web app. Usage: ${USAGE}`);
  const origin = new URL(given).origin;

  step(`What ${origin} says it is`);
  const response = await fetch(`${origin}/build.json`, { cache: 'no-store' });
  if (!response.ok) fail(`${origin}/build.json answered ${response.status}: not a GitEdit.md web app, or one too old to have it.`);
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
    if (info.channel === 'beta') env.VITE_BETA_VERSION = info.version;
    if (info.sandboxOrigin !== null) env.VITE_SANDBOX_ORIGIN = info.sandboxOrigin;
    await pnpm(['--filter', '@gitedit/web', 'exec', 'vite', 'build', '--outDir', out, '--emptyOutDir'], { env });

    // The security headers too: the same files under a weaker CSP would not be the same app. On every answer: a
    // location of nginx.conf with headers of its own would drop them.
    const relayOrigin = new URL(info.relayUrl || DEFAULT_RELAY_URL).origin;
    const expected = nginxSecurityHeaders(await readFile(join(root, 'apps', 'web', 'nginx.conf'), 'utf8'), {
      RELAY_ORIGIN: relayOrigin,
      SANDBOX_ORIGIN: sandboxFrameSource(info.sandboxOrigin),
    });
    step(`Comparing the build with ${origin}`);
    const app = await compareFiles(origin, out, { expectedFor: () => expected, source: 'apps/web/nginx.conf' });
    // The paths browsers open: each must be the built index.html, under the same headers.
    const index = await readFile(join(out, 'index.html'));
    for (const path of APP_PATHS) app.differ.push(...(await compareOne(origin, path, index, expected, '/index.html', 'apps/web/nginx.conf')));
    let sandbox = { count: 0, differ: [] };
    if (info.sandboxOrigin !== null) {
      step(`Comparing the sandbox origin ${info.sandboxOrigin}`);
      const frames = values['sandbox-frames']
        ? values['sandbox-frames']
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [origin];
      sandbox = await verifySandbox(info.sandboxOrigin, frames, join(out, '..', `${basename(out)}-sandbox`));
    }
    const differ = [...app.differ, ...sandbox.differ];
    const compared = `${app.count} files, ${APP_PATHS.length} pages${sandbox.count > 0 ? `, ${sandbox.count} sandbox files` : ''} and their headers`;
    if (differ.length > 0) fail(`${differ.length} differences (${compared} compared):\n  ${differ.join('\n  ')}`);
    console.log(`\n[verify:web] ${origin} serves exactly what commit ${info.commit.slice(0, 12)} builds: ${compared}.`);
  } finally {
    if (values.keep) console.log(`[verify:web] the build is in ${out} (the sandbox's next to it, in ${basename(out)}-sandbox)`);
    else {
      await rm(out, { recursive: true, force: true });
      await rm(join(out, '..', `${basename(out)}-sandbox`), { recursive: true, force: true });
    }
  }
}

runMain('verify:web', main);
