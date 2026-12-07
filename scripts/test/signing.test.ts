import { describe, expect, it } from 'vitest';
import { checkSignedCopy, INSTALLER_NAME, signatureLayout, signingTag } from '../lib/signing.mjs';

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

/** What signtool does: the checksum and the certificate table entry set, zero padding to 8 bytes, the table appended. */
function sign(unsigned: Buffer, tableSize = 1576): Buffer {
  const { checksum, entry } = signatureLayout(unsigned);
  const offset = Math.ceil(unsigned.length / 8) * 8;
  const signed = Buffer.concat([unsigned, Buffer.alloc(offset - unsigned.length), Buffer.alloc(tableSize, 0x5a)]);
  signed.writeUInt32LE(0x1234abcd, checksum);
  signed.writeUInt32LE(offset, entry);
  signed.writeUInt32LE(tableSize, entry + 4);
  return signed;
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

describe('names', () => {
  it('ties the draft release to its workflow run and accepts only plain installer names', () => {
    expect(signingTag(47689798285)).toBe('signing-47689798285');
    expect(() => signingTag('1; rm -rf /')).toThrow(/Not a workflow run id/);
    expect(INSTALLER_NAME.test('GitEdit.md-Setup.exe')).toBe(true);
    expect(INSTALLER_NAME.test('GitEdit.md-Beta-Setup.exe')).toBe(true);
    for (const name of ['../GitEdit.md-Setup.exe', 'GitEdit.md Setup.exe', '.exe', 'GitEdit.md-Setup.zip']) expect(INSTALLER_NAME.test(name)).toBe(false);
  });
});
