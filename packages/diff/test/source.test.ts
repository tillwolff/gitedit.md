import { describe, expect, it } from 'vitest';
import {
  computeSourceDiff,
  diffMarkdown,
  expandSourceFold,
  formatWordDiff,
  linkChanges,
  pairSourceForSplit,
  sourceChangeIds,
  toSourceDiffRows,
  type SourceDiffModel,
  type SourceDiffRow,
} from '../src/index';
import { gitUnified, hasGit, rng, withTempDir } from './git-helpers';
import { fixture } from './helpers';

const row = (r: SourceDiffRow) =>
  r.kind === 'hunk'
    ? `hunk ${r.header} ${r.context}`.trimEnd()
    : r.kind === 'fold'
      ? `fold ${r.hiddenLines}`
      : `${r.kind} ${r.oldNo ?? '-'} ${r.newNo ?? '-'} ${formatWordDiff(r.runs)}`.trimEnd();

/** Our hunks as unified diff text, with each change run normalized to deletions first (git's order). */
function unified(m: SourceDiffModel): string {
  let out = '';
  for (const h of m.hunks) {
    out += `${h.header}\n`;
    const lines = [...h.lines];
    let k = 0;
    while (k < lines.length) {
      if (lines[k]!.op === 'equal') {
        out += ` ${lines[k++]!.text}\n`;
        continue;
      }
      const run: typeof lines = [];
      while (k < lines.length && lines[k]!.op !== 'equal') run.push(lines[k++]!);
      for (const l of run.filter((x) => x.op === 'delete')) out += `-${l.text}\n`;
      for (const l of run.filter((x) => x.op === 'insert')) out += `+${l.text}\n`;
    }
  }
  return out;
}

describe('source diff model (FR-DIFF-04)', () => {
  it('reproduces the Compare board source rows exactly (35 inline rows, 26 split rows)', () => {
    const rows = toSourceDiffRows(computeSourceDiff(fixture('backend.old.md'), fixture('backend.new.md')));
    expect(rows.map(row)).toEqual([
      'hunk @@ -1,23 +1,25 @@ Backend services',
      'ctx 1 1 # Backend services',
      'ctx 2 2',
      'ctx 3 3 The API is a set of stateless services behind the gateway. Each service',
      'del 4 - owns its tables and publishes events to the [-queue-].',
      'add - 4 owns its tables and publishes events to the {+event bus+}.',
      'ctx 5 5',
      'ctx 6 6 ## Scaling',
      'ctx 7 7',
      'ctx 8 8 Workers pull jobs from the queue. We size the pool with:',
      'ctx 9 9',
      'ctx 10 10 $$',
      'del 11 - \\text{throughput} = \\frac{N_{\\text{workers}}}{t_{\\text{job}}}',
      'add - 11 \\text{throughput} = \\frac{N_{\\text{workers}}{+ \\cdot c+}}{t_{\\text{job}}}',
      'ctx 12 12 $$',
      'ctx 13 13',
      'add - 14 where $c$ is the number of jobs a worker runs in parallel.',
      'add - 15',
      'del 14 - Keep $p_{95}$ latency below $[-300-]\\,\\text{ms}$ for all public endpoints.',
      'add - 16 Keep $p_{95}$ latency below ${+250+}\\,\\text{ms}$ for all public endpoints.',
      'ctx 15 17',
      'ctx 16 18 | Service | Owner | Replicas | Regions |',
      'ctx 17 19 | --- | --- | --- | --- |',
      'del 18 - | api | @platform-team | [-3-] | eu-west |',
      'del 19 - | billing | [-@payments-] | 2 | eu-west |',
      'del 20 - | legacy-cron | @platform-team | 1 | eu-west |',
      'del 21 - | worker | @platform-team | [-6-] | eu-west |',
      'add - 20 | api | @platform-team | {+4+} | eu-west |',
      'add - 21 | billing | {+@billing-team+} | 2 | eu-west |',
      'add - 22 | search | @search-team | 2 | eu-west, us-east |',
      'add - 23 | worker | @platform-team | {+8+} | eu-west{+, us-east+} |',
      'ctx 22 24',
      'del 23 - Scale billing manually before month-end runs.',
      'add - 25 Billing scales automatically since September.',
    ]);
    // Compare.md counts 35 inline rows, but its own listing has 34 (1 hunk + 33 lines); the split count matches.
    expect(rows).toHaveLength(34);
    expect(pairSourceForSplit(rows)).toHaveLength(26);
    expect(sourceChangeIds(rows)).toHaveLength(5);
  });

  it('reproduces the Changes board hunks: heading context, reflow highlights, folds between hunks', () => {
    const model = computeSourceDiff(fixture('deploy.head.md'), fixture('deploy.staged.md'));
    expect(model.additions).toBe(18);
    expect(model.deletions).toBe(3);
    const rows = toSourceDiffRows(model);
    expect(rows.map(row).slice(0, 9)).toEqual([
      'hunk @@ -9,13 +9,28 @@ Deploy to production',
      'ctx 9 9',
      'ctx 10 10 # Deploy to production',
      'ctx 11 11',
      'del 12 - This guide walks through shipping a release. It takes about 20',
      'del 13 - minutes and needs the `deployer` role.',
      'add - 12 This guide walks through shipping a release{+ of the platform, from a+}',
      'add - 13 {+merged pull request to production+}. It takes about 20 minutes and',
      'add - 14 needs the `deployer` role.',
    ]);
    const fold = rows.find((r) => r.kind === 'fold')!;
    expect(row(fold)).toBe('fold 3');
    expect(rows.map(row).slice(rows.indexOf(fold) + 1, rows.indexOf(fold) + 6)).toEqual([
      'hunk @@ -25,7 +40,7 @@ Deploy steps',
      'ctx 25 40    git push origin v2.14.0',
      'ctx 26 41    ```',
      'ctx 27 42',
      'del 28 - 2. Watch the [-deploy-] job in CI.',
    ]);
    expect(rows.map(row)).toContain('add - 43 2. Watch the {+**deploy-staging**+} job in CI.{+ It takes about 8 minutes.+}');
    expect(sourceChangeIds(rows)).toHaveLength(3); // "1 of 3"
    // Expanding the fold restores the hidden lines.
    const expanded = expandSourceFold(rows, fold.id);
    expect(expanded.length).toBe(rows.length - 1 + 3);
    expect(expanded.filter((r) => r.kind === 'ctx').map((r) => (r.kind === 'ctx' ? r.oldNo : 0))).toContain(22);
  });

  it('shows the whole file as one hunk when unchanged sections are not collapsed (FR-DIFF-11)', () => {
    const model = computeSourceDiff('a\nb\nc\nd\ne\nf\ng\nh\ni\n', 'a\nb\nc\nd\nE\nf\ng\nh\ni\n', { context: 1 });
    expect(toSourceDiffRows(model).map(row)).toEqual(['hunk @@ -4,3 +4,3 @@', 'ctx 4 4 d', 'del 5 - [-e-]', 'add - 5 {+E+}', 'ctx 6 6 f']);
    const all = toSourceDiffRows(model, { collapseUnchanged: false });
    expect(all[0]).toMatchObject({ kind: 'hunk', header: '@@ -1,9 +1,9 @@' });
    expect(all).toHaveLength(11);
    const edges = toSourceDiffRows(model, { edgeFolds: true }).map(row);
    expect(edges[0]).toBe('fold 3');
    expect(edges[edges.length - 1]).toBe('fold 3');
  });

  it('ignores whitespace-only changes with ignoreWhitespace (git diff -w)', () => {
    const a = 'Title\n\nsome   text here\n  indented\nreal change\n';
    const b = 'Title\n\nsome text here\nindented\nreal Change\n';
    expect(computeSourceDiff(a, b).hunks[0]!.lines.filter((l) => l.op !== 'equal')).toHaveLength(6);
    const ws = computeSourceDiff(a, b, { ignoreWhitespace: true });
    expect(ws.hunks[0]!.lines.filter((l) => l.op !== 'equal').map((l) => `${l.op} ${l.text}`)).toEqual(['delete real change', 'insert real Change']);
    expect(ws.ignoreWhitespace).toBe(true);
  });

  it('links rendered changes to source rows (FR-DIFF-08 "Show source diff", change navigation)', () => {
    const [a, b] = [fixture('backend.old.md'), fixture('backend.new.md')];
    const rows = toSourceDiffRows(computeSourceDiff(a, b));
    const links = linkChanges(diffMarkdown(a, b), rows);
    expect(links).toHaveLength(6);
    const math = links[1]!;
    expect(math.renderedId).toBe('n4');
    expect(rows.find((r) => r.id === math.sourceId)).toMatchObject({ kind: 'del', oldNo: 11 });
    expect(links.every((l) => l.sourceId !== null)).toBe(true);
  });

  it.runIf(hasGit)(
    'produces the same hunks as git diff -U3 (Myers, no indent heuristic) on generated Markdown',
    () => {
      const r = rng(23);
      const words = ['the', 'deploy', 'job', 'runs', 'in', 'CI', 'staging', 'production', 'a', 'b'];
      const lineOf = () => {
        const k = Math.floor(r() * 10);
        if (k < 2) return '';
        if (k === 2) return `## ${words[Math.floor(r() * words.length)]}`;
        return Array.from({ length: 1 + Math.floor(r() * 6) }, () => words[Math.floor(r() * words.length)]).join(' ');
      };
      withTempDir((dir) => {
        for (let k = 0; k < 40; k++) {
          const a = Array.from({ length: 10 + Math.floor(r() * 60) }, lineOf);
          const b = [...a];
          for (let e = 0; e < 1 + Math.floor(r() * 5); e++) {
            const at = Math.floor(r() * (b.length + 1));
            const kind = r();
            if (kind < 0.3) b.splice(at, 1 + Math.floor(r() * 3));
            else if (kind < 0.6) b.splice(at, 0, lineOf(), lineOf());
            else if (b.length) b[Math.min(at, b.length - 1)] = lineOf();
          }
          const ta = `${a.join('\n')}\n`;
          const tb = `${b.join('\n')}\n`;
          const want = gitUnified(ta, tb, dir).replace(/^(@@ [^@]+ @@).*$/gm, '$1');
          expect(unified(computeSourceDiff(ta, tb)), `case ${k}`).toBe(want);
        }
      });
    },
    120_000,
  );

  it.runIf(hasGit)(
    'produces the same hunks as git diff on the board fixtures',
    () => {
      withTempDir((dir) => {
        for (const [a, b] of [
          ['backend.old.md', 'backend.new.md'],
          ['deploy.head.md', 'deploy.staged.md'],
        ] as const) {
          const want = gitUnified(fixture(a), fixture(b), dir).replace(/^(@@ [^@]+ @@).*$/gm, '$1');
          expect(unified(computeSourceDiff(fixture(a), fixture(b)))).toBe(want);
        }
      });
    },
    60_000,
  );
});
