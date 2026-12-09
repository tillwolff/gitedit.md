// `node scripts/store-submit.mjs --dir <dir>` (D-53): submits the Microsoft Store packages in <dir> (the artifact of
// "Build the Microsoft Store packages", GitEdit.md-Store-x64.appx and -arm64.appx) as a new version of GitEdit.md in
// Partner Center, through the Microsoft Store submission API. The Release workflow's job "Submit to the Microsoft
// Store" runs it on Linux (it needs `zip`); docs/RELEASING.md "Microsoft Store" describes the setup.
//
// The Entra application comes from the environment: MS_STORE_TENANT_ID, MS_STORE_CLIENT_ID, MS_STORE_CLIENT_SECRET.

import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { STORE_IDENTITY } from '../apps/desktop/scripts/release-channels.mjs';
import { submitToStore } from './lib/store-submission.mjs';
import { run, runMain } from './lib/run.mjs';

runMain('store:submit', async () => {
  const { values } = parseArgs({ options: { dir: { type: 'string' } } });
  if (!values.dir) throw new Error('Usage: node scripts/store-submit.mjs --dir <folder with the .appx packages>');
  const dir = resolve(values.dir);
  const { MS_STORE_TENANT_ID: tenantId, MS_STORE_CLIENT_ID: clientId, MS_STORE_CLIENT_SECRET: clientSecret } = process.env;
  const missing = Object.entries({ MS_STORE_TENANT_ID: tenantId, MS_STORE_CLIENT_ID: clientId, MS_STORE_CLIENT_SECRET: clientSecret })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) throw new Error(`Missing ${missing.join(', ')} (docs/RELEASING.md "Microsoft Store").`);

  const fileNames = (await readdir(dir)).filter((name) => /^GitEdit\.md-Store-[a-z0-9]+\.appx$/.test(name)).sort();
  if (fileNames.length !== 2) throw new Error(`Expected the x64 and arm64 packages in ${dir}, found: ${fileNames.join(', ') || 'none'}.`);

  // Stored, not compressed: the packages are compressed already. -j puts them at the ZIP's root, where the submission's
  // file names point.
  const zipPath = join(tmpdir(), `gitedit-store-${process.pid}.zip`);
  await run('zip', ['-0', '-j', '-q', zipPath, ...fileNames.map((name) => join(dir, name))]);

  console.log(`[store:submit] GitEdit.md (${STORE_IDENTITY.storeId}): ${fileNames.join(', ')}`);
  const { id, status } = await submitToStore({
    tenantId,
    clientId,
    clientSecret,
    storeId: STORE_IDENTITY.storeId,
    zipPath,
    fileNames,
    log: (line) => console.log(`[store:submit] ${line}`),
  });
  console.log(`[store:submit] submission ${id} is in ${status}: Microsoft certifies it (usually within 1 to 3 business days) and publishes it.`);
});
