import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { applyEdits, type TextEdit } from '@gitedit/text';
import { buildSourceMap, parse, reparse, type ParsedDocument } from '../src/index';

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
  'para $a$ and $$b$$ and $`c`$\n',
  ':::note\ndirective\n:::\n',
  '    indented code\n',
  '<img src="a.png">\n',
  '<Foo>\n',
  '</Foo>\n',
  'See [Straße] and [ı] here.\n',
  '[strasse]: /x\n',
  '[i]: /i\n',
  'See [my\\_page], [Q&amp;A], [a*b] and [^n\\_x].\n',
  '[my\\_page]: /x\n',
  '[Q&amp;A]: /x\n',
  '[a\\*b]: /x\n',
  '[^n\\_x]: Note.\n',
  '\n',
];

const INSERTS = [
  'x',
  ' ',
  '\n',
  '\n\n',
  '# ',
  '- ',
  '> ',
  '```',
  '---',
  '===',
  '[ref]: y\n',
  '[^1]: z\n',
  '$$',
  '<!--',
  '-->',
  '|',
  '*',
  '[ref]',
  '\\',
  '    ',
  ':::',
  '<img src="a.png">',
  '<Foo>',
  '</Foo>',
  '[Straße]',
  '[ı]',
  '[my\\_page]',
  '[Q&amp;A]',
  '[a*b]',
  '[^n\\_x]',
  'é😀',
];

const docArb = fc
  .tuple(
    fc.boolean(),
    fc.array(fc.constantFrom(...FRAGMENTS), { minLength: 1, maxLength: 14 }),
    fc.array(fc.constantFrom('\n', ''), { minLength: 14, maxLength: 14 }),
  )
  .map(([fm, parts, gaps]) => (fm ? '---\ntitle: T\n---\n\n' : '') + parts.map((p, i) => p + gaps[i]).join(''));

function editsArb(text: string): fc.Arbitrary<TextEdit[]> {
  const pos = fc.integer({ min: 0, max: text.length });
  const one = fc
    .tuple(pos, fc.integer({ min: 0, max: 12 }), fc.oneof(fc.constantFrom(...INSERTS), fc.constant('')))
    .map(([from, len, insert]) => ({ from, to: Math.min(text.length, from + len), insert }));
  return fc.array(one, { minLength: 1, maxLength: 3 }).map((list) => {
    // Make the batch non-overlapping (sorted, clipped).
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

describe('reparse (incremental, block windows)', () => {
  it('equals a full parse after random edits (property)', () => {
    fc.assert(
      fc.property(
        docArb.chain((text) => fc.tuple(fc.constant(text), editsArb(text))),
        ([text, edits]) => {
          const prev = parse(text);
          const next = applyEdits(text, edits);
          const result = reparse(prev, edits, next);
          expect(comparable(result.doc)).toEqual(comparable(parse(next)));
        },
      ),
      { numRuns: 1500 },
    );
  }, 120_000);

  it('chains of edits stay exact (property)', () => {
    fc.assert(
      fc.property(docArb, fc.array(fc.tuple(fc.nat(), fc.constantFrom(...INSERTS)), { minLength: 1, maxLength: 12 }), (text, steps) => {
        let doc = parse(text);
        for (const [p, insert] of steps) {
          const at = p % (doc.text.length + 1);
          const edits = [{ from: at, to: at, insert }];
          const next = applyEdits(doc.text, edits);
          doc = reparse(doc, edits, next).doc;
          expect(comparable(doc)).toEqual(comparable(parse(next)));
        }
      }),
      { numRuns: 300 },
    );
  }, 120_000);

  it('drops a raw-syntax annotation from reused blocks when its range is gone (seed 2132413629)', () => {
    // `:::note` opens a directive that spans three blocks; typing `x` before it turns the opener into a lazy
    // paragraph line, so no raw range is left, and the reused block after the window must lose its annotation.
    const text = '```js\ncode()\n```\n\n## Sub *em*\n\n:::note<!-\n\n-\nxdirective\n:::\n\n    indented code\n\n';
    const prev = parse(text);
    expect(prev.blocks.some((b) => b.rawDetector === 'docusaurus-directive')).toBe(true);
    const at = text.indexOf('\n:::note');
    const edits = [{ from: at, to: at, insert: 'x' }];
    const next = applyEdits(text, edits);
    const res = reparse(prev, edits, next);
    expect(res.full).toBe(false);
    expect(comparable(res.doc)).toEqual(comparable(parse(next)));
    expect(res.doc.blocks.every((b) => b.rawDetector === undefined)).toBe(true);
  });

  it('starts the window only after a blank line: a block that interrupted a paragraph reads differently alone (seed -533833606)', () => {
    // `> -` right after a paragraph interrupts it, and the empty list item inside cannot: in the full parse the
    // quote holds a paragraph. Parsed on its own, `> -` holds a list. Typing before the heading below re-parsed the
    // quote as the window's first block, cut off from the paragraph, and kept the list.
    expect(parse('para\n> -\n').mdast.children[1]).toMatchObject({ type: 'blockquote', children: [{ type: 'paragraph' }] });
    expect(parse('> -\n').mdast.children[0]).toMatchObject({ type: 'blockquote', children: [{ type: 'list' }] });
    for (const text of ['---\ntitle: T\n--[ref]: y\n> -\n\n# Heading\n\n', 'para\n> -\n\n# Heading\n']) {
      const prev = parse(text);
      const at = text.indexOf('# Heading');
      const edits = [{ from: at, to: at, insert: 'x' }];
      const next = applyEdits(text, edits);
      const res = reparse(prev, edits, next);
      expect(res.full).toBe(false);
      expect(comparable(res.doc)).toEqual(comparable(parse(next)));
    }
  });

  it('parses the window with its line break: a line holding only an HTML tag reads differently at the end of the input', () => {
    // micromark reads a type-7 HTML line (`<img …>`, `<Foo>`) under a list item or quote as its own block when it is
    // the last line of its input, and as a lazy continuation line when a line break follows. The window ends before
    // that line break, so its parse split the list where the page has one list, with the same block ranges as before
    // the edit.
    expect(parse('- item\nlazy\n<img src="a.png">').blocks.map((b) => b.kind)).toEqual(['list', 'html']);
    expect(parse('- item\nlazy\n<img src="a.png">\n').blocks.map((b) => b.kind)).toEqual(['list']);
    const cases: [string, string][] = [
      ['- Step one\n\n<img src="step1.png">\n\nMore text.\n', '- Step one done\n<img src="step1.png">\n\nMore text.\n'],
      ['> Quote\n\n<Foo>\n\nMore text.\n', '> Quote x\n<Foo>\n\nMore text.\n'],
      // The reverse at the end of a page without a final newline: the helper definitions for `[docs]` gave the last
      // line a line break the page does not have.
      [
        '[docs]: https://example.com\n\nSee [docs].\n\n- Step one\n\n<img src="step1.png">',
        '[docs]: https://example.com\n\nSee [docs].\n\n- Step one done\n<img src="step1.png">',
      ],
    ];
    for (const [text, next] of cases) {
      const from = text.indexOf('\n\n<');
      const edits = [{ from, to: from + 1, insert: next.slice(from, next.indexOf('\n<')) }];
      expect(applyEdits(text, edits)).toBe(next);
      expect(comparable(reparse(parse(text), edits, next).doc)).toEqual(comparable(parse(next)));
    }
  });

  it('makes a definition known to the window when the label matches only after Unicode case folding (ß, dotless ı, ligatures)', () => {
    // micromark matches labels by `toLowerCase().toUpperCase()`: `[Straße]` is `[strasse]: …`, `[ı]` is `[i]: …`,
    // `[ﬁ]` is `[fi]: …` and `[ſ]` is `[s]: …`. Folded with `toLowerCase` only, the window text did not contain the
    // definition's label, so the window parse read the reference as text. (No `i`, `s` or `fi` in the window text.)
    for (const [ref, label] of [
      ['Straße', 'strasse'],
      ['ı', 'i'],
      ['ﬁ', 'fi'],
      ['ſ', 's'],
    ] as const) {
      const text = `See the [${ref}] page.\n\n# Top\n\nMore text.\n\n[${label}]: https://example.com/x\n`;
      const edits = [{ from: 0, to: 3, insert: 'Read' }];
      const next = applyEdits(text, edits);
      expect(parse(next).mdast.children[0]).toMatchObject({ type: 'paragraph', children: [{}, { type: 'linkReference' }, {}] });
      const res = reparse(parse(text), edits, next);
      expect(res.full).toBe(false);
      expect(comparable(res.doc)).toEqual(comparable(parse(next)));
    }
  });

  it('matches a definition outside the window by its label as written: backslash escapes and character references', () => {
    // micromark matches a reference to a definition by the label's source (`[my\_page]` is `my\_page`), while mdast's
    // `label` is the decoded text (`my_page`). The helper definitions were folded and written from the decoded label:
    // `[my\_page]` stayed text in the window, and `[a*b]` (no definition: the page defines `a\*b`) became a link.
    const cases: [ref: string, def: string, links: number][] = [
      ['[my\\_page]', '[my\\_page]: ./my_page.md', 1],
      ['[Q&amp;A]', '[Q&amp;A]: ./faq.md', 1],
      ['[caf&eacute;]', '[caf&eacute;]: ./cafe.md', 1],
      ['[a\\]b]', '[a\\]b]: ./ab.md', 1],
      ['[a*b]', '[a\\*b]: ./ab.md', 0],
      ['[café]', '[caf&eacute;]: ./cafe.md', 0],
      ['[^my\\_note]', '[^my\\_note]: The note.', 0],
      // The identifier `^x` (leading space trimmed) must not be written as a footnote definition `[^x]: …`.
      ['[ ^x]', '[ ^x]: ./x.md', 1],
    ];
    for (const [ref, def, links] of cases) {
      const text = `See the ${ref} page.\n\n# Heading\n\nMore text.\n\n${def}\n`;
      const edits = [{ from: 0, to: 3, insert: 'Read' }];
      const next = applyEdits(text, edits);
      const full = parse(next);
      expect(buildSourceMap(full).links.filter((l) => l.range.from < 30)).toHaveLength(links);
      const res = reparse(parse(text), edits, next);
      expect(res.full).toBe(false);
      expect(comparable(res.doc)).toEqual(comparable(full));
      // The open page's link index is built from this parse.
      const map = (d: ParsedDocument) => {
        const m = buildSourceMap(d);
        return { links: m.links, footnotes: m.footnotes };
      };
      expect(map(res.doc)).toEqual(map(full));
    }
  });

  it('reuses unchanged blocks and reports the window', () => {
    const text = '# A\n\npara one\n\npara two\n\npara three\n\n## B\n';
    const prev = parse(text);
    const at = text.indexOf('two') + 3;
    const edits = [{ from: at, to: at, insert: '!' }];
    const res = reparse(prev, edits, applyEdits(text, edits));
    expect(res.full).toBe(false);
    expect(res.doc.blocks[0]).toBe(prev.blocks[0]);
    expect(res.window).toEqual({ start: 1, end: 4, count: 3 });
    expect(res.changed.map((b) => res.doc.text.slice(b.range.from, b.range.to))).toEqual(['para one', 'para two!', 'para three']);
    expect(res.doc.blocks[4]!.range).toEqual({ from: prev.blocks[4]!.range.from + 1, to: prev.blocks[4]!.range.to + 1 });
    // Same-length replacement: later blocks keep their identity.
    const same = [{ from: at - 3, to: at, insert: 'TWO' }];
    const res2 = reparse(prev, same, applyEdits(text, same));
    expect(res2.doc.blocks[4]).toBe(prev.blocks[4]);
  });

  it('falls back to a full parse for definition and front matter changes', () => {
    const text = '---\ntitle: T\n---\n\nSee [a].\n\n[a]: x.md\n';
    const prev = parse(text);
    const defEdit = [{ from: text.indexOf('[a]: x'), to: text.indexOf('[a]: x') + 3, insert: '[b]' }];
    expect(reparse(prev, defEdit, applyEdits(text, defEdit)).full).toBe(true);
    const fmEdit = [{ from: 11, to: 12, insert: 'X' }];
    const res = reparse(prev, fmEdit, applyEdits(text, fmEdit));
    expect(res.full).toBe(true);
    expect(res.doc.frontMatter?.data).toEqual({ title: 'X' });
    const bodyEdit = [{ from: text.indexOf('See') + 3, to: text.indexOf('See') + 3, insert: ' also' }];
    const body = reparse(prev, bodyEdit, applyEdits(text, bodyEdit));
    expect(body.full).toBe(false);
    expect(body.doc.frontMatter).toBe(prev.frontMatter);
  });

  it('typing in a 1,000-line page re-parses a small window (report)', () => {
    const text = bigPage(1000);
    const prev = parse(text);
    const at = text.indexOf('Paragraph', text.length / 2);
    const edits = [{ from: at, to: at, insert: 'x' }];
    const next = applyEdits(text, edits);
    reparse(prev, edits, next);
    const runs = 20;
    const t0 = performance.now();
    let res = reparse(prev, edits, next);
    for (let i = 1; i < runs; i++) res = reparse(prev, edits, next);
    const ms = (performance.now() - t0) / runs;
    expect(res.full).toBe(false);
    expect(res.changed.length).toBeLessThanOrEqual(5);
    console.log(`reparse keystroke in a 1,000-line page: ${ms.toFixed(2)} ms (window ${res.changed.length} blocks, ${prev.blocks.length} blocks total)`);
    expect(ms).toBeLessThan(40);
  });
});

/** A realistic 1,000-line page: headings, paragraphs, lists, code, tables, quotes, math, links. */
export function bigPage(lines: number): string {
  const out: string[] = ['---', 'title: Big page', 'tags: [a, b]', '---', ''];
  let i = 0;
  while (out.length < lines) {
    i++;
    switch (i % 8) {
      case 0:
        out.push(`## Section ${i}`, '');
        break;
      case 1:
        out.push(
          `Paragraph ${i} with *emphasis*, **strong**, \`code\`, a [link](./page-${i}.md#part "Title") and $x_${i}^2$ math.`,
          'It wraps onto a second line with ~~strike~~ and www.example.com.',
          '',
        );
        break;
      case 2:
        out.push(`- item ${i} with [ref link][ref${i % 5}]`, `- item two`, `  - nested [x](../other/${i}.md)`, '- [ ] task', '');
        break;
      case 3:
        out.push('```ts', `const v${i} = ${i};`, 'console.log(v);', '```', '');
        break;
      case 4:
        out.push('| Col A | Col B |', '| --- | :-: |', `| ${i} | ![img](img/${i}.png) |`, '| x | y |', '');
        break;
      case 5:
        out.push('> [!NOTE]', `> Note ${i} with <kbd>Ctrl</kbd>.`, '');
        break;
      case 6:
        out.push('$$', `\\int_0^${i} f(x)\\,dx`, '$$', '');
        break;
      case 7:
        out.push(`[ref${i % 5}]: ./ref-${i % 5}.md`, '', `Paragraph ${i} footnote[^${i}].`, '', `[^${i}]: Footnote ${i}.`, '');
        break;
    }
  }
  return out.slice(0, lines).join('\n') + '\n';
}
