/**
 * The page diff of a long page (NFR-04: a single-page rendered diff in under 1 s). The two versions of a page share
 * everything but the changed part, so the new side is not parsed on its own: it is derived from the old side's parse,
 * re-parsing only the blocks around the change (`@gitedit/markdown` `reparse`, identical to a full parse). A diff of a
 * page of 20,000 lines then costs one parse of the page instead of two. Counted, not timed (the characters handed to
 * `parse`), so the check holds on a loaded machine; and the diff must be exactly the one two full parses give.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import * as markdown from '@gitedit/markdown';
// micromark's entry as `@gitedit/markdown` resolves it (not a dependency of this package): counts what is parsed
// in every path, full parse or re-parsed windows.
import * as fromMd from '../../markdown/node_modules/mdast-util-from-markdown';
import { computePageDiff, diffMarkdown, type DiffSide } from '../src/index';

vi.mock('@gitedit/markdown', async (importOriginal) => {
  const m = await importOriginal<typeof import('@gitedit/markdown')>();
  return { ...m, parse: vi.fn(m.parse) };
});
vi.mock('../../markdown/node_modules/mdast-util-from-markdown', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../markdown/node_modules/mdast-util-from-markdown')>();
  return { ...m, fromMarkdown: vi.fn(m.fromMarkdown) };
});
const parse = vi.mocked(markdown.parse);
const fromMarkdown = vi.mocked(fromMd.fromMarkdown);
/** Characters micromark read since the last `mockClear()`. */
const microChars = (): number => fromMarkdown.mock.calls.reduce((n, [t]) => n + String(t).length, 0);

const NL = '\n';
const page = (sections: number): string =>
  [
    '# Huge',
    '',
    ...Array.from({ length: sections }, (_, i) =>
      [`## Section ${i}`, '', `Paragraph ${i} with **some** text and a [link](README.md).`, '', `- item ${i}`, '- [ref][r]', ''].join(NL),
    ),
    '[r]: https://example.com',
    '',
  ].join(NL);

/** The diff two separate full parses give (what `diffMarkdown` must equal). */
function twoParses(a: string | null, b: string | null) {
  const side = (text: string | null, rev: string): DiffSide | null => (text === null ? null : { rev, path: '', oid: '', doc: parse(text) });
  return computePageDiff(side(a, 'old'), side(b, 'new'));
}

const parsedChars = (): number => parse.mock.calls.reduce((n, [t]) => n + t.length, 0);

describe('page diff of a long page', () => {
  it('parses the page once, not once per version', () => {
    const a = page(1000);
    const b = a.replace('Paragraph 501 with', 'Paragraph 501 changed with').replace('- item 750', '- item 750 too');
    expect(a.split(NL).length).toBeGreaterThan(7_000);
    parse.mockClear();
    const d = diffMarkdown(a, b);
    expect(parsedChars()).toBeLessThanOrEqual(a.length);
    expect(d.stats).toEqual({ inserted: 0, deleted: 0, modified: 2, moved: 0 });
    // An added or a deleted page has only one version to parse.
    parse.mockClear();
    expect(diffMarkdown(null, b).stats.inserted).toBeGreaterThan(0);
    expect(diffMarkdown(a, null).stats.deleted).toBeGreaterThan(0);
    expect(parsedChars()).toBe(a.length + b.length);
  }, 120_000);

  it('changes far apart, or a moved section, parse the blocks around them, not the page between', () => {
    const a = page(1000);
    // Changes near the top and near the bottom: one window between them would parse the page a second time.
    const far = a.replace('Paragraph 5 with', 'Paragraph 5 changed with').replace('- item 990', '- item 990 too');
    // Sections 100 to 119 moved below section 800.
    const at = (s: string) => a.indexOf(s);
    const cut = a.slice(at('## Section 100\n'), at('## Section 120\n'));
    const moved = a.replace(cut, '').replace('## Section 801\n', `${cut}## Section 801\n`);
    for (const b of [far, moved]) {
      fromMarkdown.mockClear();
      const d = diffMarkdown(a, b);
      // The old version once, then a few blocks per change (the moved section itself on its new place).
      expect(microChars()).toBeLessThan(a.length + 3 * cut.length);
      expect(d).toEqual(twoParses(a, b));
    }
    expect(diffMarkdown(a, moved).stats.moved).toBeGreaterThan(0);
  }, 120_000);

  it('changes spread over a long page diff exactly as two full parses (property)', () => {
    const piece = fc.constantFrom('word', NL, `${NL}${NL}`, '- ', '> ', '```', '---', '# ', '[r]', '[r]: /x', '[^1]', '[^1]: note', '**', '|', '<div>', '<!--');
    const edit = fc.record({ at: fc.nat(), del: fc.nat(40), insert: fc.array(piece, { maxLength: 3 }).map((xs) => xs.join('')) });
    const a = `---${NL}title: T${NL}---${NL}${NL}${page(150)}`;
    fc.assert(
      fc.property(fc.array(edit, { minLength: 2, maxLength: 5 }), (edits) => {
        let b = a;
        for (const e of edits) {
          const from = e.at % (b.length + 1);
          b = b.slice(0, from) + e.insert + b.slice(Math.min(b.length, from + e.del));
        }
        expect(diffMarkdown(a, b)).toEqual(twoParses(a, b));
      }),
      { numRuns: Number(process.env['PROP_RUNS'] ?? 60), seed: 20261107 },
    );
  }, 300_000);

  it('gives the diff two full parses give', () => {
    const a = page(40);
    const b = a.replace('Paragraph 21 with', 'Paragraph 21 changed with');
    expect(diffMarkdown(a, b)).toEqual(twoParses(a, b));
    expect(diffMarkdown(a, a)).toEqual(twoParses(a, a));
  }, 60_000);

  it('shows a line holding only an HTML tag under a list item where the page has it', () => {
    // At the end of its input micromark reads `<img …>` under a list item as its own block, with a line break after
    // it as part of the item: the new side showed the image as an unchanged block outside the list.
    const a = '- Step one\n\n<img src="step1.png">\n\nMore text.\n';
    const b = '- Step one done\n<img src="step1.png">\n\nMore text.\n';
    expect(parse(b).blocks.map((x) => x.kind)).toEqual(['list', 'paragraph']);
    expect(diffMarkdown(a, b)).toEqual(twoParses(a, b));
    // The reverse at the end of a page without a final newline, with a reference link in the re-parsed part.
    const c = '[docs]: https://example.com\n\nSee [docs].\n\n- Step one\n\n<img src="step1.png">';
    const d = '[docs]: https://example.com\n\nSee [docs].\n\n- Step one done\n<img src="step1.png">';
    expect(diffMarkdown(c, d)).toEqual(twoParses(c, d));
  });

  it('keeps a link whose label matches its definition only after Unicode case folding (ß written as ss)', () => {
    // `[Straße]` is `[strasse]: …` to micromark: the diff showed the link as deleted and `Read the [Straße]` as text.
    const a = 'See the [Straße] page.\n\n# Heading\n\nMore text.\n\n[strasse]: https://example.com/strasse\n';
    const b = a.replace('See the', 'Read the');
    const d = diffMarkdown(a, b);
    expect(d).toEqual(twoParses(a, b));
    expect(d.root[0]).toMatchObject({
      detail: { tokens: expect.arrayContaining([expect.objectContaining({ op: 'equal', text: 'Straße', marks: ['link'] })]) },
    });
  });

  it('keeps a link whose definition label has a backslash escape or a character reference', () => {
    // `[my\_page]` is matched by its label as written (`my\_page`), not the decoded `my_page`: the diff showed the
    // unchanged link as deleted and `Read the [my_page]` as inserted text. `[a*b]` with `[a\*b]: …` is no link.
    for (const [ref, def, text] of [
      ['[my\\_page]', '[my\\_page]: ./my_page.md', 'my_page'],
      ['[Q&amp;A]', '[Q&amp;A]: ./faq.md', 'Q&A'],
    ] as const) {
      const a = `See the ${ref} page.\n\n# Heading\n\nMore text.\n\n${def}\n`;
      const b = a.replace('See the', 'Read the');
      const d = diffMarkdown(a, b);
      expect(d).toEqual(twoParses(a, b));
      expect(d.root[0]).toMatchObject({
        detail: { tokens: expect.arrayContaining([expect.objectContaining({ op: 'equal', text, marks: ['link'] })]) },
      });
    }
    const a = 'See the [a*b] page.\n\n# Heading\n\nMore text.\n\n[a\\*b]: ./ab.md\n';
    const b = a.replace('See the', 'Read the');
    expect(diffMarkdown(a, b)).toEqual(twoParses(a, b));
  });

  it('random edits (definitions, front matter, fences, lists) diff exactly as two full parses', () => {
    const piece = fc.constantFrom(
      'word',
      ' ',
      NL,
      `${NL}${NL}`,
      '- ',
      '1. ',
      '> ',
      '```',
      '---',
      '# ',
      '[r]',
      '[r]: /x',
      '[^1]',
      '[^1]: note',
      '[my\\_page]',
      '[my\\_page]: /x',
      '[Q&amp;A]',
      '[Q&amp;A]: /x',
      '[a*b]',
      '[a\\*b]: /x',
      '[^n\\_x]',
      '[^n\\_x]: note',
      '**',
      '|',
      '<div>',
    );
    const edit = fc.record({ at: fc.nat(), del: fc.nat(30), insert: fc.array(piece, { maxLength: 4 }).map((xs) => xs.join('')) });
    const base = fc.constantFrom(
      page(6),
      `---${NL}title: T${NL}---${NL}${NL}${page(4)}`,
      `\`\`\`${NL}code${NL}\`\`\`${NL}${NL}${page(3)}`,
      `${page(4)}[my\\_page]: /x${NL}[Q&amp;A]: /x${NL}[a\\*b]: /x${NL}${NL}[^n\\_x]: note${NL}`,
    );
    fc.assert(
      fc.property(base, fc.array(edit, { minLength: 1, maxLength: 3 }), (a, edits) => {
        let b = a;
        for (const e of edits) {
          const from = e.at % (b.length + 1);
          b = b.slice(0, from) + e.insert + b.slice(Math.min(b.length, from + e.del));
        }
        expect(diffMarkdown(a, b)).toEqual(twoParses(a, b));
        expect(diffMarkdown(a, b, { ignoreWhitespace: true })).toEqual(
          computePageDiff({ rev: 'old', path: '', oid: '', doc: parse(a) }, { rev: 'new', path: '', oid: '', doc: parse(b) }, { ignoreWhitespace: true }),
        );
      }),
      { numRuns: Number(process.env['PROP_RUNS'] ?? 200), seed: 20261107 },
    );
  }, 120_000);
});
