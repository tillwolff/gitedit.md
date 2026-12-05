import { describe, expect, it } from 'vitest';
import { quoteAt, reanchor, type Problem } from '@gitedit/checks';
import { applyEdits, diffToEdit } from '@gitedit/text';
import { reanchorThrough } from './checksAnchor';

const problemAt = (text: string, exact: string, page = 'docs/a.md'): Problem => {
  const from = text.indexOf(exact);
  const to = from + exact.length;
  return {
    id: `p-${exact}`,
    rule: 'spelling/misspelled',
    category: 'spelling',
    severity: 'warning',
    page,
    from,
    to,
    line: 1,
    column: from + 1,
    quote: quoteAt(text, from, to),
    message: `Possible misspelling: “${exact}”`,
    fixes: [{ label: 'the', edits: [{ from, to, insert: 'the' }], autofix: false }],
    actions: [],
    related: [{ page, from: from + 4, to: from + 8, message: 'Also here.' }],
  };
};

describe('reanchorThrough (FR-CHECK-03)', () => {
  const filler = 'The quick brown fox jumps over the lazy dog.\n'.repeat(80);
  const before = `# Title\n\nWe saw teh fox.\n\n${filler}Last line.\n`;
  const after = `# Title page\n\nWe saw teh fox.\n\n${filler}Last line all.\n`;
  // One hunk from the title to the last line: the problem's place falls into the replaced range.
  const coarse = diffToEdit(before, after);

  it('finds a problem near where the edits before it moved it when its place fell into a replaced range', () => {
    const p = problemAt(before, 'teh');
    expect(applyEdits(before, coarse)).toBe(after);
    // `reanchor` searches from the end of the replaced range, more than 2,000 characters away.
    expect(reanchor(p, coarse, after)).toBeNull();
    const found = reanchorThrough(p, coarse, after)!;
    expect(found).not.toBeNull();
    expect(after.slice(found.from, found.to)).toBe('teh');
    expect(found.from).toBe(after.indexOf('teh'));
    // Its fix and related range moved with it.
    expect(found.fixes[0]!.edits[0]).toEqual({ from: found.from, to: found.to, insert: 'the' });
    expect(found.related![0]!.from).toBeGreaterThanOrEqual(0);
  });

  it('a problem whose text is gone stays lost; one outside any replaced range is left to reanchor', () => {
    const gone = `# Title page\n\nWe saw the fox.\n\n${filler}Last line all.\n`;
    expect(reanchorThrough(problemAt(before, 'teh'), diffToEdit(before, gone), gone)).toBeNull();
    const p = problemAt(before, 'Last');
    const moved = reanchorThrough(p, coarse, after);
    expect(moved && after.slice(moved.from, moved.to)).toBe('Last');
    expect(reanchorThrough(p, [], before)).toBe(reanchor(p, [], before));
  });
});
