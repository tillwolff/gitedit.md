import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  computeSourceDiff,
  diffMarkdown,
  expandRenderedFold,
  expandSourceFold,
  linkChanges,
  toRenderedDiffBlocks,
  toSourceDiffRows,
  type RenderedDiffBlock,
  type SourceDiffRow,
} from '@gitedit/diff';
import { CHANGES_DEPLOY_RENDERED, CHANGES_DEPLOY_SOURCE } from '../services/mock/data/diffs';
import {
  applyRenderedFolds,
  applySourceFolds,
  counterLabel,
  expandAllRendered,
  expandAllSource,
  foldLabel,
  hasExpandableFolds,
  isEmptyDiff,
  navTargets,
  sourceRowForBlock,
  sourceTextsFromRows,
} from './model';

const OLD = `# Guide

Intro paragraph that stays.

Second paragraph stays too.

Third paragraph stays as well.

Fourth paragraph stays.

Fifth paragraph stays.

$$
a = b
$$

Last paragraph with a queue.
`;
const NEW = OLD.replace('a = b', 'a = b + c').replace('with a queue', 'with an event bus');

function engine(oldText: string, newText: string) {
  const page = diffMarkdown(oldText, newText);
  const model = computeSourceDiff(oldText, newText);
  const source = toSourceDiffRows(model);
  const rendered = toRenderedDiffBlocks(page);
  const changes = linkChanges(page, source);
  return { page, model, source, rendered, changes };
}

describe('navTargets (FR-DIFF-11)', () => {
  it('counts the board fixture: rendered blocks by change, source by runs ("1 of 3")', () => {
    const changes = CHANGES_DEPLOY_RENDERED.filter((b) => b.change !== 'same').map((b) => ({ renderedId: b.id, sourceId: null }));
    expect(navTargets({ changes, frontMatter: null }, 'rendered', CHANGES_DEPLOY_SOURCE)).toEqual(['b2', 'b4', 'b5', 'b6', 'b10']);
    expect(navTargets({ changes, frontMatter: null }, 'source', CHANGES_DEPLOY_SOURCE)).toHaveLength(3);
  });

  it('uses the engine links (renderedId → sourceId) when every change is linked', () => {
    const e = engine(OLD, NEW);
    expect(e.changes.length).toBe(2);
    const rendered = navTargets({ changes: e.changes, frontMatter: null }, 'rendered', e.source);
    const source = navTargets({ changes: e.changes, frontMatter: null }, 'source', e.source);
    expect(rendered).toEqual(e.changes.map((c) => c.renderedId));
    expect(source).toEqual(e.changes.map((c) => c.sourceId));
    for (const id of source) expect(e.source.some((r) => r.id === id && (r.kind === 'add' || r.kind === 'del'))).toBe(true);
  });

  it('falls back to runs when a linked row is folded away', () => {
    const rows: SourceDiffRow[] = [
      { kind: 'hunk', id: 'h0', header: '@@ -1 +1 @@', context: '' },
      { kind: 'add', id: 'l-1', oldNo: null, newNo: 1, runs: [{ op: '', text: 'x' }] },
    ];
    expect(navTargets({ changes: [{ renderedId: 'n0', sourceId: 'missing' }], frontMatter: null }, 'source', rows)).toEqual(['l-1']);
  });

  it('lists thousands of changes in time linear in their number (NFR-04)', () => {
    const changes = Array.from({ length: 40_000 }, (_, i) => ({ renderedId: `b${i}`, sourceId: null }));
    const runs = Array.from({ length: 3 }, () => {
      const t0 = performance.now();
      expect(navTargets({ changes, frontMatter: null }, 'rendered', [])).toHaveLength(40_000);
      return performance.now() - t0;
    });
    // A list search per change: 800 million comparisons, seconds.
    expect(Math.min(...runs)).toBeLessThan(150);
  });

  it('counter label', () => {
    expect(counterLabel(0, 3)).toBe('1 of 3');
    expect(counterLabel(5, 3)).toBe('3 of 3');
    expect(counterLabel(0, 0)).toBe('No changes');
  });
});

describe('folds', () => {
  it('expands engine folds one by one and all at once', () => {
    const e = engine(OLD, NEW);
    const folds = e.rendered.filter((b) => b.type === 'fold');
    expect(folds.length).toBeGreaterThan(0);
    expect(hasExpandableFolds(e.rendered, e.source)).toBe(true);
    const one = applyRenderedFolds(e.rendered, new Set([folds[0]!.id]));
    expect(one.length).toBeGreaterThan(e.rendered.length - 1);
    expect(one.some((b) => b.id === folds[0]!.id)).toBe(false);
    const all = expandAllRendered(e.rendered);
    expect(all.some((b) => b.type === 'fold')).toBe(false);
    expect(all.filter((b) => b.change !== 'same').length).toBe(e.rendered.filter((b) => b.change !== 'same').length);
  });

  it('source folds expand to their hidden lines', () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    const changed = long.replace('line 2\n', 'line two\n').replace('line 28\n', 'line twenty-eight\n');
    const rows = toSourceDiffRows(computeSourceDiff(long, changed));
    const fold = rows.find((r) => r.kind === 'fold')!;
    expect(fold).toBeDefined();
    expect(foldLabel(fold.kind === 'fold' ? fold.hiddenLines : 0)).toMatch(/^Show \d+ unchanged lines$/);
    const open = applySourceFolds(rows, new Set([fold.id]));
    expect(open.some((r) => r.kind === 'fold')).toBe(false);
    expect(expandAllSource(rows)).toEqual(open);
    expect(foldLabel(1)).toBe('Show 1 unchanged line');
  });

  it('board fixture folds carry no hidden content and stay folded', () => {
    expect(hasExpandableFolds(CHANGES_DEPLOY_RENDERED, CHANGES_DEPLOY_SOURCE)).toBe(false);
    expect(expandAllSource(CHANGES_DEPLOY_SOURCE)).toBe(CHANGES_DEPLOY_SOURCE);
    expect(expandAllRendered(CHANGES_DEPLOY_RENDERED)).toBe(CHANGES_DEPLOY_RENDERED);
  });
});

describe('folds of a page with many changes (NFR-04)', () => {
  // A paragraph changed every fifth: 40 changes, a fold between each two.
  const OLD_MANY = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} stays the same.\n`).join('\n');
  const NEW_MANY = OLD_MANY.replace(/Paragraph (\d*[05]) stays/g, 'Paragraph $1 changed');

  /** One `expandRenderedFold` / `expandSourceFold` per fold, until none is left (what the helpers must equal). */
  function referenceRendered(blocks: readonly RenderedDiffBlock[], open: (id: string) => boolean): readonly RenderedDiffBlock[] {
    let out = blocks;
    for (;;) {
      const fold = out.find((b) => b.type === 'fold' && open(b.id) && b.blocks !== undefined);
      if (!fold) return out;
      out = expandRenderedFold(out, fold.id);
    }
  }
  function referenceSource(rows: readonly SourceDiffRow[], open: (id: string) => boolean): readonly SourceDiffRow[] {
    let out = rows;
    for (const r of rows) if (r.kind === 'fold' && open(r.id) && r.rows !== undefined) out = expandSourceFold(out, r.id);
    return out;
  }

  it('"collapse unchanged" off shows every block, also after the 32nd fold', () => {
    const e = engine(OLD_MANY, NEW_MANY);
    expect(e.page.changes.length).toBe(40);
    expect(e.rendered.filter((b) => b.type === 'fold').length).toBeGreaterThan(32);
    const all = expandAllRendered(e.rendered);
    expect(all.some((b) => b.type === 'fold')).toBe(false);
    expect(all).toEqual(toRenderedDiffBlocks(e.page, { collapseUnchanged: false }));
    expect(expandAllSource(e.source).some((r) => r.kind === 'fold')).toBe(false);
  });

  it('expanding some folds gives what expanding them one by one gives (property)', () => {
    const e = engine(OLD_MANY, NEW_MANY);
    const blockFolds = e.rendered.filter((b) => b.type === 'fold').map((b) => b.id);
    const rowFolds = e.source.filter((r) => r.kind === 'fold').map((r) => r.id);
    fc.assert(
      fc.property(fc.subarray(blockFolds), fc.subarray(rowFolds), (b, r) => {
        const bs = new Set(b);
        const rs = new Set(r);
        expect(applyRenderedFolds(e.rendered, bs)).toEqual(referenceRendered(e.rendered, (id) => bs.has(id)));
        expect(applySourceFolds(e.source, rs)).toEqual(referenceSource(e.source, (id) => rs.has(id)));
      }),
      { numRuns: 200, seed: 20261107 },
    );
    expect(expandAllRendered(e.rendered)).toEqual(referenceRendered(e.rendered, () => true));
    expect(expandAllSource(e.source)).toEqual(referenceSource(e.source, () => true));
    expect(applySourceFolds(e.source, new Set())).toBe(e.source);
    expect(applyRenderedFolds(e.rendered, new Set())).toBe(e.rendered);
  });

  it('reads each row a few times, not once per fold', () => {
    let reads = 0;
    const counted = <T extends object>(x: T, key: keyof T & string): T => {
      const value = x[key];
      return Object.defineProperty({ ...x }, key, {
        get: () => {
          reads++;
          return value;
        },
        enumerable: true,
      });
    };
    const line = (n: number): SourceDiffRow => ({ id: `l${n}-${n}`, kind: 'add', oldNo: null, newNo: n, runs: [{ op: '', text: `line ${n}` }] });
    const rows: SourceDiffRow[] = [];
    for (let i = 0; i < 300; i++) {
      rows.push(counted(line(2 * i), 'kind'));
      rows.push(
        counted<SourceDiffRow>(
          { kind: 'fold', id: `f${i}`, hiddenLines: 1, rows: [line(2 * i + 1) as Extract<SourceDiffRow, { oldNo: number | null }>] },
          'kind',
        ),
      );
    }
    const blocks: RenderedDiffBlock[] = [];
    for (let i = 0; i < 300; i++) {
      const para = { id: `p${i}`, type: 'paragraph', change: 'add', runs: [] } as const;
      blocks.push(counted<RenderedDiffBlock>(para, 'type'));
      blocks.push(
        counted<RenderedDiffBlock>({ id: `f${i}`, type: 'fold', change: 'same', hiddenBlocks: 1, label: '', blocks: [{ ...para, id: `h${i}` }] }, 'type'),
      );
    }
    reads = 0;
    expect(expandAllSource(rows)).toHaveLength(600);
    expect(reads).toBeLessThan(5 * rows.length);
    reads = 0;
    expect(expandAllRendered(blocks)).toHaveLength(600);
    expect(reads).toBeLessThan(5 * blocks.length);
  });
});

describe('sourceRowForBlock (FR-DIFF-08 "Show TeX source diff")', () => {
  it('finds the changed TeX line of a modified math block', () => {
    const e = engine(OLD, NEW);
    const math = e.rendered.find((b) => b.type === 'math')!;
    expect(math.change).toBe('mod');
    const id = sourceRowForBlock(math, { changes: e.changes }, e.source);
    const row = e.source.find((r) => r.id === id);
    expect(row && 'runs' in row ? row.runs.map((r) => r.text).join('') : '').toContain('a = b');
  });
});

describe('sourceTextsFromRows (CodeMirror engine input)', () => {
  it('rebuilds both texts when nothing is hidden', () => {
    const a = 'one\ntwo\nthree\n';
    const b = 'one\n2\nthree\nfour\n';
    const rows = toSourceDiffRows(computeSourceDiff(a, b), { collapseUnchanged: false });
    expect(sourceTextsFromRows(rows)).toEqual({ oldText: a, newText: b });
  });

  it('gives up when lines before the first hunk are not in the rows', () => {
    expect(sourceTextsFromRows(CHANGES_DEPLOY_SOURCE)).toBeNull();
  });
});

describe('isEmptyDiff', () => {
  it('detects identical pages and whitespace-only changes ignored', () => {
    const same = engine(OLD, OLD);
    expect(isEmptyDiff({ changes: same.changes, rendered: same.rendered, source: same.source, binary: null, frontMatter: null })).toBe(true);
    const e = engine(OLD, NEW);
    expect(isEmptyDiff({ changes: e.changes, rendered: e.rendered, source: e.source, binary: null, frontMatter: null })).toBe(false);
  });
});
