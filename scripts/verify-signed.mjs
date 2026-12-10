// The release workflows' check of the signed installers (D-52), on a Windows runner, before anything is published:
//
//   node scripts/verify-signed.mjs --build <dir> --signed <dir>
//
// <dir> of --build is the build job's artifact (`pnpm ship --build-only`), --signed the installers `pnpm sign:release`
// signed on the maintainer's PC. For each installer of the build it checks that the signed one is exactly the built one
// plus a signature (checkSignedCopy) and that Windows accepts the signature: valid, timestamped and made by PUBLISHER.
// Then it puts the signed installers into the build folder, which `pnpm ship --from` publishes (it recomputes the
// blockmaps and update info from them).

import { spawnSync } from 'node:child_process';
import { copyFile, readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadBuild } from './lib/installer.mjs';
import { fail, runMain } from './lib/run.mjs';
import { checkSignedCopy, INSTALLER_NAME, PUBLISHER } from './lib/signing.mjs';

/** Windows' own verdict on the file's Authenticode signature (PowerShell's Get-AuthenticodeSignature). */
function authenticode(path) {
  const script = [
    '$s = Get-AuthenticodeSignature -LiteralPath $env:SIGNED_FILE',
    '$signer = if ($s.SignerCertificate) { $s.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) } else { $null }',
    '[pscustomobject]@{ status = [string]$s.Status; message = $s.StatusMessage; signer = $signer; timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress',
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, SIGNED_FILE: path },
    encoding: 'utf8',
  });
  if (result.status !== 0) fail(`Get-AuthenticodeSignature failed for ${path}:\n${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout.trim());
}

async function main() {
  if (process.platform !== 'win32') fail('This check needs Windows (Get-AuthenticodeSignature).');
  const { values } = parseArgs({ options: { build: { type: 'string' }, signed: { type: 'string' } } });
  if (!values.build || !values.signed) fail('Usage: node scripts/verify-signed.mjs --build <dir> --signed <dir>');
  const { record, installers } = await loadBuild(resolve(values.build));
  const signedDir = resolve(values.signed);
  const expected = installers.map(({ path }) => basename(path)).sort();
  const received = (await readdir(signedDir)).sort();
  if (received.join('\n') !== expected.join('\n')) fail(`Expected the signed installers ${expected.join(', ')}, got ${received.join(', ') || 'none'}.`);

  for (const name of expected) {
    if (!INSTALLER_NAME.test(name)) fail(`Unexpected installer name ${name}.`);
    const built = join(resolve(values.build), name);
    const signed = join(signedDir, name);
    try {
      checkSignedCopy(await readFile(built), await readFile(signed));
    } catch (error) {
      fail(`${name}: ${error.message}.`);
    }
    const verdict = authenticode(signed);
    if (verdict.status !== 'Valid') fail(`${name}: Windows does not accept the signature (${verdict.status}: ${verdict.message}).`);
    if (verdict.signer !== PUBLISHER) fail(`${name}: signed by "${verdict.signer}", not "${PUBLISHER}".`);
    if (!verdict.timestamped) fail(`${name}: the signature has no timestamp, so it would stop being valid when the certificate expires.`);
    console.log(`[verify-signed] ${name}: the built installer, signed by "${verdict.signer}", timestamped.`);
  }
  for (const name of expected) await copyFile(join(signedDir, name), join(resolve(values.build), name));
  console.log(`[verify-signed] ${record.channel} ${record.version}: the signed installers replace the built ones in ${values.build}.`);
}

runMain('verify-signed', main);
