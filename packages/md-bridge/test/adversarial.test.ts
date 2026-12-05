import { assert, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { EditorState } from 'prosemirror-state';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { applyEdits, decode, encode, DEFAULT_ENCODING } from '@gitedit/text';
import {
  assertProjectionInSync,
  createCanonicalDocument,
  DEFAULT_REPO_STYLE,
  offsetToPm,
  pmToOffset,
  printChange,
  projectText,
  semanticKey,
  stripBlockIds,
  type BlockRecord,
  type CanonicalDocument,
  type Projection,
  type RepoStyle,
} from '../src/index';
import { cloneDoc, closedFence, commonmarkExamples, movedListMarkers, project, schema } from './helpers';
import { gfmExamples, sameBytes, variants } from './corpus';
import { applyOp, opArb, type Op } from './ops';
import { NASTY } from './fixtures/nasty';
import { SAMPLE } from './fixtures/sample';
import { STRUCTURES } from './fixtures/structures';

/**
 * Adversarial review of FR-EDIT-02 / NFR-01 (fidelity) on a corpus built to break the source model
 * (`fixtures/nasty.ts`): nested containers, lazy continuation, loose/tight transitions, setext headings, definitions
 * in odd places, all HTML block kinds, ragged and escaped tables, emphasis edge cases, both hard-break forms, entities,
 * fences in lists, tabs, front matter variants, every math form, alerts, footnotes, raw dialect syntax.
 *
 * 1. Open + print is byte-identical (no-op, deep print, canonical save) in LF, CRLF, BOM, no-final-newline and mixed
 *    line endings.
 * 2. Fresh print (what paste, `markdownToSlice` and the block-reprint fallback produce) of every block of every corpus
 *    means the same as the block.
 * 3. Random WYSIWYG transactions of up to 6 operations: locality, semantics, undo/redo (default and wrap style).
 * 4. Editing sessions mixing WYSIWYG, Source edits biased to block boundaries (structural insertions), undo and redo
 *    on every byte variant; the projection stays in sync after every step and undoing everything restores the bytes.
 * 5. Selection mapping on the corpus (round trips, monotonicity, cursor after typing).
 *
 * Sizes: `MDB_ADV_RUNS` (property runs, default 600), `MDB_ADV_SEED`; the review ran 15+ seeds of each at 1,500 runs.
 */

const RUNS = Number(process.env['MDB_ADV_RUNS'] ?? 600);
const SEED = Number(process.env['MDB_ADV_SEED'] ?? 20261002);

function keys(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((c) => out.push(semanticKey(c)));
  return out.filter((k) => k !== 'p()');
}

const enc = new TextEncoder();

/** Byte variants of an LF text: LF, CRLF, BOM, mixed line endings (every third line ending is CRLF). */
function bytesOf(lf: string, variant: number): Uint8Array {
  switch (variant % 4) {
    case 0:
      return enc.encode(lf);
    case 1:
      return enc.encode(lf.replace(/\n/g, '\r\n'));
    case 2: {
      const b = enc.encode(lf);
      const out = new Uint8Array(b.length + 3);
      out.set([0xef, 0xbb, 0xbf]);
      out.set(b, 3);
      return out;
    }
    default: {
      let k = 0;
      return enc.encode(lf.replace(/\n/g, () => (k++ % 3 === 2 ? '\r\n' : '\n')));
    }
  }
}

function checkSync(canon: CanonicalDocument, label: string): Projection {
  const proj = canon.projection;
  try {
    assertProjectionInSync(canon.text, proj);
  } catch (e) {
    throw new Error(`${label}: ${(e as Error).message} ${JSON.stringify((e as { details?: unknown }).details)}\n${JSON.stringify(canon.text)}`, { cause: e });
  }
  assert.deepEqual(keys(proj.doc), keys(project(canon.text).doc), label);
  return proj;
}

/** Blocks whose node did not change keep their bytes, and so do the gaps between such neighbours. */
function checkLocality(oldText: string, oldProj: Projection, newText: string, newProj: Projection, label: string): void {
  const oldRecs = oldProj.blocks.records;
  const newRecs = newProj.blocks.records;
  const newByPm = new Map<unknown, BlockRecord>();
  for (const r of newRecs) newByPm.set(r.pm, r);
  let prev: [BlockRecord, BlockRecord] | null = null;
  for (const r of oldRecs) {
    const n = newByPm.get(r.pm);
    if (!n) {
      prev = null;
      continue;
    }
    const oldBytes = oldText.slice(r.range.from, r.range.to);
    const newBytes = newText.slice(n.range.from, n.range.to);
    if (!closedFence(oldBytes, newBytes) && !movedListMarkers(oldBytes, newBytes)) assert.equal(newBytes, oldBytes, `untouched block (${label})`);
    if (prev) {
      const po: BlockRecord = prev[0];
      const pn: BlockRecord = prev[1];
      const phantom = po.range.from === po.range.to || r.range.from === r.range.to;
      if (!phantom && oldRecs[oldRecs.indexOf(po) + 1] === r && newRecs[newRecs.indexOf(pn) + 1] === n) {
        assert.equal(newText.slice(pn.range.to, n.range.from), oldText.slice(po.range.to, r.range.from), `gap (${label})`);
      }
    }
    prev = [r, n];
  }
}

describe('adversarial corpus: open + save is byte-identical (NFR-01)', () => {
  it(`${NASTY.length} documents × 5 byte variants (LF, CRLF, BOM, no final newline, mixed)`, () => {
    const failures: string[] = [];
    NASTY.forEach((doc, i) => {
      for (const v of [...variants(doc), { name: 'mixed', bytes: bytesOf(doc, 3) }]) {
        try {
          const { text, encoding } = decode(v.bytes);
          const proj = projectText(text, schema);
          assertProjectionInSync(text, proj);
          const r1 = printChange({ text, blocks: proj.blocks, before: proj.doc, after: proj.doc, style: DEFAULT_REPO_STYLE });
          const r2 = printChange({ text, blocks: proj.blocks, before: proj.doc, after: cloneDoc(proj.doc), style: DEFAULT_REPO_STYLE });
          const deep = sameBytes(encode(applyEdits(text, r2.edits), encoding), v.bytes);
          const canonical = sameBytes(createCanonicalDocument({ text, encoding, baseBlobOid: null }).encodeBytes(), v.bytes);
          if (r1.edits.length !== 0 || !deep || !canonical) failures.push(`#${i} ${v.name}: noop=${r1.edits.length === 0} deep=${deep} canonical=${canonical}`);
        } catch (e) {
          failures.push(`#${i} ${v.name}: ${(e as Error).message}`);
        }
      }
    });
    expect(failures).toEqual([]);
  });
});

describe('fresh print (paste, markdownToSlice, block reprint) means what the block means', () => {
  /** Content a block printed alone cannot keep: footnote references (their definitions are elsewhere) and nested
   * marks of one type (`*(*a*)*`, which ProseMirror holds as two em marks; the printer writes one). */
  const excluded = (block: PMNode): boolean => {
    let skip = false;
    block.descendants((n) => {
      if (n.type.name === 'footnote_ref') skip = true;
      if (n.isText && new Set(n.marks.map((m) => m.type.name)).size !== n.marks.length) skip = true;
      return !skip;
    });
    return skip;
  };

  it('every top-level block of every corpus, printed into an empty page in the repo style', () => {
    const docs = [...NASTY, SAMPLE, STRUCTURES, ...gfmExamples(), ...commonmarkExamples().map((e) => e.markdown)];
    const failures: string[] = [];
    let n = 0;
    for (const md of docs) {
      project(md).doc.forEach((block) => {
        if (excluded(block)) return;
        n++;
        const slice = stripBlockIds(new Slice(Fragment.from(block), 0, 0), { styles: true });
        const base = project('');
        const after = schema.nodes['doc']!.create(null, slice.content);
        const r = printChange({ text: '', blocks: base.blocks, before: base.doc, after, style: DEFAULT_REPO_STYLE });
        if (r.corrective || JSON.stringify(keys(after)) !== JSON.stringify(keys(project(r.text).doc)))
          failures.push(`${JSON.stringify(md.slice(0, 80))} => ${JSON.stringify(r.text.slice(0, 120))} corrective=${r.corrective}`);
      });
    }
    expect(n).toBeGreaterThan(1000);
    expect(failures).toEqual([]);
  }, 300_000);
});

const WRAP_STYLE: RepoStyle = {
  bullet: '*',
  emphasis: '*',
  strong: '__',
  headingStyle: 'setext',
  lineWrap: 40,
  fence: '~',
  orderedDelimiter: ')',
  hardBreak: 'spaces',
  rule: '***',
};

describe.each([
  ['default style', DEFAULT_REPO_STYLE, RUNS],
  ['lineWrap 40 and other markers', WRAP_STYLE, Math.ceil(RUNS / 3)],
] as const)('random WYSIWYG transactions on the adversarial corpus, %s', (_name, style, runs) => {
  it(`${runs} transactions of up to 6 operations: locality, semantics, undo/redo`, () => {
    let applied = 0;
    fc.assert(
      fc.property(fc.nat(NASTY.length - 1), fc.array(opArb, { minLength: 1, maxLength: 6 }), (di, ops) => {
        const text = NASTY[di]!;
        const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null, style });
        const proj = canon.projection;
        const tr = EditorState.create({ doc: proj.doc }).tr;
        const labels: string[] = [];
        for (const op of ops) {
          try {
            const l = applyOp(tr, op);
            if (l) labels.push(l);
          } catch {
            // Not allowed by the schema here: skip.
          }
        }
        if (!tr.docChanged) return true;
        applied++;
        const result = canon.applyTransaction(proj.doc, tr.doc, { userEvent: 'input' });
        const newText = canon.text;
        expect(applyEdits(text, result.edits)).toBe(newText);
        checkLocality(text, proj, newText, result.projection, labels.join(','));
        assert.deepEqual(keys(result.projection.doc), keys(project(newText).doc), labels.join(','));
        assertProjectionInSync(newText, result.projection);
        if (result.edits.length === 0) return true;
        expect(canon.undo()).toBe(true);
        expect(canon.text).toBe(text);
        expect(keys(canon.projection.doc)).toEqual(keys(project(text).doc));
        expect(canon.redo()).toBe(true);
        expect(canon.text).toBe(newText);
        return true;
      }),
      { numRuns: runs, seed: SEED },
    );
    expect(applied).toBeGreaterThan(runs / 3);
  }, 600_000);
});

/** Source-mode insertions that create or break structure. */
const STRUCTURAL = [
  '\n\n',
  '\n- ',
  '\n> ',
  '\n```\n',
  '\n---\n',
  '\n<div>\n',
  '\n|a|b|\n|-|-|\n',
  '\n$$\n',
  '\n:::note\n',
  '[x]: /y\n',
  '[^1]: z\n',
  '\n    ',
  '\t',
  '</details>\n',
];
const SRC_CHARS = [...'\n\n\n  \t>>--*+1.)#=`~|$:<[]!a b{}%\\'];

type Step =
  | { readonly k: 'pm'; readonly ops: readonly Op[] }
  | { readonly k: 'src'; readonly anchor: number; readonly pick: number; readonly off: number; readonly del: number; readonly ins: string }
  | { readonly k: 'undo' }
  | { readonly k: 'redo' };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ k: fc.constant('pm' as const), ops: fc.array(opArb, { minLength: 1, maxLength: 3 }) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant('src' as const),
      anchor: fc.nat(3),
      pick: fc.nat(),
      off: fc.integer({ min: -2, max: 2 }),
      del: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 40 })),
      ins: fc.oneof(
        fc.constant(''),
        fc.array(fc.constantFrom(...SRC_CHARS), { maxLength: 6 }).map((a) => a.join('')),
        fc.constantFrom(...STRUCTURAL),
      ),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ k: 'undo' as const }) },
  { weight: 1, arbitrary: fc.constant({ k: 'redo' as const }) },
);

/** A Source position near structure: a block boundary (anchor 0), a line start (1), anywhere (2, 3). */
function sourcePosition(text: string, proj: Projection, s: Extract<Step, { k: 'src' }>): number {
  const recs = proj.blocks.records;
  let p: number;
  if (s.anchor === 0 && recs.length) {
    const r = recs[s.pick % recs.length]!;
    p = s.pick % 2 ? r.range.to : r.range.from;
  } else if (s.anchor === 1) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
    p = starts[s.pick % starts.length]!;
  } else p = text.length ? s.pick % (text.length + 1) : 0;
  return Math.max(0, Math.min(text.length, p + s.off));
}

const FAR = /^[ \t>]*(?:<\/?details\b|:::|!!!|\?\?\?|<\/?[A-Z])|\{%-?\s*(?:end)?(?:raw|comment|highlight)\b/im;
const endOf = (t: string, b: number): number => {
  const e = t.indexOf('\n', b);
  return e < 0 ? t.length : e;
};
const lineAround = (t: string, a: number, b: number): string => {
  const e = t.indexOf('\n', b);
  return t.slice(t.lastIndexOf('\n', a - 1) + 1, e < 0 ? t.length : e);
};

describe('editing sessions on the adversarial corpus (WYSIWYG + Source + undo/redo)', () => {
  const corpus = NASTY.filter((s) => s.length > 0);
  it(`${Math.ceil(RUNS / 3)} sessions of up to 20 steps`, () => {
    fc.assert(
      fc.property(fc.nat(corpus.length - 1), fc.nat(3), fc.array(stepArb, { minLength: 1, maxLength: 20 }), (di, variant, steps) => {
        const bytes = bytesOf(corpus[di]!, variant);
        const { text: original, encoding } = decode(bytes);
        const canon = createCanonicalDocument({ text: original, encoding, baseBlobOid: null });
        const done: string[] = [];
        const undone: string[] = [];
        let proj = checkSync(canon, 'open');
        const log: string[] = [];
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
            log.push(labels.join(','));
            canon.applyTransaction(proj.doc, tr.doc, { userEvent: 'input' });
            const next = checkSync(canon, log.join(' > '));
            checkLocality(before, proj, canon.text, next, log.join(' > '));
            if (canon.text !== before) {
              done.push(before);
              undone.length = 0;
            }
            proj = next;
          } else if (step.k === 'src') {
            const from = sourcePosition(before, proj, step);
            const to = Math.min(before.length, from + step.del);
            if ((from === to && step.ins === '') || before.slice(from, to) === step.ins) continue;
            log.push(`src(${from},${to},${JSON.stringify(step.ins)})`);
            canon.apply([{ from, to, insert: step.ins }], { userEvent: 'input' });
            const next = checkSync(canon, log.join(' > '));
            // Blocks before the block preceding the edit keep their nodes (unless definitions changed, or far-reaching
            // syntax before the edit regroups them: a `<details>` opener whose partner the edit uncovered or hid).
            const oldRecs = proj.blocks.records;
            let k = oldRecs.findIndex((r) => r.range.to >= from);
            if (k > 0 && from < oldRecs[k]!.range.from) k--;
            while (k > 1 && oldRecs[k - 1]!.range.from === oldRecs[k - 1]!.range.to) k--;
            const defsKey = (p: Projection): string => (p.blocks as unknown as { defs: { key: string } }).defs.key;
            // Front matter appearing or disappearing at the start regroups the blocks before the edit too.
            const far =
              FAR.test(before.slice(0, endOf(before, to))) ||
              FAR.test(lineAround(canon.text, from, from + step.ins.length)) ||
              before.startsWith('---') ||
              canon.text.startsWith('---');
            if (defsKey(proj) === defsKey(next) && k > 1 && !far) {
              const kept = new Set<unknown>();
              next.doc.forEach((c) => kept.add(c));
              for (let i = 0; i < k - 1; i++) {
                const r = oldRecs[i]!;
                if (r.range.from !== r.range.to) assert.isTrue(kept.has(r.pm), `identity before a Source edit (${log.join(' > ')})`);
              }
            }
            done.push(before);
            undone.length = 0;
            proj = next;
          } else if (step.k === 'undo') {
            const ok = canon.undo();
            assert.equal(ok, done.length > 0, 'canUndo model');
            if (ok) {
              undone.push(before);
              assert.equal(canon.text, done.pop(), `undo (${log.join(' > ')})`);
              log.push('undo');
            }
            proj = checkSync(canon, log.join(' > '));
          } else {
            const ok = canon.redo();
            assert.equal(ok, undone.length > 0, 'canRedo model');
            if (ok) {
              done.push(before);
              assert.equal(canon.text, undone.pop(), `redo (${log.join(' > ')})`);
              log.push('redo');
            }
            proj = checkSync(canon, log.join(' > '));
          }
        }
        while (canon.undo());
        assert.equal(canon.text, original, log.join(' > '));
        assert.isTrue(sameBytes(canon.encodeBytes(), bytes), `bytes after undoing ${log.join(' > ')}`);
        checkSync(canon, 'undone');
        return true;
      }),
      { numRuns: Math.ceil(RUNS / 3), seed: SEED },
    );
  }, 900_000);
});

describe('selection mapping on the adversarial corpus (FR-EDIT-01)', () => {
  const textPositions = (doc: PMNode): number[] => {
    const out: number[] = [];
    doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      for (let i = 0; i <= node.content.size; i++) out.push(pos + 1 + i);
      return false;
    });
    return out;
  };

  it('round-trips text positions and is monotonic', () => {
    for (const text of NASTY) {
      const proj = project(text);
      for (const pos of textPositions(proj.doc)) {
        const off = pmToOffset(proj, pos);
        assert.isAtLeast(off, 0);
        assert.isAtMost(off, text.length);
        const back = offsetToPm(proj, off, 1);
        const $p = proj.doc.resolve(pos);
        if ($p.parent.content.size === 0) continue;
        // Exact inside text; at an inline atom or mark edge the two sides may meet.
        if (back !== pos) assert.isAtMost(Math.abs(back - pos), 1, `${JSON.stringify(text.slice(0, 40))} pos ${pos} -> ${off} -> ${back}`);
      }
      let last = -1;
      for (let off = 0; off <= text.length; off++) {
        const pos = offsetToPm(proj, off, 1);
        assert.isAtLeast(pos, last, `${JSON.stringify(text.slice(0, 40))} offset ${off}`);
        assert.isAtMost(pos, proj.doc.content.size);
        last = pos;
      }
    }
  });

  it('maps the cursor after a typed character to the offset after that character (delimiters may sit between)', () => {
    let checked = 0;
    fc.assert(
      fc.property(fc.nat(NASTY.length - 1), fc.nat(), fc.constantFrom('x', 'Q', '9'), (di, pick, ch) => {
        const c = createCanonicalDocument({ text: NASTY[di]!, encoding: DEFAULT_ENCODING, baseBlobOid: null });
        const doc = c.projection.doc;
        const spots: number[] = [];
        doc.descendants((node, pos) => {
          if (!node.isTextblock || node.type.spec.code) return true;
          node.forEach((child, off) => {
            if (child.isText && !child.marks.some((m) => m.type.name === 'code')) for (let i = 0; i < child.text!.length; i++) spots.push(pos + 1 + off + i);
          });
          return false;
        });
        if (!spots.length) return true;
        const at = spots[pick % spots.length]!;
        const tr = EditorState.create({ doc }).tr.insertText(ch, at);
        const r = c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
        if (r.corrective) return true;
        const off = pmToOffset(r.projection, at + 1);
        const t = c.text;
        let k = off;
        while (k > 0 && t[k - 1] !== ch && /[*_~`[\]!<>()]/.test(t[k - 1]!) && off - k < 4) k--;
        assert.equal(t[k - 1], ch, `${di} at ${at}: offset ${off} in ${JSON.stringify(t.slice(off - 8, off + 4))}`);
        checked++;
        return true;
      }),
      { numRuns: Math.max(200, RUNS), seed: SEED },
    );
    expect(checked).toBeGreaterThan(100);
  }, 300_000);
});
