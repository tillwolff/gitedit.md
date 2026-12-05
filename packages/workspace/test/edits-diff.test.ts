import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { applyEdits, diffToEdit, mapOffset, normalizeEdits } from '@gitedit/text';
import { diffTextEdits } from '../src/edits';

/** `diffTextEdits` (re-anchoring of checks problems after changes only known as texts, FR-CHECK-03). */

/** Sorted, non-overlapping, no no-op edits. */
const isNormalized = (edits: readonly { from: number; to: number; insert: string }[]) => {
  const bad = edits.filter((e, i) => e.from > e.to || (e.from === e.to && e.insert === '') || (i > 0 && edits[i - 1]!.to > e.from));
  expect(bad).toEqual([]);
};

describe('diffTextEdits', () => {
  it('turns one text into the other with a normalized batch, never splitting a surrogate pair (property)', () => {
    const line = fc.constantFrom('# Title\n', 'Some text.\n', '\n', 'teh word\n', 'a 😀 b\n', '😀\n', 'x', '- item\n', 'Some text!\n');
    const text = fc.array(line, { maxLength: 30 }).map((l) => l.join(''));
    fc.assert(
      fc.property(text, text, (a, b) => {
        const edits = diffTextEdits(a, b);
        expect(applyEdits(a, edits)).toBe(b);
        expect(normalizeEdits(edits, a.length)).toEqual(edits);
        isNormalized(edits);
        /** An edit boundary between the two halves of a surrogate pair. */
        const splits = edits.flatMap((e) => [e.from, e.to]).filter((at) => at > 0 && at < a.length && a.charCodeAt(at) >= 0xdc00 && a.charCodeAt(at) <= 0xdfff);
        expect(splits).toEqual([]);
        expect(a !== b || edits.length === 0).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  it('also for arbitrary strings (property)', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 60 }), fc.string({ unit: 'binary', maxLength: 60 }), (a, b) => {
        const edits = diffTextEdits(a, b);
        expect(applyEdits(a, edits)).toBe(b);
        isNormalized(edits);
      }),
      { numRuns: 400 },
    );
  });

  it('keeps the text between two distant changes: offsets there map exactly (one hunk would replace it)', () => {
    const middle = Array.from({ length: 200 }, (_, i) => `Line ${i} with recieve and seperate words.\n`).join('');
    const before = `# Deploy\n\n${middle}The end teh.\n`;
    const after = `# Deploy page\n\n${middle}The end teh all.\n`;
    const edits = diffTextEdits(before, after);
    expect(edits).toEqual([
      { from: 8, to: 8, insert: ' page' },
      { from: before.length - 2, to: before.length - 2, insert: ' all' },
    ]);
    const at = before.indexOf('Line 100');
    expect(mapOffset(edits, at)).toBe(at + 5);
    // The coarse diff puts every offset in between inside its one hunk.
    expect(diffToEdit(before, after)).toHaveLength(1);
  });

  it('changed lines among equal ones: one edit per changed run, narrowed to the characters', () => {
    const before = 'a\nb\nc\nd\ne\n';
    const after = 'a\nB\nc\nd\nx\ne\n';
    expect(diffTextEdits(before, after)).toEqual([
      { from: 2, to: 3, insert: 'B' },
      { from: 8, to: 8, insert: 'x\n' },
    ]);
    expect(diffTextEdits('same', 'same')).toEqual([]);
    expect(diffTextEdits('', 'new')).toEqual([{ from: 0, to: 0, insert: 'new' }]);
    expect(diffTextEdits('old', '')).toEqual([{ from: 0, to: 3, insert: '' }]);
  });

  it('texts that differ in very many lines fall back to fewer hunks, still exact', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}\n`).join('');
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}\n`).join('');
    const edits = diffTextEdits(a, b);
    expect(applyEdits(a, edits)).toBe(b);
    expect(edits.length).toBeLessThanOrEqual(2);
  });
});
