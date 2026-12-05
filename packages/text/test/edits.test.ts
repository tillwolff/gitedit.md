import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  LineIndex,
  applyEdits,
  composeEdits,
  diffToEdit,
  formatPosition,
  gitBlobOid,
  gitLineCount,
  invertEdits,
  lengthDelta,
  mapOffset,
  mapRange,
  normalizeEdits,
  sha256Hex,
  shortOid,
  type TextEdit,
} from '../src/index';

/** Arbitrary: a text plus a valid batch of edits on it. */
const textAndEdits = fc.string({ maxLength: 40 }).chain((text) =>
  fc.array(fc.tuple(fc.nat({ max: text.length }), fc.nat({ max: 4 }), fc.string({ maxLength: 5 })), { maxLength: 6 }).map((raw) => {
    const sorted = raw.map(([from, len, insert]) => ({ from, to: Math.min(text.length, from + len), insert })).sort((a, b) => a.from - b.from);
    const edits: TextEdit[] = [];
    let prevTo = 0;
    for (const e of sorted) {
      if (e.from < prevTo) continue;
      edits.push(e);
      prevTo = e.to;
    }
    return { text, edits };
  }),
);

describe('edits', () => {
  it('applies, validates and inverts', () => {
    const text = 'Hello world';
    const edits = [
      { from: 6, to: 11, insert: 'GitEdit' },
      { from: 0, to: 0, insert: '> ' },
    ];
    const out = applyEdits(text, edits);
    expect(out).toBe('> Hello GitEdit');
    expect(applyEdits(out, invertEdits(text, edits))).toBe(text);
    expect(lengthDelta(edits)).toBe(4);
    expect(() =>
      normalizeEdits([
        { from: 0, to: 3, insert: '' },
        { from: 2, to: 4, insert: '' },
      ]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => applyEdits('abc', [{ from: 2, to: 9, insert: '' }])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('maps offsets with association', () => {
    const edits = normalizeEdits([
      { from: 2, to: 2, insert: 'XX' },
      { from: 4, to: 6, insert: 'Y' },
    ]);
    expect(mapOffset(edits, 1)).toBe(1);
    expect(mapOffset(edits, 2, -1)).toBe(2);
    expect(mapOffset(edits, 2, 1)).toBe(4);
    expect(mapOffset(edits, 5, -1)).toBe(6);
    expect(mapOffset(edits, 5, 1)).toBe(7);
    expect(mapOffset(edits, 6)).toBe(7);
    expect(mapOffset(edits, 8)).toBe(9);
    expect(mapRange(edits, { from: 4, to: 6 })).toEqual({ from: 7, to: 7 });
  });

  it('inversion restores the original (property)', () => {
    fc.assert(
      fc.property(textAndEdits, ({ text, edits }) => {
        const out = applyEdits(text, edits);
        expect(applyEdits(out, invertEdits(text, edits))).toBe(text);
      }),
    );
  });

  it('composition equals sequential application (property)', () => {
    fc.assert(
      fc.property(
        textAndEdits.chain(({ text, edits }) => {
          const mid = applyEdits(text, edits);
          return textAndEditsOn(mid).map((b) => ({ text, a: edits, mid, b }));
        }),
        ({ text, a, mid, b }) => {
          const composed = composeEdits(text.length, a, b);
          expect(applyEdits(text, composed)).toBe(applyEdits(mid, b));
        },
      ),
      { numRuns: 500 },
    );
  });

  it('diffToEdit produces a single minimal hunk', () => {
    expect(diffToEdit('abcdef', 'abXYef')).toEqual([{ from: 2, to: 4, insert: 'XY' }]);
    expect(diffToEdit('same', 'same')).toEqual([]);
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect(applyEdits(a, diffToEdit(a, b))).toBe(b);
      }),
    );
  });
});

function textAndEditsOn(text: string) {
  return fc.array(fc.tuple(fc.nat({ max: text.length }), fc.nat({ max: 4 }), fc.string({ maxLength: 5 })), { maxLength: 6 }).map((raw) => {
    const sorted = raw.map(([from, len, insert]) => ({ from, to: Math.min(text.length, from + len), insert })).sort((x, y) => x.from - y.from);
    const out: TextEdit[] = [];
    let prevTo = 0;
    for (const e of sorted) {
      if (e.from < prevTo) continue;
      out.push(e);
      prevTo = e.to;
    }
    return out;
  });
}

describe('offsets', () => {
  it('converts offsets and positions', () => {
    const text = '---\ntitle: x\n---\n\n# Deploy';
    const idx = new LineIndex(text);
    expect(idx.lineCount).toBe(5);
    expect(idx.positionAt(0)).toEqual({ line: 1, column: 1 });
    expect(idx.positionAt(4)).toEqual({ line: 2, column: 1 });
    expect(idx.positionAt(3)).toEqual({ line: 1, column: 4 });
    expect(idx.offsetAt({ line: 5, column: 3 })).toBe(text.indexOf('Deploy'));
    expect(idx.offsetAt({ line: 2, column: 999 })).toBe(12);
    expect(idx.line(99)).toEqual({ number: 5, from: 18, to: text.length });
    expect(formatPosition({ line: 47, column: 2 })).toBe('Ln 47, Col 2');
    expect(gitLineCount('a\nb\n')).toBe(2);
    expect(gitLineCount('a\nb')).toBe(2);
    expect(gitLineCount('')).toBe(0);
  });

  it('positionAt and offsetAt are inverse (property)', () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom('a', '\n', 'é') }), fc.nat(), (text, n) => {
        const idx = new LineIndex(text);
        const o = n % (text.length + 1);
        expect(idx.offsetAt(idx.positionAt(o))).toBe(o);
      }),
    );
  });
});

describe('hash', () => {
  it('matches git hash-object', async () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(await gitBlobOid(new TextEncoder().encode('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(await gitBlobOid(new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    expect(shortOid('ce013625030ba8dba906f756967f9e9ca394464a')).toBe('ce01362');
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
