import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyEdits, decode, encode } from '@gitedit/text';
import { assertProjectionInSync, createCanonicalDocument, DEFAULT_REPO_STYLE, printChange, projectText } from '../src/index';
import { cloneDoc, commonmarkExamples, schema } from './helpers';
import { fixtureRepo, gfmExamples, sameBytes, variants, type FixtureRepo } from './corpus';
import { SAMPLE } from './fixtures/sample';
import { STRUCTURES } from './fixtures/structures';

/**
 * NFR-01 / FR-EDIT-02 / S-1 exit criterion: open + print without edits is byte-identical, for every corpus
 * document in LF, CRLF, BOM and no-final-newline variants. Two prints per document:
 * - "no-op": the ProseMirror document is unchanged (what a save without edits does);
 * - "deep": every node gets a new identity (`Node.fromJSON(doc.toJSON())`), so every block goes through the
 *   format-preserving printer — the strongest check of the source model.
 */

interface Outcome {
  readonly noop: boolean;
  readonly deep: boolean;
  readonly canonical: boolean;
}

function roundTrip(bytes: Uint8Array): Outcome {
  const { text, encoding } = decode(bytes);
  const proj = projectText(text, schema);
  assertProjectionInSync(text, proj);
  const r1 = printChange({ text, blocks: proj.blocks, before: proj.doc, after: proj.doc, style: DEFAULT_REPO_STYLE });
  const noop = r1.edits.length === 0 && sameBytes(encode(applyEdits(text, r1.edits), encoding), bytes);
  const r2 = printChange({ text, blocks: proj.blocks, before: proj.doc, after: cloneDoc(proj.doc), style: DEFAULT_REPO_STYLE });
  const deep = sameBytes(encode(applyEdits(text, r2.edits), encoding), bytes);
  const canon = createCanonicalDocument({ text, encoding, baseBlobOid: null });
  const canonical = sameBytes(canon.encodeBytes(), bytes);
  return { noop, deep, canonical };
}

function runCorpus(name: string, docs: readonly string[]): void {
  it(`${name}: ${docs.length} documents × 4 byte variants round-trip byte-identically`, () => {
    const failures: string[] = [];
    let n = 0;
    docs.forEach((doc, i) => {
      for (const v of variants(doc)) {
        n++;
        let o: Outcome;
        try {
          o = roundTrip(v.bytes);
        } catch (e) {
          failures.push(`#${i + 1} ${v.name}: ${(e as Error).message}`);
          continue;
        }
        if (!o.noop || !o.deep || !o.canonical)
          failures.push(`#${i + 1} ${v.name}: noop=${o.noop} deep=${o.deep} canonical=${o.canonical} ${JSON.stringify(doc.slice(0, 80))}`);
      }
    });
    console.log(`${name}: ${n - failures.length}/${n} byte-identical (no-op, deep print and canonical save)`);
    expect(failures).toEqual([]);
  }, 300_000);
}

describe('fidelity corpus (NFR-01)', () => {
  runCorpus(
    'CommonMark 0.31.2 spec examples',
    commonmarkExamples().map((e) => e.markdown),
  );
  runCorpus('GFM and GitHub extension examples', gfmExamples());
  runCorpus('realistic pages', [SAMPLE, STRUCTURES]);

  describe('fixture repository (tools/fixture-repo)', () => {
    let repo: FixtureRepo | null = null;
    beforeAll(async () => {
      repo = await fixtureRepo(25);
    }, 180_000);
    afterAll(() => repo?.dispose());

    it('every Markdown file round-trips byte-identically as stored and in 4 variants', () => {
      const files = repo!.files;
      expect(files.length).toBeGreaterThan(20);
      const failures: string[] = [];
      let n = 0;
      for (const f of files) {
        const stored = roundTrip(f.bytes);
        n++;
        if (!stored.noop || !stored.deep || !stored.canonical) failures.push(`${f.path} (as stored): ${JSON.stringify(stored)}`);
        const lf = decode(f.bytes).text;
        for (const v of variants(lf)) {
          n++;
          const o = roundTrip(v.bytes);
          if (!o.noop || !o.deep || !o.canonical) failures.push(`${f.path} ${v.name}: ${JSON.stringify(o)}`);
        }
      }
      console.log(`fixture repository: ${files.length} Markdown files, ${n - failures.length}/${n} byte-identical`);
      expect(failures).toEqual([]);
    }, 300_000);
  });
});
