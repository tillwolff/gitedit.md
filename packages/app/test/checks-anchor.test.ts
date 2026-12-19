import { describe, expect, it } from 'vitest';
import { quoteAt, type Problem } from '@gitedit/checks';
import { applyEdits, type TextEdit } from '@gitedit/text';
import { moveKeptFixes, type KeptFix } from '../src/services/checksAnchor';

/** Fixed problems kept for an undo of their fix (B8, FR-CHECK-03): `moveKeptFixes` of `services/checksAnchor.ts`. */

function problem(text: string, from: number, to: number, id = 'p1'): Problem {
  return {
    id,
    rule: 'spelling/misspelled',
    category: 'spelling',
    severity: 'warning',
    page: 'docs/a.md',
    from,
    to,
    line: 1,
    column: from + 1,
    quote: quoteAt(text, from, to),
    message: 'm',
    fixes: [{ label: 'receive', edits: [{ from, to, insert: 'receive' }], autofix: false }],
    actions: [],
  } as Problem;
}

describe('moveKeptFixes (B8)', () => {
  /** Applies `edit` to `text` and moves `kept` through it; returns the new text and what came back. */
  const step = (kept: KeptFix<Problem>[], text: string, edit: TextEdit) => {
    const next = applyEdits(text, [edit]);
    return { text: next, back: moveKeptFixes(kept, [{ batch: [edit], text: next }]) };
  };

  it('a fix makes it lost; the undo brings it back at its place with its fix', () => {
    const text = 'We recieve it.';
    const kept: KeptFix<Problem>[] = [{ cur: problem(text, 3, 10), lost: false }];
    const fixed = step(kept, text, { from: 3, to: 10, insert: 'receive' });
    expect(fixed.back).toEqual([]);
    expect(kept[0]!.lost).toBe(true);
    // An undo known only as a minimal diff ("ei" back to "ie").
    const undone = step(kept, fixed.text, { from: 6, to: 8, insert: 'ie' });
    expect(undone.text).toBe(text);
    expect(undone.back).toMatchObject([{ from: 3, to: 10, fixes: [{ edits: [{ from: 3, to: 10 }] }] }]);
    expect(kept).toEqual([]);
  });

  it('the same word next to it is not the fixed problem (review finding)', () => {
    const text = 'I recieve and recieve it.';
    const kept: KeptFix<Problem>[] = [{ cur: problem(text, 2, 9), lost: false }];
    const fixed = step(kept, text, { from: 2, to: 9, insert: 'receive' });
    expect(fixed.back).toEqual([]);
    expect(kept[0]!.lost).toBe(true);
    // Fixing and undoing the second word does not bring the first one back at the second's place.
    const second = fixed.text.lastIndexOf('recieve');
    const both = step(kept, fixed.text, { from: second, to: second + 7, insert: 'receive' });
    expect(step(kept, both.text, { from: second, to: second + 7, insert: 'recieve' }).back).toEqual([]);
    // Its own undo does.
    expect(step(kept, fixed.text, { from: 2, to: 9, insert: 'recieve' }).back).toMatchObject([{ from: 2, to: 9 }]);
  });

  it('edits elsewhere only move it; typing next to the restored text is not an undo', () => {
    const text = 'Intro.\n\nWe recieve it.';
    const kept: KeptFix<Problem>[] = [{ cur: problem(text, 11, 18), lost: false }];
    let t = step(kept, text, { from: 11, to: 18, insert: 'receive' }).text;
    const moved = step(kept, t, { from: 0, to: 0, insert: 'New. ' });
    t = moved.text;
    expect(moved.back).toEqual([]);
    // "recieved": the quote's word boundary does not hold.
    const typed = step(kept, t, { from: 16, to: 23, insert: 'recieved' });
    expect(typed.back).toEqual([]);
    expect(step(kept, typed.text, { from: 16, to: 24, insert: 'recieve' }).back).toMatchObject([{ from: 16, to: 23 }]);
  });
});
