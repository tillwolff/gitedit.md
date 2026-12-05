import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ENCODING,
  decode,
  describeEncoding,
  encode,
  looksBinary,
  mapEncoding,
  normalizeLineBreaks,
  sniffCharset,
  tryDecode,
  withEol,
} from '../src/index';
import { applyEdits } from '../src/edits';

const enc = (s: string) => new TextEncoder().encode(s);
const bytesEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

describe('codec: decode', () => {
  it('keeps LF files as they are', () => {
    const d = decode(enc('# Title\n\nBody\n'));
    expect(d.text).toBe('# Title\n\nBody\n');
    expect(d.encoding).toEqual({ charset: 'utf-8', bom: false, eol: '\n', eolOverrides: [] });
  });

  it('normalizes CRLF and strips the BOM', () => {
    const d = decode(new Uint8Array([0xef, 0xbb, 0xbf, ...enc('a\r\nb\r\n')]));
    expect(d.text).toBe('a\nb\n');
    expect(d.encoding).toMatchObject({ bom: true, eol: '\r\n', eolOverrides: [] });
    expect(describeEncoding(d.encoding)).toEqual({ eolLabel: 'CRLF', encodingLabel: 'UTF-8 BOM' });
  });

  it('records per-line overrides for mixed endings', () => {
    const d = decode(enc('a\r\nb\nc\r\nd\re'));
    expect(d.text).toBe('a\nb\nc\nd\ne');
    expect(d.encoding.eol).toBe('\r\n');
    expect(d.encoding.eolOverrides).toEqual([
      { offset: 3, eol: '\n' },
      { offset: 7, eol: '\r' },
    ]);
    expect(describeEncoding(d.encoding).eolLabel).toBe('Mixed');
  });

  it('uses defaultEol for files without line breaks', () => {
    expect(decode(enc('one line'), { defaultEol: '\r\n' }).encoding.eol).toBe('\r\n');
    expect(decode(enc('')).encoding).toEqual(DEFAULT_ENCODING);
  });

  it('rejects invalid UTF-8 and binary content', () => {
    expect(() => decode(new Uint8Array([0x61, 0xff, 0x62]))).toThrowError(expect.objectContaining({ code: 'ENCODING_UNSUPPORTED' }));
    expect(() => decode(new Uint8Array([0x61, 0x00, 0x62]))).toThrowError(expect.objectContaining({ code: 'ENCODING_UNSUPPORTED' }));
    expect(tryDecode(new Uint8Array([0xc3]))).toBeNull();
    expect(looksBinary(new Uint8Array([1, 0, 2]))).toBe(true);
  });

  it('handles UTF-16 with BOM', () => {
    const le = new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x0d, 0x00, 0x0a, 0x00, 0x62, 0x00]);
    const d = decode(le);
    expect(d.text).toBe('a\nb');
    expect(d.encoding).toMatchObject({ charset: 'utf-16le', bom: true, eol: '\r\n' });
    expect(bytesEqual(encode(d.text, d.encoding), le)).toBe(true);
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x61]);
    expect(sniffCharset(be)).toEqual({ charset: 'utf-16be', bom: true });
    expect(decode(be).text).toBe('a');
  });

  it('does not take UTF-32 with a BOM for UTF-16 (FR-EDIT-16)', () => {
    // UTF-32LE's BOM starts like UTF-16LE's; read as UTF-16 its text had a NUL after every character, and edits were
    // written into it in UTF-16. git on Linux writes it so for `working-tree-encoding=UTF-32`.
    const le = new Uint8Array([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0, 0x0a, 0, 0, 0]);
    expect(sniffCharset(le)).toEqual({ charset: 'utf-32le', bom: true });
    expect(() => decode(le)).toThrowError(expect.objectContaining({ code: 'ENCODING_UNSUPPORTED', details: { reason: 'utf-32' } }));
    expect(tryDecode(le)).toBeNull();
    const be = new Uint8Array([0, 0, 0xfe, 0xff, 0, 0, 0, 0x61]);
    expect(sniffCharset(be)).toEqual({ charset: 'utf-32be', bom: true });
    expect(() => decode(be)).toThrowError(expect.objectContaining({ code: 'ENCODING_UNSUPPORTED', details: { reason: 'utf-32' } }));
  });
});

describe('codec: encode', () => {
  it('refuses canonical text with \\r', () => {
    expect(() => encode('a\r\nb', DEFAULT_ENCODING)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(normalizeLineBreaks('a\r\nb\rc\n')).toBe('a\nb\nc\n');
  });

  it('withEol converts line endings', () => {
    const d = decode(enc('a\nb\n'));
    expect(new TextDecoder().decode(encode(d.text, withEol(d.encoding, '\r\n')))).toBe('a\r\nb\r\n');
  });

  const lineBreak = fc.constantFrom('\n', '\r\n', '\r');
  const chunk = fc.string({ unit: fc.constantFrom('a', 'b', ' ', 'é', '😀', '\t', '#', '*', ' ') });
  const fileText = fc
    .array(fc.tuple(chunk, lineBreak), { maxLength: 30 })
    .chain((lines) => chunk.map((tail) => lines.map(([t, br]) => t + br).join('') + tail));

  it('round-trips byte-exactly (property)', () => {
    fc.assert(
      fc.property(fileText, fc.boolean(), (text, bom) => {
        const body = enc(text);
        const bytes = bom ? new Uint8Array([0xef, 0xbb, 0xbf, ...body]) : body;
        const d = decode(bytes);
        expect(d.text.includes('\r')).toBe(false);
        expect(bytesEqual(encode(d.text, d.encoding), bytes)).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  it('keeps bytes outside an edit unchanged (property)', () => {
    fc.assert(
      fc.property(fileText, fc.nat(), fc.nat(), chunk, (text, a, b, insert) => {
        const bytes = enc(text);
        const d = decode(bytes);
        // Edits never split a surrogate pair (editors guarantee this); snap to code point boundaries.
        const snap = (o: number) => (o > 0 && o < d.text.length && /[\uDC00-\uDFFF]/.test(d.text[o]!) ? o - 1 : o);
        const from = snap(Math.min(a, b) % (d.text.length + 1));
        const to = snap(Math.min(d.text.length, from + (Math.max(a, b) % 5)));
        const edits = [{ from, to, insert }];
        const edited = applyEdits(d.text, edits);
        const out = new TextDecoder().decode(encode(edited, mapEncoding(d.encoding, edits)));
        // Everything before the edit start and after the edit end is byte-identical to the original.
        const original = text;
        const prefixCanon = d.text.slice(0, from);
        const suffixCanon = d.text.slice(to);
        const origPrefix = new TextDecoder().decode(encode(prefixCanon, d.encoding));
        expect(out.startsWith(origPrefix)).toBe(true);
        const origSuffixBytes = original.slice(original.length - rawLengthOfSuffix(original, suffixCanon));
        expect(out.endsWith(origSuffixBytes)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

/** Length in the raw (non-canonical) text of the canonical suffix `suffix`. */
function rawLengthOfSuffix(raw: string, suffix: string): number {
  // Walk backwards over raw, consuming canonical chars; a canonical '\n' consumes '\n', '\r\n' or '\r'.
  let i = raw.length;
  for (let k = suffix.length - 1; k >= 0; k--) {
    if (suffix[k] === '\n') {
      if (raw[i - 1] === '\n' && raw[i - 2] === '\r') i -= 2;
      else i -= 1;
    } else i -= 1;
  }
  return raw.length - i;
}
