// Signs a release's Windows installers on the GitHub Actions runner (D-52): the "Sign the installer" job of
// .github/workflows/sign.yml. Windows only, Node built-ins only (the job runs no `pnpm install`).
//
//   node scripts/sign-ci.mjs --build <dir> --out <dir>    sign the build's installers into <dir>
//   node scripts/sign-ci.mjs --logout                     end the SimplySign session (the job's last step, always)
//
// The certificate's key stays in Certum's cloud. SimplySign Desktop, Certum's own client, makes it usable for signtool
// once it is logged in with the account's email and a one-time code. The job computes that code from the secret of the
// SimplySign activation QR code, so no phone is needed. Inputs, from the `code-signing` environment, which only the
// beta and stable branches may use:
//   CERTUM_EMAIL       (secret) the SimplySign account
//   CERTUM_OTPAUTH     (secret) the activation QR code's otpauth://totp/ URI, or its base32 secret
//   CERTUM_THUMBPRINT  (variable, optional) the certificate's SHA-1 thumbprint; without it the only valid Certum
//                      code signing certificate of the account whose name is PUBLISHER
//
// It writes `signed=true` to GITHUB_OUTPUT once every installer is signed, checked by `signtool verify` and found to be
// the built one plus a signature (checkSignedCopy). Without the secrets, or when the login or signing fails, it writes
// `signed=false`, explains why and exits 0: the workflow then waits for `pnpm sign:release` on the maintainer's PC.
// Secrets are masked in the log before anything could print them; the email and the codes are never printed.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { PRODUCT_NAMES } from '../apps/desktop/scripts/release-channels.mjs';
import { loadBuild } from './lib/installer.mjs';
import { fail, run, runMain, stepper } from './lib/run.mjs';
import { INSTALLER_NAME, parseOtpauth, PUBLISHER, signFile, signtool, totp } from './lib/signing.mjs';

const step = stepper('sign');

/**
 * The SimplySign Desktop build the job installs: Certum's 64-bit English MSI, checked against this SHA-256 and for a
 * valid Asseco or Certum signature before it runs. A new version needs both lines changed (docs/RELEASING.md).
 */
const SIMPLYSIGN = {
  version: '9.4.3.90',
  sha256: 'CE2B38EF0124A574BC08E5558726099CAAC79A7C58B8D3D712F629371FE1BCB7',
};
const SIMPLYSIGN_URL = `https://files.certum.eu/software/SimplySignDesktop/Windows/${SIMPLYSIGN.version}/SimplySignDesktop-${SIMPLYSIGN.version}-64-bit-en.msi`;
const SIMPLYSIGN_EXE = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Certum', 'SimplySign Desktop', 'SimplySignDesktop.exe');

/**
 * SimplySign Desktop's settings for a runner nobody watches: no login window on start or when signtool needs the key
 * (a lost session then fails instead of hanging), no remembered account, and the certificate registered in the user's
 * store only while connected.
 */
const SIMPLYSIGN_SETTINGS = {
  ShowLoginDialogOnStart: 0,
  ShowLoginDialogOnAppRequest: 0,
  RememberLastUserName: 0,
  Autostart: 0,
  UnregisterCertificatesOnDisconnect: 1,
  RememberPINinCSP: 1,
  ForgetPINinCSPonDisconnect: 1,
  LangID: 9,
};

const CODE_SIGNING_EKU = '1.3.6.1.5.5.7.3.3';

async function output(name, value) {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/** Hides `value` in every later line of the workflow log. */
function mask(value) {
  if (value) console.log(`::add-mask::${value}`);
}

/** Runs a PowerShell script; `env` reaches it as environment variables, so nothing secret is on a command line. */
function powershell(script, env = {}) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  if (result.status !== 0) fail(`PowerShell failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

async function download(url, path) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
      if (!response.ok) fail(`HTTP ${response.status}`);
      await writeFile(path, Buffer.from(await response.arrayBuffer()));
      return;
    } catch (error) {
      if (attempt >= 3) fail(`Could not download ${url}: ${error.message}`);
      console.log(`[sign] Download attempt ${attempt} failed (${error.message}), trying again.`);
      await sleep(5000 * attempt);
    }
  }
}

async function installSimplySign() {
  if (!existsSync(SIMPLYSIGN_EXE)) {
    const msi = join(tmpdir(), `SimplySignDesktop-${SIMPLYSIGN.version}.msi`);
    await download(SIMPLYSIGN_URL, msi);
    const hash = createHash('sha256')
      .update(await readFile(msi))
      .digest('hex')
      .toUpperCase();
    if (hash !== SIMPLYSIGN.sha256)
      fail(`The SimplySign installer's SHA-256 is ${hash}, not the pinned ${SIMPLYSIGN.sha256} of version ${SIMPLYSIGN.version}.`);
    const signature = JSON.parse(
      powershell(
        '$s = Get-AuthenticodeSignature -LiteralPath $env:MSI; @{ status = [string]$s.Status; subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress',
        {
          MSI: msi,
        },
      ),
    );
    if (signature.status !== 'Valid' || !/Asseco|Certum/.test(signature.subject))
      fail(`The SimplySign installer is not validly signed by Asseco or Certum (${signature.status}, ${signature.subject}).`);
    await run('msiexec.exe', ['/i', msi, '/quiet', '/norestart', 'ALLUSERS=1', 'REBOOT=ReallySuppress'], { okCodes: [0, 3010] });
  }
  if (!existsSync(SIMPLYSIGN_EXE)) fail(`SimplySign Desktop is missing after the installation (${SIMPLYSIGN_EXE}).`);
  for (const [name, value] of Object.entries(SIMPLYSIGN_SETTINGS)) {
    await run('reg.exe', ['add', 'HKCU\\Software\\Certum\\SimplySign', '/v', name, '/t', 'REG_DWORD', '/d', String(value), '/f'], { capture: true });
  }
  console.log(`[sign] SimplySign Desktop ${SIMPLYSIGN.version} is installed.`);
}

/** The usable code signing certificates in the user's store: with a private key, valid now. */
function certificates() {
  const json = powershell(
    [
      '$now = Get-Date',
      '$list = @(Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.HasPrivateKey -and $_.NotBefore -le $now -and $_.NotAfter -gt $now } | ForEach-Object {',
      '  [pscustomobject]@{ thumbprint = $_.Thumbprint; issuer = $_.Issuer; notAfter = $_.NotAfter.ToString("yyyy-MM-dd");',
      '    name = $_.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false);',
      '    usages = @($_.EnhancedKeyUsageList | ForEach-Object { [string]$_.ObjectId }) } })',
      'ConvertTo-Json -InputObject $list -Compress -Depth 3',
    ].join('\n'),
  );
  return (JSON.parse(json || '[]') ?? []).filter((c) => c.usages.includes(CODE_SIGNING_EKU));
}

/** The certificate to sign with once SimplySign is connected, or null. */
function signingCertificate(thumbprint) {
  const found = certificates();
  if (thumbprint) return found.find((c) => c.thumbprint === thumbprint) ?? null;
  const ours = found.filter((c) => /Certum/i.test(c.issuer) && c.name === PUBLISHER);
  if (ours.length > 1)
    fail(`Several certificates of "${PUBLISHER}" are available (${ours.map((c) => c.thumbprint).join(', ')}): set the CERTUM_THUMBPRINT variable.`);
  return ours[0] ?? null;
}

async function waitForCertificate(thumbprint, seconds) {
  const until = Date.now() + seconds * 1000;
  do {
    const certificate = signingCertificate(thumbprint);
    if (certificate) return certificate;
    await sleep(2000);
  } while (Date.now() < until);
  return null;
}

/**
 * A one-time code at the start of a time step after `last`: Certum checks the code a few seconds after it is sent and
 * refuses a second try within a step whose code it already refused.
 */
async function freshCode(otp, last) {
  for (;;) {
    const now = Math.floor(Date.now() / 1000);
    const counter = Math.floor(now / otp.period);
    const left = otp.period - (now % otp.period);
    if (counter > last && left >= 20) {
      const code = totp(otp, counter);
      mask(code);
      return { code, counter };
    }
    await sleep((left + 1) * 1000);
  }
}

/** Types the account and the code into SimplySign's login window (the fallback when /autologin does not connect). */
function typeLogin(email, code) {
  powershell(
    [
      '$shell = New-Object -ComObject WScript.Shell',
      '$p = Get-Process SimplySignDesktop -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1',
      'if (-not $p) { throw "SimplySign shows no login window." }',
      '[void]$shell.AppActivate($p.Id); Start-Sleep -Milliseconds 500',
      'Set-Clipboard -Value $env:SS_EMAIL; $shell.SendKeys("^a"); $shell.SendKeys("^v"); Start-Sleep -Milliseconds 300',
      '$shell.SendKeys("{TAB}"); Start-Sleep -Milliseconds 300',
      'Set-Clipboard -Value $env:SS_CODE; $shell.SendKeys("^a"); $shell.SendKeys("^v"); Start-Sleep -Milliseconds 300',
      '$shell.SendKeys("{ENTER}"); Set-Clipboard -Value " "',
    ].join('\n'),
    { SS_EMAIL: email, SS_CODE: code },
  );
}

function stopSimplySign() {
  spawnSync('taskkill.exe', ['/im', 'SimplySignDesktop.exe', '/f'], { stdio: 'ignore' });
}

/** Logs SimplySign Desktop in; returns the certificate to sign with, or fails. */
async function login(email, otp, thumbprint) {
  let last = -1;
  // SimplySign Desktop's own unattended login: SimplySignDesktop.exe /autologin <account> <code>.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { code, counter } = await freshCode(otp, last);
    last = counter;
    console.log(`[sign] Logging in to SimplySign (attempt ${attempt}).`);
    spawn(SIMPLYSIGN_EXE, ['/autologin', email, code], { detached: true, stdio: 'ignore' }).unref();
    const certificate = await waitForCertificate(thumbprint, 45);
    if (certificate) return certificate;
  }
  // Fallback: the login window, filled in by keystrokes.
  stopSimplySign();
  await run('reg.exe', ['add', 'HKCU\\Software\\Certum\\SimplySign', '/v', 'ShowLoginDialogOnStart', '/t', 'REG_DWORD', '/d', '1', '/f'], { capture: true });
  for (let attempt = 1; attempt <= 2; attempt++) {
    console.log(`[sign] Logging in through the SimplySign window (attempt ${attempt}).`);
    spawn(SIMPLYSIGN_EXE, [], { detached: true, stdio: 'ignore' }).unref();
    await sleep(8000);
    const { code, counter } = await freshCode(otp, last);
    last = counter;
    try {
      typeLogin(email, code);
    } catch (error) {
      console.log(`[sign] ${error.message}`);
    }
    const certificate = await waitForCertificate(thumbprint, 45);
    if (certificate) return certificate;
    stopSimplySign();
  }
  fail('SimplySign did not connect: no usable certificate appeared. Check the CERTUM_EMAIL and CERTUM_OTPAUTH secrets and that the certificate is active.');
}

async function logout() {
  if (!existsSync(SIMPLYSIGN_EXE)) {
    console.log('[sign] SimplySign was not installed in this job.');
    return;
  }
  spawnSync(SIMPLYSIGN_EXE, ['/close'], { stdio: 'ignore', timeout: 15_000 });
  await sleep(3000);
  stopSimplySign();
  console.log('[sign] SimplySign session closed.');
}

async function sign(buildDir, outDir) {
  const email = process.env.CERTUM_EMAIL?.trim() ?? '';
  const secret = process.env.CERTUM_OTPAUTH?.trim() ?? '';
  mask(email);
  mask(secret);
  // No program this script starts (the installer, PowerShell, signtool) inherits the secrets; each gets only what it needs.
  delete process.env.CERTUM_EMAIL;
  delete process.env.CERTUM_OTPAUTH;
  if (!email || !secret) {
    console.log('::notice::No signing secrets in the code-signing environment: waiting for pnpm sign:release on the signing PC instead.');
    return false;
  }
  const otp = parseOtpauth(secret);
  mask(otp.base32);
  const thumbprint = process.env.CERTUM_THUMBPRINT?.replace(/\s/g, '').toUpperCase() || '';
  if (thumbprint && !/^[0-9A-F]{40}$/.test(thumbprint)) fail('The CERTUM_THUMBPRINT variable is not a SHA-1 thumbprint (40 hexadecimal characters).');

  const { record, installers } = await loadBuild(buildDir);
  const product = PRODUCT_NAMES[record.channel] ?? fail(`Unknown channel ${record.channel} in the build.`);
  for (const { path } of installers) if (!INSTALLER_NAME.test(basename(path))) fail(`Unexpected installer name ${basename(path)}.`);

  step('Install SimplySign Desktop');
  await installSimplySign();

  step('Log in');
  const certificate = await login(email, otp, thumbprint);
  console.log(`[sign] Connected: certificate ${certificate.thumbprint}, valid until ${certificate.notAfter}.`);
  if (!thumbprint) console.log(`::notice::Pin the certificate: set the variable CERTUM_THUMBPRINT=${certificate.thumbprint} in the code-signing environment.`);
  if (Date.parse(certificate.notAfter) < Date.now() + 30 * 86_400_000)
    console.log(`::warning::The code signing certificate expires on ${certificate.notAfter}: renew it at Certum.`);

  step(`Sign ${product} ${record.version}`);
  const tool = await signtool();
  await mkdir(outDir, { recursive: true });
  for (const { path } of installers) {
    const out = join(outDir, basename(path));
    await copyFile(path, out);
    await signFile(tool, ['/sha1', certificate.thumbprint], product, path, out);
    console.log(`[sign] ${basename(out)}: signed, verified, unchanged but for the signature.`);
  }
  return true;
}

async function main() {
  if (process.platform !== 'win32') fail('Signing needs Windows: signtool and SimplySign Desktop run there.');
  const { values } = parseArgs({ options: { build: { type: 'string' }, out: { type: 'string' }, logout: { type: 'boolean', default: false } } });
  if (values.logout) return logout();
  if (!values.build || !values.out) fail('Usage: node scripts/sign-ci.mjs --build <dir> --out <dir> | --logout');
  let signed = false;
  try {
    signed = await sign(resolve(values.build), resolve(values.out));
  } catch (error) {
    console.log(`::warning::Signing on the runner failed (${error.message}). The run now waits for pnpm sign:release on the signing PC.`);
  }
  await output('signed', String(signed));
}

runMain('sign', main);
