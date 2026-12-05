import { describe, expect, it } from 'vitest';
import type { Blockquote, Heading, Paragraph, Text } from 'mdast';
import {
  alertTypeOf,
  createSlugger,
  detectAlert,
  findEmojiShortcodes,
  headingSlugText,
  parse,
  plainText,
  replaceEmojiShortcodes,
  scanEmojiShortcodes,
  slugify,
  transformEmoji,
} from '../src/index';

const firstBlockquote = (src: string): Blockquote => parse(src).mdast.children.find((n) => n.type === 'blockquote') as Blockquote;

describe('detectAlert (GitHub alerts, FR-MD-02)', () => {
  it.each([
    ['> [!NOTE]\n> Useful information.', 'NOTE'],
    ['> [!TIP]\n> x', 'TIP'],
    ['> [!IMPORTANT]\n> x', 'IMPORTANT'],
    ['> [!WARNING]\n> Careful.', 'WARNING'],
    ['> [!CAUTION]\n> x', 'CAUTION'],
    ['> [!note]\n> lowercase', 'NOTE'],
    ['> [!Warning]  \n> trailing spaces', 'WARNING'],
    ['> [!NOTE]\n>\n> separate paragraph', 'NOTE'],
    ['> [!NOTE]\n> - a list', 'NOTE'],
  ])('%j is %s', (src, type) => {
    expect(alertTypeOf(firstBlockquote(src), src)).toBe(type);
  });

  it.each([
    ['> [!NOTE] same line text'],
    ['> [!NOTE]'],
    ['> \\[!NOTE]\n> escaped'],
    ['> [!DANGER]\n> unknown type'],
    ['> text\n> [!NOTE]'],
    ['> [ !NOTE]\n> x'],
  ])('%j is a plain blockquote', (src) => {
    expect(detectAlert(firstBlockquote(src), src)).toBeNull();
  });

  // inline content right after the marker on the same line: GitHub renders a plain blockquote
  it.each([['> [!NOTE][x](u) text'], ['> [!NOTE][x](u)\n> next line'], ['> [!NOTE]*em*\n> x'], ['> [!NOTE]`code`'], ['> [!NOTE]<b>x</b>\n> y']])(
    '%j (inline content on the marker line) is a plain blockquote',
    (src) => {
      expect(detectAlert(firstBlockquote(src), src)).toBeNull();
      expect(detectAlert(firstBlockquote(src))).toBeNull();
    },
  );

  it('reports the marker range and body start; nested alerts are not rendered', () => {
    const src = '> [!WARNING]\n> Deploys are frozen.';
    const info = detectAlert(firstBlockquote(src), src)!;
    expect(src.slice(info.markerRange.from, info.markerRange.to)).toBe('[!WARNING]');
    expect(src.slice(info.bodyFrom)).toBe('Deploys are frozen.');
    expect(detectAlert(firstBlockquote(src), src, { nested: true })).toBeNull();
  });
});

describe('emoji shortcodes (helper, not parse output)', () => {
  const table = new Map([
    ['tada', '🎉'],
    ['+1', '👍'],
    ['t-rex', '🦖'],
  ]);

  it('scans and replaces known names only', () => {
    expect(scanEmojiShortcodes('Emoji :tada: :+1: :not_an_emoji: :TADA: :t-rex:', table).map((m) => [m.name, m.emoji, m.range])).toEqual([
      ['tada', '🎉', { from: 6, to: 12 }],
      ['+1', '👍', { from: 13, to: 17 }],
      ['t-rex', '🦖', { from: 40, to: 47 }],
    ]);
    expect(replaceEmojiShortcodes('a:tada::+1:b :x:tada:', table)).toBe('a🎉👍b :x🎉');
    expect(replaceEmojiShortcodes('no colons', { tada: '🎉' })).toBe('no colons');
    expect(replaceEmojiShortcodes(':tada:', (n) => (n === 'tada' ? 'T' : undefined))).toBe('T');
  });

  it('finds shortcodes in text nodes with absolute ranges, never in code or URLs', () => {
    const src = '# Emoji :tada:\n\n> quote :+1:\n\n`:tada:` and [link :tada:](https://x/:tada:) and \\:tada\\:\n';
    const found = findEmojiShortcodes(parse(src), table);
    expect(found.map((f) => src.slice(f.range.from, f.range.to))).toEqual([':tada:', ':+1:', ':tada:']);
    expect(found.map((f) => f.range.from)).toEqual([8, 24, 49]);
  });

  it('transformEmoji copies only what changes and keeps the source text in the parse', () => {
    const doc = parse('# Hi :tada:\n\nplain\n');
    const out = transformEmoji(doc.mdast, table);
    expect(((out.children[0] as Heading).children[0] as Text).value).toBe('Hi 🎉');
    expect(((doc.mdast.children[0] as Heading).children[0] as Text).value).toBe('Hi :tada:');
    expect(out.children[1]).toBe(doc.mdast.children[1]);
  });
});

describe('slugs and plain text', () => {
  it('github-slugger with document-wide dedupe', () => {
    const s = createSlugger();
    expect(['Intro', 'Intro', 'Intro', 'Intro-1'].map((t) => s.slug(t))).toEqual(['intro', 'intro-1', 'intro-2', 'intro-1-1']);
    s.reset();
    expect(s.slug('Intro')).toBe('intro');
    expect(slugify('Heading `code` & Ünïcode!')).toBe('heading-code--ünïcode');
  });

  it('plain text strips markup and keeps the source of emoji shortcodes', () => {
    const p = parse('Some *em* **strong** `code` $x$ ![alt](a.png) <b>html</b> [link](x) :tada:\nnext').mdast.children[0] as Paragraph;
    expect(plainText(p)).toBe('Some em strong code x alt html link :tada:\nnext');
    expect(plainText(p, { imageAlt: false, html: true })).toBe('Some em strong code x  <b>html</b> link :tada:\nnext');
    const h = parse('## ![logo](l.png) Setup').mdast.children[0] as Heading;
    expect(headingSlugText(h)).toBe(' Setup');
  });
});
