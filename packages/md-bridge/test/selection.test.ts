import { assert, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { createCanonicalDocument, offsetRangeToPm, offsetToPm, pmToOffset, type BlockRecord, type Projection } from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { SMALL, STRUCTURES } from './fixtures/structures';
import { gfmExamples } from './corpus';
import { project } from './helpers';

/**
 * The atom source map between canonical offsets and ProseMirror positions (FR-EDIT-01: Source ⇄ WYSIWYG keeps the
 * cursor; IMPLEMENTATION 3.4 step 3.3: a cursor inside markup snaps to the nearest atom).
 */

/** Every position between two characters (or at the edges) of a textblock's content. */
function textPositions(doc: PMNode): number[] {
  const out: number[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    for (let i = 0; i <= node.content.size; i++) out.push(pos + 1 + i);
    return false;
  });
  return out;
}

function textblockAt(doc: PMNode, pos: number): PMNode | null {
  const $p = doc.resolve(pos);
  return $p.parent.isTextblock ? $p.parent : null;
}

const DOCS = [SAMPLE, STRUCTURES, ...SMALL, ...gfmExamples()];

describe('selection mapping (atom source map)', () => {
  it('maps every cursor position in text to an offset and back to the same position', () => {
    let checked = 0;
    for (const text of DOCS) {
      const proj: Projection = project(text);
      for (const pos of textPositions(proj.doc)) {
        const off = pmToOffset(proj, pos);
        expect(off).toBeGreaterThanOrEqual(0);
        expect(off).toBeLessThanOrEqual(text.length);
        const back = offsetToPm(proj, off, 1);
        const tb = textblockAt(proj.doc, pos);
        // An empty textblock without bytes (a missing table cell) snaps to its neighbour.
        if (tb && tb.content.size === 0) continue;
        // Positions inside text map back exactly; at an inline atom edge the two sides of the atom may meet.
        if (back !== pos) {
          assert.isAtMost(Math.abs(back - pos), 1, `${JSON.stringify(text.slice(0, 60))} pos ${pos} -> ${off} -> ${back}`);
          assert.isAbove(tb?.textContent.length ?? 0, 0);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(2000);
  });

  it('is monotonic: later offsets never map to earlier positions', () => {
    for (const text of DOCS) {
      const proj = project(text);
      let last = -1;
      for (let off = 0; off <= text.length; off++) {
        const pos = offsetToPm(proj, off, 1);
        expect(pos, `${JSON.stringify(text.slice(0, 60))} offset ${off}`).toBeGreaterThanOrEqual(last);
        expect(pos).toBeLessThanOrEqual(proj.doc.content.size);
        last = pos;
      }
    }
  });

  it('snaps a Source cursor inside markup to the nearest text position', () => {
    const text = 'Some **bold** and [a link](https://example.com) here.\n\n- item one\n- item *two*\n';
    const proj = project(text);
    const at = (needle: string, delta = 0): number => text.indexOf(needle) + delta;
    const charAt = (pos: number): string => proj.doc.textBetween(pos, pos + 1);
    // Inside the opening `**`: the cursor lands before "bold".
    expect(charAt(offsetToPm(proj, at('**bold', 1), 1))).toBe('b');
    // Inside the link destination: the cursor lands after the link text (a link's syntax after its text).
    const inDest = offsetToPm(proj, at('example.com'), -1);
    expect(proj.doc.textBetween(inDest - 6, inDest)).toBe('a link');
    // On a list marker: the start of the item's text.
    expect(charAt(offsetToPm(proj, at('- item one'), 1))).toBe('i');
    // Exact positions inside words.
    expect(charAt(offsetToPm(proj, at('bold', 2), 1))).toBe('l');
    expect(pmToOffset(proj, offsetToPm(proj, at('two', 1), 1))).toBe(at('two', 1));
  });

  it('maps positions inside code blocks line by line', () => {
    const text = '> quote\n>\n> ```js\n> const a = 1;\n> let b = 2;\n> ```\n';
    const proj = project(text);
    let code: { node: PMNode; pos: number } | null = null;
    proj.doc.descendants((node, pos) => {
      if (node.type.name === 'code_block') code = { node, pos };
      return !code;
    });
    const c = code as unknown as { node: PMNode; pos: number };
    const value = c.node.textContent;
    for (let i = 0; i <= value.length; i++) {
      const pos = c.pos + 1 + i;
      const off = pmToOffset(proj, pos);
      if (i < value.length && value[i] !== '\n') assert.equal(text[off], value[i], `index ${i}`);
      expect(offsetToPm(proj, off, 1)).toBe(pos);
    }
  });
});

/** Counts reads of the projection's records (by index) until `stop` is called. */
function countRecordReads(proj: Projection): { reads: () => number; stop: () => void } {
  const index = proj.blocks as { records: readonly BlockRecord[] };
  const records = index.records;
  let n = 0;
  index.records = new Proxy(records, {
    get(t, k, r) {
      if (typeof k === 'string' && /^\d+$/.test(k)) n++;
      return Reflect.get(t, k, r) as unknown;
    },
  });
  return { reads: () => n, stop: () => void (index.records = records) };
}

const isPhantom = (r: BlockRecord): boolean => r.range.from === r.range.to && r.pm.type.name === 'paragraph' && r.pm.content.size === 0;

describe('block lookup (D-36: change marks and underlines resolve many ranges per rebuild)', () => {
  const big = Array.from({ length: 3000 }, (_, i) => `Paragraph ${i} with *emphasis* and \`code\`.`).join('\n\n') + '\n';

  it('finds the block of an offset and the ends of a range over several blocks by binary search', () => {
    const proj = project(big);
    const count = countRecordReads(proj);
    const off = big.indexOf('Paragraph 2999') + 3;
    const pos = offsetToPm(proj, off);
    expect(count.reads()).toBeLessThan(60);
    expect(proj.doc.resolve(pos).parent.textContent).toMatch(/^Paragraph 2999/);
    // The text check of a range over several blocks walks those blocks, not the document from its start.
    const walk = vi.spyOn(proj.doc.content, 'nodesBetween');
    const r = offsetRangeToPm(proj, big.indexOf('Paragraph 2997'), big.indexOf('Paragraph 2999') + 5);
    expect(count.reads()).toBeLessThan(200);
    expect(walk).not.toHaveBeenCalled();
    count.stop();
    expect(proj.doc.textBetween(r.from, r.to, '|')).toMatch(/^Paragraph 2997 .*\|Parag$/);
  });

  it('picks the block a linear scan picks, with empty paragraphs (no bytes) after blocks and at the end', () => {
    const c = createCanonicalDocument({ text: 'First line.\n\nSecond line.\n\n- item\n\nLast line.\n', encoding: DEFAULT_ENCODING, baseBlobOid: null });
    // Empty paragraphs after the first paragraph (two), after the list and at the end (Enter twice).
    for (const [after, n] of [
      ['First', 2],
      ['item', 1],
      ['Last', 1],
    ] as const) {
      const doc = c.projection.doc;
      let at = -1;
      doc.forEach((node, pos) => {
        if (at < 0 && node.textContent.startsWith(after)) at = pos + node.nodeSize;
      });
      const empty = Array.from({ length: n }, () => doc.type.schema.nodes['paragraph']!.create());
      c.applyTransaction(doc, EditorState.create({ doc }).tr.insert(at, empty).doc, { userEvent: 'input' });
    }
    const proj = c.projection;
    const recs = proj.blocks.records;
    expect(recs.filter(isPhantom)).toHaveLength(4);
    const starts: number[] = [];
    proj.doc.forEach((_n, pos) => void starts.push(pos));
    for (let off = 0; off <= c.text.length; off++)
      for (const assoc of [-1, 1] as const) {
        // The linear scan the lookup replaced: the last record starting at or before the offset, except an empty
        // paragraph at the end of the block before it.
        let ri = 0;
        for (let i = 0; i < recs.length; i++) {
          const r = recs[i]!;
          if (r.range.from > off) break;
          if (i > 0 && isPhantom(r) && r.range.from === off && off <= recs[ri]!.range.to && !isPhantom(recs[ri]!)) continue;
          ri = i;
        }
        const want = off > recs[ri]!.range.to && ri + 1 < recs.length && assoc > 0 ? ri + 1 : ri;
        const pos = offsetToPm(proj, off, assoc);
        expect(pos, `offset ${off} assoc ${assoc}`).toBeGreaterThan(starts[want]!);
        expect(pos, `offset ${off} assoc ${assoc}`).toBeLessThan(starts[want]! + proj.doc.child(want).nodeSize);
      }
  });
});
