import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { createCanonicalDocument, projectText } from '../src/index';
import { blankLineAtEdge, summaryText } from '../src/internal/block-print';
import type { LeafSrc } from '../src/internal/model';
import type { Index } from '../src/internal/records';
import { schema } from './helpers';

// The printer's scans of a details summary and of a code block's edges replaced regexes that backtrack polynomially on
// long runs (CodeQL js/polynomial-redos). They find what the regexes found, in linear time.
const LONG = 200_000;
const DETAILS_SUMMARY = /(<summary(?:\s[^>]*)?>)([\s\S]*?)(<\/summary>)/i;

describe('summaryText', () => {
  it('finds the text of the first <summary> as the regex did', () => {
    expect(summaryText('<details open>\n<summary class="x">More</summary>')).toEqual({ from: 34, to: 38 });
    expect(summaryText('<details><SUMMARY>A</Summary>')).toEqual({ from: 18, to: 19 });
    expect(summaryText('<details><summaryx>A</summary>')).toBeNull();
    expect(summaryText('<details><summary>A')).toBeNull();
    const unit = fc.constantFrom('<summary', '<SUMMARY', '</summary>', '</SUMMARY>', '>', ' ', '\t', '\n', 'a', '<', 'x');
    fc.assert(
      fc.property(fc.array(unit, { maxLength: 12 }), (parts) => {
        const html = parts.join('');
        const m = DETAILS_SUMMARY.exec(html);
        const want = m ? { from: m.index + m[1]!.length, to: m.index + m[1]!.length + m[2]!.length } : null;
        expect(summaryText(html)).toEqual(want);
      }),
    );
  });

  it('takes linear time on many unclosed summaries', () => {
    expect(summaryText(`<summary\t`.repeat(LONG / 10))).toBeNull();
    expect(summaryText(`<summary>${'<summary>a'.repeat(LONG / 10)}`)).toBeNull();
  });
});

describe('blankLineAtEdge', () => {
  it('matches /^\\s*\\n|\\n\\s*$/', () => {
    expect(blankLineAtEdge('\n  code')).toBe(true);
    expect(blankLineAtEdge('code\n \t')).toBe(true);
    expect(blankLineAtEdge('  code  ')).toBe(false);
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom('\n', ' ', '\t', ' ', 'a') }), (s) => {
        expect(blankLineAtEdge(s)).toBe(/^\s*\n|\n\s*$/.test(s));
      }),
    );
  });

  it('takes linear time on many line breaks', () => {
    expect(blankLineAtEdge(`a${'\n'.repeat(LONG)}a`)).toBe(false);
  });
});

// The printer counted the line breaks at the end of a block with `/\n+$/`, which walks from every line break of a run
// inside the block to its end (a code block of blank lines). It counts them from the end now.
describe('the line breaks at the end of the page', () => {
  it('takes linear time on a code block of many blank lines', () => {
    const text = `Before.\n\n\`\`\`\n${'\n'.repeat(LONG)}x\n\`\`\`\n`;
    const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });
    const doc = canon.projection.doc;
    const pos = doc.child(0).nodeSize;
    const tr = EditorState.create({ doc }).tr.setNodeMarkup(pos, undefined, { ...doc.child(1).attrs, info: 'js' });
    const started = performance.now();
    canon.applyTransaction(doc, tr.doc, { userEvent: 'input' });
    expect(performance.now() - started).toBeLessThan(5000);
    expect(canon.text).toBe(text.replace('```\n', '```js\n'));
  });
});

// The projection tested a code block's closing fence with an expression built from the opening fence's length
// (CodeQL js/regex-injection); it uses the scanner of `@gitedit/markdown` now, which does not build one.
describe("a code block's closing fence", () => {
  const close = (text: string): { from: number; to: number } | null => {
    const r = (projectText(text, schema).blocks as Index).records.find((x) => x.pm.type.name === 'code_block');
    return (r!.src as LeafSrc).code!.close;
  };

  it.each([
    ['```\nx\n```\n', true],
    ['````\nx\n`````\n', true],
    ['```js\nx\n   ```  \t\n', true],
    ['~~~~ py\nx\n~~~~~\n', true],
    ['````\nx\n```\n', false],
    ['```\nx\n``` y\n', false],
    ['~~~\nx\n```\n', false],
    ['```\nx\n', false],
  ])('%j: closed %s', (text, closed) => {
    expect(close(text) !== null).toBe(closed);
  });
});
