import { describe, expect, it } from 'vitest';
import { deserializeError, serializeError } from '@gitedit/platform';
import {
  MAX_MARKDOWN_CHARS,
  MAX_MARKDOWN_DEPTH,
  buildSourceMap,
  markdownDepth,
  markdownRefusalError,
  markdownRefusalMessage,
  markdownRefusalOf,
  markdownSizeRefusal,
  markdownTimeLimitMs,
  pageStructure,
  parse,
  parseWithinLimits,
} from '../src/index';

/**
 * What one page may cost the Markdown parser (R3-15, #186): the limits the parse guard of `@gitedit/app` holds a page
 * to before a thread that must stay responsive parses it.
 */
describe('Markdown limits (R3-15, #186)', () => {
  it('gives a short page 2 s and a megabyte 12 s', () => {
    expect(markdownTimeLimitMs(0)).toBe(2000);
    expect(markdownTimeLimitMs(1024)).toBe(2010);
    expect(markdownTimeLimitMs(1024 * 1024)).toBe(12_240);
    expect(markdownTimeLimitMs(MAX_MARKDOWN_CHARS)).toBe(42_960);
  });

  it('refuses a page longer than the limit before it is parsed', () => {
    expect(markdownSizeRefusal('a'.repeat(MAX_MARKDOWN_CHARS))).toBeNull();
    const long = 'a'.repeat(MAX_MARKDOWN_CHARS + 1);
    expect(markdownSizeRefusal(long)).toEqual({ kind: 'size', chars: MAX_MARKDOWN_CHARS + 1, limit: MAX_MARKDOWN_CHARS });
    expect(parseWithinLimits(long)).toEqual({ refusal: { kind: 'size', chars: MAX_MARKDOWN_CHARS + 1, limit: MAX_MARKDOWN_CHARS } });
  });

  it('measures nesting without calling itself, and refuses a page nested deeper than the limit', () => {
    expect(markdownDepth(parse('').mdast)).toBe(1);
    expect(markdownDepth(parse('> a').mdast)).toBe(4); // root > blockquote > paragraph > text
    // 5,000 levels: a walk that called itself would use up the stack here.
    let deep: Parameters<typeof markdownDepth>[0] = { type: 'text', value: 'x' };
    for (let i = 0; i < 5000; i++) deep = { type: 'blockquote', children: [deep as never] };
    expect(markdownDepth(deep)).toBe(5001);
    const quotes = (n: number) => `${'>'.repeat(n)} innermost\n`;
    // root > n quotes > paragraph > text
    expect('doc' in parseWithinLimits(quotes(MAX_MARKDOWN_DEPTH - 3))).toBe(true);
    expect(parseWithinLimits(quotes(MAX_MARKDOWN_DEPTH - 2))).toEqual({ refusal: { kind: 'depth', limit: MAX_MARKDOWN_DEPTH } });
  });

  it('turns an exception of the parser into a refusal', () => {
    // 20,000 nested quotes use up micromark's stack (the brief's measurement).
    const r = parseWithinLimits('>'.repeat(20_000));
    expect('refusal' in r && r.refusal.kind).toBe('error');
  });

  it('parses a page as parse() does, also again from a kept parse', () => {
    const text = '---\ntitle: T\n---\n# Deploy *now*\n\nSee [the guide](guide.md#setup).\n\n> # Quoted\n';
    const r = parseWithinLimits(text);
    if (!('doc' in r)) throw new Error('refused');
    expect(buildSourceMap(r.doc)).toEqual(buildSourceMap(parse(text, { rawSyntax: 'none' })));
    const next = text.replace('the guide', 'the setup guide');
    const again = parseWithinLimits(next, r.doc);
    if (!('doc' in again)) throw new Error('refused');
    expect(buildSourceMap(again.doc)).toEqual(buildSourceMap(parse(next, { rawSyntax: 'none' })));
  });

  it('finds the first top-level H1 as the title a rename rewrites', () => {
    const text = '> # In a quote\n\n#  \n\n# Deploy *now*\n\n# Second\n';
    const s = pageStructure(parse(text));
    expect(s.title && text.slice(s.title.from, s.title.to)).toBe('Deploy *now*');
    expect(pageStructure(parse('## Only H2\n')).title).toBeNull();
  });

  it('names the page as the tree does, without the file name: front matter title, then the first H1', () => {
    expect(pageStructure(parse('> # In a quote\n\n# Deploy *now*\n')).name).toBe('Deploy now');
    expect(pageStructure(parse('---\ntitle: Runbook\n---\n# Deploy\n')).name).toBe('Runbook');
    expect(pageStructure(parse('## Only H2\n')).name).toBeNull();
  });

  it('names the page and the limit, also after the error crossed a worker', () => {
    const err = markdownRefusalError({ kind: 'time', limitMs: 12_240 }, 'docs/big.md');
    expect(err.code).toBe('PARSE_ERROR');
    expect(err.message).toBe('"docs/big.md" is not read as Markdown. Reading its Markdown took longer than 12 seconds.');
    expect(markdownRefusalOf(deserializeError(serializeError(err)))).toEqual({ kind: 'time', limitMs: 12_240 });
    expect(markdownRefusalOf(new Error('other'))).toBeNull();
    expect(markdownRefusalMessage({ kind: 'size', chars: 5_000_000, limit: MAX_MARKDOWN_CHARS })).toContain('4 million characters');
    expect(markdownRefusalMessage({ kind: 'depth', limit: MAX_MARKDOWN_DEPTH })).toBe('Its Markdown is nested more than 128 levels deep.');
  });
});
