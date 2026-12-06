import { describe, expect, it } from 'vitest';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { applyEdits } from '@gitedit/text';
import { buildSourceMap, extractTitle, parse, reparse, scanFrontMatter } from '../src/index';

/**
 * The 1,000-line page of the rendering spike (IMPLEMENTATION 3.4 "Full parse, 980 lines: 40–58 ms";
 * `<scratchpad>/render/gen.mjs`): headings with code and emoji, paragraphs with bold/emphasis/links/math/code,
 * task lists with footnotes, tables, TypeScript fences, display math and alerts.
 */
export function spikePage(lines = 1000): string {
  const out = ['---', 'title: Big page', 'tags: [a, b]', '---', ''];
  let i = 0;
  while (out.length < lines) {
    i++;
    out.push(`## Section ${i} with \`code\` and :tada:`, '');
    out.push(
      `This is paragraph ${i} with **bold**, _emphasis_, a [link](../other/page-${i}.md#anchor), inline math $a_${i}^2 + b$ and \`inline code\` plus some more words to make it realistic for wrapping purposes.`,
      '',
    );
    out.push(`- item one [^n${i}]`, '- [ ] task two', '  - nested ~~three~~', '');
    if (i % 3 === 0) out.push('| Col A | Col B | Col C |', '|---|:-:|--:|', `| a${i} | b | c |`, '| d | e | f |', '');
    if (i % 4 === 0) out.push('```ts', `export function f${i}(x: number): number {`, '  const y = x * 2 // comment', '  return y + 1', '}', '```', '');
    if (i % 10 === 0) out.push('$$', `\\int_0^${i} f(x)\\,dx = \\sum_{k=1}^n k`, '$$', '');
    if (i % 7 === 0) out.push('> [!NOTE]', `> Alert number ${i}.`, '');
    out.push(`[^n${i}]: Footnote ${i}.`, '');
  }
  return out.slice(0, lines).join('\n') + '\n';
}

/** Best of `rounds` (the machine is shared; the minimum is the stable number). */
function best(fn: () => unknown, rounds = 12): number {
  let min = Infinity;
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now();
    fn();
    min = Math.min(min, performance.now() - t0);
  }
  return min;
}

describe('performance (NFR-03, report)', () => {
  it('parse of a 1,000-line page', () => {
    const page = spikePage();
    expect(page.split('\n').length).toBe(1001);
    // Interleaved rounds, so machine load hits both measurements alike.
    let ours = Infinity;
    let baseline = Infinity;
    const plain = { extensions: [gfm(), frontmatter(['yaml'])], mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml'])] };
    for (let r = 0; r < 12; r++) {
      ours = Math.min(
        ours,
        best(() => parse(page), 1),
      );
      baseline = Math.min(
        baseline,
        best(() => fromMarkdown(page, plain), 1),
      );
    }
    const doc = parse(page);
    const sourceMap = best(() => buildSourceMap(doc));
    const at = page.indexOf('This is paragraph', page.length / 2);
    const edits = [{ from: at, to: at, insert: 'x' }];
    const next = applyEdits(page, edits);
    const keystroke = best(() => reparse(doc, edits, next));
    const title = best(() => extractTitle(page, 'big.md'));
    const scan = best(() => scanFrontMatter(page));
    console.log(
      [
        `1,000-line page (${(page.length / 1024).toFixed(1)} KB, ${doc.blocks.length} blocks):`,
        `parse() ${ours.toFixed(1)} ms (plain GFM + front matter fromMarkdown: ${baseline.toFixed(1)} ms)`,
        `buildSourceMap ${sourceMap.toFixed(2)} ms`,
        `reparse keystroke ${keystroke.toFixed(2)} ms`,
        `extractTitle ${title.toFixed(3)} ms`,
        `scanFrontMatter ${scan.toFixed(3)} ms`,
      ].join('\n  '),
    );
    // NFR target: < 60 ms on a developer machine. The assertions are looser because CI and shared machines are
    // slower and noisy (with ~18 concurrent sessions plain GFM alone measured 160-230 ms here); the logged numbers
    // are the report. Our extensions must stay close to plain GFM; the absolute bound only catches blow-ups.
    expect(ours).toBeLessThan(1000);
    expect(ours).toBeLessThan(baseline * 1.5 + 10);
    expect(keystroke).toBeLessThan(ours);
  }, 120_000);

  it('parse time grows with the length of the page, not with its square (NFR-04)', () => {
    // micromark-util-edit-map 1.0.0 copied every event of the document on each container close and lazy line, and
    // mdast-util-from-markdown 2.0 spliced each list item into the document's event list: a 10,000-line page parsed
    // in ~1 s, a 50,000-line one in 12 s (the page diff of a long page is mostly its parse). Fixed by a patch
    // (patches/) and mdast-util-from-markdown 2.1. Four times the text must cost about four times the time; the
    // quadratic parse took 8 to 10 times as long. Interleaved best-of rounds, so machine load hits both sizes alike.
    const small = spikePage(10_000);
    const large = spikePage(40_000);
    let a = Infinity;
    let b = Infinity;
    for (let r = 0; r < 2; r++) {
      a = Math.min(
        a,
        best(() => parse(small), 2),
      );
      b = Math.min(
        b,
        best(() => parse(large), 1),
      );
    }
    console.log(`parse() 10,000 lines ${a.toFixed(0)} ms, 40,000 lines ${b.toFixed(0)} ms (${(b / a).toFixed(1)}×)`);
    expect(b / a).toBeLessThan(6);
  }, 300_000);
});
