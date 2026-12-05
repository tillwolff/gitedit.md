// @vitest-environment node
/// <reference types="node" />
/**
 * How Stage all counts git's conflict markers in a file's bytes (FR-CHECK-18, FR-GIT-01): in every encoding git may write
 * a merged file in, also those that look binary by their NUL bytes (a `working-tree-encoding` file without a BOM), and
 * without making a string of the file.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { conflictMarkerCounts } from '../../src/services/real/git';

const merged = '# Legacy\n\n<<<<<<< Updated upstream\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n';
const resolved = '# Legacy\n\nFrom Priya.\nFrom Maria.\n';
/** The marker lines the checks find in a page's text (FR-CHECK-18): seven characters or more (the `conflict-marker-size` attribute). */
const textMarkers = (text: string) => ({ open: text.match(/^<{7,}(?:[ \t\r]|$)/gm)?.length ?? 0, close: text.match(/^>{7,}(?:[ \t\r]|$)/gm)?.length ?? 0 });
const one = { open: 1, close: 1 };
const none = { open: 0, close: 0 };
/** `merged` as git writes it with the `conflict-marker-size` attribute (every marker `size` characters long). */
const mergedWithSize = (size: number) =>
  `# Legacy\n\n${'<'.repeat(size)} Updated upstream\nFrom Priya.\n${'='.repeat(size)}\nFrom Maria.\n${'>'.repeat(size)} Stashed changes\n`;

const bom = (bytes: readonly number[], body: Uint8Array) => Buffer.concat([Buffer.from(bytes), body]);
const utf16be = (text: string) => Buffer.from(text, 'utf16le').swap16();
const utf32 = (text: string, littleEndian: boolean) => {
  const points = [...text].map((c) => c.codePointAt(0)!);
  const out = Buffer.alloc(points.length * 4);
  points.forEach((p, i) => out[littleEndian ? 'writeUInt32LE' : 'writeUInt32BE'](p, i * 4));
  return out;
};
const encodings: readonly [string, (text: string) => Uint8Array][] = [
  ['UTF-8', (text) => Buffer.from(text, 'utf8')],
  ['UTF-8 with a BOM', (text) => bom([0xef, 0xbb, 0xbf], Buffer.from(text, 'utf8'))],
  ['UTF-16LE with a BOM', (text) => bom([0xff, 0xfe], Buffer.from(text, 'utf16le'))],
  ['UTF-16BE with a BOM', (text) => bom([0xfe, 0xff], utf16be(text))],
  ['UTF-16LE without a BOM', (text) => Buffer.from(text, 'utf16le')],
  ['UTF-16BE without a BOM', utf16be],
  ['UTF-32LE', (text) => utf32(text, true)],
  ['UTF-32BE', (text) => utf32(text, false)],
  // What git on Linux writes for `working-tree-encoding=UTF-32` (iconv: a BOM, then native byte order). Its BOM starts
  // like UTF-16LE's, and read as UTF-16 its text has a NUL after every character, which hid the markers.
  ['UTF-32LE with a BOM', (text) => bom([0xff, 0xfe, 0, 0], utf32(text, true))],
  ['UTF-32BE with a BOM', (text) => bom([0, 0, 0xfe, 0xff], utf32(text, false))],
];

describe('conflictMarkerCounts (FR-CHECK-18)', () => {
  it.each<[string, (text: string) => Uint8Array]>([
    ...encodings,
    ['Latin-1', (text) => Buffer.from(text.replace('Legacy', 'Caf\xe9'), 'latin1')],
    ['UTF-8 with a NUL byte, merged as text (merge attribute)', (text) => Buffer.from(`\0${text}`, 'utf8')],
  ])('finds the markers in a %s file, and none once they are gone', (_, encode) => {
    expect(conflictMarkerCounts(encode(merged))).toEqual(one);
    expect(conflictMarkerCounts(encode(resolved))).toEqual(none);
  });

  it.each(encodings)('finds a marker on the first line of a %s file, after its BOM', (_, encode) => {
    expect(conflictMarkerCounts(encode('<<<<<<< ours\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> theirs'))).toEqual(one);
  });

  // Regression: only runs of exactly seven were taken, so Stage all marked such a conflict resolved, markers and all.
  it.each(encodings.flatMap(([name, encode]) => [8, 32].map((size) => [size, name, encode] as const)))(
    'finds the markers of conflict-marker-size=%i in a %s file',
    (size, _, encode) => {
      expect(conflictMarkerCounts(encode(mergedWithSize(size)))).toEqual(one);
    },
  );

  // Regression: git's conflict-marker-size was not known, so markers shorter than seven were never found and Stage all
  // marked such a conflict resolved, markers and all.
  it.each(encodings.flatMap(([name, encode]) => [1, 3, 6, 7, 32].map((size) => [size, name, encode] as const)))(
    'with the length git writes (%i) known, finds exactly the markers of that length in a %s file',
    (size, _, encode) => {
      const labels = { ours: 'Updated upstream', theirs: 'Stashed changes' };
      expect(conflictMarkerCounts(encode(mergedWithSize(size)), undefined, size)).toEqual(one);
      expect(conflictMarkerCounts(encode(mergedWithSize(size)), labels, size)).toEqual(one);
      // Other lengths are the page's text: an example of seven-character markers, a quote, an arrow drawn with `<`.
      for (const other of [size - 1, size + 1, size + 2, 7].filter((n) => n > 0 && n !== size))
        expect(conflictMarkerCounts(encode(`${resolved}${mergedWithSize(other).slice('# Legacy\n\n'.length)}`), undefined, size)).toEqual(none);
      expect(conflictMarkerCounts(encode(resolved), undefined, size)).toEqual(none);
    },
  );

  it('with a length longer than any file (git accepts up to 2^31 - 1), finds none and builds no marker', () => {
    expect(conflictMarkerCounts(Buffer.from(merged, 'utf8'), undefined, 2 ** 31 - 1)).toEqual(none);
  });

  it('counts only lines that start with seven or more, then a space, a tab, a line break or the end', () => {
    const count = (text: string) => {
      const c = conflictMarkerCounts(Buffer.from(text, 'utf8'));
      return [c.open, c.close];
    };
    expect(count('a\r\n<<<<<<<\r\nb\r\n>>>>>>>\tother\r\n')).toEqual([1, 1]);
    expect(count('a\r<<<<<<< x\rb\r>>>>>>>')).toEqual([1, 1]);
    expect(count('<<<<<<<< eight\n>>>>>>>> eight\n')).toEqual([1, 1]);
    expect(count(`${'<'.repeat(40)}\n${'>'.repeat(40)}`)).toEqual([1, 1]);
    expect(count('<<<<<< six\n>>>>>>> seven\n')).toEqual([0, 1]);
    expect(count('<<<<<<<<x\n>>>>>>>> eight\n')).toEqual([0, 1]);
    expect(count('<<<<<<<x\n>>>>>>> seven\n')).toEqual([0, 1]);
    expect(count(' <<<<<<< indented\n>>>>>>> seven\n')).toEqual([0, 1]);
    expect(count('a <<<<<<< inside\n>>>>>>> seven\n')).toEqual([0, 1]);
    expect(count('<<<<<<< only the start\n=======\n')).toEqual([1, 0]);
    expect(count('<<<<<<< a\nA\n=======\nB\n>>>>>>> b\n\n<<<<<<< a\nC\n=======\nD\n>>>>>>> b\n')).toEqual([2, 2]);
    expect(count('')).toEqual([0, 0]);
  });

  it('counts them as the checks find them in the text, in every encoding (property)', () => {
    const text = fc.string({ unit: fc.constantFrom('<', '<', '<', '>', '>', '>', '\n', '\r', ' ', '\t', 'a', '=', 'é', '😀'), maxLength: 60 });
    const lines = fc
      .array(
        fc.oneof(
          text,
          fc.constantFrom('<<<<<<< ours', '>>>>>>> theirs', '<<<<<<<', '>>>>>>>', '=======', '<<<<<<<< ours', `${'>'.repeat(32)} theirs`, '>>>>>>>>'),
        ),
        { maxLength: 6 },
      )
      .map((parts) => parts.join('\n'));
    fc.assert(
      fc.property(lines, fc.constantFrom(...encodings), (t, [, encode]) => {
        expect(conflictMarkerCounts(encode(t))).toEqual(textMarkers(t));
      }),
      { numRuns: 2000 },
    );
  });

  // Regression: every marker line counted, so a page whose examples a merge added or dropped was told apart wrongly.
  it.each(encodings)('with git’s labels, counts only the marker lines git wrote for the conflict, in a %s file', (_, encode) => {
    const labels = { ours: 'Updated upstream', theirs: 'Stashed changes' };
    expect(conflictMarkerCounts(encode(merged), labels)).toEqual(one);
    expect(conflictMarkerCounts(encode(mergedWithSize(12)), labels)).toEqual(one);
    const example = '```text\n<<<<<<< HEAD\nOur line.\n=======\nTheir line.\n>>>>>>> feature\n<<<<<<<\n>>>>>>>\n```\n';
    expect(conflictMarkerCounts(encode(`${resolved}${example}`), labels)).toEqual(none);
    expect(conflictMarkerCounts(encode(`${example}>>>>>>> Stashed changes`), labels)).toEqual({ open: 0, close: 1 });
    expect(conflictMarkerCounts(encode(`<<<<<<< Updated upstream\r\n${example}`), labels)).toEqual({ open: 1, close: 0 });
  });

  // Regression: git adds `:<path>` to each label when the sides' paths differ (a page moved on one side), and those lines
  // did not count, so Commit all right after Sync committed both versions and git's markers.
  it.each(encodings)('with git’s labels, counts the marker lines git writes with the paths of a moved page, in a %s file', (_, encode) => {
    const labels = { ours: 'Updated upstream', theirs: 'Stashed changes' };
    const moved = merged.replace('Updated upstream', 'Updated upstream:docs/a.md').replace('Stashed changes', 'Stashed changes:docs/b.md');
    expect(conflictMarkerCounts(encode(moved), labels)).toEqual(one);
    expect(conflictMarkerCounts(encode(moved.replace(/\n/g, '\r\n')), labels)).toEqual(one);
    expect(conflictMarkerCounts(encode(mergedWithSize(9).replace('Updated upstream', 'Updated upstream:docs/über.md')), labels)).toEqual(one);
  });

  it('with git’s labels, takes a line only with the label and nothing else after the space but git’s `:<path>`', () => {
    const count = (text: string) => {
      const c = conflictMarkerCounts(Buffer.from(text, 'utf8'), { ours: 'Updated upstream', theirs: 'Stashed changes' });
      return [c.open, c.close];
    };
    expect(count('<<<<<<< Updated upstream\n>>>>>>> Stashed changes')).toEqual([1, 1]);
    expect(count('<<<<<<< Updated upstream:docs/start.md\n>>>>>>> Stashed changes:docs/getting started.md\n')).toEqual([1, 1]);
    expect(count('<<<<<<< Updated upstream :a.md\n>>>>>>> Stashed changes;a.md\n')).toEqual([0, 0]);
    expect(count('<<<<<<< Updated upstream \n>>>>>>> Stashed changes!\n')).toEqual([0, 0]);
    expect(count('<<<<<<<\tUpdated upstream\n>>>>>>>  Stashed changes\n')).toEqual([0, 0]);
    expect(count('<<<<<<< Updated\n>>>>>>> Stashed\n<<<<<<< Stashed changes\n>>>>>>> Updated upstream\n')).toEqual([0, 0]);
    expect(count(' <<<<<<< Updated upstream\nx >>>>>>> Stashed changes\n')).toEqual([0, 0]);
  });

  it('finds none in a file git merges as binary', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x3c, 0x3e, 0, 0xff]);
    expect(conflictMarkerCounts(png)).toEqual(none);
    // Seven of each, but further apart than the characters of any text encoding.
    const spread = (char: number) => [0x0a, ...Array.from({ length: 7 }, () => [char, 0, 0, 0, 0]).flat(), 0x0a];
    expect(conflictMarkerCounts(new Uint8Array([...spread(0x3c), ...spread(0x3e)]))).toEqual(none);
  });
});
