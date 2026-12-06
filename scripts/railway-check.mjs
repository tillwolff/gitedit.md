// `pnpm railway:check` (D-47): whether this machine, or a GitHub Actions job with a Railway token, can do what
// `pnpm ship` needs on Railway, without changing anything: read the project, the installers bucket and its credentials,
// both channels' manifests, and plan .railway/railway.ts. The "Railway check" workflow runs it to test a new token.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BUCKET, bucketCredentials, hasBucket, railway, railwayProject, readManifest } from './lib/railway.mjs';
import { CHANNELS, newestFirst } from './lib/release.mjs';
import { checkNode, pnpm, root, runMain } from './lib/run.mjs';

runMain('railway:check', async () => {
  await checkNode();
  const project = await railwayProject();
  console.log(`[railway:check] project ${project.name}`);
  if (!(await hasBucket())) throw new Error(`The bucket "${BUCKET}" is missing (pnpm ship creates it on the first release).`);
  const credentials = await bucketCredentials();
  console.log(`[railway:check] bucket "${BUCKET}": credentials readable`);
  for (const channel of CHANNELS) {
    const newest = newestFirst(await readManifest(credentials, channel))[0];
    console.log(`[railway:check] ${channel}: newest published ${newest ?? 'none'}`);
  }
  if (!existsSync(join(root, '.railway/node_modules/railway'))) await pnpm(['--dir', '.railway', 'install', '--frozen-lockfile']);
  const plan = await railway(['config', 'plan', '--detailed-exit-code'], { okCodes: [0, 2] });
  console.log(`[railway:check] .railway/railway.ts: ${plan.code === 2 ? 'changes pending (pnpm ship applies them)' : 'up to date'}`);
  console.log('[railway:check] done: pnpm ship can reach everything it needs.');
});
