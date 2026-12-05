/**
 * Generated diffs for files without a hand-made fixture: an LCS line diff for the source view and a paragraph-level
 * diff for the rendered view. Good enough to render any state in dev:web; the real engine is `@gitedit/diff`.
 */
import type { RenderedDiffBlock, SourceDiffRow } from '@gitedit/diff';
import { richRuns } from './data/diffs';

type Op = { op: 'same' | 'add' | 'del'; a?: number; b?: number };

function lcs(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) ops.push({ op: 'same', a: i++, b: j++ });
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) ops.push({ op: 'del', a: i++ });
    else ops.push({ op: 'add', b: j++ });
  }
  while (i < n) ops.push({ op: 'del', a: i++ });
  while (j < m) ops.push({ op: 'add', b: j++ });
  return ops;
}

export function generateSourceRows(oldText: string, newText: string, context = 3): { rows: SourceDiffRow[]; additions: number; deletions: number } {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  if (a[a.length - 1] === '') a.pop();
  if (b[b.length - 1] === '') b.pop();
  const ops = lcs(a, b);
  const rows: SourceDiffRow[] = [];
  let id = 0;
  let additions = 0;
  let deletions = 0;
  const changed = ops.map((o) => o.op !== 'same');
  let hunkOpen = false;
  let skipped = 0;
  ops.forEach((o, k) => {
    const near = changed.slice(Math.max(0, k - context), k + context + 1).some(Boolean);
    if (!near) {
      skipped++;
      hunkOpen = false;
      return;
    }
    if (!hunkOpen) {
      if (skipped > 0 && rows.length > 0) rows.push({ kind: 'fold', id: `g${++id}`, hiddenLines: skipped });
      rows.push({ kind: 'hunk', id: `g${++id}`, header: `@@ -${(o.a ?? 0) + 1} +${(o.b ?? 0) + 1} @@`, context: '' });
      hunkOpen = true;
      skipped = 0;
    }
    if (o.op === 'same') rows.push({ kind: 'ctx', id: `g${++id}`, oldNo: o.a! + 1, newNo: o.b! + 1, runs: [{ op: '', text: a[o.a!]! }] });
    else if (o.op === 'del') {
      deletions++;
      rows.push({ kind: 'del', id: `g${++id}`, oldNo: o.a! + 1, newNo: null, runs: [{ op: '', text: a[o.a!]! }] });
    } else {
      additions++;
      rows.push({ kind: 'add', id: `g${++id}`, oldNo: null, newNo: o.b! + 1, runs: [{ op: '', text: b[o.b!]! }] });
    }
  });
  return { rows, additions, deletions };
}

export function generateRenderedBlocks(oldText: string, newText: string): RenderedDiffBlock[] {
  const paras = (t: string) =>
    t
      .replace(/^---\n[\s\S]*?\n---\n/, '')
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
  const a = paras(oldText);
  const b = paras(newText);
  const ops = lcs(a, b);
  const toBlock = (text: string, change: 'same' | 'add' | 'del', i: number): RenderedDiffBlock => {
    const h = /^(#{1,6})\s+(.*)$/.exec(text);
    if (h) return { id: `p${i}`, type: 'heading', level: h[1]!.length as 1, change, runs: richRuns(h[2]!) };
    return { id: `p${i}`, type: 'paragraph', change, runs: richRuns(text.replace(/\n/g, ' ')) };
  };
  return ops.map((o, i) => (o.op === 'same' ? toBlock(b[o.b!]!, 'same', i) : o.op === 'add' ? toBlock(b[o.b!]!, 'add', i) : toBlock(a[o.a!]!, 'del', i)));
}
