import { assert, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { EditorState } from 'prosemirror-state';
import { decode } from '@gitedit/text';
import { createCanonicalDocument } from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { SMALL, STRUCTURES } from './fixtures/structures';
import { applyOp, opArb, type Op } from './ops';
import { bytesOf, checkLocality, checkSync } from './helpers';
import { sameBytes } from './corpus';

/**
 * Chained editing sessions (S-1, FR-EDIT-02/15/16): random sequences of WYSIWYG transactions (each printed against
 * the projection the previous one produced, as the editor does), Source-mode splices (re-projected per block
 * window), undo and redo on one canonical document, starting from LF, CRLF, BOM and mixed-line-ending bytes.
 *
 * After every step: the projection is in sync with the text (`assertProjectionInSync`) and means what a fresh parse
 * means; a WYSIWYG step leaves the bytes of untouched blocks and of the gaps between them alone; a Source step keeps
 * the node identity of the blocks before the edited one; undo/redo follow a model of the history. At the end, undoing
 * everything restores the original bytes exactly (line endings and BOM included).
 */

type Step =
  | { readonly k: 'pm'; readonly ops: readonly Op[] }
  | { readonly k: 'src'; readonly at: number; readonly del: number; readonly ins: string }
  | { readonly k: 'undo' }
  | { readonly k: 'redo' };

const SRC_CHARS = [...'ab x#*_`[]()!<>&|~-+.:$\\1=\n\n>'];
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ k: fc.constant('pm' as const), ops: fc.array(opArb, { minLength: 1, maxLength: 2 }) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('src' as const),
      at: fc.nat(),
      del: fc.integer({ min: 0, max: 12 }),
      ins: fc.array(fc.constantFrom(...SRC_CHARS), { maxLength: 8 }).map((a) => a.join('')),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ k: 'undo' as const }) },
  { weight: 1, arbitrary: fc.constant({ k: 'redo' as const }) },
);

const CORPUS = [SAMPLE, STRUCTURES, ...SMALL.filter((s) => s.length > 0)];
const RUNS = Number(process.env['MDB_SEQUENCE_RUNS'] ?? 600);

/**
 * One session on corpus text `di` in byte variant `variant`. `empties`: top-level places (modulo the block count) that
 * get an empty paragraph first (phantom records without bytes, as Enter twice leaves them): the printer's window
 * then has to bring them along instead of taking the whole document.
 */
function session(di: number, variant: number, steps: readonly Step[], empties: readonly number[], bump: (k: string) => void): boolean {
  const bytes = bytesOf(CORPUS[di]!, variant);
  const { text: original, encoding } = decode(bytes);
  const canon = createCanonicalDocument({ text: original, encoding, baseBlobOid: null });
  // History model: texts before each undoable change.
  const done: string[] = [];
  const undone: string[] = [];
  let proj = checkSync(canon, 'open');
  const log: string[] = [];
  for (const at of empties) {
    const tr = EditorState.create({ doc: proj.doc }).tr;
    const k = at % (proj.doc.childCount + 1);
    let pos = 0;
    for (let i = 0; i < k; i++) pos += proj.doc.child(i).nodeSize;
    tr.insert(pos, proj.doc.type.schema.nodes['paragraph']!.create());
    const before = canon.text;
    log.push(`empty(${k})`);
    canon.applyTransaction(proj.doc, tr.doc, { userEvent: 'input' });
    const next = checkSync(canon, log.join(' > '));
    checkLocality(before, proj, canon.text, next, 'empty paragraph');
    if (canon.text !== before) {
      done.push(before);
      undone.length = 0;
    }
    proj = next;
  }
  for (const step of steps) {
    const before = canon.text;
    if (step.k === 'pm') {
      const tr = EditorState.create({ doc: proj.doc }).tr;
      const labels: string[] = [];
      for (const op of step.ops) {
        try {
          const l = applyOp(tr, op);
          if (l) labels.push(l);
        } catch {
          // Not allowed by the schema here: skip.
        }
      }
      if (!tr.docChanged) continue;
      const label = labels.join(',');
      log.push(label);
      const result = canon.applyTransaction(proj.doc, tr.doc, { userEvent: 'input' });
      for (const b of result.blocks) bump(b.strategy);
      const next = checkSync(canon, `${log.join(' > ')}`);
      checkLocality(before, proj, canon.text, next, label);
      if (canon.text !== before) {
        done.push(before);
        undone.length = 0;
      }
      proj = next;
    } else if (step.k === 'src') {
      const from = before.length ? step.at % (before.length + 1) : 0;
      const to = Math.min(before.length, from + step.del);
      if (from === to && step.ins === '') continue;
      if (before.slice(from, to) === step.ins) continue;
      log.push(`src(${from},${to},${JSON.stringify(step.ins)})`);
      canon.apply([{ from, to, insert: step.ins }], { userEvent: 'input' });
      const next = checkSync(canon, log.join(' > '));
      // Blocks before the block preceding the edit keep their nodes (unless definitions changed). An edit in
      // the gap between two blocks touches both of them.
      const oldRecs = proj.blocks.records;
      let k = oldRecs.findIndex((r) => r.range.to >= from);
      if (k > 0 && from < oldRecs[k]!.range.from) k--;
      // The block preceding the edit is the nearest real one (phantom paragraphs have no bytes).
      while (k > 1 && oldRecs[k - 1]!.range.from === oldRecs[k - 1]!.range.to) k--;
      const defsSame = (proj.blocks as unknown as { defs: { key: string } }).defs.key === (next.blocks as unknown as { defs: { key: string } }).defs.key;
      if (defsSame && k > 1) {
        const kept = new Set<unknown>();
        next.doc.forEach((c) => kept.add(c));
        // Phantom (empty) paragraphs exist only in WYSIWYG and do not survive a re-parse of their window.
        for (let i = 0; i < k - 1; i++) {
          const r = oldRecs[i]!;
          if (r.range.from === r.range.to) continue;
          assert.isTrue(kept.has(r.pm), `identity before a Source edit (${log.join(' > ')})`);
        }
      }
      done.push(before);
      undone.length = 0;
      bump('source');
      proj = next;
    } else if (step.k === 'undo') {
      const ok = canon.undo();
      assert.equal(ok, done.length > 0, 'canUndo model');
      if (ok) {
        undone.push(before);
        assert.equal(canon.text, done.pop(), `undo (${log.join(' > ')})`);
        log.push('undo');
        bump('undo');
      }
      proj = checkSync(canon, log.join(' > '));
    } else {
      const ok = canon.redo();
      assert.equal(ok, undone.length > 0, 'canRedo model');
      if (ok) {
        done.push(before);
        assert.equal(canon.text, undone.pop(), `redo (${log.join(' > ')})`);
        log.push('redo');
        bump('redo');
      }
      proj = checkSync(canon, log.join(' > '));
    }
    expect(canon.canUndo).toBe(done.length > 0);
    expect(canon.canRedo).toBe(undone.length > 0);
  }
  // Undo everything: the original bytes come back (FR-EDIT-02, FR-EDIT-16).
  while (canon.undo());
  assert.equal(canon.text, original, log.join(' > '));
  assert.isTrue(sameBytes(canon.encodeBytes(), bytes), `bytes after undoing ${log.join(' > ')}`);
  checkSync(canon, 'undone');
  return true;
}

describe('editing sessions (WYSIWYG + Source + undo/redo on one canonical document)', () => {
  it(`${RUNS} random sessions of up to 10 steps`, () => {
    const stats = new Map<string, number>();
    const bump = (k: string): void => {
      stats.set(k, (stats.get(k) ?? 0) + 1);
    };
    let runs = 0;
    fc.assert(
      fc.property(fc.nat(CORPUS.length - 1), fc.nat(3), fc.array(stepArb, { minLength: 1, maxLength: 10 }), (di, variant, steps) => {
        runs++;
        return session(di, variant, steps, [], bump);
      }),
      { numRuns: RUNS, seed: Number(process.env['MDB_SEQUENCE_SEED'] ?? 4242) },
    );
    expect(runs).toBe(RUNS);
    console.log(`sessions: ${[...stats].map(([k, v]) => `${k}=${v}`).join(' ')}`);
  }, 900_000);

  it(`${Math.ceil(RUNS / 2)} random sessions with empty paragraphs in the page`, () => {
    let runs = 0;
    fc.assert(
      fc.property(
        fc.nat(CORPUS.length - 1),
        fc.nat(3),
        fc.array(stepArb, { minLength: 1, maxLength: 10 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 3 }),
        (di, variant, steps, empties) => {
          runs++;
          return session(di, variant, steps, empties, () => {});
        },
      ),
      { numRuns: Math.ceil(RUNS / 2), seed: Number(process.env['MDB_SEQUENCE_SEED'] ?? 4243) },
    );
    expect(runs).toBe(Math.ceil(RUNS / 2));
  }, 900_000);
});
