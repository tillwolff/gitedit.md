/// <reference types="node" />
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from '@gitedit/markdown';
import { createShikiHighlighter } from '../src/index';
import { fixture, renderer } from './helpers';

/**
 * NFR-03: "switching to a 1,000-line page renders in under 300 ms". Measured on big.md (the prototype's generated
 * 1,000-line page: 25 TypeScript blocks, 10 display and 100 inline formulas, tables, task lists, 100 footnotes,
 * alerts) and reported separately for the parse (`@gitedit/markdown`) and this pipeline:
 * - prewarm: `PageRenderer.prewarm()` in a fresh worker (Shiki core + common grammars, KaTeX, pipeline JIT), then the
 *   first page,
 * - page-cold: a page not seen before in a running worker (empty block and KaTeX caches, grammars loaded),
 * - warm: the same page after a one-paragraph edit (exactly one block re-renders).
 * Medians of 5 runs. Set `RENDER_BENCH_OUT` to a file path to get the numbers as JSON.
 */
describe('render benchmark (NFR-03)', () => {
  it('renders a 1,000-line page within budget', async () => {
    const text = fixture('big.md');
    expect(text.split('\n').length).toBeGreaterThanOrEqual(1000);
    const t = () => performance.now();
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const code = createShikiHighlighter();
    let s = t();
    const first = renderer({ code });
    await first.prewarm();
    const prewarm = t() - s;
    s = t();
    const r0 = await first.render({ path: 'docs/big.md', text, rev: null, theme: 'light' });
    const firstPage = t() - s;

    const total: number[] = [];
    const parseOnly: number[] = [];
    const pipeline: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = renderer({ code });
      const variant = text.replace('Big page', `Big page ${i}`).replaceAll('paragraph', `paragraph${i}`).replaceAll('+ b$', `+ b_${i}$`);
      s = t();
      const parsed = parse(variant);
      const p = t() - s;
      await r.render({ path: 'docs/big.md', text: variant, parsed, rev: null, theme: 'light' });
      total.push(t() - s);
      parseOnly.push(p);
      pipeline.push(t() - s - p);
    }

    const warmTotal: number[] = [];
    const warmPipeline: number[] = [];
    for (let i = 0; i < 5; i++) {
      // A different one-paragraph edit each time: exactly one block misses the cache.
      const e = text.replace('This is paragraph 7 with', `This is paragraph SEVEN ${i} with`);
      s = t();
      const parsed = parse(e);
      const p = t() - s;
      await first.render({ path: 'docs/big.md', text: e, parsed, rev: null, theme: 'light' });
      warmTotal.push(t() - s);
      warmPipeline.push(t() - s - p);
      expect(first.stats.misses).toBe(1);
    }

    const report = {
      lines: text.split('\n').length,
      blocks: r0.blocks.length,
      prewarmMs: Math.round(prewarm),
      firstPageAfterPrewarmMs: Math.round(firstPage),
      pageColdTotalMs: Math.round(median(total)),
      pageColdParseMs: Math.round(median(parseOnly)),
      pageColdPipelineMs: Math.round(median(pipeline)),
      warmEditTotalMs: Math.round(median(warmTotal)),
      warmEditPipelineMs: Math.round(median(warmPipeline)),
    };
    if (process.env['RENDER_BENCH_OUT']) writeFileSync(process.env['RENDER_BENCH_OUT'], JSON.stringify(report, null, 2));
    expect(r0.blocks.length).toBeGreaterThan(250);
    // Budgets with headroom for loaded CI machines (test files run in parallel); the 300 ms target is reported.
    expect(report.pageColdPipelineMs).toBeLessThan(600);
    expect(report.warmEditPipelineMs).toBeLessThan(150);
  }, 120_000);
});
