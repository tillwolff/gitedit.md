import { describe, expect, it } from 'vitest';
import { applyEdits, decode, encode } from '@gitedit/text';
import { buildSourceMap, decodeCharacterReferences, extractHeadings, normalizeLabel, parse, percentDecode, type LinkRef } from '../src/index';

const sl = (text: string, r: { from: number; to: number } | null | undefined): string | null => (r ? text.slice(r.from, r.to) : null);

function links(src: string): {
  kind: string;
  image: boolean;
  dest: string | null;
  destSlice: string | null;
  decoded: string | null;
  angle: boolean;
  title: string | null;
  text: string | null;
  label?: string;
  attr?: string;
}[] {
  return buildSourceMap(parse(src)).links.map((l: LinkRef) => {
    const out: ReturnType<typeof links>[number] = {
      kind: l.kind,
      image: l.image,
      dest: l.dest,
      destSlice: sl(src, l.destRange),
      decoded: l.decodedDest,
      angle: l.angle,
      title: sl(src, l.titleRange),
      text: sl(src, l.textRange),
    };
    if (l.label !== undefined) out.label = l.label;
    if (l.htmlAttribute !== undefined) out.attr = l.htmlAttribute;
    return out;
  });
}

describe('source map: link destinations (FR-LINK-02/03)', () => {
  it('inline links: exact destination, title and text ranges', () => {
    const src = 'See [setup](./setup.md#install "Setup page") now.';
    expect(links(src)).toEqual([
      {
        kind: 'inline',
        image: false,
        dest: './setup.md#install',
        destSlice: './setup.md#install',
        decoded: './setup.md#install',
        angle: false,
        title: 'Setup page',
        text: 'setup',
      },
    ]);
  });

  it('angle brackets and raw spaces vs %20', () => {
    const src = '[spaced](<../other dir/My Page.md>) and [enc](../other%20dir/My%20Page.md#top)';
    expect(links(src).map((l) => [l.dest, l.destSlice, l.decoded, l.angle])).toEqual([
      ['../other dir/My Page.md', '../other dir/My Page.md', '../other dir/My Page.md', true],
      ['../other%20dir/My%20Page.md#top', '../other%20dir/My%20Page.md#top', '../other dir/My Page.md#top', false],
    ]);
    const map = buildSourceMap(parse(src));
    // The angle brackets are outside destRange.
    expect(src[map.links[0]!.destRange!.from - 1]).toBe('<');
    expect(src[map.links[0]!.destRange!.to]).toBe('>');
  });

  it('titles in all three forms, empty destinations and titles', () => {
    const src = '[a](a.md \'single\') [b](b.md (paren)) [c](c.md "dq") [d]() [e](<>) [f](f.md "")';
    expect(links(src).map((l) => [l.dest, l.title, l.angle])).toEqual([
      ['a.md', 'single', false],
      ['b.md', 'paren', false],
      ['c.md', 'dq', false],
      ['', null, false],
      ['', null, true],
      ['f.md', '', false],
    ]);
  });

  it('nested brackets, balanced parentheses, escapes and entities', () => {
    const src = '[a [b] c](d.md) [p](foo(and(bar))) [q](<foo(and(bar)>) [e](b\\)c.md) [h](b&amp;c.md) [x](%zz.md)';
    expect(links(src).map((l) => [l.text, l.dest, l.decoded])).toEqual([
      ['a [b] c', 'd.md', 'd.md'],
      ['p', 'foo(and(bar))', 'foo(and(bar))'],
      ['q', 'foo(and(bar)', 'foo(and(bar)'],
      ['e', 'b\\)c.md', 'b)c.md'],
      ['h', 'b&amp;c.md', 'b&c.md'],
      ['x', '%zz.md', '%zz.md'],
    ]);
  });

  it('links spanning lines and inside containers', () => {
    const src = '> - [multi\n>   line](\n>   c.md\n>   "t")\n';
    const [l] = links(src);
    expect(l).toMatchObject({ kind: 'inline', dest: 'c.md', destSlice: 'c.md', title: 't' });
    expect(l!.text).toBe('multi\n>   line');
  });

  it('images, nested images in links, and inline code / fenced code are not links', () => {
    const src = '![img](guide.assets/shot.png) [![badge](b.svg)](https://x.example) `[no](a.md)`\n\n```md\n[fenced](setup.md)\n```\n';
    expect(links(src).map((l) => [l.kind, l.image, l.dest, l.text])).toEqual([
      ['inline', true, 'guide.assets/shot.png', 'img'],
      ['inline', false, 'https://x.example', '![badge](b.svg)'],
      ['inline', true, 'b.svg', 'badge'],
    ]);
  });

  it('reference links (full, collapsed, shortcut) and definitions', () => {
    const src = 'Ref [style][Ref  One] and [ref one][] and [Ref One] and ![logo][img].\n\n[ref one]: <setup.md#config>  "Title"\n[img]: ./a%20b.png\n';
    const map = buildSourceMap(parse(src));
    expect(map.links.map((l) => [l.kind, l.image, l.label, sl(src, l.textRange), sl(src, l.labelRange)])).toEqual([
      ['reference', false, 'REF ONE', 'style', 'Ref  One'],
      ['collapsed', false, 'REF ONE', 'ref one', 'ref one'],
      ['shortcut', false, 'REF ONE', 'Ref One', 'Ref One'],
      ['reference', true, 'IMG', 'logo', 'img'],
    ]);
    expect(map.definitions.map((d) => [d.label, d.normalizedLabel, d.dest, sl(src, d.destRange), d.angle, sl(src, d.titleRange), d.decodedDest])).toEqual([
      ['ref one', 'REF ONE', 'setup.md#config', 'setup.md#config', true, 'Title', 'setup.md#config'],
      ['img', 'IMG', './a%20b.png', './a%20b.png', false, null, './a b.png'],
    ]);
    expect(normalizeLabel('Ref  One')).toBe(map.definitions[0]!.normalizedLabel);
  });

  it('autolinks and GFM literal autolinks', () => {
    const src = '<https://example.com/a> and www.example.com and https://e.org/x and foo@bar.com and _a@b.co_';
    expect(links(src).map((l) => [l.kind, l.dest, l.destSlice, l.decoded, l.angle])).toEqual([
      ['autolink', 'https://example.com/a', 'https://example.com/a', 'https://example.com/a', true],
      ['literal', 'www.example.com', 'www.example.com', 'http://www.example.com', false],
      ['literal', 'https://e.org/x', 'https://e.org/x', 'https://e.org/x', false],
      ['literal', 'foo@bar.com', 'foo@bar.com', 'mailto:foo@bar.com', false],
      ['literal', 'a@b.co', 'a@b.co', 'mailto:a@b.co', false],
    ]);
  });

  it('HTML src/href/srcset attribute ranges in raw HTML (flow and inline), comments ignored', () => {
    const src = [
      '<p align="center"><img src="guide.assets/pic.png" width="200"> <a href=\'x.md\'>x</a></p>',
      '',
      '<picture><source media="(prefers-color-scheme: dark)" srcset="d.png 1x, d@2x.png 2x"><img src=l.png alt="x"></picture>',
      '',
      '<!-- <img src="no.png"> -->',
      '',
      'Inline <img src="a&amp;b.png"> and <a href="../Other%20Page.md#top">o</a>.',
    ].join('\n');
    expect(links(src).map((l) => [l.attr, l.image, l.dest, l.destSlice, l.decoded])).toEqual([
      ['src', true, 'guide.assets/pic.png', 'guide.assets/pic.png', 'guide.assets/pic.png'],
      ['href', false, 'x.md', 'x.md', 'x.md'],
      ['srcset', true, 'd.png', 'd.png', 'd.png'],
      ['srcset', true, 'd@2x.png', 'd@2x.png', 'd@2x.png'],
      ['src', true, 'l.png', 'l.png', 'l.png'],
      ['src', true, 'a&amp;b.png', 'a&amp;b.png', 'a&b.png'],
      ['href', false, '../Other%20Page.md#top', '../Other%20Page.md#top', '../Other Page.md#top'],
    ]);
  });

  it('links in table cells and footnotes', () => {
    const src = '| a | b |\n|---|---|\n| [cell](./setup.md) | x[^n] |\n\n[^n]: See [fn](fn.md).\n';
    const map = buildSourceMap(parse(src));
    expect(map.links.map((l) => l.dest)).toEqual(['./setup.md', 'fn.md']);
    expect(map.footnotes.map((f) => [f.label, f.definition, sl(src, f.range)])).toEqual([
      ['n', false, '[^n]'],
      ['n', true, '[^n]: See [fn](fn.md).'],
    ]);
  });

  it('a destination-only splice keeps the author style (angle, %20, title, anchor)', () => {
    const src = '[a](<old dir/p.md> "T") [b](old%20dir/p.md#x) [c][r]\n\n[r]: old%20dir/p.md\n';
    const map = buildSourceMap(parse(src));
    const edits = [
      { ...map.links[0]!.destRange!, insert: 'new dir/p.md' },
      { ...map.links[1]!.destRange!, insert: 'new%20dir/p.md#x' },
      { ...map.definitions[0]!.destRange, insert: 'new%20dir/p.md' },
    ];
    expect(applyEdits(src, edits)).toBe('[a](<new dir/p.md> "T") [b](new%20dir/p.md#x) [c][r]\n\n[r]: new%20dir/p.md\n');
  });

  it('CRLF files: offsets are into the canonical LF text and splices round-trip through the codec', () => {
    const raw = '# Guide\r\n\r\nSee [setup](./setup.md "S") and <img src="a.png">.\r\n\r\n[r]: ./r.md\r\n';
    const bytes = new TextEncoder().encode(raw);
    const { text, encoding } = decode(bytes);
    expect(text.includes('\r')).toBe(false);
    const map = buildSourceMap(parse(text));
    expect(map.links.map((l) => sl(text, l.destRange))).toEqual(['./setup.md', 'a.png']);
    const edits = [
      { ...map.links[0]!.destRange!, insert: './guide/setup.md' },
      { ...map.definitions[0]!.destRange, insert: './guide/r.md' },
    ];
    const out = new TextDecoder().decode(encode(applyEdits(text, edits), encoding));
    expect(out).toBe('# Guide\r\n\r\nSee [setup](./guide/setup.md "S") and <img src="a.png">.\r\n\r\n[r]: ./guide/r.md\r\n');
  });
});

describe('source map: headings and slugs (FR-MD-02 anchors)', () => {
  it('GitHub slugs on source text with -1/-2 dedupe', () => {
    const src = [
      '# Heading `code` & Ünïcode!',
      '## Heading `code` & Ünïcode!',
      '# Emoji :tada: :+1: :not_an_emoji:',
      '## ![](i.png) Setup',
      'Setext',
      '======',
      '### Setext',
      '> ## Setext',
      '- ## A <kbd>Ctrl</kbd> key',
      '#',
    ].join('\n');
    const hs = extractHeadings(parse(src));
    expect(hs.map((h) => [h.depth, h.text, h.slug])).toEqual([
      [1, 'Heading code & Ünïcode!', 'heading-code--ünïcode'],
      [2, 'Heading code & Ünïcode!', 'heading-code--ünïcode-1'],
      [1, 'Emoji :tada: :+1: :not_an_emoji:', 'emoji-tada-1-not_an_emoji'],
      [2, 'Setup', '-setup'],
      [1, 'Setext', 'setext'],
      [3, 'Setext', 'setext-1'],
      [2, 'Setext', 'setext-2'],
      [2, 'A Ctrl key', 'a-ctrl-key'],
      [1, '', ''],
    ]);
    expect(hs.map((h) => sl(src, h.contentRange))).toEqual([
      'Heading `code` & Ünïcode!',
      'Heading `code` & Ünïcode!',
      'Emoji :tada: :+1: :not_an_emoji:',
      '![](i.png) Setup',
      'Setext',
      'Setext',
      'Setext',
      'A <kbd>Ctrl</kbd> key',
      '',
    ]);
    expect(buildSourceMap(parse(src)).headings).toEqual(hs);
  });

  it('closing ATX sequences are not content', () => {
    const src = '## Title ##\n';
    expect(extractHeadings(parse(src)).map((h) => [sl(src, h.contentRange), sl(src, h.range)])).toEqual([['Title', '## Title ##']]);
  });
});

describe('decoders', () => {
  it('percent and character references', () => {
    expect(percentDecode('a%20b%2Fc%E2%9C%93%zz%')).toBe('a b/c✓%zz%');
    expect(decodeCharacterReferences('a&amp;b&#32;c&#x41;&nope;&#0;')).toBe('a&b cA&nope;�');
  });
});
