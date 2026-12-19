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
import { INSTALLER_NAME, parseOtpauth, PUBLISHER, signFile, signtool, totp, windowsPowerShell } from './lib/signing.mjs';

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
      windowsPowerShell(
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

/** The code signing certificates in the user's store that are valid now (signtool fails if SimplySign has no key for one). */
function certificates() {
  const json = windowsPowerShell(
    [
      '$now = Get-Date',
      '$list = @(Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.NotBefore -le $now -and $_.NotAfter -gt $now } | ForEach-Object {',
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

/**
 * C# for SimplySign Desktop's top-level windows (Windows PowerShell's Add-Type): their titles, sizes and the text of
 * their controls, closing one (WM_CLOSE, like its title bar's close button) and bringing one to the front.
 */
const WINDOWS_TYPE = `
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class SimplySignWindows {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public class Window { public IntPtr Handle; public string Title; public int Width; public int Height; public string Text; }
  static string TextOf(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  public static List<Window> Of(uint[] pids) {
    var ids = new HashSet<uint>(pids);
    var list = new List<Window>();
    EnumWindows((h, l) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (ids.Contains(pid) && IsWindowVisible(h)) {
        RECT r;
        GetWindowRect(h, out r);
        var text = new StringBuilder();
        EnumChildWindows(h, (c, l2) => { text.Append(TextOf(c)).Append(' '); return true; }, IntPtr.Zero);
        list.Add(new Window { Handle = h, Title = TextOf(h), Width = r.Right - r.Left, Height = r.Bottom - r.Top, Text = text.ToString() });
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static void Close(IntPtr h) { PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); }
  public static bool Focus(IntPtr h) { ShowWindow(h, 9); return SetForegroundWindow(h); }
}`;

/**
 * PowerShell that defines $windows (SimplySign Desktop's visible windows, largest first) after closing the ones that
 * offer an update (SimplySign may ask on start whether to update; its default answer is yes, and an update would
 * replace the checked installation). $closed counts them. Best effort: the log lists the windows when a login fails.
 */
const WINDOWS_SCRIPT = [
  `Add-Type -TypeDefinition @'${WINDOWS_TYPE}\n'@`,
  '$ids = [uint32[]]@(Get-Process SimplySignDesktop -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })',
  '$closed = 0',
  // An update prompt is the only window, or one smaller than the largest (the login window, whose links may say "update").
  '$all = @([SimplySignWindows]::Of($ids) | Sort-Object { $_.Width * $_.Height } -Descending)',
  '$prompts = @(if ($all.Count -eq 1) { $all } else { $all | Select-Object -Skip 1 }) | Where-Object { ($_.Title + " " + $_.Text) -match "update|new version|aktualiz|nowa wersja" }',
  'foreach ($w in $prompts) { [SimplySignWindows]::Close($w.Handle); $closed++ }',
  'if ($closed) { Start-Sleep -Milliseconds 800 }',
  // A dialog that ignores WM_CLOSE gets Escape, which answers no.
  'foreach ($w in @([SimplySignWindows]::Of($ids) | Where-Object { $h = $_.Handle; $prompts | Where-Object { $_.Handle -eq $h } })) {',
  '  $shell = New-Object -ComObject WScript.Shell; $shell.SendKeys("%"); [void][SimplySignWindows]::Focus($w.Handle); Start-Sleep -Milliseconds 300; $shell.SendKeys("{ESC}")',
  '}',
  '$windows = @([SimplySignWindows]::Of($ids) | Sort-Object { $_.Width * $_.Height } -Descending)',
].join('\n');

/** Closes SimplySign's update prompts; returns its remaining windows' titles and sizes (no control text: it can hold the email). */
function simplySignWindows() {
  try {
    const json = windowsPowerShell(
      `${WINDOWS_SCRIPT}\n@{ closed = $closed; windows = @($windows | ForEach-Object { "$($_.Title) ($($_.Width)x$($_.Height))" }) } | ConvertTo-Json -Compress`,
    );
    const { closed, windows } = JSON.parse(json);
    if (closed) console.log(`[sign] Closed ${closed} SimplySign update prompt(s).`);
    return windows ?? [];
  } catch (error) {
    console.log(`[sign] Could not list the SimplySign windows: ${error.message}`);
    return [];
  }
}

/** Waits up to `seconds` for the certificate, closing update prompts on the way; logs SimplySign's windows if none came. */
async function waitForCertificate(thumbprint, seconds) {
  const until = Date.now() + seconds * 1000;
  let nextWindowCheck = 0;
  do {
    const certificate = signingCertificate(thumbprint);
    if (certificate) return certificate;
    if (Date.now() >= nextWindowCheck) {
      simplySignWindows();
      nextWindowCheck = Date.now() + 10_000;
    }
    await sleep(2000);
  } while (Date.now() < until);
  console.log(`[sign] No certificate after ${seconds} s. SimplySign windows: ${simplySignWindows().join(', ') || 'none'}.`);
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

/**
 * Types the account and the code into SimplySign's login window (the fallback when /autologin does not connect): its
 * largest window once update prompts are closed. Pastes instead of typing, which can drop characters.
 */
function typeLogin(email, code) {
  windowsPowerShell(
    [
      WINDOWS_SCRIPT,
      'if (-not $windows.Count) { throw "SimplySign shows no window." }',
      '$shell = New-Object -ComObject WScript.Shell',
      // A key press first lets this process bring another program's window to the front.
      '$shell.SendKeys("%"); [void][SimplySignWindows]::Focus($windows[0].Handle); Start-Sleep -Milliseconds 700',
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
    if (attempt > 1) stopSimplySign();
    console.log(`[sign] Logging in to SimplySign (attempt ${attempt}).`);
    spawn(SIMPLYSIGN_EXE, ['/autologin', email, code], { detached: true, stdio: 'ignore' }).unref();
    // Connecting and registering the certificate can take a while (other projects wait up to 3 minutes).
    const certificate = await waitForCertificate(thumbprint, 120);
    if (certificate) return certificate;
  }
  // Fallback: the login window, filled in by keystrokes.
  stopSimplySign();
  await run('reg.exe', ['add', 'HKCU\\Software\\Certum\\SimplySign', '/v', 'ShowLoginDialogOnStart', '/t', 'REG_DWORD', '/d', '1', '/f'], { capture: true });
  for (let attempt = 1; attempt <= 2; attempt++) {
    console.log(`[sign] Logging in through the SimplySign window (attempt ${attempt}).`);
    spawn(SIMPLYSIGN_EXE, [], { detached: true, stdio: 'ignore' }).unref();
    await sleep(10_000);
    const { code, counter } = await freshCode(otp, last);
    last = counter;
    try {
      typeLogin(email, code);
    } catch (error) {
      console.log(`[sign] ${error.message}`);
    }
    const certificate = await waitForCertificate(thumbprint, 120);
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
