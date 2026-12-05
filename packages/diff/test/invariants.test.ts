/** Property tests: the diffs always reconstruct both sides; the merge model never loses text. */
import { parse } from '@gitedit/markdown';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { plainText, type MdNode } from '../src/internal/md';
import {
  applyResolutions,
  buildMergeDocument,
  buildMergeDocumentFromMarkers,
  computeSourceDiff,
  diffMarkdown,
  type DiffNode,
  type InlineDetail,
  type LineDetail,
  type Resolution,
} from '../src/index';

const word = fc.constantFrom('deploy', 'staging', 'the', 'job', 'runs', 'in', 'CI', '我们', '部署', 'über', 'a', 'release', '8', 'minutes', 'café');
const inlineMd = fc
  .array(
    fc.oneof(
      { weight: 6, arbitrary: word },
      { weight: 1, arbitrary: word.map((w) => `**${w}**`) },
      { weight: 1, arbitrary: word.map((w) => `_${w}_`) },
      { weight: 1, arbitrary: word.map((w) => `\`${w}\``) },
      { weight: 1, arbitrary: word.map((w) => `[${w}](${w}.md)`) },
      { weight: 1, arbitrary: word.map((w) => `$${w}$`) },
    ),
    { minLength: 1, maxLength: 10 },
  )
  .map((ws) => ws.join(' '));
const block = fc.oneof(
  { weight: 4, arbitrary: inlineMd },
  { weight: 1, arbitrary: inlineMd.map((t) => `## ${t}`) },
  { weight: 1, arbitrary: fc.array(inlineMd, { minLength: 1, maxLength: 3 }).map((xs) => xs.map((x) => `- ${x}`).join('\n')) },
  { weight: 1, arbitrary: fc.array(word, { minLength: 1, maxLength: 3 }).map((xs) => `\`\`\`\n${xs.join('\n')}\n\`\`\``) },
  {
    weight: 1,
    arbitrary: fc
      .array(fc.tuple(word, word), { minLength: 1, maxLength: 3 })
      .map((rows) => `| A | B |\n| --- | --- |\n${rows.map(([a, b]) => `| ${a} | ${b} |`).join('\n')}`),
  },
);
const doc = fc.array(block, { minLength: 0, maxLength: 8 }).map((bs) => (bs.length ? `${bs.join('\n\n')}\n` : ''));

function nodeAt(text: string, blockId: string): MdNode {
  const path = blockId.slice(1).split('.').map(Number);
  let n = parse(text).mdast as unknown as MdNode;
  for (const i of path) n = n.children![i]!;
  return n;
}

function leaves(nodes: readonly DiffNode[]): DiffNode[] {
  return nodes.flatMap((n) => (n.children ? leaves(n.children) : [n]));
}

describe('invariants (fast-check)', () => {
  it('inline and line details reconstruct the old and the new side of every leaf', () => {
    fc.assert(
      fc.property(doc, doc, (a, b) => {
        const d = diffMarkdown(a, b);
        const problems: string[] = [];
        const check = (what: string, got: string, want: string | undefined) => {
          if (got !== want) problems.push(`${what}: ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`);
        };
        const flat = (s: string) => s.replace(/\s+/g, ' ');
        for (const n of leaves(d.root)) {
          if (n.detail?.type === 'inline' && (n.blockKind === 'paragraph' || n.blockKind === 'heading')) {
            const t = (n.detail as InlineDetail).tokens;
            if (n.old)
              check(
                `${n.id} old`,
                flat(
                  t
                    .filter((x) => x.op !== 'insert')
                    .map((x) => x.text)
                    .join(''),
                ),
                flat(plainText(nodeAt(a, n.old.blockId))),
              );
            if (n.new && n.kind !== 'moved')
              check(
                `${n.id} new`,
                flat(
                  t
                    .filter((x) => x.op !== 'delete')
                    .map((x) => x.text)
                    .join(''),
                ),
                flat(plainText(nodeAt(b, n.new.blockId))),
              );
          }
          if (n.detail?.type === 'lines') {
            const l = (n.detail as LineDetail).lines;
            if (n.old && n.kind !== 'equal')
              check(
                `${n.id} old lines`,
                l
                  .filter((x) => x.op !== 'insert')
                  .map((x) => x.text)
                  .join('\n'),
                nodeAt(a, n.old.blockId).value,
              );
            if (n.new)
              check(
                `${n.id} new lines`,
                l
                  .filter((x) => x.op !== 'delete')
                  .map((x) => x.text)
                  .join('\n'),
                nodeAt(b, n.new.blockId).value,
              );
          }
        }
        expect(problems).toEqual([]);
      }),
      { numRuns: Number(process.env.PROP_RUNS ?? 150) },
    );
  }, 120_000);

  it('source diff lines reconstruct both files', () => {
    fc.assert(
      fc.property(doc, doc, (a, b) => {
        const m = computeSourceDiff(a, b);
        const lines = (t: string) => (t === '' ? [] : t.replace(/\n$/, '').split('\n'));
        expect(m.lines.filter((l) => l.op !== 'insert').map((l) => (l.op === 'equal' ? lines(a)[l.oldNo! - 1] : l.text))).toEqual(lines(a));
        expect(m.lines.filter((l) => l.op !== 'delete').map((l) => l.text)).toEqual(lines(b));
        expect(m.lines.filter((l) => l.words && l.words.map((w) => w.text).join('') !== l.text)).toEqual([]);
      }),
      { numRuns: Number(process.env.PROP_RUNS ?? 150) },
    );
  }, 120_000);

  it('merge: no resolution keeps git markers that parse back; one-sided changes never conflict', () => {
    const res = fc.constantFrom<Resolution | null>(
      null,
      { kind: 'mine' },
      { kind: 'theirs' },
      { kind: 'both', order: 'mine-first' },
      { kind: 'edited', text: 'own text' },
    );
    fc.assert(
      fc.property(doc, doc, doc, fc.array(res, { maxLength: 6 }), (base, mine, theirs, picks) => {
        const d = buildMergeDocument({ path: 'p.md', base, mine, theirs, mineLabel: 'ours', theirsLabel: 'main' });
        const unresolved = applyResolutions(d, {});
        const back = buildMergeDocumentFromMarkers({ path: 'p.md', text: unresolved.text });
        expect(back.regions.map((r) => [r.mine, r.theirs])).toEqual(d.regions.map((r) => [r.mine, r.theirs]));
        const r = Object.fromEntries(d.regions.map((x, i) => [x.id, picks[i] ?? null]));
        const out = applyResolutions(d, r);
        expect(out.unresolved).toEqual(d.regions.filter((x) => !r[x.id]).map((x) => x.id));
        for (const o of out.origins) expect(o.from).toBeLessThanOrEqual(o.to);
        expect(buildMergeDocument({ path: 'p.md', base, mine, theirs: base, mineLabel: 'x', theirsLabel: 'y' }).regions).toEqual([]);
        expect(applyResolutions(buildMergeDocument({ path: 'p.md', base, mine: base, theirs, mineLabel: 'x', theirsLabel: 'y' }), {}).text).toBe(theirs);
      }),
      { numRuns: Number(process.env.PROP_RUNS ?? 150) },
    );
  }, 120_000);
});
