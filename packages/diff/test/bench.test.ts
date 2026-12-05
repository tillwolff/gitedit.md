/**
 * NFR-04 benchmark: a single-page rendered diff in under 1 s. The engine budget (IMPLEMENTATION 3.6) is a 1,000-line
 * page with 30 modified blocks in well under 300 ms before DOM work. The page mirrors the spike generator
 * (`render/gen.mjs`): sections with headings, paragraphs with marks/links/math/code, task lists, tables, code
 * blocks, math blocks, alerts and footnotes.
 */
import { parse } from '@gitedit/markdown';
import { describe, expect, it } from 'vitest';
import { computePageDiff, computeSourceDiff, diffMarkdown, linkChanges, toRenderedDiffBlocks, toSourceDiffRows, type DiffSide } from '../src/index';

function page(lines = 1000): string {
  const out = ['---', 'title: Big page', 'tags: [a, b]', '---', ''];
  for (let i = 1; out.length < lines; i++) {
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
  return `${out.slice(0, lines).join('\n')}\n`;
}

/** 30 modified paragraphs/cells/tasks, one deleted run, one inserted section. */
function edit(text: string): string {
  const lines = text.split('\n');
  let modified = 0;
  for (let i = 0; i < lines.length && modified < 30; i++) {
    const m = /^This is paragraph (\d+)/.exec(lines[i]!);
    if (m && Number(m[1]) % 2 === 1) {
      lines[i] = lines[i]!.replace('realistic', 'very realistic').replace('**bold**', '**strong**');
      modified++;
    }
  }
  lines.splice(200, 12);
  lines.splice(600, 0, '', 'A brand new paragraph inserted here.', '', '## New heading', '');
  return lines.join('\n');
}

const side = (text: string, rev: string): DiffSide => ({ rev, path: 'docs/big.md', oid: rev, doc: parse(text) });

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

describe('NFR-04 single-page diff benchmark', () => {
  it('diffs a 1,000-line page with 30 modified blocks well under the budget', () => {
    const a = page();
    const b = edit(a);
    expect(a.split('\n').length).toBeGreaterThanOrEqual(1000);
    const runs: { parse: number; engine: number; view: number; source: number }[] = [];
    let changes = 0;
    for (let k = 0; k < 6; k++) {
      const t0 = performance.now();
      const sa = side(a, 'old');
      const sb = side(b, 'new');
      const t1 = performance.now();
      const d = computePageDiff(sa, sb);
      const t2 = performance.now();
      toRenderedDiffBlocks(d);
      const t3 = performance.now();
      toSourceDiffRows(computeSourceDiff(a, b));
      const t4 = performance.now();
      changes = d.changes.length;
      if (k > 0) runs.push({ parse: t1 - t0, engine: t2 - t1, view: t3 - t2, source: t4 - t3 });
    }
    const r = {
      parse: median(runs.map((x) => x.parse)),
      engine: median(runs.map((x) => x.engine)),
      view: median(runs.map((x) => x.view)),
      source: median(runs.map((x) => x.source)),
    };
    const total = r.parse + r.engine + r.view + r.source;
    // Assertions use the fastest run: the median is reported, but other test projects running in parallel on the same
    // machine inflate it (parsing ~140 ms alone vs. ~500 ms under load); the minimum is the noise-free cost.
    const best = Math.min(...runs.map((x) => x.parse + x.engine + x.view + x.source));
    const bestDiff = Math.min(...runs.map((x) => x.engine + x.view + x.source));
    console.log(
      `NFR-04 bench (median of 5): parse both sides ${r.parse.toFixed(1)} ms, engine ${r.engine.toFixed(1)} ms, view ${r.view.toFixed(1)} ms, source diff ${r.source.toFixed(1)} ms, total ${total.toFixed(1)} ms (best run ${best.toFixed(1)} ms, diff work ${bestDiff.toFixed(1)} ms); ${changes} changes`,
    );
    expect(changes).toBeGreaterThanOrEqual(32);
    // Diff work (parsing is cached by blob OID in the markdown worker); measured total incl. parsing ≈ 180 ms.
    expect(bestDiff).toBeLessThan(300);
    expect(best).toBeLessThan(1000);
  }, 60_000);

  it('the diff of a long page costs time in proportion to its length, not to its square', () => {
    // What the markdown worker does for a page diff (`diffPage`): both parses, the rendered diff, the source rows, the
    // links between them and the rendered blocks. With every line rewritten, the quadratic parse (twice) and the link
    // search per change made 4 times the page cost over 10 times as long (now about 5): a rewritten 10,000-line page took
    // 2 s, a 50,000-line one 35 s. Interleaved best-of rounds, so machine load hits both sizes alike.
    const rewrite = (t: string) => t.replace(/\b(\w+) (\w+) (\w+)\b/g, (_m, x: string, y: string, z: string) => `${x} ${y.toUpperCase()}x ${z}`);
    const small = page(10_000);
    const large = page(40_000);
    const pairs = [
      [small, rewrite(small)],
      [large, rewrite(large)],
    ] as const;
    const workerPath = (a: string, b: string) => {
      const d = diffMarkdown(a, b);
      const rows = toSourceDiffRows(computeSourceDiff(a, b));
      return linkChanges(d, rows).length + toRenderedDiffBlocks(d).length;
    };
    const times = [Infinity, Infinity];
    for (let r = 0; r < 2; r++)
      pairs.forEach(([a, b], k) => {
        const t0 = performance.now();
        expect(workerPath(a, b)).toBeGreaterThan(1000);
        times[k] = Math.min(times[k]!, performance.now() - t0);
      });
    const [a, b] = times as [number, number];
    console.log(`page diff, every line rewritten: 10,000 lines ${a.toFixed(0)} ms, 40,000 lines ${b.toFixed(0)} ms (${(b / a).toFixed(1)}×)`);
    expect(b / a).toBeLessThan(7);
  }, 300_000);
});
