import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parse } from '@gitedit/markdown';
import { alignValue, extractProse, isVerbatim, runSourceRange, type ProseBlock, type ProseRun } from '../src/index';

/** Markdown-aware prose extraction (CONTRACTS 3.3, FR-CHECK-12). */

const blocks = (md: string, o?: Parameters<typeof extractProse>[1]): ProseBlock[] => extractProse(parse(md), o);
/** Run texts, trimmed (runs keep the spaces around excluded content). */
const runs = (md: string, o?: Parameters<typeof extractProse>[1]): string[] => blocks(md, o).flatMap((b) => b.runs.map((r) => r.text.trim()));
const allText = (md: string) => runs(md).join(' | ');

/** The source slice of every character of a run, joined: what the map points at. */
function mapped(md: string, run: ProseRun): string {
  return [...run.text].length === 0
    ? ''
    : run.map
        .slice(0, -1)
        .map((m, i) => md.slice(m, run.ends[i]))
        .join('');
}

function findRun(md: string, needle: string): ProseRun {
  const r = blocks(md)
    .flatMap((b) => b.runs)
    .find((x) => x.text.includes(needle));
  if (!r) throw new Error(`no run with ${needle}`);
  return r;
}

describe('extractProse', () => {
  it('includes paragraphs, headings, list items, quotes and table cells as blocks', () => {
    const md = '# Title\n\nPara one.\n\n- item a\n- item b\n\n> quoted text\n\n| h1 | h2 |\n| --- | --- |\n| c1 | c2 |\n';
    expect(blocks(md).map((b) => [b.kind, b.runs.map((r) => r.text).join('|')])).toEqual([
      ['heading', 'Title'],
      ['paragraph', 'Para one.'],
      ['paragraph', 'item a'],
      ['paragraph', 'item b'],
      ['paragraph', 'quoted text'],
      ['table-cell', 'h1'],
      ['table-cell', 'h2'],
      ['table-cell', 'c1'],
      ['table-cell', 'c2'],
    ]);
  });

  it('joins text across emphasis inside words with a non-contiguous map', () => {
    const md = '**Haus**tür und *gar*ten';
    const run = findRun(md, 'Haustür');
    expect(run.text).toBe('Haustür und garten');
    expect(run.map.slice(0, 7)).toEqual([2, 3, 4, 5, 8, 9, 10]);
    expect(runSourceRange(run, 0, 7)).toEqual({ from: 2, to: 11 });
    expect(isVerbatim(md, run, 0, 7)).toBe(false);
    expect(isVerbatim(md, run, 8, 11)).toBe(true);
  });

  it('turns soft line breaks into spaces mapped to the newline, and hard breaks end the run', () => {
    const md = 'one\ntwo  \nthree\\\nfour';
    const r = blocks(md)[0]!.runs;
    expect(r.map((x) => x.text)).toEqual(['one two', 'three', 'four']);
    expect(md[r[0]!.map[3]!]).toBe('\n');
  });

  it('includes link text and image alt text, but not destinations, titles, autolinks or literal URLs', () => {
    const md = 'See [the docs](x.md "Title here") and <https://a.example> and https://b.example and mail@c.example.\n\n![Alt words](i.png "img title")';
    expect(allText(md)).toBe('See the docs and | and | and | . | Alt words');
    const alt = blocks(md).find((b) => b.kind === 'image-alt')!;
    expect(mapped(md, alt.runs[0]!)).toBe('Alt words');
  });

  it('excludes inline code, inline math, raw HTML and text inside code-like HTML tags', () => {
    const md = 'Run `npm install` and $x+y$ then <b>bold</b> or <kbd>Ctrl</kbd> and <code>code()</code> end';
    expect(runs(md)).toEqual(['Run', 'and', 'then', 'bold', 'or', 'and', 'end']);
  });

  it('excludes code, math, mermaid and HTML blocks, definitions and front matter keys', () => {
    const md =
      '---\ntitle: Real title\nowner: someone\n---\n\n```js\nconst x = 1;\n```\n\n```mermaid\ngraph TD\n```\n\n$$\nx^2\n$$\n\n<div>\nhtml block\n</div>\n\n[ref]: https://example.com "Def title"\n\nBody text.\n';
    expect(blocks(md).map((b) => [b.kind, b.runs.map((r) => r.text).join('|')])).toEqual([
      ['front-matter', 'Real title'],
      ['paragraph', 'Body text.'],
    ]);
  });

  it('extracts the configured front matter keys with exact maps (plain, quoted, block scalars)', () => {
    const md = "---\ntitle: Plain title\ndescription: 'It''s quoted'\nsummary: |\n  Block line\n  two\nother: skipped\n---\n";
    const b = blocks(md);
    expect(b.map((x) => x.runs.map((r) => r.text).join('|'))).toEqual(['Plain title', "It's quoted", 'Block line two']);
    // Every non-space character maps to the same character in the source ('' maps to the first quote of the pair).
    for (const block of b)
      for (const r of block.runs)
        for (const i of [...r.text.split('').keys()].filter((k) => r.text[k] !== ' ')) expect(md.slice(r.map[i], r.ends[i])).toBe(r.text[i]);
    const block = b[2]!.runs[0]!;
    expect(md.slice(block.map[0], block.ends[block.text.length - 1])).toBe('Block line\n  two');
    expect(runs(md, { frontMatterKeys: ['other'] })).toEqual(['skipped']);
    expect(runs(md, { frontMatterKeys: [] })).toEqual([]);
  });

  it('maps HTML entities to the whole reference and backslash escapes to the escaped character', () => {
    const md = 'caf&eacute; Tom &amp; Jerry \\*not emphasis\\*';
    const run = findRun(md, 'café');
    expect(run.text).toBe('café Tom & Jerry *not emphasis*');
    const e = run.text.indexOf('é');
    expect(md.slice(run.map[e], run.ends[e])).toBe('&eacute;');
    expect(runSourceRange(run, 0, 4)).toEqual({ from: 0, to: 11 });
    expect(isVerbatim(md, run, 0, 4)).toBe(false);
    const star = run.text.indexOf('*');
    expect(md.slice(run.map[star], run.ends[star])).toBe('*');
    expect(md[run.map[star]! - 1]).toBe('\\');
  });

  it('maps list continuation lines, block quote prefixes and table escapes to the source', () => {
    const md = '- first line\n  second line\n\n> quote one\n> quote two\n\n| a \\| b | c |\n| - | - |\n';
    for (const b of blocks(md)) for (const r of b.runs) expect(mapped(md, r).replace(/\n/g, ' ')).toBe(r.text);
    expect(runs(md)).toEqual(['first line second line', 'quote one quote two', 'a | b', 'c']);
  });

  it('includes footnote definitions, alert bodies without the marker, strikethrough and task items', () => {
    const md = 'Text[^1] more.\n\n[^1]: Footnote words.\n\n> [!NOTE]\n> Alert body.\n\n~~gone~~ text\n\n- [ ] task item\n';
    expect(runs(md)).toEqual(['Text', 'more.', 'Footnote words.', 'Alert body.', 'gone text', 'task item']);
  });

  it('excludes raw syntax: MkDocs admonitions, Docusaurus directives, Hugo shortcodes, Liquid, wiki links, HTML comments', () => {
    const md = [
      '!!! warning "Old API"',
      '    Admonition body.',
      '',
      ':::tip[Pro tip]',
      'Directive body.',
      ':::',
      '',
      'Before {{< figure src="x.png" >}} after [[Wiki Page]] end {% raw %} <!-- comment words --> done',
      '',
      'Plain paragraph.',
    ].join('\n');
    expect(runs(md)).toEqual(['Before', 'after', 'end', 'done', 'Plain paragraph.']);
  });

  it('excludes emoji shortcodes and splits the run there', () => {
    expect(runs('Ship it :rocket: now :tada:')).toEqual(['Ship it', 'now']);
  });

  it('honours gitedit-ignore spelling regions (and only those)', () => {
    const md =
      'Before.\n\n<!-- gitedit-ignore spelling -->\n\nIgnored words.\n\n<!-- gitedit-ignore-end -->\n\nAfter.\n\n<!-- gitedit-ignore links -->\n\nStill prose.\n';
    expect(runs(md)).toEqual(['Before.', 'After.', 'Still prose.']);
    expect(runs(md, { ignoreRegions: false })).toEqual(['Before.', 'Ignored words.', 'After.', 'Still prose.']);
  });

  it('never throws and keeps a valid map when a value does not align with its source', () => {
    const r = alignValue('abc', 'xyz', 0, 3);
    expect(r).toBeNull();
    // NUL becomes U+FFFD in mdast: falls back to a degenerate but valid map.
    const md = 'a\u0000b word';
    const run = blocks(md)[0]!.runs[0]!;
    expect(run.map.length).toBe(run.text.length + 1);
  });

  it('property: maps are non-decreasing, in range, and map.length = text.length + 1', () => {
    const piece = fc.constantFrom(
      'word ',
      '**bold** ',
      '_em_',
      '`code` ',
      '[link](x.md) ',
      '![alt](i.png) ',
      '&amp; ',
      '&eacute;',
      '\\* ',
      '\n',
      '\n\n',
      '- ',
      '> ',
      '# ',
      '| a | b |\n| - | - |\n',
      '<b>x</b> ',
      ':smile: ',
      'https://x.y ',
      '$m$ ',
      '  \n',
      'ü',
      '😀',
      '[^1]',
      '\n[^1]: note\n',
    );
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 25 }).map((a) => a.join('')),
        (md) => {
          for (const b of extractProse(parse(md))) {
            for (const r of b.runs) {
              expect(r.map.length).toBe(r.text.length + 1);
              expect(r.ends.length).toBe(r.text.length);
              for (let i = 0; i < r.text.length; i++) {
                expect(r.map[i]!).toBeGreaterThanOrEqual(0);
                expect(r.ends[i]!).toBeLessThanOrEqual(md.length);
                expect(r.ends[i]!).toBeGreaterThan(r.map[i]! - 1);
                expect(r.map[i]!).toBeGreaterThanOrEqual(r.map[Math.max(0, i - 1)]!);
              }
              expect(r.map[r.text.length]!).toBeGreaterThanOrEqual(r.map[Math.max(0, r.text.length - 1)]!);
              expect(r.map[r.text.length]!).toBeLessThanOrEqual(md.length);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
