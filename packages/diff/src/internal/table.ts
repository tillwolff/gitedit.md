/**
 * Table diff at cell level (FR-DIFF-07): columns are aligned by header text (a changed header with the same
 * position or similar cells is a renamed column), rows are aligned like blocks (keys, patience anchors, Myers,
 * similarity pairing), then each cell of a paired row is word-diffed.
 */
import type { InlineDetail, TableDetail } from '../types';
import { alignSequences, pairGroup, type GenericPair } from './align';
import { inlineCanon, type BNode } from './blocks';
import { Interner } from './hash';
import { diffTokens, sideTokens, tokenize, type Tok } from './inline';
import { plainText, type MdNode } from './md';
import { dice, multisetDice, profile } from './similarity';
import { alignSteps, xdiff } from './xdiff';

type Align = 'left' | 'center' | 'right' | null;

interface Row {
  readonly cells: readonly MdNode[];
  readonly key: string;
  readonly text: string;
  readonly cellTexts: readonly string[];
}

interface Col {
  readonly header: string;
  readonly op: 'equal' | 'insert' | 'delete';
  readonly align: Align;
  readonly ai: number | null;
  readonly bi: number | null;
}

function rowsOf(t: BNode, ignoreWhitespace: boolean): { head: Row | null; body: Row[] } {
  const rows = (t.node.children ?? []).map((r): Row => {
    const cells = r.children ?? [];
    const src = r.position ? t.side.text.slice(r.position.start.offset ?? 0, r.position.end.offset ?? 0) : '';
    const canon = cells.map((c) => inlineCanon(c.children ?? [])).join('\u0001');
    return {
      cells,
      key: ignoreWhitespace ? canon : `${canon}\u0002${src.replace(/^\s*\|?|\|?\s*$/g, '')}`,
      text: cells.map(plainText).join(' '),
      cellTexts: cells.map((c) => plainText(c).trim()),
    };
  });
  return { head: rows[0] ?? null, body: rows.slice(1) };
}

const cellToks = (t: BNode, cell: MdNode | undefined, segment: boolean): Tok[] => (cell ? tokenize(cell.children ?? [], { segment, defs: t.side.defs }) : []);
const detail = (tokens: InlineDetail['tokens']): InlineDetail => ({ type: 'inline', tokens });

/** One table on its own (inserted, deleted or unchanged). */
export function sideTable(t: BNode, op: 'equal' | 'insert' | 'delete'): TableDetail {
  const { head, body } = rowsOf(t, false);
  const align = (t.node.align ?? []) as readonly Align[];
  const n = head?.cells.length ?? 0;
  const columns = Array.from({ length: n }, (_, i) => ({ header: head ? plainText(head.cells[i]!) : '', op, align: align[i] ?? null }));
  const rowOp = op === 'equal' ? 'equal' : op;
  return {
    type: 'table',
    columns,
    head: Array.from({ length: n }, (_, i) => detail(sideTokens(cellToks(t, head?.cells[i], false), op))),
    rows: body.map((r) => ({ op: rowOp, cells: Array.from({ length: n }, (_, i) => detail(sideTokens(cellToks(t, r.cells[i], false), op))) })),
  };
}

function alignColumns(a: BNode, b: BNode, ha: Row | null, hb: Row | null, bodyA: Row[], bodyB: Row[], theta: number): Col[] {
  const alignA = (a.node.align ?? []) as readonly Align[];
  const alignB = (b.node.align ?? []) as readonly Align[];
  const headA = (ha?.cells ?? []).map((c) => plainText(c).trim().toLowerCase());
  const headB = (hb?.cells ?? []).map((c) => plainText(c).trim().toLowerCase());
  const interner = new Interner();
  const ka = Int32Array.from(headA, (h) => interner.id(h));
  const kb = Int32Array.from(headB, (h) => interner.id(h));
  const column = (rows: Row[], i: number) => profile(rows.map((r) => (r.cells[i] ? plainText(r.cells[i]!) : '')).join('\n'));
  const cols: Col[] = [];
  const header = (rowCells: readonly MdNode[] | undefined, i: number) => (rowCells?.[i] ? plainText(rowCells[i]!) : '');
  for (const st of alignSteps(xdiff(ka, kb), ka.length, kb.length)) {
    if (st.op === 'equal') {
      cols.push({ header: header(hb?.cells, st.b), op: 'equal', align: alignB[st.b] ?? null, ai: st.a, bi: st.b });
      continue;
    }
    const dels = Array.from({ length: st.chg1 }, (_, k) => st.a + k);
    const ins = Array.from({ length: st.chg2 }, (_, k) => st.b + k);
    const pairs: GenericPair<number>[] = [];
    if (dels.length === ins.length) dels.forEach((i, k) => pairs.push({ op: 'modified', a: i, b: ins[k]!, sim: 1 }));
    else pairGroup(dels, ins, (i, j) => Math.max(dice(profile(headA[i]!), profile(headB[j]!)), dice(column(bodyA, i), column(bodyB, j))), theta, pairs);
    for (const p of pairs) {
      if (p.op === 'deleted') cols.push({ header: header(ha?.cells, p.a), op: 'delete', align: alignA[p.a] ?? null, ai: p.a, bi: null });
      else if (p.op === 'inserted') cols.push({ header: header(hb?.cells, p.b), op: 'insert', align: alignB[p.b] ?? null, ai: null, bi: p.b });
      else if (p.op === 'modified') cols.push({ header: header(hb?.cells, p.b), op: 'equal', align: alignB[p.b] ?? null, ai: p.a, bi: p.b });
    }
  }
  return cols;
}

/** Cell-level diff of two tables. */
export function diffTables(a: BNode, b: BNode, o: { readonly ignoreWhitespace: boolean; readonly theta: number }): TableDetail {
  const A = rowsOf(a, o.ignoreWhitespace);
  const B = rowsOf(b, o.ignoreWhitespace);
  const cols = alignColumns(a, b, A.head, B.head, A.body, B.body, o.theta);
  const sameShape = cols.every((c) => c.op === 'equal');
  const cell = (ra: Row | null, rb: Row | null, c: Col, mode: 'equal' | 'diff') => {
    const ca = ra && c.ai !== null ? ra.cells[c.ai] : undefined;
    const cb = rb && c.bi !== null ? rb.cells[c.bi] : undefined;
    if (c.op === 'insert') return detail(sideTokens(cellToks(b, cb, false), 'insert'));
    if (c.op === 'delete') return detail(sideTokens(cellToks(a, ca, false), 'delete'));
    if (!ra) return detail(sideTokens(cellToks(b, cb, false), 'insert'));
    if (!rb) return detail(sideTokens(cellToks(a, ca, false), 'delete'));
    if (mode === 'equal' && ca && cb && inlineCanon(ca.children ?? []) === inlineCanon(cb.children ?? []))
      return detail(sideTokens(cellToks(b, cb, false), 'equal'));
    return detail(diffTokens(cellToks(a, ca, true), cellToks(b, cb, true)));
  };
  const head = cols.map((c) => cell(A.head, B.head, c, 'equal'));
  const pairs = alignSequences(
    A.body,
    B.body,
    (r) => r.key,
    (x, y) => multisetDice(x.cellTexts, y.cellTexts),
    o.theta,
  );
  const rows: TableDetail['rows'][number][] = pairs.map((p) => {
    if (p.op === 'deleted') return { op: 'delete', cells: cols.map((c) => cell(p.a, null, c, 'diff')) };
    if (p.op === 'inserted') return { op: 'insert', cells: cols.map((c) => cell(null, p.b, c, 'diff')) };
    const cells = cols.map((c) => cell(p.a, p.b, c, p.op === 'equal' ? 'equal' : 'diff'));
    const changed = !sameShape || cells.some((d) => d.tokens.some((t) => t.op !== 'equal'));
    return { op: changed ? 'modified' : 'equal', cells };
  });
  return { type: 'table', columns: cols.map(({ header, op, align }) => ({ header, op, align })), head, rows };
}
