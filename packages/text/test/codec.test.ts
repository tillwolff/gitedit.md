import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ENCODING,
  applyEdits,
  decode,
  describeEncoding,
  encode,
  looksBinary,
  mapEncoding,
  normalizeLineBreaks,
  sniffCharset,
  tryDecode,
} from '../src/index';

const enc = (s: string) => new TextEncoder().encode(s);

// Generate both inputs and expected bytes independently of the codec under test.
const formats = ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be'] as const;
function fileBytes(text: string, format: (typeof formats)[number]): Uint8Array {
  if (format === 'utf-8') return enc(text);
  if (format === 'utf-8-bom') return enc('\uFEFF' + text);
  const le = Buffer.from('\uFEFF' + text, 'utf16le');
  return Uint8Array.from(format === 'utf-16le' ? le : le.swap16());
}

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
    expect(encode(d.text, d.encoding)).toEqual(le);
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x61]);
    expect(sniffCharset(be)).toEqual({ charset: 'utf-16be', bom: true });
    expect(decode(be).text).toBe('a');
  });

  it.each([
    ['truncated code unit', [0xfe, 0xff, 0]],
    ['trailing high surrogate', [0xff, 0xfe, 0x00, 0xd8]],
    ['high surrogate followed by a letter', [0xfe, 0xff, 0xd8, 0x00, 0x00, 0x61]],
    ['isolated low surrogate', [0xff, 0xfe, 0x00, 0xdc]],
  ] as const)('rejects malformed UTF-16 (%s)', (_, input) => {
    const bytes = Uint8Array.from(input);
    expect(() => decode(bytes)).toThrowError(expect.objectContaining({ code: 'ENCODING_UNSUPPORTED', details: { reason: 'invalid-utf16' } }));
    expect(tryDecode(bytes)).toBeNull();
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

  it('writes the line ending of the encoding', () => {
    const d = decode(enc('a\nb\n'));
    expect(new TextDecoder().decode(encode(d.text, { ...d.encoding, eol: '\r\n', eolOverrides: [] }))).toBe('a\r\nb\r\n');
  });

  it('moves surviving line endings and uses the dominant style for new ones in a batch (#188)', () => {
    const { text, encoding } = decode(enc('😀\r\nb\nc\rd\r\ne\r\n'));
    const edits = [
      { from: 6, to: 7, insert: '\n' }, // Replace the lone CR.
      { from: 4, to: 4, insert: '\nβ' }, // Insert immediately before the lone LF.
      { from: 0, to: 2, insert: 'a' },
    ];
    expect(encode(applyEdits(text, edits), mapEncoding(encoding, edits))).toEqual(enc('a\r\nb\r\nβ\nc\r\nd\r\ne\r\n'));
  });

  const lineBreak = fc.constantFrom('\n', '\r\n', '\r');
  const chunk = fc.string({ unit: fc.constantFrom('a', 'b', ' ', 'é', '😀', '\t', '#', '*', ' ') });
  const fileText = fc
    .array(fc.tuple(chunk, lineBreak), { maxLength: 30 })
    .chain((lines) => chunk.map((tail) => lines.map(([t, br]) => t + br).join('') + tail));

  it('round-trips byte-exactly (property)', () => {
    fc.assert(
      fc.property(fileText, fc.constantFrom(...formats), (text, format) => {
        const bytes = fileBytes(text, format);
        const d = decode(bytes);
        expect(d.text).toBe(text.replace(/\r\n?/g, '\n'));
        expect(encode(d.text, d.encoding)).toEqual(bytes);
      }),
      { numRuns: 400 },
    );
  });

  it('writes exactly the edited bytes, preserving BOM and untouched line endings (property)', () => {
    const replacement = fc.array(chunk, { maxLength: 3 }).map((lines) => lines.join('\n'));
    fc.assert(
      fc.property(fileText, fc.constantFrom(...formats), fc.nat(), fc.nat(), replacement, (text, format, a, b, insert) => {
        const bytes = fileBytes(text, format);
        const d = decode(bytes);
        // Edits never split a surrogate pair (editors guarantee this); snap to code point boundaries.
        const snap = (o: number) => (o > 0 && o < d.text.length && /[\uDC00-\uDFFF]/.test(d.text[o]!) ? o - 1 : o);
        const from = snap(Math.min(a, b) % (d.text.length + 1));
        const to = snap(Math.min(d.text.length, from + (Math.max(a, b) % 5)));
        const edits = [{ from, to, insert }];
        const edited = applyEdits(d.text, edits);
        const out = encode(edited, mapEncoding(d.encoding, edits));
        // One raw fragment per canonical UTF-16 unit, including a single fragment for each CRLF.
        const raw = text.match(/\r\n|./gs) ?? [];
        const expected = raw.slice(0, from).join('') + insert.replaceAll('\n', d.encoding.eol) + raw.slice(to).join('');
        expect(out).toEqual(fileBytes(expected, format));
      }),
      { numRuns: 300 },
    );
  });
});
