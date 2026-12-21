// `pnpm ship:web --channel production|beta` (D-60, F54, F55): deploys a channel's web app (apps/web), its encrypted
// relay (apps/relay) and its sandbox origin (apps/web-sandbox: Mermaid, the Office viewer, draw.io) to Railway. The Beta release and Release workflows run it after their publish job while the
// repository variable WEB_DEPLOY is `true` (D-47); from a maintainer's machine it is the fallback. docs/RELEASING.md
// "The web app and the relay" is the process around it.
//
//   pnpm ship:web --channel beta --version <desktop-beta>   the beta's services (web-beta, relay-beta, web-beta-sandbox)
//   --dry-run       builds and stages both images, changing nothing on Railway
//   --skip-checks   without the test suites
//   --allow-dirty   deploy uncommitted changes
//   --any-branch    ship from another branch than the channel's (stable, beta)
//
// Steps:
//   1. Preflight: Node, the branch and a clean working tree, the Railway project.
//   2. Checks: every suite of `pnpm test:all`, unless all of them passed on this very commit.
//   3. Railway project: the bucket and .railway/railway.ts (`applyRailwayConfig`, shared with `pnpm ship`); then the
//      generated domains of the channel's web, relay and sandbox services (IaC does not declare them, D-24), so the
//      references between them (the relay's RELAY_ALLOWED_ORIGINS, the sandbox's APP_ORIGINS, the web app's
//      RELAY_ORIGIN and SANDBOX_ORIGIN) and the builds have a domain to name. The references are saved again on every
//      deploy, so they resolve to the domains, also to one made by hand before the first deploy.
//   4. Relay: bundles apps/relay (dist/relay.mjs), stages it with its Dockerfile and deploys it with `railway up`. Railway
//      gives the old deployment 75 s after SIGTERM (drainingSeconds), and the relay lets open connections finish for
//      60 s, so a push in progress is not cut off. Smoke test: /healthz, a connection to github.com with the web app's
//      origin, and a refusal for any other origin.
//   5. Sandbox origin: builds apps/web-sandbox with the web app's origins built in (GITEDIT_SANDBOX_APP_ORIGINS), stages
//      dist/ with the Dockerfile and nginx.conf, deploys it. Smoke test: each page answers, framed only by the web app.
//   6. Web app: builds apps/web with the relay's URL (VITE_RELAY_URL) and the sandbox origin (VITE_SANDBOX_ORIGIN),
//      stages dist/ with the Dockerfile and nginx.conf, deploys it. Smoke test: /build.json names the commit, the start
//      page, /demo and the service worker answer, with the CSP (Trusted Types, the relay, the sandbox) and HSTS.

import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  applyRailwayConfig,
  deploymentIds,
  ensureServiceDomain,
  railway,
  railwayPath,
  railwayProject,
  serviceDomain,
  waitForDeployment,
} from './lib/railway.mjs';
import { BASE_BRANCHES, CHANNELS, isChannelVersion } from './lib/release.mjs';
import { checkNode, desktopVersion, fail, gitState, pnpm, root, runMain, stepper } from './lib/run.mjs';
import { ensureTestsPass, seconds } from './lib/tests.mjs';
import { checkRelay, sandboxProblems, WEB_SERVICES, webHeaderProblems } from './lib/web-deploy.mjs';

const USAGE = 'pnpm ship:web --channel production|beta [--version <desktop-beta>] [--dry-run] [--skip-checks] [--allow-dirty] [--any-branch]';
const NAMES = { production: 'GitEdit.md on the web', beta: 'GitEdit.md Beta on the web' };

/** What each image copies (apps/relay/.dockerignore, the web app's Dockerfile). */
const RELAY_FILES = ['Dockerfile', 'dist/relay.mjs'];
const WEB_FILES = ['Dockerfile', 'nginx.conf', 'dist'];
const SANDBOX_FILES = ['Dockerfile', 'nginx.conf', 'dist'];

const step = stepper('ship:web');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** The environment without the Railway token, for the builds this script starts. */
const withoutRailway = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('RAILWAY_')));

/** Copies `files` of `dir` into a new temporary folder (the `railway up` upload: the image's context and nothing else). */
async function stage(dir, files, prefix) {
  const folder = await mkdtemp(join(tmpdir(), `gitedit-${prefix}-`));
  for (const file of files) await cp(join(root, dir, file), join(folder, file), { recursive: true });
  return folder;
}

/** `railway up` of a staged folder into `service`, then waits until that deployment is live. */
async function deploy(service, folder, message) {
  const before = await deploymentIds(service);
  await railway(['up', folder, '--path-as-root', '--service', service, '--ci', '--message', message]);
  const deployment = await waitForDeployment(before, service);
  console.log(`[ship:web] ${service}: deployment ${deployment.id} is live`);
}

/** Retries `check` for up to a minute: a new deployment may take a moment to take over the domain. */
async function eventually(check) {
  let lastError;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      return await check();
    } catch (error) {
      lastError = error;
      await sleep(5000);
    }
  }
  throw lastError;
}

/** The start page (with its security headers), the demo and the service worker answer. */
async function smokeTestWeb(origin, relayUrl, sandboxOrigin, commit, version) {
  // The deployed build names the commit it was made from (F58: the app links its source, `pnpm verify:web` rebuilds it).
  const info = await (await fetch(`${origin}/build.json`)).json().catch(() => null);
  if (info?.app !== 'GitEdit.md' || info.commit !== commit)
    fail(`${origin}/build.json names commit ${info?.commit ?? 'none'}, not the deployed ${commit ?? 'none (uncommitted changes)'}.`);
  if (info.version !== version) fail(`${origin}/build.json does not match desktop version ${version}.`);
  console.log(`[ship:web] ${origin}/build.json: ${version}, commit ${commit?.slice(0, 7) ?? 'none (uncommitted changes)'}`);
  for (const path of ['/', '/demo', '/sw.js']) {
    const response = await fetch(origin + path);
    await response.body?.cancel();
    if (!response.ok) fail(`${origin}${path} answered ${response.status}.`);
    if (path === '/') {
      const problems = webHeaderProblems(response.headers, relayUrl, sandboxOrigin);
      if (problems.length > 0) fail(`${origin}/: ${problems.join('; ')}.`);
    }
    console.log(`[ship:web] ${origin}${path}: ${response.status}`);
  }
}

async function main() {
  const started = Date.now();
  const { values } = parseArgs({
    options: {
      channel: { type: 'string' },
      version: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'skip-checks': { type: 'boolean', default: false },
      'allow-dirty': { type: 'boolean', default: false },
      'any-branch': { type: 'boolean', default: false },
    },
  });
  const { channel } = values;
  if (!CHANNELS.includes(channel)) fail(`Name the release channel. Usage: ${USAGE}`);
  if (channel === 'production' && values.version !== undefined) fail('Production uses the desktop package version. Omit --version.');
  const version = channel === 'beta' ? values.version : await desktopVersion();
  if (!isChannelVersion(channel, version)) fail(`Use the desktop beta version. Usage: ${USAGE}`);
  const dryRun = values['dry-run'];
  const services = WEB_SERVICES[channel];
  await checkNode();
  const state = await gitState();

  step(
    `Preflight: ${NAMES[channel]} (${services.web}, ${services.relay}, ${services.sandbox}) from ${state.branch || 'a detached HEAD'} at ${state.short}${dryRun ? ' (dry run)' : ''}`,
  );
  const problems = [];
  if (state.branch !== BASE_BRANCHES[channel] && !values['any-branch'])
    problems.push(
      `The ${channel} web app ships from ${BASE_BRANCHES[channel]}, not from ${state.branch || 'a detached HEAD'}; pass --any-branch to ship from here anyway.`,
    );
  if (process.env.VITE_GITEDIT_TEST_ONLY_TLS_ROOTS)
    problems.push('VITE_GITEDIT_TEST_ONLY_TLS_ROOTS is set: a deployed web app must trust only the Mozilla roots. Unset it.');
  if (process.env.VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN)
    problems.push('VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN is set: a deployed web app must sign in to github.com only. Unset it.');
  if (state.dirty && !values['allow-dirty'])
    problems.push('The working tree has uncommitted changes: a release ships a commit. Commit them (or pass --allow-dirty).');
  for (const text of problems) console.log(`[ship:web] ${dryRun ? 'warning' : 'error'}: ${text}`);
  if (problems.length > 0 && !dryRun) fail(problems.length === 1 ? problems[0] : 'See the errors above.');
  const project = await railwayProject();
  console.log(`[ship:web] Railway project ${project.name} (${project.id}), CLI ${railwayPath()}`);
  if (!existsSync(join(root, '.railway/node_modules/railway'))) await pnpm(['--dir', '.railway', 'install', '--frozen-lockfile']);

  if (values['skip-checks']) step('Checks skipped (--skip-checks)');
  else {
    step('Checks: every suite of pnpm test:all');
    await ensureTestsPass(state, 'ship:web');
  }

  step('Railway project (.railway/railway.ts) and the domains');
  await applyRailwayConfig(dryRun);
  const domain = async (service) =>
    dryRun ? { domain: (await serviceDomain(service).catch(() => null)) ?? `${service}.example.invalid`, created: false } : ensureServiceDomain(service);
  const web = await domain(services.web);
  const relay = await domain(services.relay);
  const sandbox = await domain(services.sandbox);
  const webOrigin = `https://${web.domain}`;
  const relayUrl = `wss://${relay.domain}`;
  const sandboxOrigin = `https://${sandbox.domain}`;
  // The services reference each other's domains (the relay's RELAY_ALLOWED_ORIGINS, the sandbox's APP_ORIGINS, the web
  // app's RELAY_ORIGIN and SANDBOX_ORIGIN); saved before that domain existed, a reference resolved to an empty host.
  // Saved again with the same value (no change for IaC), it resolves now. Every deploy saves them again, not only one
  // that created a domain: a domain made by hand first (so the website can link the web app before its first deploy)
  // leaves them as empty as a new one. No deploy: they all deploy next.
  const iac = await import('../.railway/railway.ts');
  const resave = async (service, name, value) => {
    await railway(['variable', 'set', `${name}=${value}`, '--service', service, '--skip-deploys'], { capture: true });
    console.log(`[ship:web] ${service}: ${name} saved again, so it names the current domain`);
  };
  if (!dryRun) {
    await resave(services.relay, 'RELAY_ALLOWED_ORIGINS', iac.relayAllowedOrigins(services.relay));
    await resave(services.sandbox, 'APP_ORIGINS', iac.sandboxAppOrigins(services.sandbox));
    await resave(services.web, 'RELAY_ORIGIN', iac.webRelayOrigin(services.relay));
    await resave(services.web, 'SANDBOX_ORIGIN', iac.webSandboxOrigin(services.sandbox));
  }
  // The pages accept a connection only from the origins built into them: the web app's, and its custom domains.
  const sandboxAppOrigins = [webOrigin, ...(iac.SANDBOXES[services.sandbox]?.origins ?? [])];
  console.log(`[ship:web] web app ${webOrigin}, relay ${relayUrl}, sandbox ${sandboxOrigin}`);
  const message = `${NAMES[channel]} (${state.short}${state.dirty ? ', uncommitted changes' : ''})`;
  const env = withoutRailway(process.env);

  step(`Relay (${services.relay})`);
  await pnpm(['--filter', '@gitedit/relay', 'build'], { env });
  const relayStage = await stage('apps/relay', RELAY_FILES, 'relay');
  try {
    if (dryRun) console.log(`[ship:web] staged ${relayStage}; try it with: docker build -t gitedit-relay "${relayStage}"`);
    else await deploy(services.relay, relayStage, message);
  } finally {
    if (!dryRun) await rm(relayStage, { recursive: true, force: true });
  }
  if (!dryRun) {
    // The `ws` package of the relay: Node's own WebSocket cannot send an Origin header.
    const { WebSocket } = createRequire(join(root, 'apps/relay/package.json'))('ws');
    await eventually(() => checkRelay(WebSocket, relayUrl, webOrigin));
    console.log(`[ship:web] relay: /healthz ok, ${webOrigin} gets a connection to github.com, other origins are refused`);
  }

  step(`Sandbox origin (${services.sandbox})`);
  await pnpm(['--filter', '@gitedit/web-sandbox', 'build'], { env: { ...env, GITEDIT_SANDBOX_APP_ORIGINS: sandboxAppOrigins.join(',') } });
  // The pages accept only the origins built into them: the build must have been made for this web app.
  const built = JSON.parse(await readFile(join(root, 'apps/web-sandbox/dist/sandbox.json'), 'utf8'));
  if (JSON.stringify(built.appOrigins) !== JSON.stringify(sandboxAppOrigins))
    fail(`The sandbox was built for ${built.appOrigins.join(', ')}, not for ${sandboxAppOrigins.join(', ')}.`);
  const sandboxStage = await stage('apps/web-sandbox', SANDBOX_FILES, 'web-sandbox');
  try {
    if (dryRun) console.log(`[ship:web] staged ${sandboxStage}; try it with: docker build -t gitedit-web-sandbox "${sandboxStage}"`);
    else await deploy(services.sandbox, sandboxStage, message);
  } finally {
    if (!dryRun) await rm(sandboxStage, { recursive: true, force: true });
  }
  if (!dryRun) {
    await eventually(async () => {
      const found = await sandboxProblems(sandboxOrigin, sandboxAppOrigins);
      if (found.length > 0) throw new Error(`${sandboxOrigin}: ${found.join('; ')}.`);
    });
    console.log(`[ship:web] sandbox: the pages answer, framed only by ${webOrigin}`);
  }

  step(`Web app (${services.web})`);
  // Never a test-only TLS root in a deployed build: it would let anyone with that test CA's key read the traffic. Nor a
  // test GitHub: the sign-in and its tokens would go there (vite.config.ts refuses both in a channel build too).
  // Only the variables the build is made with (so `pnpm verify:web` can rebuild it from /build.json): no other VITE_
  // variable of this machine, so neither of those. The commit only when the working tree is clean (--allow-dirty): no
  // commit is the source of a build with changes.
  const webEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('VITE_') && name !== 'GITEDIT_SOURCE_COMMIT'));
  const sourceCommit = state.dirty ? null : state.commit;
  await pnpm(['--filter', '@gitedit/web', 'build'], {
    env: {
      ...webEnv,
      VITE_RELAY_URL: relayUrl,
      VITE_SANDBOX_ORIGIN: sandboxOrigin,
      VITE_CHANNEL: channel,
      ...(channel === 'beta' ? { VITE_BETA_VERSION: version } : {}),
      ...(sourceCommit ? { GITEDIT_SOURCE_COMMIT: sourceCommit } : {}),
    },
  });
  const webStage = await stage('apps/web', WEB_FILES, 'web');
  try {
    if (dryRun) {
      console.log(`[ship:web] staged ${webStage}; try it with: docker build -t gitedit-web "${webStage}"`);
      console.log(`\n[ship:web] dry run of ${NAMES[channel]} done: nothing on Railway was changed.`);
      return;
    }
    await deploy(services.web, webStage, message);
  } finally {
    if (!dryRun) await rm(webStage, { recursive: true, force: true });
  }
  await eventually(() => smokeTestWeb(webOrigin, relayUrl, sandboxOrigin, sourceCommit, version));
  console.log(`\n[ship:web] ${NAMES[channel]} done in ${seconds(Date.now() - started)}: ${webOrigin} (relay ${relayUrl}, sandbox ${sandboxOrigin})`);
}

runMain('ship:web', main);
