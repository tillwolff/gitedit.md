// Code signing of the Windows installers (D-52): the certificate, signtool, the one-time codes SimplySign logs in with,
// and the check that a signed installer is exactly the installer a release built plus its signature. The release
// workflows sign on their own runner (scripts/sign-ci.mjs); `pnpm sign:release` (scripts/sign-release.mjs) is the
// fallback on the maintainer's PC; both results are checked (scripts/verify-signed.mjs) before anything is published.
// Node built-ins only: the signing jobs run without `pnpm install`.

import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail, run } from './run.mjs';

/**
 * The signer Windows shows for the installers: the common name of the maintainer's Certum open source code signing
 * certificate ("Open Source Developer" and the holder's full name, as Certum issued it).
 */
export const PUBLISHER = 'Open Source Developer Till Jonathan Wolff';

/** Certum's RFC 3161 timestamp server: a timestamped signature stays valid after the certificate expires. */
export const TIMESTAMP_URL = 'http://time.certum.pl';

/** The tag name of the draft GitHub release that carries the signed installers of workflow run `runId` back to it. */
export function signingTag(runId) {
  if (!/^\d+$/.test(String(runId))) fail(`Not a workflow run id: ${runId}`);
  return `signing-${runId}`;
}

/** The file names a signed installer may have (they become paths in the workflow). */
export const INSTALLER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.exe$/;

/**
 * Where a Windows program (PE file) keeps what signing changes: the header checksum (4 bytes at `checksum`), the
 * certificate table's directory entry (8 bytes at `entry`) and the certificate table itself (`size` bytes from file
 * offset `offset`; `size` 0 when the file is unsigned).
 */
export function signatureLayout(bytes) {
  if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) fail('not a Windows program (no MZ header)');
  const pe = bytes.readUInt32LE(0x3c);
  if (pe + 24 + 2 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) fail('not a Windows program (no PE header)');
  const optional = pe + 24;
  const magic = bytes.readUInt16LE(optional);
  const directories = magic === 0x10b ? optional + 96 : magic === 0x20b ? optional + 112 : fail(`unknown optional header 0x${magic.toString(16)}`);
  if (directories + 5 * 8 > bytes.length || bytes.readUInt32LE(directories - 4) < 5) fail('no certificate table entry in the PE header');
  const entry = directories + 4 * 8;
  return { checksum: optional + 64, entry, offset: bytes.readUInt32LE(entry), size: bytes.readUInt32LE(entry + 4) };
}

/**
 * Throws unless `signed` is `unsigned` with an Authenticode signature added and nothing else changed: every byte the
 * same except the header checksum and the certificate table's entry, then at most 7 zero bytes of alignment, then the
 * certificate table up to the end of the file. Whether the signature itself is valid is Windows' check
 * (Get-AuthenticodeSignature, signtool verify).
 */
export function checkSignedCopy(unsigned, signed) {
  const before = signatureLayout(unsigned);
  if (before.size !== 0 || before.offset !== 0) fail('the built installer is already signed');
  const after = signatureLayout(signed);
  if (after.checksum !== before.checksum || after.entry !== before.entry) fail('the signed file has another PE header than the built installer');
  if (after.size === 0) fail('the file is not signed');
  if (after.offset < unsigned.length || after.offset - unsigned.length > 7 || after.offset % 8 !== 0)
    fail(`the signature does not start right after the built installer (at ${after.offset}, the installer has ${unsigned.length} bytes)`);
  if (after.offset + after.size !== signed.length) fail('the signed file has data after its signature');
  for (let i = unsigned.length; i < after.offset; i++) if (signed[i] !== 0) fail('the signed file has data between the installer and its signature');
  const skipped = (i) => (i >= before.checksum && i < before.checksum + 4) || (i >= before.entry && i < before.entry + 8);
  const head = Math.max(before.checksum + 4, before.entry + 8);
  for (let i = 0; i < head; i++) if (!skipped(i) && unsigned[i] !== signed[i]) fail(`the signed file differs from the built installer at byte ${i}`);
  if (Buffer.compare(unsigned.subarray(head), signed.subarray(head, unsigned.length)) !== 0) {
    let i = head;
    while (unsigned[i] === signed[i]) i++;
    fail(`the signed file differs from the built installer at byte ${i}`);
  }
}

/**
 * A script as powershell.exe's -EncodedCommand takes it (base64 of UTF-16LE), so its quotes and line breaks reach
 * PowerShell unchanged, whatever the command line's quoting rules.
 */
export function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** The environment for Windows PowerShell: `base` without PSModulePath (in any letter case), plus `extra`. */
export function windowsPowerShellEnv(base, extra = {}) {
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => name.toLowerCase() !== 'psmodulepath')), ...extra };
}

/**
 * Runs a script in Windows PowerShell 5.1 (powershell.exe) and returns its trimmed output; `env` reaches it as
 * environment variables, so nothing secret is on a command line (the script is passed encoded). Any error stops the
 * script and fails the call.
 * PSModulePath is left out: started from PowerShell 7 (a GitHub Actions `run:` step on Windows), it names PowerShell 7's
 * modules, which Windows PowerShell cannot load, so Get-AuthenticodeSignature and the Cert: drive were missing and
 * the script printed empty values without failing.
 */
export function windowsPowerShell(script, env = {}) {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(`$ErrorActionPreference = 'Stop'\n${script}`)],
    {
      env: windowsPowerShellEnv(process.env, env),
      encoding: 'utf8',
    },
  );
  if (result.error) fail(`Could not start Windows PowerShell: ${result.error.message}`);
  if (result.status !== 0) fail(`Windows PowerShell failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

/** signtool.exe of the Windows SDK: on the PATH, else the newest x64 one under Windows Kits (SimplySign's x64 key provider needs x64 signtool). */
export async function signtool() {
  const onPath = await run('where.exe', ['signtool'], { capture: true, okCodes: [0, 1] });
  if (onPath.code === 0) return onPath.stdout.split(/\r?\n/)[0].trim();
  const kits = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  const versions = existsSync(kits) ? (await readdir(kits)).filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name)) : [];
  for (const version of versions.toSorted((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    const path = join(kits, version, 'x64', 'signtool.exe');
    if (existsSync(path)) return path;
  }
  fail('signtool.exe was not found. Install the Windows SDK with "Windows SDK Signing Tools for Desktop Apps" (docs/RELEASING.md "Signing a release").');
}

/** signtool's arguments that pick the certificate: by SHA-1 thumbprint when given, else by the publisher's name. */
export function certificateArgs(thumbprint) {
  if (!thumbprint) return ['/n', PUBLISHER];
  const clean = thumbprint.replace(/\s/g, '').toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(clean)) fail('A certificate thumbprint is 40 hexadecimal characters (SHA-1).');
  return ['/sha1', clean];
}

/** Signs `path` in place, timestamped by Certum, then checks it with `signtool verify` and checkSignedCopy against `unsignedPath`. */
export async function signFile(tool, certificate, product, unsignedPath, path) {
  await run(tool, ['sign', ...certificate, '/fd', 'sha256', '/tr', TIMESTAMP_URL, '/td', 'sha256', '/d', product, '/du', 'https://gitedit.md', path]);
  await run(tool, ['verify', '/pa', '/tw', path]);
  checkSignedCopy(await readFile(unsignedPath), await readFile(path));
}

/** RFC 4648 base32 (the secret of an otpauth URI): letters A-Z and digits 2-7, padding and spaces ignored. */
export function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  if (!clean || /[^A-Z2-7]/.test(clean)) fail('The one-time code secret is not base32.');
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * The settings of an otpauth://totp/ URI (the SimplySign activation QR code), or of a bare base32 secret with the
 * defaults. Certum's app uses SHA-256 and 6 digits every 30 seconds; the URI says so itself.
 */
export function parseOtpauth(text) {
  const value = text.trim();
  const defaults = { algorithm: 'sha256', digits: 6, period: 30 };
  if (!value.toLowerCase().startsWith('otpauth://')) return { ...defaults, base32: value, secret: base32Decode(value) };
  let url;
  try {
    url = new URL(value);
  } catch {
    fail('The one-time code secret is not a valid otpauth:// URI.');
  }
  if (url.host.toLowerCase() !== 'totp') fail('The otpauth URI is not a time-based one (otpauth://totp/).');
  const algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toLowerCase().replace('-', '');
  if (!['sha1', 'sha256', 'sha512'].includes(algorithm)) fail(`Unknown one-time code algorithm ${algorithm}.`);
  const digits = Number(url.searchParams.get('digits') ?? 6);
  const period = Number(url.searchParams.get('period') ?? 30);
  if (![6, 7, 8].includes(digits) || !Number.isInteger(period) || period < 15 || period > 120)
    fail('Unusual one-time code digits or period in the otpauth URI.');
  const base32 = url.searchParams.get('secret') ?? '';
  return { base32, secret: base32Decode(base32), algorithm, digits, period };
}

/** The RFC 6238 one-time code of `secret` for time step `counter` (the Unix time divided by the period). */
export function totp({ secret, algorithm, digits }, counter) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hash = createHmac(algorithm, secret).update(message).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const code = (hash.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, '0');
}
