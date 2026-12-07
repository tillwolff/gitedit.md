// `pnpm sign:release`: signs the Windows installers of a release that waits for its signature (D-52), on the
// maintainer's Windows PC. docs/RELEASING.md "Signing a release" describes the setup.
//
//   pnpm sign:release [--run <id>] [--thumbprint <sha1>] [--dry-run]
//   pnpm sign:release --try <installer.exe> [--thumbprint <sha1>]
//
//   --run <id>          the workflow run to sign (default: the one Beta release or Release run that waits for it)
//   --thumbprint <sha1> pick the certificate by its thumbprint instead of its name (PUBLISHER)
//   --dry-run           everything but signing and the upload: which run, which files, the signtool command
//   --try <file>        sign a copy of a local installer (such as one from `pnpm build:installer`) as <name>.signed.exe
//                       next to it and check it, without any workflow run: to test the setup of the signing PC
//
// 1. Finds the run whose "Wait for the signed installer" job is running (gh CLI, signed in as the repository owner).
// 2. Downloads the run's build artifact (`pnpm ship --build-only`'s folder) and shows the channel, version and commit;
//    signs only after you confirm them.
// 3. Signs each installer with signtool and the Certum certificate (its key stays in SimplySign: log in to SimplySign
//    Desktop with the code from the phone app first), timestamped by Certum, then checks it with `signtool verify` and
//    checkSignedCopy (nothing changed but the signature).
// 4. Uploads the signed installers as a draft GitHub release `signing-<run id>`. The waiting job takes them from there,
//    deletes the draft, and the run checks them again (scripts/verify-signed.mjs) before it publishes them.

import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { PRODUCT_NAMES } from '../apps/desktop/scripts/release-channels.mjs';
import { loadBuild } from './lib/installer.mjs';
import { fail, git, run, runMain, stepper } from './lib/run.mjs';
import { checkSignedCopy, INSTALLER_NAME, PUBLISHER, signingTag, TIMESTAMP_URL } from './lib/signing.mjs';

const step = stepper('sign');

/** Signs `path` in place with the certificate, timestamped, then checks it with `signtool verify` and checkSignedCopy. */
async function signFile(tool, certificate, product, unsignedPath, path) {
  await run(tool, ['sign', ...certificate, '/fd', 'sha256', '/tr', TIMESTAMP_URL, '/td', 'sha256', '/d', product, '/du', 'https://gitedit.md', path]);
  await run(tool, ['verify', '/pa', '/tw', path]);
  checkSignedCopy(await readFile(unsignedPath), await readFile(path));
}

/** The workflows that wait for a signature, and the job that waits. */
const WORKFLOWS = ['.github/workflows/beta.yml', '.github/workflows/release.yml'];
const WAIT_JOB = 'Wait for the signed installer';

/** `gh <args>`, its output trimmed (gh signs in with the owner's own login, `gh auth login`). */
async function gh(args) {
  return (await run('gh', args, { capture: true })).stdout.trim();
}

async function ghJson(args) {
  return JSON.parse(await gh(args));
}

/** owner/name of the origin remote on GitHub. */
async function repository() {
  const url = await git(['remote', 'get-url', 'origin']);
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
  if (!match) fail(`origin (${url}) is not a GitHub repository.`);
  return match[1];
}

/** The runs of WORKFLOWS whose WAIT_JOB is running now. */
async function waitingRuns(repo) {
  const { workflow_runs: runs } = await ghJson(['api', `repos/${repo}/actions/runs?status=in_progress&event=push&per_page=30`]);
  const waiting = [];
  for (const candidate of runs.filter((r) => WORKFLOWS.includes(r.path))) {
    const { jobs } = await ghJson(['api', `repos/${repo}/actions/runs/${candidate.id}/jobs?per_page=100`]);
    if (jobs.some((job) => job.name.endsWith(WAIT_JOB) && job.status === 'in_progress')) waiting.push(candidate);
  }
  return waiting;
}

/** signtool.exe of the Windows SDK: on the PATH, else the newest one under Windows Kits. */
async function signtool() {
  const onPath = await run('where.exe', ['signtool'], { capture: true, okCodes: [0, 1] });
  if (onPath.code === 0) return onPath.stdout.split(/\r?\n/)[0].trim();
  const kits = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const versions = existsSync(kits) ? (await readdir(kits)).filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name)) : [];
  for (const version of versions.toSorted((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    const path = join(kits, version, arch, 'signtool.exe');
    if (existsSync(path)) return path;
  }
  fail('signtool.exe was not found. Install the Windows SDK with "Windows SDK Signing Tools for Desktop Apps" (docs/RELEASING.md "Signing a release").');
}

async function confirm(question) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(`${question} Type "sign" to sign: `)).trim().toLowerCase() === 'sign';
  } finally {
    prompt.close();
  }
}

async function main() {
  if (process.platform !== 'win32') fail('Signing needs Windows: signtool and SimplySign Desktop run there.');
  const { values } = parseArgs({
    options: { run: { type: 'string' }, thumbprint: { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, try: { type: 'string' } },
  });
  const dryRun = values['dry-run'];
  if (values.thumbprint && !/^[0-9a-fA-F]{40}$/.test(values.thumbprint)) fail("--thumbprint takes the certificate's SHA-1 thumbprint (40 hex digits).");
  const certificate = values.thumbprint ? ['/sha1', values.thumbprint] : ['/n', PUBLISHER];

  if (values.try) {
    step(`Sign a copy of ${values.try} (a try: nothing is uploaded)`);
    if (!values.try.toLowerCase().endsWith('.exe') || !existsSync(values.try)) fail(`${values.try} is not an .exe file.`);
    const out = values.try.replace(/\.exe$/i, '.signed.exe');
    await copyFile(values.try, out);
    await signFile(await signtool(), certificate, 'GitEdit.md', values.try, out);
    console.log(`\n[sign] ${out}: signed as "${PUBLISHER}", timestamped, verified, unchanged but for the signature.`);
    console.log('[sign] Check it in Explorer: right-click › Properties › Digital Signatures.');
    return;
  }

  step('Find the run that waits for its signature');
  const repo = await repository();
  let target;
  if (values.run) {
    target = await ghJson(['api', `repos/${repo}/actions/runs/${values.run}`]);
    if (!WORKFLOWS.includes(target.path)) fail(`Run ${values.run} is ${target.name}, not a Beta release or Release run.`);
  } else {
    const waiting = await waitingRuns(repo);
    if (waiting.length === 0)
      fail('No Beta release or Release run waits for its signature right now (its "Wait for the signed installer" job runs up to 4 hours).');
    if (waiting.length > 1) fail(`Several runs wait: ${waiting.map((r) => r.id).join(', ')}. Pick one with --run <id>.`);
    target = waiting[0];
  }
  console.log(`[sign] ${target.name} run ${target.id} on ${target.head_branch}: ${target.html_url}`);

  step('Download the built installers');
  const { artifacts } = await ghJson(['api', `repos/${repo}/actions/runs/${target.id}/artifacts?per_page=100`]);
  const artifact = artifacts.find((a) => /^installers-(beta|production)-/.test(a.name) && !/-signed(-files)?$/.test(a.name) && !a.expired);
  if (!artifact) fail(`Run ${target.id} has no build artifact (installers-<channel>-<version>) yet.`);
  const work = await mkdtemp(join(tmpdir(), 'gitedit-sign-'));
  const built = join(work, 'built');
  const signed = join(work, 'signed');
  try {
    await run('gh', ['run', 'download', String(target.id), '--repo', repo, '--name', artifact.name, '--dir', built]);
    const { record, installers } = await loadBuild(built);
    const product = PRODUCT_NAMES[record.channel] ?? fail(`Unknown channel ${record.channel} in the build.`);
    for (const { path } of installers) if (!INSTALLER_NAME.test(basename(path))) fail(`Unexpected installer name ${basename(path)}.`);
    console.log(
      `[sign] ${product} ${record.version} (${record.channel}), built from ${record.commit.slice(0, 7)}: ${installers.map(({ path }) => basename(path)).join(', ')}`,
    );
    if (!dryRun && !(await confirm(`Sign ${product} ${record.version}, built from ${record.commit.slice(0, 7)}, as "${PUBLISHER}"?`))) fail('Not signed.');

    step('Sign');
    const tool = await signtool();
    await mkdir(signed);
    for (const { path } of installers) {
      const out = join(signed, basename(path));
      await copyFile(path, out);
      const args = ['sign', ...certificate, '/fd', 'sha256', '/tr', TIMESTAMP_URL, '/td', 'sha256', '/d', product, '/du', 'https://gitedit.md', out];
      if (dryRun) {
        console.log(`[sign] would run: "${tool}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
        continue;
      }
      await signFile(tool, certificate, product, path, out);
      console.log(`[sign] ${basename(out)}: signed, verified, unchanged but for the signature.`);
    }
    if (dryRun) {
      console.log('\n[sign] Dry run: nothing signed or uploaded.');
      return;
    }

    step('Hand the signed installers to the run');
    const tag = signingTag(target.id);
    const releases = await ghJson(['api', `repos/${repo}/releases?per_page=100`]);
    for (const old of releases.filter((r) => r.draft && r.tag_name === tag)) await gh(['api', '-X', 'DELETE', `repos/${repo}/releases/${old.id}`]);
    // Created under another name first: the waiting job takes the draft only once every file is uploaded and the name is set.
    const draft = await ghJson([
      'api',
      `repos/${repo}/releases`,
      '-f',
      `tag_name=${tag}`,
      '-f',
      `name=Uploading the signed installers of run ${target.id}`,
      '-F',
      'draft=true',
      '-f',
      `body=Signed installers for ${target.html_url}. The run takes them and deletes this draft.`,
    ]);
    for (const { path } of installers) {
      const name = basename(path);
      await gh([
        'api',
        '-X',
        'POST',
        '-H',
        'Content-Type: application/octet-stream',
        `https://uploads.github.com/repos/${repo}/releases/${draft.id}/assets?name=${name}`,
        '--input',
        join(signed, name),
      ]);
    }
    await gh(['api', '-X', 'PATCH', `repos/${repo}/releases/${draft.id}`, '-f', `name=Signed installers of run ${target.id}`]);
    console.log(`\n[sign] Done: run ${target.id} takes the signed installers within a minute, checks them and publishes ${product} ${record.version}.`);
    console.log(`[sign] ${target.html_url}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

runMain('sign', main);
