// `pnpm ship --channel production|beta` (D-26, D-41, D-47): deploys a release channel: the desktop installers of this
// OS to the bucket and the website that offers them. Releases normally run on GitHub Actions (.github/workflows/
// release.yml and beta.yml), which use `--build-only` on Windows and `--from --upload-only` on Linux. Website
// then refreshes downloads with `--website-only`. A machine fallback can still do all three in one checkout.
// docs/RELEASING.md is the release process around it.
//
//   pnpm ship:production / pnpm ship:beta   the same as --channel production / --channel beta
//   --dry-run       everything up to the staged website folder, without changing anything on Railway (no tag)
//   --skip-checks   without the test suites
//   --allow-dirty   deploy uncommitted changes (they are deployed as they are, and nothing is tagged)
//   --any-branch    ship from another branch than the channel's
//   --version <v>   the beta's version (needed with --build-only, which does not read the bucket)
//   --build-only --out <dir>
//                   steps 1 (without Railway), 2 and 4 only: the installers, their update info and build.json in <dir>
//   --from <dir>    the installers of a --build-only run (code signed since, D-52) instead of building: their
//                   blockmaps and update info are recomputed from the files, then steps 3 and 5 to 8
//   --no-tag        leave out step 8 (the Release workflow tags with its own key)
//   --upload-only   publish the signed files and manifests only. The Website workflow rebuilds both feeds.
//   --website-only  deploy the site with the existing downloads and feeds, without changing either channel (#187)
//
// Steps:
//   1. Preflight: Node satisfies package.json `engines`; Railway CLI installed, logged in and linked to the project
//      (one-time `railway login`, `railway link`); the version: production ships apps/desktop/package.json's, which
//      docs/RELEASING.md's release commit set and docs/RELEASE_NOTES.md must have a section for (D-29); the beta ships
//      --version, or the next beta (`pnpm release:version beta`). Neither may be older than the channel's newest
//      published version. Production ships from `stable`, the beta from `beta`, both from a clean working tree (D-41,
//      D-47; the Release and Beta release workflows pass --any-branch). Windows installers are published only signed
//      by the publisher (D-52, T34; installed apps refuse any other update): the ones of --from must be, and on Windows
//      a run without --from is refused, since it would publish the installer it builds, unsigned (sign between
//      --build-only and --from, docs/RELEASING.md "Releasing from a machine"). A dry run only warns.
//   2. Checks: every suite of `pnpm test:all` (scripts/lib/tests.mjs: format, typecheck, lint, Vitest, Playwright e2e
//      and the package suites), unless all of them passed on this very commit.
//   3. Railway project: the bucket is created with `railway bucket create` when it is missing (IaC cannot deploy
//      buckets yet); then `railway config plan` on .railway/railway.ts (D-24), `railway config apply` when it shows changes.
//      Destructive changes stop the deploy (the CLI asks for --confirm-destructive, which this script never passes).
//   4. Desktop installers: the channel's installers for this OS (scripts/lib/installer.mjs). The beta is its own app,
//      GitEdit.md Beta (apps/desktop/scripts/release-channels.mjs).
//   5. Bucket: uploads them (with their blockmaps and update info, D-35) to the `installers` bucket (D-25) under
//      versioned keys (`v0.6.0/GitEdit.md-Setup.exe`, `beta/v0.7.0-beta.2/GitEdit.md-Beta-Setup.exe`), so every earlier
//      version stays downloadable, and records version, size and checksum per version and platform in the channel's
//      manifest there (`downloads.json`, `beta/downloads.json`), so builds uploaded from other machines (macOS, Linux)
//      stay listed.
//   6. Website: builds apps/website with both manifests (`VITE_DOWNLOADS`, `VITE_BETA_DOWNLOADS`), stages dist/ with
//      the Dockerfile and nginx files in a temporary folder, adds nginx/versions.json and nginx/beta-versions.json (the
//      published versions per platform: the redirects serve the newest and save it as GitEdit-Installer-v<version>...)
//      and deploys it with `railway up` (prebuilt site: no repository upload, which `railway up` limits to about 45 MB,
//      and no Node build on Railway). CI refreshes the last approved website commit.
//   7. Smoke test: the new deployment shows the newest versions of both channels, the desktop app's update info of
//      both (/updates/latest*.yml, /updates/beta*.yml, D-35) names the newest version and its installers download
//      through /updates/; every production version of every installer downloads through /download/<platform>/<version>
//      (the newest also through /download/<platform>), the newest beta through /download/beta/<platform>.
//   8. Tag: `v<version>` on the shipped commit (annotated; push it with the release branch).
//
// Updates (D-35): electron-builder writes electron-updater's update info next to the installers (latest.yml on Windows,
// latest-linux.yml for deb and rpm; the beta's beta.yml and beta-linux.yml) and a .blockmap per installer
// (differential downloads). Step 5 uploads them under the same version folder and marks the builds in the manifest
// (`updateInfo`, `blockmap`); step 6 writes the newest update info of each feed into the site as dist/updates/<file>,
// its installer URLs pointing at /updates/[beta/]v<version>/<installer> (`updateInfoFor()` in nginx/download.js),
// which nginx redirects into the bucket.
//
// The bucket credentials come from `railway bucket credentials` and are used in this process only.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { PRODUCT_NAMES } from '../apps/desktop/scripts/release-channels.mjs';
import download from '../apps/website/nginx/download.js';
import { parseReleaseNotes } from '../packages/markdown/src/release-notes.ts';
import { resolveWebLinks } from '../apps/website/src/site-urls.ts';
import { readChanges } from './lib/changes.mjs';
import { releaseTarget } from './lib/release-commit.mjs';
import { buildInstaller, finalizeBuild, loadBuild, saveBuild } from './lib/installer.mjs';
import {
  applyRailwayConfig,
  BUCKET,
  bucketCredentials,
  deploymentIds,
  hasBucket,
  railway,
  railwayPath,
  railwayProject,
  readManifest,
  readObject,
  serviceDomain,
  SERVICE,
  upload,
  waitForDeployment,
} from './lib/railway.mjs';
import {
  branchProblem,
  CHANNELS,
  compareVersions,
  isChannelVersion,
  MANIFEST_KEYS,
  newestFirst,
  nextBetaVersion,
  publishedVersions,
  versionOfBranch,
  websiteNotesRef,
} from './lib/release.mjs';
import { checkNode, desktopVersion, fail, git, gitState, pnpm, root, run, runMain, stepper } from './lib/run.mjs';
import { installerSignatureProblems } from './lib/signing.mjs';
import { ensureTestsPass, seconds } from './lib/tests.mjs';

const website = join(root, 'apps/website');

/** The files `apps/website/Dockerfile` copies (keep in sync with apps/website/.dockerignore); the versions files are written into the stage. */
const IMAGE_FILES = ['Dockerfile', 'nginx.conf', 'nginx/download.js', 'dist'];
/** Each channel's versions file in the staged image (`versionsFile` in nginx/download.js, which reads it from /etc/nginx/njs/). */
const VERSIONS_FILES = { production: 'nginx/versions.json', beta: 'nginx/beta-versions.json' };

const USAGE =
  'pnpm ship --channel production|beta [--dry-run] [--skip-checks] [--allow-dirty] [--any-branch] [--version <v>] [--build-only --out <dir> | --from <dir> | --website-only] [--no-tag] (or pnpm ship:production, pnpm ship:beta)';

/** How to publish signed Windows installers from a machine (D-52, T34). */
const SIGN_FIRST =
  'Installed apps refuse an update that is not signed by the publisher: build with --build-only --out <dir>, sign the installers with ' +
  'pnpm sign:release --try, then publish them with --from <dir> (docs/RELEASING.md "Releasing from a machine").';

/** The environment without the Railway token, for the builds this script starts (no build step needs it). */
const withoutRailway = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('RAILWAY_')));

const step = stepper('ship');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// The update info and blockmaps are far below 1 MB: they are shown in kB.
const megabytes = (bytes) => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} kB` : `${Math.round(bytes / 1e6)} MB`);

/** Only the production release commit has a matching history and no pending fragments (#187). */
async function checkReleaseNotes(version) {
  const releases = parseReleaseNotes(await readFile(join(root, 'docs/RELEASE_NOTES.md'), 'utf8'));
  if (releases[1]?.version !== version || (await readChanges()).names.length)
    fail(`Production requires the release commit for ${version} with its fragments consumed.`);
}

/**
 * The version to ship: production's from apps/desktop/package.json; the beta's from its branch name, else the next
 * beta after everything published (and tagged, for betas shipped from other machines).
 */
async function versionToShip(channel, branch, manifests) {
  const production = await desktopVersion();
  if (channel === 'production') return production;
  const named = versionOfBranch('beta', branch);
  if (named) {
    if (compareVersions(named, production) <= 0) fail(`${named} is not newer than the production version ${production}; betas come before their release.`);
    return named;
  }
  const tags = (await git(['tag', '--list', 'v*-beta.*'])).split('\n').map((tag) => tag.replace(/^v/, ''));
  const { version: target } = releaseTarget(production, (await readChanges()).groups, process.env.RELEASE_MAJOR);
  return nextBetaVersion(target, [...Object.keys(manifests.beta.versions), ...tags]);
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Fetches `route` on the live site and checks it redirects to the installer `entry` describes, saved under its versioned name. */
async function checkDownload(origin, route, id, entry, channel) {
  const redirect = await fetch(origin + route, { redirect: 'manual' });
  const location = redirect.headers.get('location');
  if (redirect.status === 503) {
    fail(
      `${route} answered 503: the website's DOWNLOADS_* variables are empty. If the bucket was created after them, ` +
        'save them again (railway variable set, values as in .railway/railway.ts) and run pnpm ship again.',
    );
  }
  if (redirect.status !== 302 || !location) fail(`${route} answered ${redirect.status} instead of redirecting to the bucket.`);
  const key = download.objectFor(id, entry.version, channel);
  if (decodeURIComponent(new URL(location).pathname) !== `/${key}`) fail(`${route} leads to ${new URL(location).pathname} instead of /${key}.`);
  const name = download.fileNameFor(id, entry.version, channel);
  if (new URL(location).searchParams.get('response-content-disposition') !== `attachment; filename="${name}"`) fail(`${route} does not name the file ${name}.`);
  const file = await fetch(location, { headers: { range: 'bytes=0-0' } });
  await file.body?.cancel();
  const total = Number(file.headers.get('content-range')?.split('/')[1] ?? file.headers.get('content-length'));
  if (!file.ok || total !== entry.size) fail(`${route} leads to ${file.status} with ${total} bytes instead of ${entry.size}.`);
  console.log(`[ship] ${route} -> ${key}, saved as ${name} (${megabytes(total)})`);
}

/** Polls `path` on the live site until it contains every text in `expected` (the new deployment may take a moment to serve). */
async function waitForPage(origin, path, expected) {
  let page = '';
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await fetch(origin + path);
    page = response.ok ? await response.text() : '';
    if (page && expected.every((text) => page.includes(text))) return;
    await sleep(5000);
  }
  if (!page) fail(`${origin}${path} does not answer.`);
  for (const text of expected) if (!page.includes(text)) fail(`${origin}${path} does not show "${text}" yet.`);
}

/**
 * The update feeds with update info in the bucket: `[{ channel, file, version }]`, the newest version of each of
 * `latest.yml`, `latest-linux.yml`, `beta.yml`, `beta-linux.yml` whose builds carry that file (D-35, D-41).
 */
function updateFeeds(manifests) {
  const feeds = [];
  for (const channel of CHANNELS) {
    for (const [file, ids] of Object.entries(download.CHANNELS[channel].updateInfo)) {
      const manifest = manifests[channel];
      const version = newestFirst(manifest).find((v) => ids.some((id) => manifest.versions[v][id]?.updateInfo === file));
      if (version) feeds.push({ channel, file, version });
    }
  }
  return feeds;
}

/**
 * Writes the newest update info of every feed into the staged site (`dist/updates/<file>`), its installers pointing at
 * /updates/[beta/]v<version>/<installer>. `local` holds this run's files by name (not uploaded in a dry run).
 */
async function writeUpdateInfo(credentials, manifests, siteDir, channel, local) {
  for (const feed of updateFeeds(manifests)) {
    const mine = feed.channel === channel ? local.get(feed.file) : undefined;
    let text = mine?.version === feed.version ? mine.text : null;
    if (text === null && credentials) {
      text = await readObject(credentials, `${download.CHANNELS[feed.channel].prefix}v${feed.version}/${feed.file}`);
      if (text === null) fail(`v${feed.version}/${feed.file} is missing in the bucket.`);
    }
    if (text === null) continue;
    await mkdir(join(siteDir, 'updates'), { recursive: true });
    await writeFile(join(siteDir, 'updates', feed.file), download.updateInfoFor(text, feed.version, feed.channel));
    console.log(`[ship] /updates/${feed.file}: ${feed.version}`);
  }
}

/** The desktop updater's view (D-35): each feed names its newest version, whose installers download under /updates/. */
async function checkUpdates(origin, manifests) {
  for (const { channel, file, version } of updateFeeds(manifests)) {
    const { prefix, updateInfo } = download.CHANNELS[channel];
    await waitForPage(origin, `/updates/${file}`, [`version: ${version}`, `${prefix}v${version}/`]);
    for (const id of updateInfo[file]) {
      const entry = manifests[channel].versions[version][id];
      if (!entry) continue;
      const key = download.objectFor(id, version, channel);
      const redirect = await fetch(`${origin}/updates/${key}`, { redirect: 'manual' });
      const location = redirect.headers.get('location');
      if (redirect.status !== 302 || !location || decodeURIComponent(new URL(location).pathname) !== `/${key}`)
        fail(`/updates/${key} answered ${redirect.status} instead of redirecting to the bucket.`);
      const installer = await fetch(location, { headers: { range: 'bytes=0-0' } });
      await installer.body?.cancel();
      const total = Number(installer.headers.get('content-range')?.split('/')[1] ?? installer.headers.get('content-length'));
      if (!installer.ok || total !== entry.size) fail(`/updates/${key} leads to ${installer.status} with ${total} bytes instead of ${entry.size}.`);
      console.log(`[ship] /updates/${file} -> /updates/${key} (${megabytes(total)})`);
    }
  }
}

/**
 * The landing page shows the newest production version of every platform and the newest beta in its Beta box; the
 * release notes link every production version. The newest builds download through /download/<platform> and
 * /download/beta/<platform>, every production build of every version through /download/<platform>/<version>.
 */
async function smokeTest(origin, manifests) {
  const latest = publishedVersions(manifests.production);
  const betas = publishedVersions(manifests.beta);
  const versions = [...Object.values(latest), ...Object.values(betas)].map(([version]) => `Version ${version}`);
  await waitForPage(origin, '/', [...new Set(versions), ...Object.keys(betas).map((id) => `href="/download/beta/${id}"`)]);
  const builds = newestFirst(manifests.production).flatMap((version) =>
    Object.entries(manifests.production.versions[version]).map(([id, entry]) => ({ id, version, entry })),
  );
  await waitForPage(
    origin,
    '/release-notes',
    builds.map(({ id, version }) => `href="/download/${id}/${version}"`),
  );
  await checkUpdates(origin, manifests);
  for (const [id, [version]] of Object.entries(latest))
    await checkDownload(origin, `/download/${id}`, id, manifests.production.versions[version][id], 'production');
  for (const { id, version, entry } of builds) await checkDownload(origin, `/download/${id}/${version}`, id, entry, 'production');
  for (const [id, [version]] of Object.entries(betas)) {
    const entry = manifests.beta.versions[version][id];
    await checkDownload(origin, `/download/beta/${id}`, id, entry, 'beta');
    await checkDownload(origin, `/download/beta/${id}/${version}`, id, entry, 'beta');
  }
}

/** Tags the shipped commit `v<version>` (annotated); an existing tag is kept, with a warning when it names another commit. */
async function tagRelease(channel, version, commit) {
  const tag = `v${version}`;
  if (await git(['tag', '--list', tag])) {
    const tagged = await git(['rev-list', '-n', '1', tag]);
    if (tagged !== commit) console.log(`[ship] warning: the tag ${tag} already names ${tagged.slice(0, 7)}, not ${commit.slice(0, 7)}; it is left as it is.`);
    return;
  }
  await run('git', ['tag', '-a', tag, '-m', `${PRODUCT_NAMES[channel]} ${version}`, commit]);
  console.log(`[ship] tagged ${tag}; push it with the release branch (git push origin ${tag}).`);
}

async function main() {
  const started = Date.now();
  const { values } = parseArgs({
    options: {
      channel: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'skip-checks': { type: 'boolean', default: false },
      'allow-dirty': { type: 'boolean', default: false },
      'any-branch': { type: 'boolean', default: false },
      version: { type: 'string' },
      'build-only': { type: 'boolean', default: false },
      out: { type: 'string' },
      from: { type: 'string' },
      'no-tag': { type: 'boolean', default: false },
      'upload-only': { type: 'boolean', default: false },
      'website-only': { type: 'boolean', default: false },
    },
  });
  const { channel } = values;
  if (!values['website-only'] && !CHANNELS.includes(channel)) fail(`Name the release channel. Usage: ${USAGE}`);
  const dryRun = values['dry-run'];
  const siteOnly = values['website-only'];
  if (values['upload-only'] && (!values.from || !values['no-tag'])) fail('--upload-only needs --from and --no-tag.');
  if (siteOnly && (channel || values['build-only'] || values.from || values.version || values.out))
    fail('--website-only takes no installer or version options.');
  if (values['build-only'] && !values.out) fail(`--build-only needs --out <dir>. Usage: ${USAGE}`);
  if (values['build-only'] && values.from) fail('--build-only and --from are the two halves of a release; pass one of them.');
  if (values.version && !isChannelVersion(channel, values.version)) fail(`${values.version} is not a ${channel} version.`);
  await checkNode();
  const state = await gitState();

  if (values['build-only']) return buildOnly(channel, values, state);

  step(`Preflight: ${siteOnly ? 'Website' : PRODUCT_NAMES[channel]} from ${state.branch || 'a detached HEAD'} at ${state.short}${dryRun ? ' (dry run)' : ''}`);
  const built = values.from ? await loadBuild(values.from) : null;
  if (built) {
    const { record } = built;
    if (record.channel !== channel) fail(`${values.from} holds a ${record.channel} build, not ${channel}.`);
    if (record.commit !== state.commit)
      fail(`${values.from} was built from ${record.commit.slice(0, 7)}, but this checkout is ${state.short}: upload from the commit used for the build.`);
    if (values.version && values.version !== record.version) fail(`${values.from} holds ${record.version}, not ${values.version}.`);
    console.log(`[ship] installers of ${record.version} from ${values.from} (built from ${state.short})`);
  }
  // The website's links to the web app and its demo (repository variables on GitHub): checked here, before anything is
  // uploaded, so a mistyped one cannot stop the website build after the installers are published.
  try {
    const links = resolveWebLinks(process.env);
    console.log(`[ship] web app: ${links.webAppUrl || 'coming soon'}, demo: ${links.webDemoUrl || 'not shown'}`);
  } catch (error) {
    fail(`${error.message} (the website's link, VITE_WEB_APP_URL or VITE_WEB_DEMO_URL; on GitHub the repository variable without VITE_)`);
  }
  const project = await railwayProject();
  console.log(`[ship] Railway project ${project.name} (${project.id}), CLI ${railwayPath()}`);
  if (!siteOnly && !existsSync(join(root, '.railway/node_modules/railway'))) await pnpm(['--dir', '.railway', 'install', '--frozen-lockfile']);
  let credentials = (await hasBucket()) ? await bucketCredentials() : null;
  const manifests = { production: await readManifest(credentials, 'production'), beta: await readManifest(credentials, 'beta') };
  if (siteOnly) {
    if (!dryRun && !values['any-branch'] && state.branch !== 'develop') fail('Deploy the website from develop.');
    if (!dryRun && state.dirty && !values['allow-dirty']) fail('The working tree has uncommitted changes.');
    if (!credentials || !newestFirst(manifests.production).length) fail('No published downloads found. Refusing to replace the website.');
    if (!values['skip-checks']) await ensureTestsPass(state, 'ship');
    // A site may be ahead of the release, or missing its merge-back. Use the actual published notes.
    const latest = newestFirst(manifests.production)[0];
    const tags = (await git(['tag', '--list', 'v*'])).split('\n');
    const ref = websiteNotesRef(manifests, tags, process.env.GITEDIT_RELEASE_SHA, process.env.GITEDIT_BETA_VERSION);
    const notes = await git(['show', `${ref}:docs/RELEASE_NOTES.md`]);
    if (parseReleaseNotes(notes)[1]?.version !== latest) fail(`The website needs the release notes for ${latest}.`);
    return deployWebsite({ manifests, credentials, state, dryRun, title: 'GitEdit.md website', notes });
  }
  const version = built?.record.version ?? values.version ?? (await versionToShip(channel, state.branch, manifests));
  if (channel === 'production' && version !== (await desktopVersion()))
    fail(`Production ships apps/desktop/package.json's version (${await desktopVersion()}), not ${version}.`);
  if (!isChannelVersion(channel, version)) fail(`${version} is not a ${channel} version.`);
  const newest = newestFirst(manifests[channel])[0];
  if (newest && compareVersions(version, newest) < 0)
    fail(`${version} is older than ${newest}, the newest published ${channel} version: installed copies would not update to it.`);
  console.log(`[ship] version ${version}${newest ? ` (newest published: ${newest})` : ' (the first of its channel)'}`);
  if (channel === 'production') await checkReleaseNotes(version);
  // A dry run only warns, so the whole deploy can be tried from any branch.
  const problems = [];
  const problem = branchProblem(channel, state.branch, version);
  if (problem && !values['any-branch'])
    problems.push(`${problem} Releases run on GitHub Actions (docs/RELEASING.md); pass --any-branch to ship from here anyway.`);
  if (state.dirty && !values['allow-dirty'])
    problems.push('The working tree has uncommitted changes: a release ships a commit. Commit them (or pass --allow-dirty).');
  if (state.dirty && values['allow-dirty'])
    console.log('[ship] warning: the working tree has uncommitted changes; they are deployed as they are and nothing is tagged.');
  // Installed apps refuse an update that is not signed by the publisher (D-52, T34).
  const unsignedProblems = built ? await installerSignatureProblems(built.installers) : [];
  if (!built && process.platform === 'win32') unsignedProblems.push('Without --from, pnpm ship would publish the Windows installer it builds unsigned.');
  if (unsignedProblems.length > 0) problems.push(...unsignedProblems.slice(0, -1), `${unsignedProblems.at(-1)} ${SIGN_FIRST}`);
  for (const text of problems) console.log(`[ship] ${dryRun ? 'warning' : 'error'}: ${text}`);
  if (problems.length > 0 && !dryRun) fail(problems.length === 1 ? problems[0] : 'See the errors above.');

  if (values['skip-checks'] || built) step(`Checks skipped (${built ? 'the installers were built' : '--skip-checks'})`);
  else {
    step('Checks: every suite of pnpm test:all');
    await ensureTestsPass(state, 'ship');
  }

  step('Railway project (the bucket and .railway/railway.ts)');
  const bucketReady = await applyRailwayConfig(dryRun);
  if (bucketReady && !credentials) credentials = await bucketCredentials();

  step(`Desktop installers: ${PRODUCT_NAMES[channel]} ${version}`);
  let installers, updateInfo;
  if (built) {
    ({ installers, updateInfo } = built);
    const changed = await finalizeBuild(built);
    console.log(`[ship] blockmaps and update info recomputed from the installers${changed.length > 0 ? `; changed: ${changed.join(', ')}` : ', unchanged'}`);
  } else {
    ({ installers, updateInfo } = await buildInstaller({ channel, version: channel === 'beta' ? version : undefined, env: withoutRailway(process.env) }));
    // Only reached on Windows in a dry run (preflight refuses the rest), unless a build elsewhere wrote a Windows installer.
    const unsigned = await installerSignatureProblems(installers);
    for (const text of unsigned) console.log(`[ship] ${dryRun ? 'warning' : 'error'}: ${text}`);
    if (unsigned.length > 0 && !dryRun) fail(`The installers are not signed. ${SIGN_FIRST}`);
  }

  step(`Bucket "${BUCKET}": ${channel === 'beta' ? 'beta/' : ''}v${version}/`);
  const { prefix, updateInfo: feeds } = download.CHANNELS[channel];
  const manifest = manifests[channel];
  /** This run's update info by file name (D-35), for the site even when a dry run uploads nothing. */
  const local = new Map();
  for (const [file, path] of updateInfo) local.set(file, { version, text: await readFile(path, 'utf8') });
  const send = async (key, path) => {
    const { size } = await stat(path);
    if (dryRun) return console.log(`[ship] would upload ${key} (${megabytes(size)})`);
    const uploadStarted = Date.now();
    console.log(`[ship] uploading ${key} (${megabytes(size)})…`);
    await upload(credentials ?? fail(`The bucket "${BUCKET}" is missing.`), key, path);
    console.log(`[ship] uploaded ${key} in ${seconds(Date.now() - uploadStarted)}`);
  };
  for (const { id, path, blockmap } of installers) {
    const key = download.objectFor(id, version, channel);
    const file = Object.keys(feeds).find((name) => feeds[name].includes(id) && updateInfo.has(name));
    (manifest.versions[version] ??= {})[id] = {
      version,
      size: (await stat(path)).size,
      sha256: await sha256(path),
      commit: state.commit,
      uploadedAt: new Date().toISOString(),
      ...(file ? { updateInfo: file } : {}),
      ...(blockmap ? { blockmap: true } : {}),
    };
    await send(key, path);
    if (blockmap) await send(`${key}.blockmap`, blockmap);
  }
  for (const [file, path] of updateInfo) await send(`${prefix}v${version}/${file}`, path);
  if (!dryRun) await upload(credentials, MANIFEST_KEYS[channel], Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  for (const shipped of newestFirst(manifest)) {
    for (const [id, entry] of Object.entries(manifest.versions[shipped]))
      console.log(`[ship] ${shipped} ${id}: ${megabytes(entry.size)} (${entry.commit}, ${entry.uploadedAt})`);
  }

  if (values['upload-only']) return;
  await deployWebsite({ manifests, credentials, state, dryRun, channel, local, title: `${PRODUCT_NAMES[channel]} ${version}` });
  if (!dryRun && !state.dirty && !values['no-tag']) {
    step('Tag');
    await tagRelease(channel, version, state.commit);
  }
  console.log(`\n[ship] ${PRODUCT_NAMES[channel]} ${version} done in ${seconds(Date.now() - started)}`);
}

async function deployWebsite({ manifests, credentials, state, dryRun, channel = null, local = new Map(), title, notes }) {
  step('Website');
  const stage = await mkdtemp(join(tmpdir(), 'gitedit-website-'));
  try {
    const historyPath = join(stage, 'history.md');
    if (notes) await writeFile(historyPath, notes);
    await pnpm(['--filter', '@gitedit/website', 'build'], {
      env: {
        ...withoutRailway(process.env),
        GITEDIT_RELEASE_NOTES_PATH: notes ? historyPath : '',
        VITE_DOWNLOADS: JSON.stringify(manifests.production),
        VITE_BETA_DOWNLOADS: JSON.stringify(manifests.beta),
      },
    });
    if (notes) await rm(historyPath);
    for (const file of IMAGE_FILES) await cp(join(website, file), join(stage, file), { recursive: true });
    // The redirects serve the newest of these and name each download after its version (GitEdit-Installer-v0.3.0.exe, nginx/download.js).
    for (const name of CHANNELS) await writeFile(join(stage, VERSIONS_FILES[name]), JSON.stringify(publishedVersions(manifests[name]), null, 2) + '\n');
    // electron-updater's update info of the newest version per feed (D-35, D-41).
    await writeUpdateInfo(credentials, manifests, join(stage, 'dist'), channel, local);
    if (dryRun) {
      console.log(`[ship] staged ${stage}; try it with: docker build -t gitedit-website "${stage}"`);
      console.log(`\n[ship] dry run of ${title} done: nothing on Railway was changed, nothing was tagged.`);
      return;
    }
    const before = await deploymentIds();
    await railway([
      'up',
      stage,
      '--path-as-root',
      '--service',
      SERVICE,
      '--ci',
      '--message',
      `${title} (${state.short}${state.dirty ? ', uncommitted changes' : ''})`,
    ]);
    if (!(await serviceDomain())) await railway(['domain', '--service', SERVICE, '--json'], { capture: true });
    const deployment = await waitForDeployment(before);
    console.log(`[ship] deployment ${deployment.id} is live`);
  } finally {
    if (!dryRun) await rm(stage, { recursive: true, force: true });
  }

  step('Smoke test');
  const origin = `https://${(await serviceDomain()) ?? fail('The website service has no domain.')}`;
  await smokeTest(origin, manifests);
  console.log(`[ship] Website live at ${origin}`);
}

/**
 * `--build-only`: the first half of a release on GitHub (D-47): preflight without Railway, the checks and the installers,
 * saved with their update info and build.json to `--out`. Needs no credentials, so it runs on a plain Windows runner.
 */
async function buildOnly(channel, values, state) {
  step(`Preflight (build only): ${PRODUCT_NAMES[channel]} (${channel}) from ${state.branch || 'a detached HEAD'} at ${state.short}`);
  const version =
    channel === 'production' ? await desktopVersion() : (values.version ?? fail('A beta build needs --version <x.y.z-beta.n> (pnpm release:version beta).'));
  if (!isChannelVersion(channel, version)) fail(`${version} is not a ${channel} version.`);
  if (channel === 'production') await checkReleaseNotes(version);
  const problem = branchProblem(channel, state.branch, version);
  if (problem && !values['any-branch']) fail(`${problem} (or pass --any-branch).`);
  if (state.dirty && !values['allow-dirty']) fail('The working tree has uncommitted changes: a release ships a commit. Commit them (or pass --allow-dirty).');
  if (values['skip-checks']) step('Checks skipped (--skip-checks)');
  else {
    step('Checks: every suite of pnpm test:all');
    await ensureTestsPass(state, 'ship');
  }
  step(`Desktop installers: ${PRODUCT_NAMES[channel]} ${version}`);
  const build = await buildInstaller({ channel, version: channel === 'beta' ? version : undefined, env: withoutRailway(process.env) });
  const record = await saveBuild(build, { channel, version, commit: state.commit }, values.out);
  for (const { file, blockmap } of record.installers) console.log(`[ship] ${values.out}/${file}${blockmap ? ' (+ .blockmap)' : ''}`);
  for (const name of record.updateInfo) console.log(`[ship] ${values.out}/${name}`);
  console.log(`\n[ship] ${PRODUCT_NAMES[channel]} ${version} built into ${values.out}; publish it with pnpm ship --channel ${channel} --from ${values.out}.`);
}

runMain('ship', main);
