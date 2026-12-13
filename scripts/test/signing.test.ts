import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  authenticodeProblem,
  base32Decode,
  certificateArgs,
  checkSignedCopy,
  encodePowerShell,
  INSTALLER_NAME,
  installerSignatureProblems,
  parseOtpauth,
  PUBLISHER,
  signatureLayout,
  signatureProblem,
  signingTag,
  totp,
  windowsPowerShellEnv,
} from '../lib/signing.mjs';

/**
 * The check that a signed installer is the built one plus its signature (D-52): what `pnpm sign:release` and the
 * release workflows' "Check the signature" job run before anything is published.
 */

const PE = 0x80;

/** A minimal Windows program: MZ header, PE header, an optional header (PE32 or PE32+) with 16 directories, then `body` bytes. */
function program(kind: 'pe32' | 'pe32+' = 'pe32', body = 1001): Buffer {
  const optional = PE + 24;
  const headers = optional + (kind === 'pe32' ? 96 : 112) + 16 * 8;
  const bytes = Buffer.alloc(headers + body);
  bytes.write('MZ', 0, 'latin1');
  bytes.writeUInt32LE(PE, 0x3c);
  bytes.writeUInt32LE(0x4550, PE);
  bytes.writeUInt16LE(kind === 'pe32' ? 0x10b : 0x20b, optional);
  bytes.writeUInt32LE(16, optional + (kind === 'pe32' ? 92 : 108));
  for (let i = headers; i < bytes.length; i++) bytes[i] = (i * 31) % 251;
  return bytes;
}

/**
 * What signtool does: the checksum and the certificate table entry set, zero padding to 8 bytes, the table appended
 * (`table`: its bytes, or a size for filler bytes that are no signature).
 */
function sign(unsigned: Buffer, table: number | Buffer = 1576): Buffer {
  const { checksum, entry } = signatureLayout(unsigned);
  const offset = Math.ceil(unsigned.length / 8) * 8;
  const bytes = typeof table === 'number' ? Buffer.alloc(table, 0x5a) : table;
  const signed = Buffer.concat([unsigned, Buffer.alloc(offset - unsigned.length), bytes]);
  signed.writeUInt32LE(0x1234abcd, checksum);
  signed.writeUInt32LE(offset, entry);
  signed.writeUInt32LE(bytes.length, entry + 4);
  return signed;
}

/** DER of the OIDs a timestamp is filed under: RFC 3161 (`signtool /tr`) and the older countersignature (`signtool /t`). */
const RFC3161_OID = Buffer.from('060a2b060104018237030301', 'hex');
const COUNTERSIGNATURE_OID = Buffer.from('06092a864886f70d010906', 'hex');

/**
 * A certificate table as signtool writes it: WIN_CERTIFICATE (length, revision 2.0, type PKCS_SIGNED_DATA) around
 * stand-in PKCS #7 bytes holding the signer's name and, unless `timestamp` is null, a timestamp's OID; padded to 8 bytes.
 */
function authenticodeTable({ signer = PUBLISHER, timestamp = RFC3161_OID as Buffer | null, revision = 0x0200, type = 0x0002 } = {}): Buffer {
  const content = Buffer.concat([
    Buffer.from('3082', 'hex'),
    Buffer.alloc(40, 0x11),
    Buffer.from(`CN=${signer}`, 'utf8'),
    timestamp ?? Buffer.alloc(0),
    Buffer.alloc(33, 0x22),
  ]);
  const header = Buffer.alloc(8);
  header.writeUInt32LE(8 + content.length, 0);
  header.writeUInt16LE(revision, 4);
  header.writeUInt16LE(type, 6);
  const table = Buffer.concat([header, content]);
  return Buffer.concat([table, Buffer.alloc((8 - (table.length % 8)) % 8)]);
}

describe('signatureLayout', () => {
  it('finds the checksum and the certificate table entry of PE32 and PE32+ programs', () => {
    expect(signatureLayout(program('pe32'))).toEqual({ checksum: PE + 24 + 64, entry: PE + 24 + 96 + 32, offset: 0, size: 0 });
    expect(signatureLayout(program('pe32+'))).toEqual({ checksum: PE + 24 + 64, entry: PE + 24 + 112 + 32, offset: 0, size: 0 });
    const signed = sign(program());
    expect(signatureLayout(signed)).toEqual({ ...signatureLayout(program()), offset: Math.ceil(program().length / 8) * 8, size: 1576 });
  });

  it('rejects what is not a Windows program', () => {
    expect(() => signatureLayout(Buffer.from('not a program at all, just some text that is long enough to have a header'))).toThrow(/no MZ header/);
    const noPe = program();
    noPe.writeUInt32LE(0, PE);
    expect(() => signatureLayout(noPe)).toThrow(/no PE header/);
  });
});

describe('checkSignedCopy', () => {
  it('accepts the built installer plus a signature, whatever the alignment', () => {
    for (const body of [1000, 1001, 1007])
      for (const kind of ['pe32', 'pe32+'] as const) {
        const unsigned = program(kind, body);
        expect(() => checkSignedCopy(unsigned, sign(unsigned))).not.toThrow();
      }
  });

  it('rejects a signed file whose content changed anywhere', () => {
    const unsigned = program();
    for (const at of [2, PE + 30, unsigned.length - 1]) {
      const signed = sign(unsigned);
      signed[at] ^= 1;
      expect(() => checkSignedCopy(unsigned, signed)).toThrow(/differs from the built installer at byte/);
    }
  });

  it('rejects an unsigned file, an installer that was already signed, and data around the signature', () => {
    const unsigned = program();
    expect(() => checkSignedCopy(unsigned, Buffer.from(unsigned))).toThrow(/not signed/);
    expect(() => checkSignedCopy(sign(unsigned), sign(unsigned))).toThrow(/already signed/);
    expect(() => checkSignedCopy(unsigned, Buffer.concat([sign(unsigned), Buffer.from([0])]))).toThrow(/data after its signature/);
    const padded = sign(unsigned);
    padded[unsigned.length] = 1;
    expect(() => checkSignedCopy(unsigned, padded)).toThrow(/between the installer and its signature/);
    const appended = Buffer.concat([unsigned, Buffer.alloc(64, 7)]);
    expect(() => checkSignedCopy(unsigned, sign(appended))).toThrow(/does not start right after the built installer/);
  });
});

describe('signatureProblem (pnpm ship publishes only signed Windows installers, T34)', () => {
  it('accepts an installer signed by the publisher with a timestamp, in either form', () => {
    expect(signatureProblem(sign(program(), authenticodeTable()))).toBeNull();
    expect(signatureProblem(sign(program('pe32+'), authenticodeTable({ timestamp: COUNTERSIGNATURE_OID })))).toBeNull();
  });

  it('refuses an unsigned installer and what is not a Windows program', () => {
    expect(signatureProblem(program())).toBe('it is not signed');
    expect(signatureProblem(Buffer.from('#!/bin/sh\necho this is no installer, but long enough to have a header of sorts\n'))).toMatch(/not a Windows program/);
  });

  it('refuses another signer and a signature without a timestamp', () => {
    expect(signatureProblem(sign(program(), authenticodeTable({ signer: 'Someone Else' })))).toBe(`it is not signed by "${PUBLISHER}"`);
    expect(signatureProblem(sign(program(), authenticodeTable({ timestamp: null })))).toMatch(/has no timestamp/);
  });

  it('refuses a certificate table that holds no Authenticode signature or lies outside the file', () => {
    expect(signatureProblem(sign(program()))).toBe('its certificate table is damaged');
    expect(signatureProblem(sign(program(), authenticodeTable({ revision: 0x0100 })))).toBe('its certificate table holds no Authenticode signature');
    expect(signatureProblem(sign(program(), authenticodeTable({ type: 0x0001 })))).toBe('its certificate table holds no Authenticode signature');
    const cut = sign(program(), authenticodeTable());
    expect(signatureProblem(cut.subarray(0, cut.length - 8))).toBe('its certificate table lies outside the file');
    const long = sign(program(), authenticodeTable());
    long.writeUInt32LE(0xffff, signatureLayout(long).offset);
    expect(signatureProblem(long)).toBe('its certificate table is damaged');
  });
});

describe("authenticodeProblem (Windows' verdict)", () => {
  const valid = { status: 'Valid', message: 'Signature verified.', signer: PUBLISHER, timestamped: true };

  it('accepts a valid, timestamped signature by the publisher', () => {
    expect(authenticodeProblem(valid)).toBeNull();
  });

  it('refuses a signature Windows rejects, another signer and a missing timestamp', () => {
    expect(authenticodeProblem({ ...valid, status: 'HashMismatch', message: 'The hash does not match.' })).toBe(
      'Windows does not accept the signature (HashMismatch: The hash does not match.)',
    );
    expect(authenticodeProblem({ ...valid, signer: 'Someone Else' })).toBe(`it is signed by "Someone Else", not "${PUBLISHER}"`);
    expect(authenticodeProblem({ ...valid, timestamped: false })).toMatch(/has no timestamp/);
  });
});

describe('installerSignatureProblems', () => {
  it("names each unsigned Windows installer and leaves the other platforms' installers alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-signing-'));
    try {
      const exe = join(dir, 'GitEdit.md-Setup.exe');
      const deb = join(dir, 'gitedit-md_amd64.deb');
      await writeFile(exe, program());
      await writeFile(deb, 'not a Windows program');
      expect(await installerSignatureProblems([{ path: exe }, { path: deb }])).toEqual(['GitEdit.md-Setup.exe: it is not signed.']);
      expect(await installerSignatureProblems([{ path: deb }])).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('names', () => {
  it('ties the draft release to its workflow run and accepts only plain installer names', () => {
    expect(signingTag(47689798285)).toBe('signing-47689798285');
    expect(() => signingTag('1; rm -rf /')).toThrow(/Not a workflow run id/);
    expect(INSTALLER_NAME.test('GitEdit.md-Setup.exe')).toBe(true);
    expect(INSTALLER_NAME.test('GitEdit.md-Beta-Setup.exe')).toBe(true);
    for (const name of ['../GitEdit.md-Setup.exe', 'GitEdit.md Setup.exe', '.exe', 'GitEdit.md-Setup.zip']) expect(INSTALLER_NAME.test(name)).toBe(false);
  });
});

describe('one-time codes (SimplySign login on the runner)', () => {
  // RFC 6238 appendix B: the SHA-1 key is "12345678901234567890", the SHA-256 key the same digits to 32 bytes.
  const sha1Key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const sha256Key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA';

  it('decodes base32, ignoring case, spaces and padding', () => {
    expect(base32Decode(sha1Key).toString('latin1')).toBe('12345678901234567890');
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq==').toString('latin1')).toBe('12345678901234567890');
    expect(() => base32Decode('not base32!')).toThrow('not base32');
    expect(() => base32Decode('')).toThrow('not base32');
  });

  it('computes the RFC 6238 test codes', () => {
    const sha1 = { secret: base32Decode(sha1Key), algorithm: 'sha1', digits: 8 };
    const sha256 = { secret: base32Decode(sha256Key), algorithm: 'sha256', digits: 8 };
    expect(totp(sha1, Math.floor(59 / 30))).toBe('94287082');
    expect(totp(sha1, Math.floor(1111111109 / 30))).toBe('07081804');
    expect(totp(sha256, Math.floor(59 / 30))).toBe('46119246');
    expect(totp(sha256, Math.floor(2000000000 / 30))).toBe('90698825');
    expect(totp({ ...sha256, digits: 6 }, Math.floor(59 / 30))).toBe('119246');
  });

  it('reads an otpauth URI with its algorithm, digits and period', () => {
    const otp = parseOtpauth(`otpauth://totp/Certum:someone%40example.com?secret=${sha256Key}&issuer=Certum&algorithm=SHA256&digits=6&period=30`);
    expect(otp).toMatchObject({ base32: sha256Key, algorithm: 'sha256', digits: 6, period: 30 });
    expect(otp.secret.toString('latin1')).toBe('12345678901234567890123456789012');
    expect(parseOtpauth(`otpauth://totp/x?secret=${sha1Key}`)).toMatchObject({ algorithm: 'sha1', digits: 6, period: 30 });
  });

  it('takes a bare base32 secret with SimplySign defaults', () => {
    expect(parseOtpauth(` ${sha256Key}\n`)).toMatchObject({ base32: sha256Key, algorithm: 'sha256', digits: 6, period: 30 });
  });

  it('refuses what is not a time-based code', () => {
    expect(() => parseOtpauth(`otpauth://hotp/x?secret=${sha1Key}&counter=1`)).toThrow('time-based');
    expect(() => parseOtpauth(`otpauth://totp/x?secret=${sha1Key}&algorithm=MD5`)).toThrow('algorithm');
    expect(() => parseOtpauth(`otpauth://totp/x?secret=${sha1Key}&digits=4`)).toThrow('digits');
    expect(() => parseOtpauth('otpauth://totp/x')).toThrow('not base32');
  });
});

describe('certificateArgs', () => {
  it('picks the certificate by thumbprint or by the publisher name', () => {
    expect(certificateArgs('')).toEqual(['/n', PUBLISHER]);
    expect(certificateArgs('ab cd'.repeat(10).replace(/ /g, '') + '')).toEqual(['/sha1', 'ABCD'.repeat(10)]);
    expect(() => certificateArgs('1234')).toThrow('40 hexadecimal');
  });
});

describe('the publisher installed apps check updates against', () => {
  it('is the signer of the installers, so electron-updater accepts only installers this certificate signed (D-52)', async () => {
    // electron-builder writes it into resources/app-update.yml; electron-updater compares it with the common name of
    // the downloaded installer's valid signature and refuses the update on a mismatch or no signature.
    const yml = await readFile(new URL('../../apps/desktop/electron-builder.yml', import.meta.url), 'utf8');
    const win = yml.match(/^win:\n((?: {2}.*\n|\n)+)/m)?.[1] ?? '';
    expect(win.match(/^ {2}signtoolOptions:\n(?: {4}#.*\n)* {4}publisherName: (.+)$/m)?.[1]).toBe(PUBLISHER);
    // It only names the signer: no certificate, so electron-builder still signs nothing itself.
    expect(win).not.toMatch(/certificate(File|SubjectName|Sha1)|azureSignOptions/);
  });
});

describe('windowsPowerShellEnv', () => {
  // Regression (D-52, Beta release run 48675048923): powershell.exe started from a PowerShell 7 step inherited its
  // PSModulePath, could not load Get-AuthenticodeSignature and printed empty values.
  it('leaves out PSModulePath in any letter case and adds the extra variables', () => {
    const env = windowsPowerShellEnv({ PSModulePath: 'C:\\pwsh7', Path: 'C:\\bin', psmodulepath: 'x' }, { MSI: 'a.msi' });
    expect(env).toEqual({ Path: 'C:\\bin', MSI: 'a.msi' });
  });
});

describe('encodePowerShell', () => {
  it('is base64 of UTF-16LE, as powershell.exe -EncodedCommand expects', () => {
    // [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes('dir "a b"'))
    expect(encodePowerShell('dir "a b"')).toBe('ZABpAHIAIAAiAGEAIABiACIA');
    expect(Buffer.from(encodePowerShell("a\n'b'"), 'base64').toString('utf16le')).toBe("a\n'b'");
  });
});
