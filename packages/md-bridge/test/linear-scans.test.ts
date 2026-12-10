import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { blankLineAtEdge, summaryText } from '../src/internal/block-print';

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
