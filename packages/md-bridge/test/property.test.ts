import { assert, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { EditorState } from 'prosemirror-state';
import { applyEdits, DEFAULT_ENCODING } from '@gitedit/text';
import { DEFAULT_REPO_STYLE, assertProjectionInSync, createCanonicalDocument, semanticKey, type BlockRecord, type RepoStyle } from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { SMALL, STRUCTURES } from './fixtures/structures';
import { applyOp, opArb } from './ops';
import { closedFence, movedListMarkers, project } from './helpers';

const CORPUS = [SAMPLE, STRUCTURES, ...SMALL];
const RUNS = Number(process.env['MDB_PROPERTY_RUNS'] ?? 4000);

function keys(doc: import('prosemirror-model').Node): string[] {
  const out: string[] = [];
  doc.forEach((c) => out.push(semanticKey(c)));
  return out.filter((k) => k !== 'p()');
}

/** Default repo style, and a repo that wraps at 40 columns with other markers (the rewrap and style paths). */
const STYLES: readonly [string, RepoStyle, number][] = [
  ['default style', DEFAULT_REPO_STYLE, RUNS],
  [
    'lineWrap 40, * bullets, * emphasis, __ strong, setext, ~ fences',
    { bullet: '*', emphasis: '*', strong: '__', headingStyle: 'setext', lineWrap: 40, fence: '~', orderedDelimiter: ')', hardBreak: 'spaces', rule: '***' },
    Math.ceil(RUNS / 4),
  ],
];

describe.each(STYLES)('printer properties (random ProseMirror operations, S-1), %s', (_name, repoStyle, runs) => {
  it(`${runs} random operations: locality, semantics, undo/redo`, () => {
    const stats = new Map<string, number>();
    const bump = (k: string): void => {
      stats.set(k, (stats.get(k) ?? 0) + 1);
    };
    let applied = 0;
    fc.assert(
      fc.property(fc.nat(CORPUS.length - 1), fc.array(opArb, { minLength: 1, maxLength: 3 }), (di, ops) => {
        const text = CORPUS[di]!;
        const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null, style: repoStyle });
        const proj = canon.projection;
        const state = EditorState.create({ doc: proj.doc });
        const tr = state.tr;
        const labels: string[] = [];
        for (const op of ops) {
          try {
            const l = applyOp(tr, op);
            if (l) labels.push(l);
          } catch {
            // An operation the document does not allow (schema): skip it.
          }
        }
        if (!tr.docChanged) return true;
        applied++;
        const before = proj.doc;
        const after = tr.doc;
        const result = canon.applyTransaction(before, after, { userEvent: 'input' });
        const newText = canon.text;
        expect(applyEdits(text, result.edits)).toBe(newText);
        for (const b of result.blocks) bump(b.strategy);
        if (result.corrective) bump('corrective');
        // 1. Locality: blocks whose node did not change keep their bytes; so do gaps between such neighbours.
        const oldRecs = proj.blocks.records;
        const newRecs = result.projection.blocks.records;
        const newByPm = new Map<unknown, BlockRecord>();
        for (const r of newRecs) newByPm.set(r.pm, r);
        let prevPair: [BlockRecord, BlockRecord] | null = null;
        for (const r of oldRecs) {
          const n = newByPm.get(r.pm);
          if (!n) {
            prevPair = null;
            continue;
          }
          const oldBytes = text.slice(r.range.from, r.range.to);
          const newBytes = newText.slice(n.range.from, n.range.to);
          // An unclosed fence at the end of the file is closed when a block is added after it.
          if (!closedFence(oldBytes, newBytes) && !movedListMarkers(oldBytes, newBytes))
            assert.equal(newBytes, oldBytes, `untouched block ${labels.join(',')}`);
          if (prevPair) {
            const [po, pn] = prevPair;
            const oi = oldRecs.indexOf(po);
            const ni = newRecs.indexOf(pn);
            // Phantom (empty) paragraphs have no bytes: the gap next to one means nothing.
            const phantom = po.range.from === po.range.to || r.range.from === r.range.to;
            if (!phantom && oldRecs[oi + 1] === r && newRecs[ni + 1] === n) {
              assert.equal(newText.slice(pn.range.to, n.range.from), text.slice(po.range.to, r.range.from), `gap ${labels.join(',')}`);
            }
          }
          prevPair = [r, n];
        }
        // 2. Semantics: the final ProseMirror document means what the new bytes mean.
        assert.deepEqual(keys(result.projection.doc), keys(project(newText).doc), labels.join(','));
        assertProjectionInSync(newText, result.projection);
        // 3. Undo restores the original bytes (and meaning); redo restores the edit. (A change without a Markdown
        // encoding, e.g. a table row losing a cell, prints nothing: there is nothing to undo.)
        if (result.edits.length === 0) {
          bump('no-text-change');
          return true;
        }
        expect(canon.undo()).toBe(true);
        expect(canon.text).toBe(text);
        expect(keys(canon.projection.doc)).toEqual(keys(project(text).doc));
        expect(canon.redo()).toBe(true);
        expect(canon.text).toBe(newText);
        return true;
      }),
      { numRuns: runs, seed: Number(process.env['MDB_PROPERTY_SEED'] ?? 20261001) },
    );
    const total = [...stats.entries()].map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`property: ${applied} transactions applied; strategies: ${total}`);
    expect(applied).toBeGreaterThan(runs / 2);
  }, 600_000);
});
