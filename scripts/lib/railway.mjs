// Railway and the installers bucket for the release scripts (D-24 to D-26, D-41): the CLI, the bucket's S3 credentials
// (from `railway bucket credentials`, used in this process only), presigned uploads and the channel manifests.

import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { request } from 'node:https';
import { delimiter, dirname, extname, join } from 'node:path';
import download from '../../apps/website/nginx/download.js';
import { MANIFEST_KEYS } from './release.mjs';
import { fail, run } from './run.mjs';

/** Referenced by name in .railway/railway.ts (`${{installers.BUCKET}}`, ...). */
export const BUCKET = 'installers';
const BUCKET_REGION = 'ams';
export const SERVICE = 'website';

const CONTENT_TYPES = {
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.dmg': 'application/x-apple-diskimage',
  '.deb': 'application/vnd.debian.binary-package',
  '.rpm': 'application/x-rpm',
  '.json': 'application/json',
  '.yml': 'text/yaml',
  '.blockmap': 'application/octet-stream',
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** First file named `name` on PATH. */
function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  return null;
}

/**
 * The Railway CLI binary (`RAILWAY_CLI` overrides). On Windows the npm package installs a `railway.cmd` shim, which
 * cannot be started without a shell, so this looks for the real `railway.exe` behind it.
 */
function findRailway() {
  if (process.env.RAILWAY_CLI) return process.env.RAILWAY_CLI;
  if (process.platform !== 'win32') return onPath('railway') ?? fail('Install the Railway CLI (https://docs.railway.com/cli) and run `railway login`.');
  const exe = onPath('railway.exe');
  if (exe) return exe;
  const shim = onPath('railway.cmd');
  const behindShim = shim && join(dirname(shim), 'node_modules/@railway/cli/bin/railway.exe');
  if (behindShim && existsSync(behindShim)) return behindShim;
  return fail('Install the Railway CLI (npm i -g @railway/cli or scoop install railway) and run `railway login`.');
}

let railwayCli;
export const railwayPath = () => (railwayCli ??= findRailway());
// railway/iac checks the CLI version by running `process.env._`, which shells set to whatever they started last.
export const railway = (args, opts = {}) => run(railwayPath(), args, { env: { ...process.env, _: railwayPath() }, ...opts });
export const railwayJson = async (args) => JSON.parse((await railway(args, { capture: true })).stdout);

/**
 * Fails unless the Railway CLI can reach the project; returns the project's status. On a maintainer's machine that is
 * `railway login` and `railway link`. On GitHub Actions (D-47) a token in the environment replaces both: a project token
 * (`RAILWAY_TOKEN`) names its project and environment itself and cannot answer `railway whoami`; with a workspace token
 * (`RAILWAY_API_TOKEN`) the folder is linked to `RAILWAY_PROJECT_ID` (and `RAILWAY_ENVIRONMENT`, default production).
 */
export async function railwayProject() {
  const token = process.env.RAILWAY_TOKEN || process.env.RAILWAY_API_TOKEN;
  if (!token) await railway(['whoami'], { capture: true }).catch(() => fail('Log in to Railway first: railway login'));
  const status = () => railwayJson(['status', '--json']);
  return status().catch(async () => {
    const project = process.env.RAILWAY_PROJECT_ID;
    if (!token || !project) fail('Link this folder to the Railway project first: railway link (or create one: railway init --name gitedit.md)');
    await railway(['link', '--project', project, '--environment', process.env.RAILWAY_ENVIRONMENT || 'production'], { capture: true });
    return status().catch((error) => fail(`The Railway token cannot read the project: ${error.message}`));
  });
}

/**
 * Creates the bucket when it is missing (not in .railway/railway.ts: the IaC engine creates buckets without deploying
 * them into the environment). `railway bucket create` picks its own name, so the new bucket is renamed.
 */
export async function ensureBucket(dryRun) {
  if ((await railwayJson(['bucket', 'list', '--json'])).some((entry) => entry.name === BUCKET)) return true;
  if (dryRun) {
    console.log(`[ship] would create the bucket "${BUCKET}" (${BUCKET_REGION})`);
    return false;
  }
  const created = await railwayJson(['bucket', 'create', BUCKET, '--region', BUCKET_REGION, '--json']);
  if (created.name !== BUCKET) await railway(['bucket', 'rename', '--bucket', created.id, '--name', BUCKET, '--json'], { capture: true });
  console.log(`[ship] created the bucket "${BUCKET}" (${BUCKET_REGION})`);
  return true;
}

/** Whether the bucket exists (without creating it). */
export async function hasBucket() {
  return (await railwayJson(['bucket', 'list', '--json'])).some((entry) => entry.name === BUCKET);
}

/** The bucket's S3 settings from `railway bucket credentials --json`, in the shape `download.presign()` takes. */
export async function bucketCredentials() {
  const raw = await railwayJson(['bucket', 'credentials', '--bucket', BUCKET, '--json']);
  const pick = (...names) => {
    for (const [key, value] of Object.entries(raw)) if (names.includes(key.toLowerCase().replaceAll('_', '')) && typeof value === 'string') return value;
    return fail(`railway bucket credentials returned no ${names[0]}; fields: ${Object.keys(raw).join(', ')}`);
  };
  return {
    endpoint: pick('endpoint'),
    bucket: pick('bucketname', 'bucket'),
    region: pick('region'),
    accessKeyId: pick('accesskeyid'),
    secretAccessKey: pick('secretaccesskey'),
  };
}

export const presign = (credentials, key, method = 'GET') => download.presign({ ...credentials, method, key, now: new Date(), expires: 3600 });

/** The text of `key` in the bucket, or `null` when it is not there. */
export async function readObject(credentials, key) {
  const response = await fetch(await presign(credentials, key));
  if (response.status === 404) return null;
  if (!response.ok) fail(`Reading ${key} from the bucket failed: ${response.status} ${await response.text()}`);
  return response.text();
}

/**
 * The manifest of `channel` from the bucket (`MANIFEST_KEYS`); empty before its first upload (or without credentials,
 * in a dry run before the bucket exists). Production manifests from before versioned keys (one entry per download id,
 * at the top level) come back in this shape.
 */
export async function readManifest(credentials, channel) {
  const text = credentials ? await readObject(credentials, MANIFEST_KEYS[channel]) : null;
  if (text === null) return { versions: {} };
  const manifest = JSON.parse(text);
  if (manifest.versions) return manifest;
  const versions = {};
  for (const [id, entry] of Object.entries(manifest)) (versions[entry.version] ??= {})[id] = entry;
  return { versions };
}

/** PUTs a file or a buffer to the bucket (https.request: no client timeout on long uploads). */
export async function upload(credentials, key, body) {
  const size = Buffer.isBuffer(body) ? body.length : (await stat(body)).size;
  const url = await presign(credentials, key, 'PUT');
  const contentType = CONTENT_TYPES[extname(key)] ?? 'application/octet-stream';
  await new Promise((done, reject) => {
    const req = request(url, { method: 'PUT', headers: { 'content-length': size, 'content-type': contentType } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? done() : reject(new Error(`Uploading ${key} failed: ${res.statusCode} ${text}`))));
    });
    req.on('error', reject);
    if (Buffer.isBuffer(body)) req.end(body);
    else createReadStream(body).on('error', reject).pipe(req);
  });
}

/** The generated (`*.up.railway.app`) domain of `service`, or `null`. */
export async function serviceDomain(service = SERVICE) {
  const { domains } = await railwayJson(['domain', 'list', '--service', service, '--json']);
  return domains.find((domain) => domain.type === 'service')?.domain ?? null;
}

/**
 * The generated domain of `service`, created when it has none (IaC does not declare generated domains, D-24):
 * `{ domain, created }`.
 */
export async function ensureServiceDomain(service) {
  const existing = await serviceDomain(service);
  if (existing) return { domain: existing, created: false };
  await railway(['domain', '--service', service, '--json'], { capture: true });
  return { domain: (await serviceDomain(service)) ?? fail(`Railway created no domain for the ${service} service.`), created: true };
}

export async function deploymentIds(service = SERVICE) {
  return new Set((await railwayJson(['deployment', 'list', '--service', service, '--json'])).map((deployment) => deployment.id));
}

/**
 * The installers bucket first (Railway resolves a reference variable when it is saved, so the website's
 * ${{installers.*}} references stay empty if IaC writes them before the bucket exists), then `railway config plan` on
 * .railway/railway.ts and `railway config apply` when it shows changes (not in a dry run). Destructive changes stop it:
 * the CLI asks for --confirm-destructive, which no script passes. Returns whether the bucket exists.
 */
export async function applyRailwayConfig(dryRun) {
  const bucketReady = await ensureBucket(dryRun);
  const plan = await railway(['config', 'plan', '--detailed-exit-code'], { okCodes: [0, 2] });
  if (plan.code === 2 && !dryRun) await railway(['config', 'apply', '--yes']);
  return bucketReady;
}

/** Waits until the deployment of `service` that `railway up` created (the newest one not in `before`) is live. */
export async function waitForDeployment(before, service = SERVICE) {
  const deadline = Date.now() + 10 * 60_000;
  let last = '';
  while (Date.now() < deadline) {
    const deployments = await railwayJson(['deployment', 'list', '--service', service, '--json']);
    const deployment = deployments.find((candidate) => !before.has(candidate.id));
    if (deployment) {
      if (deployment.status === 'SUCCESS') return deployment;
      if (['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED'].includes(deployment.status)) {
        fail(`Deployment ${deployment.id} ended as ${deployment.status}; see \`railway logs --deployment ${deployment.id}\`.`);
      }
      if (deployment.status !== last) console.log(`[ship] deployment ${deployment.status.toLowerCase()}`);
      last = deployment.status;
    }
    await sleep(5000);
  }
  return fail(`The deployment did not become live within 10 minutes; see \`railway deployment list --service ${service}\`.`);
}
