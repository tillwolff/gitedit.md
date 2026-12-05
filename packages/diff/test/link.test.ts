/**
 * `linkChanges` (FR-DIFF-08, FR-DIFF-11: a rendered change → its first source row) on long pages (NFR-04). It scanned
 * the rows once per change: 1.6 s for a rewritten 50,000-line page (8,000 changes, 55,000 rows). The lookup is now a
 * binary search over the rows' line numbers; the links must be exactly the ones the scan found.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { computeSourceDiff, diffMarkdown, linkChanges, toSourceDiffRows, type PageDiff, type SourceDiffRow } from '../src/index';

/** The scan `linkChanges` did before (the reference). */
function scanLinks(diff: PageDiff, rows: readonly SourceDiffRow[]): { renderedId: string; sourceId: string | null }[] {
  type Lines = { start: number; end: number };
  const nodes = new Map<string, { old?: Lines; new?: Lines }>();
  const walk = (ns: PageDiff['root']) => {
    for (const n of ns) {
      nodes.set(n.id, { ...(n.old ? { old: n.old.lines } : {}), ...(n.new && n.move !== 'from' ? { new: n.new.lines } : {}) });
      if (n.children) walk(n.children);
    }
  };
  walk(diff.root);
  const lines = rows.filter((r): r is Extract<SourceDiffRow, { oldNo: number | null }> => r.kind === 'ctx' || r.kind === 'add' || r.kind === 'del');
  const within = (no: number | null, range: Lines | undefined) => no !== null && range !== undefined && no >= range.start && no <= range.end;
  return diff.groups.map((g) => {
    let sourceId: string | null = null;
    for (const id of g) {
      const n = nodes.get(id);
      if (!n) continue;
      const inRange = (r: (typeof lines)[number]) => within(r.newNo, n.new) || within(r.oldNo, n.old);
      const hit = lines.find((r) => r.kind !== 'ctx' && inRange(r)) ?? lines.find(inRange);
      if (hit) {
        sourceId = hit.id;
        break;
      }
    }
    return { renderedId: g[0]!, sourceId };
  });
}

const word = fc.constantFrom('deploy', 'staging', 'the', 'job', 'runs', 'in', 'CI', 'release', '8', 'minutes');
const line = fc.array(word, { minLength: 1, maxLength: 6 }).map((ws) => ws.join(' '));
const block = fc.oneof(
  { weight: 4, arbitrary: line },
  { weight: 1, arbitrary: line.map((t) => `## ${t}`) },
  { weight: 2, arbitrary: fc.array(line, { minLength: 1, maxLength: 4 }).map((xs) => xs.map((x) => `- ${x}`).join('\n')) },
  { weight: 1, arbitrary: fc.array(line, { minLength: 1, maxLength: 3 }).map((xs) => `\`\`\`\n${xs.join('\n')}\n\`\`\``) },
  { weight: 1, arbitrary: fc.array(line, { minLength: 1, maxLength: 2 }).map((xs) => xs.map((x) => `> ${x}`).join('\n')) },
);
const doc = fc.array(block, { minLength: 0, maxLength: 14 }).map((bs) => (bs.length ? `${bs.join('\n\n')}\n` : ''));

describe('linkChanges on long pages', () => {
  it('links exactly as the scan over all rows did, with any context and folds', () => {
    fc.assert(
      fc.property(doc, doc, fc.constantFrom(0, 1, 3), fc.boolean(), fc.boolean(), (a, b, context, collapse, edgeFolds) => {
        const d = diffMarkdown(a, b);
        const rows = toSourceDiffRows(computeSourceDiff(a, b, { context }), { collapseUnchanged: collapse, edgeFolds });
        expect(linkChanges(d, rows)).toEqual(scanLinks(d, rows));
      }),
      { numRuns: Number(process.env['PROP_RUNS'] ?? 300), seed: 20261107 },
    );
  }, 120_000);

  it('reads every row a few times, not once per change', () => {
    const paragraphs = Array.from({ length: 400 }, (_, i) => `Paragraph ${i} says the job runs in CI.`);
    const a = `${paragraphs.join('\n\n')}\n`;
    const b = `${paragraphs.map((p, i) => (i % 2 === 0 ? p.replace('runs', 'runs fast') : p)).join('\n\n')}\n`;
    const d = diffMarkdown(a, b);
    let reads = 0;
    // Rows whose `kind` counts its reads: the scan read it for every row before each change's hit.
    const rows = toSourceDiffRows(computeSourceDiff(a, b)).map((r) => {
      const { kind, ...rest } = r;
      return Object.defineProperty({ ...rest }, 'kind', {
        enumerable: true,
        get: () => {
          reads++;
          return kind;
        },
      }) as SourceDiffRow;
    });
    const links = linkChanges(d, rows);
    expect(links).toHaveLength(200);
    expect(links.every((l) => l.sourceId !== null)).toBe(true);
    expect(reads).toBeLessThan(20 * rows.length);
  });
});
