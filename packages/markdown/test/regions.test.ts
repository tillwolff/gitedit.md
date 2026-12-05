import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as fromMd from 'mdast-util-from-markdown';
import { applyEdits, type TextEdit } from '@gitedit/text';
import { parse, reparse, reparseRegions, type ParsedDocument } from '../src/index';

vi.mock('mdast-util-from-markdown', async (importOriginal) => {
  const m = await importOriginal<typeof import('mdast-util-from-markdown')>();
  return { ...m, fromMarkdown: vi.fn(m.fromMarkdown) };
});
const fromMarkdown = vi.mocked(fromMd.fromMarkdown);
/** Characters handed to micromark since the last `mockClear()`. */
const parsedChars = () => fromMarkdown.mock.calls.reduce((n, [t]) => n + String(t).length, 0);

/** Blocks with every construct that can change meaning at a distance (lazy lines, fences, HTML, definitions). */
const FRAGMENTS = [
  '# Heading\n',
  '## Sub *em*\n',
  'Paragraph with [ref] and [x][ref] and [^1] text.\n',
  'Lazy line\ncontinues here\n',
  '- item one\n- item two\n\n  continued\n',
  '1. one\n2. two\n',
  '> quote\nlazy\n',
  '> [!NOTE]\n> alert body\n',
  '```js\ncode()\n```\n',
  '```\nunclosed fence\n',
  '<div>\nhtml\n</div>\n',
  '<!-- comment\nstill -->\n',
  '[ref]: https://example.com "T"\n',
  '[^1]: Footnote text.\n',
  '| a | b |\n|---|---|\n| 1 | $x$ |\n',
  '$$\nx = 1\n$$\n',
  'Setext\n===\n',
  '---\n',
  ':::note\ndirective\n:::\n',
  '    indented code\n',
  '<img src="a.png">\n',
  'Plain paragraph number one.\n',
  'Plain paragraph number two.\n',
  'Plain paragraph number three.\n',
  '\n',
];

const INSERTS = ['x', ' ', '\n', '\n\n', '# ', '- ', '> ', '```', '---', '===', '[ref]: y\n', '[^1]: z\n', '$$', '<!--', '-->', '|', '[ref]', '    ', 'é'];

const docArb = fc
  .tuple(
    fc.boolean(),
    fc.array(fc.constantFrom(...FRAGMENTS), { minLength: 12, maxLength: 80 }),
    fc.array(fc.constantFrom('\n', ''), { minLength: 80, maxLength: 80 }),
  )
  .map(([fm, parts, gaps]) => (fm ? '---\ntitle: T\n---\n\n' : '') + parts.map((p, i) => p + gaps[i]).join(''));

/** 2 to 6 edits spread over the text (sorted, not overlapping). */
function spreadEdits(text: string): fc.Arbitrary<TextEdit[]> {
  const one = fc
    .tuple(fc.integer({ min: 0, max: text.length }), fc.integer({ min: 0, max: 14 }), fc.oneof(fc.constantFrom(...INSERTS), fc.constant('')))
    .map(([from, len, insert]) => ({ from, to: Math.min(text.length, from + len), insert }));
  return fc.array(one, { minLength: 2, maxLength: 6 }).map((list) => {
    const sorted = [...list].sort((a, b) => a.from - b.from);
    const out: TextEdit[] = [];
    let last = -1;
    for (const e of sorted) {
      if (e.from <= last) continue;
      out.push(e);
      last = e.to;
    }
    return out;
  });
}

function comparable(doc: ParsedDocument): unknown {
  return {
    text: doc.text,
    blocks: doc.blocks.map((b) => ({
      id: b.id,
      kind: b.kind,
      range: b.range,
      depth: b.depth,
      lang: b.lang,
      alertType: b.alertType,
      rawDetector: b.rawDetector,
    })),
    mdast: doc.mdast,
    frontMatter: doc.frontMatter,
    raw: doc.raw,
    diagnostics: doc.diagnostics,
  };
}

const section = (i: number) => `## Section ${i}\n\nParagraph ${i} with **bold** and a [link](p${i}.md).\n\n- item ${i}\n- second\n\n`;

describe('reparseRegions (several separate changes, NFR-04)', () => {
  it('equals a full parse after edits spread over the page (property)', () => {
    fc.assert(
      fc.property(
        docArb.chain((text) => fc.tuple(fc.constant(text), spreadEdits(text))),
        ([text, edits]) => {
          const prev = parse(text);
          const before = comparable(prev);
          const next = applyEdits(text, edits);
          expect(comparable(reparseRegions(prev, edits, next))).toEqual(comparable(parse(next)));
          // The previous document is never touched.
          expect(comparable(prev)).toEqual(before);
        },
      ),
      { numRuns: Number(process.env['PROP_RUNS'] ?? 1500), seed: 20261107 },
    );
  }, 300_000);

  it('parses only the blocks around each change of a long page', () => {
    const text = Array.from({ length: 2000 }, (_, i) => section(i)).join('');
    const prev = parse(text);
    const at = (s: string) => text.indexOf(s);
    const edits: TextEdit[] = [
      { from: at('Paragraph 100 with'), to: at('Paragraph 100 with') + 9, insert: 'Text' },
      { from: at('- item 1900'), to: at('- item 1900'), insert: '- new item\n' },
    ];
    const next = applyEdits(text, edits);
    fromMarkdown.mockClear();
    const doc = reparseRegions(prev, edits, next);
    const multi = parsedChars();
    expect(comparable(doc)).toEqual(comparable(parse(next)));
    fromMarkdown.mockClear();
    reparse(prev, edits, next);
    const one = parsedChars();
    // One window from the first change to the last parses 90% of the page again; two windows, a few blocks.
    expect(one).toBeGreaterThan(text.length * 0.8);
    expect(multi).toBeLessThan(2000);
  }, 60_000);

  it('a section moved down the page parses the two places, not what lies between', () => {
    const sections = Array.from({ length: 1000 }, (_, i) => section(i));
    const moved = sections.splice(200, 20);
    sections.splice(700, 0, ...moved);
    const a = Array.from({ length: 1000 }, (_, i) => section(i)).join('');
    const b = sections.join('');
    const from = a.indexOf('## Section 200\n');
    const to = a.indexOf('## Section 220\n');
    const cut = a.slice(from, to);
    const insertAt = a.indexOf('## Section 720\n');
    const edits: TextEdit[] = [
      { from, to, insert: '' },
      { from: insertAt, to: insertAt, insert: cut },
    ];
    expect(applyEdits(a, edits)).toBe(b);
    const prev = parse(a);
    fromMarkdown.mockClear();
    const doc = reparseRegions(prev, edits, b);
    const chars = parsedChars();
    expect(comparable(doc)).toEqual(comparable(parse(b)));
    expect(chars).toBeLessThan(cut.length * 1.5);
  }, 60_000);

  it('falls back to one window when the changes are close together or too many', () => {
    const text = Array.from({ length: 300 }, (_, i) => section(i)).join('');
    const prev = parse(text);
    // Every section changed: one group covering the page.
    const edits = Array.from({ length: 300 }, (_, i) => {
      const p = text.indexOf(`Paragraph ${i} with`);
      return { from: p, to: p + 9, insert: 'Text' };
    });
    const next = applyEdits(text, edits);
    expect(comparable(reparseRegions(prev, edits, next))).toEqual(comparable(parse(next)));
    // A definition moved from one place to another: the definitions changed, a full parse.
    const defs = `[r]: /x\n\n${text}See [r].\n`;
    const p2 = parse(defs);
    const moveDef: TextEdit[] = [
      { from: 0, to: 9, insert: '' },
      { from: defs.length, to: defs.length, insert: '\n[r]: /x\n' },
    ];
    const next2 = applyEdits(defs, moveDef);
    expect(comparable(reparseRegions(p2, moveDef, next2))).toEqual(comparable(parse(next2)));
  }, 60_000);
});
