import { describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { applyEdits, DEFAULT_ENCODING } from '@gitedit/text';
import { parse } from '@gitedit/markdown';
import { createCanonicalDocument, DEFAULT_REPO_STYLE, printChange, projectDocument, type Projection } from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { STRUCTURES } from './fixtures/structures';
import { schema } from './helpers';

/**
 * S-1 performance (IMPLEMENTATION 3.4): on a ~1,000-line page, p95 per keystroke of printer + block re-parse +
 * verify < 1 ms; projection of the page < 300 ms.
 *
 * Numbers depend heavily on the machine and its load (other test files run in parallel). The `calibration` line
 * reports the plain parse of the page, which the prototype measured at 40-58 ms for 980 lines: compare against it.
 * Assertions are generous by default; run this file alone with `MDB_BENCH_STRICT=1` to assert the S-1 targets:
 * `pnpm vitest run --project md-bridge test/bench.test.ts`.
 */

const STRICT = process.env['MDB_BENCH_STRICT'] === '1';

function bigPage(minLines = 1000): string {
  const parts: string[] = [];
  let i = 0;
  while (parts.join('\n').split('\n').length < minLines) {
    const s = (i % 2 === 0 ? SAMPLE : STRUCTURES).replace(/\[\^(1|note)\]/g, `[^$1${i}]`).replace(/\[(rb|docs)\]/g, `[$1${i}]`);
    parts.push(i === 0 ? s : s.replace(/^---\n[\s\S]*?\n---\n/, ''));
    i++;
  }
  return parts.join('\n');
}

const stats = (xs: number[]): { p50: number; p95: number; p99: number; max: number } => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number): number => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1]! };
};
const fmt = (o: Record<string, number>): string =>
  Object.entries(o)
    .map(([k, v]) => `${k} ${v.toFixed(3)} ms`)
    .join(', ');

function textblocks(doc: PMNode, kinds: readonly string[]): { pos: number; node: PMNode }[] {
  const out: { pos: number; node: PMNode }[] = [];
  doc.descendants((node, pos) => {
    if (kinds.includes(node.type.name) && node.content.size > 3) out.push({ pos, node });
    return !node.isTextblock;
  });
  return out;
}

/** End position of the content of the first textblock whose text starts with `prefix`. */
function endOf(doc: PMNode, prefix: string, nth = 0): number {
  let hit = -1;
  let k = 0;
  doc.descendants((node, pos) => {
    if (hit >= 0) return false;
    if (node.isTextblock && node.textContent.startsWith(prefix)) {
      if (k++ === nth) hit = pos + 1 + node.content.size;
      return false;
    }
    return true;
  });
  if (hit < 0) throw new Error(`not found: ${prefix}`);
  return hit;
}

describe('performance on a ~1,000-line page (S-1)', () => {
  const page = bigPage();
  const lines = page.split('\n').length;

  it(`projection of a ${lines}-line page`, () => {
    const t: number[] = [];
    const parseOnly: number[] = [];
    for (let k = 0; k < 8; k++) {
      const s = performance.now();
      const parsed = parse(page);
      const m = performance.now();
      projectDocument(parsed, [], schema);
      t.push(performance.now() - s);
      parseOnly.push(m - s);
    }
    const p = stats(t.slice(2));
    console.log(`calibration: parse() of the page p50 ${stats(parseOnly.slice(2)).p50.toFixed(1)} ms (prototype: 40-58 ms for 980 lines)`);
    console.log(`projection (parse + project), ${lines} lines / ${(page.length / 1024).toFixed(0)} KB: ${fmt(p)}`);
    expect(p.p50).toBeLessThan(STRICT ? 300 : 3000);
  }, 120_000);

  for (const [label, kinds] of [
    ['random positions in paragraphs', ['paragraph']],
    ['random positions in headings, list items, quotes and table cells', ['paragraph', 'heading', 'table_cell']],
  ] as const) {
    it(`per keystroke: printer + block re-parse + verify (${label})`, () => {
      let proj: Projection = projectDocument(parse(page), [], schema);
      let text = page;
      const times: number[] = [];
      let seed = 1;
      const rnd = (n: number): number => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const strategies = new Map<string, number>();
      for (let k = 0; k < 600; k++) {
        const tbs = textblocks(proj.doc, kinds);
        const t = tbs[rnd(tbs.length)]!;
        const at = t.pos + 1 + 1 + rnd(t.node.content.size - 1);
        const ch = 'etaoin shrdlu'[rnd(13)]!;
        const tr = EditorState.create({ doc: proj.doc }).tr.insertText(ch, at);
        const s = performance.now();
        const r = printChange({ text, blocks: proj.blocks, before: proj.doc, after: tr.doc, style: DEFAULT_REPO_STYLE });
        const e = performance.now();
        if (k >= 50) times.push(e - s);
        for (const b of r.blocks) strategies.set(b.strategy, (strategies.get(b.strategy) ?? 0) + 1);
        text = applyEdits(text, r.edits);
        proj = r.projection;
      }
      const st = stats(times);
      console.log(`keystroke (${label}): ${fmt(st)}; strategies ${[...strategies].map(([a, b]) => `${a}=${b}`).join(' ')}`);
      expect(st.p95).toBeLessThan(STRICT ? 1 : 20);
    }, 120_000);
  }

  it('per keystroke with an empty paragraph elsewhere in the page: about the cost without one', () => {
    const text = bigPage(3000);
    /**
     * Types 200 characters into a list item far down the page (`empty`: an empty paragraph near the top first). `work`:
     * the `Map.prototype.set` calls of the last keystrokes, a count that grows with the blocks the printer looks at.
     */
    const run = (empty: boolean): { times: number[]; work: number; phantom: boolean } => {
      const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });
      if (empty) {
        // Enter twice after a block leaves an empty paragraph: a record without bytes.
        const doc = canon.projection.doc;
        let at = 0;
        for (let i = 0; i < 4; i++) at += doc.child(i).nodeSize;
        canon.applyTransaction(doc, EditorState.create({ doc }).tr.insert(at, schema.nodes['paragraph']!.create()).doc, { userEvent: 'input' });
      }
      const times: number[] = [];
      let work = 0;
      for (let k = 0; k < 200; k++) {
        const doc = canon.projection.doc;
        const tr = EditorState.create({ doc }).tr.insertText('x', endOf(doc, 'Configure', 5));
        const counted = k >= 197;
        const sets = counted ? vi.spyOn(Map.prototype, 'set') : null;
        const s = performance.now();
        try {
          canon.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
        } finally {
          work += sets?.mock.calls.length ?? 0;
          sets?.mockRestore();
        }
        if (k >= 20 && !counted) times.push(performance.now() - s);
      }
      const phantom = canon.projection.blocks.records.some((r) => r.range.from === r.range.to && r.pm.content.size === 0);
      return { times, work, phantom };
    };
    const without = run(false);
    const withEmpty = run(true);
    expect(withEmpty.phantom).toBe(true);
    console.log(
      `keystroke ${text.split('\n').length} lines: without an empty paragraph ${fmt(stats(without.times))}, ${without.work / 3} map writes; ` +
        `with one ${fmt(stats(withEmpty.times))}, ${withEmpty.work / 3} map writes`,
    );
    // Before: the whole document per keystroke (about 7x the map writes at this size, 4-6x the time). Counted, not
    // timed, so the check holds on a loaded machine.
    expect(withEmpty.work).toBeLessThanOrEqual(without.work + 50);
  }, 120_000);

  it('typing sentences through the canonical document (printer + history), then undo with re-projection', () => {
    const canon = createCanonicalDocument({ text: page, encoding: DEFAULT_ENCODING, baseBlobOid: null });
    const sentence = ' The quick brown fox, 42 times (really): fine.';
    const targets = [
      ['paragraph', 'This guide explains', 3],
      ['list item', 'Configure', 5],
      ['quote', 'Alerts are GitHub', 2],
      ['table cell', 'Prints the plan', 4],
    ] as const;
    const times: number[] = [];
    for (const [, prefix, nth] of targets) {
      for (let i = 0; i < sentence.length; i++) {
        const doc = canon.projection.doc;
        const at = endOf(doc, prefix, nth);
        const tr = EditorState.create({ doc }).tr.insertText(sentence[i]!, at);
        const s = performance.now();
        canon.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
        times.push(performance.now() - s);
      }
    }
    const st = stats(times.slice(10));
    console.log(`typing ${times.length} characters (canonical.applyTransaction): ${fmt(st)}`);
    const u: number[] = [];
    for (let k = 0; k < 50 && canon.canUndo; k++) {
      const s = performance.now();
      canon.undo();
      void canon.projection;
      u.push(performance.now() - s);
    }
    console.log(`undo + re-projection: ${u.map((x) => x.toFixed(2)).join(', ')} ms`);
    expect(canon.text).toBe(page);
    expect(st.p95).toBeLessThan(STRICT ? 1 : 20);
  }, 120_000);
});
