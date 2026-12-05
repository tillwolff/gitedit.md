/// <reference types="node" />
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from '@gitedit/markdown';
import { createShikiHighlighter } from '../src/index';
import { fixture, renderer } from './helpers';

const PAGE = '# Title\n\nFirst paragraph.\n\n## Section\n\nSecond paragraph with [link](other.md).\n\n```ts\nconst a = 1\n```\n\nThird paragraph.\n';

describe('block cache (NFR-03)', () => {
  it('re-renders only changed blocks; keys of unchanged blocks are stable', async () => {
    const r = renderer();
    const a = await r.render({ path: 'docs/a.md', text: PAGE, rev: null, theme: 'light' });
    expect(r.stats).toMatchObject({ hits: 0, misses: a.blocks.length });
    const edited = PAGE.replace('First paragraph.', 'First paragraph, edited.');
    const b = await r.render({ path: 'docs/a.md', text: edited, rev: null, theme: 'light' });
    expect(r.stats).toMatchObject({ hits: a.blocks.length - 1, misses: 1 });
    expect(b.blocks.map((x) => x.key).filter((k) => !a.blocks.some((y) => y.key === k))).toHaveLength(1);
    // Blocks after the edit moved: same key, new offsets in their HTML.
    const third = b.blocks[b.blocks.length - 1]!;
    expect(third.key).toBe(a.blocks[a.blocks.length - 1]!.key);
    expect(third.from).toBe(a.blocks[a.blocks.length - 1]!.from + ', edited'.length);
    expect(third.html).toContain(`data-src-from="${third.from}"`);
    // An identical render is all hits.
    await r.render({ path: 'docs/a.md', text: edited, rev: null, theme: 'light' });
    expect(r.stats.misses).toBe(0);
  });

  it('heading slugs depend on the whole document: an edit elsewhere changes the key of a later duplicate heading', async () => {
    const r = renderer();
    const text = '## Setup\n\nText.\n\n## Setup\n';
    const a = await r.render({ path: 'a.md', text, rev: null, theme: 'light' });
    expect(a.blocks[2]!.html).toContain('user-content-setup-1');
    const b = await r.render({ path: 'a.md', text: text.replace('## Setup\n\nText', '## Install\n\nText'), rev: null, theme: 'light' });
    expect(b.blocks[2]!.html).toContain('id="user-content-setup"');
    // The second heading is now `setup` (not `setup-1`): a new key, served by the HTML cached for the first heading.
    expect(b.blocks[2]!.key).toBe(a.blocks[0]!.key);
    expect(r.stats).toMatchObject({ misses: 1, hits: 2 });
  });

  it('link classification and revision are part of the key', async () => {
    let broken = false;
    const r = renderer({
      hooks: {
        classifyLink: (_from, href) => (broken ? { kind: 'broken', target: null } : { kind: 'internal-page', target: href }),
        assetUrl: (p, rev) => `asset://${rev ?? 'wt'}/${p}`,
      },
    });
    const text = '[x](x.md)\n\n![i](i.png)\n';
    await r.render({ path: 'a.md', text, rev: null, theme: 'light' });
    broken = true;
    const b = await r.render({ path: 'a.md', text, rev: null, theme: 'light' });
    expect(b.blocks[0]!.html).toContain('data-link-kind="broken"');
    expect(r.stats).toMatchObject({ misses: 1, hits: 1 });
    const c = await r.render({ path: 'a.md', text, rev: 'abc', theme: 'light' });
    expect(c.blocks[1]!.html).toContain('asset://abc/i.png');
  });

  it('duplicate blocks get unique keys; clearCache drops everything', async () => {
    const r = renderer();
    const res = await r.render({ path: 'a.md', text: 'Same.\n\n---\n\nSame.\n\n---\n', rev: null, theme: 'light' });
    const keys = res.blocks.map((b) => b.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[2]).toBe(`${keys[0]}~2`);
    r.clearCache();
    await r.render({ path: 'a.md', text: 'Same.', rev: null, theme: 'light' });
    expect(r.stats.hits).toBe(0);
  });

  it('reuses a parse from the caller', async () => {
    const r = renderer();
    const parsed = parse(PAGE);
    const res = await r.render({ path: 'a.md', text: PAGE, parsed, rev: null, theme: 'light' });
    expect(res.blocks).toHaveLength(6);
  });
});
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
