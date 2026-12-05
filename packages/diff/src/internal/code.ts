/**
 * Code blocks in the rendered diff (FR-DIFF-07): a line diff plus word highlights inside changed lines, and the
 * source line diff behind Mermaid/math before-after cards (FR-DIFF-08).
 */
import type { InlineToken, LineDetail } from '../types';
import { presentGroup } from './linegroups';
import { classify, wsKey } from './lines';
import type { TextRun } from './words';
import { xdiff } from './xdiff';

const toTokens = (runs: readonly TextRun[] | undefined): InlineToken[] | undefined =>
  runs?.map((r) => ({ op: r.op === 'add' ? 'insert' : r.op === 'del' ? 'delete' : 'equal', text: r.text, marks: [] }));

export function codeLines(oldValue: string | null, newValue: string | null, o: { readonly ignoreWhitespace: boolean; readonly theta: number }): LineDetail {
  const a = oldValue === null ? [] : oldValue.split('\n');
  const b = newValue === null ? [] : newValue.split('\n');
  const lines: LineDetail['lines'][number][] = [];
  if (oldValue === null || newValue === null) {
    for (const t of oldValue === null ? b : a) lines.push({ op: oldValue === null ? 'insert' : 'delete', text: t });
    return { type: 'lines', lines };
  }
  const [ha, hb] = classify([a, b], o.ignoreWhitespace ? wsKey : (r) => r) as [Int32Array, Int32Array];
  let i = 0;
  let j = 0;
  const equal = (until: number) => {
    for (; i < until; i++, j++) lines.push({ op: 'equal', text: b[j]! });
  };
  for (const c of xdiff(ha, hb)) {
    equal(c.i1);
    const dels = a.slice(c.i1, c.i1 + c.chg1);
    const adds = b.slice(c.i2, c.i2 + c.chg2);
    for (const sb of presentGroup(dels, adds, o.theta)) {
      sb.dels.forEach((k, n) => {
        const words = toTokens(sb.delWords[n]);
        lines.push(words ? { op: 'delete', text: dels[k]!, words } : { op: 'delete', text: dels[k]! });
      });
      sb.adds.forEach((k, n) => {
        const words = toTokens(sb.addWords[n]);
        lines.push(words ? { op: 'insert', text: adds[k]!, words } : { op: 'insert', text: adds[k]! });
      });
    }
    i = c.i1 + c.chg1;
    j = c.i2 + c.chg2;
  }
  equal(a.length);
  return { type: 'lines', lines };
}
