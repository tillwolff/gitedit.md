import { diffArrays } from 'diff';
import type { RowCompare, SheetCompare, TableCompare, TableSheet } from './types';

/**
 * Two versions of a table, side by side (FR-ASSET-14): sheets matched by name (in the new version's order, removed
 * sheets after them), rows aligned by a sequence diff over whole rows, and a removed row followed by an added one
 * paired as one changed row with the cells that differ, when they still share a cell (the same text in the same
 * column, like a name or an id; otherwise they stay a removed and an added row). Only the rows shown (`TableSheet.rows`) are compared.
 */
export function compareTables(oldSheets: readonly TableSheet[] | null, newSheets: readonly TableSheet[] | null): TableCompare {
  const olds = oldSheets ?? [];
  const news = newSheets ?? [];
  const oldByName = new Map(olds.map((s, i) => [s.name, i]));
  const used = new Set<number>();
  const sheets: SheetCompare[] = [];
  news.forEach((s, ni) => {
    // A single sheet on both sides is the same sheet, renamed or not (CSV files are named after the file).
    const oi = oldByName.get(s.name) ?? (olds.length === 1 && news.length === 1 ? 0 : undefined);
    if (oi === undefined) {
      sheets.push(sheetOnOneSide(s, null, ni, 'added'));
      return;
    }
    used.add(oi);
    sheets.push(compareSheet(olds[oi]!, s, oi, ni));
  });
  olds.forEach((s, oi) => {
    if (!used.has(oi)) sheets.push(sheetOnOneSide(s, oi, null, 'removed'));
  });
  return { sheets };
}

function sheetOnOneSide(s: TableSheet, old: number | null, nu: number | null, status: 'added' | 'removed'): SheetCompare {
  const rows: RowCompare[] = s.rows.map((_, i) => ({ op: status, old: status === 'removed' ? i : null, new: status === 'added' ? i : null, cells: [] }));
  return {
    name: s.name,
    status,
    old,
    new: nu,
    rows,
    counts: { added: status === 'added' ? rows.length : 0, removed: status === 'removed' ? rows.length : 0, changed: 0 },
  };
}

const SEP = '\u001f';

function compareSheet(a: TableSheet, b: TableSheet, oi: number, ni: number): SheetCompare {
  const key = (r: readonly string[]) => trimRow(r).join(SEP);
  const parts = diffArrays(a.rows.map(key), b.rows.map(key));
  const rows: RowCompare[] = [];
  let i = 0;
  let j = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p]!;
    const n = part.count ?? part.value.length;
    if (!part.added && !part.removed) {
      for (let k = 0; k < n; k++) rows.push({ op: 'same', old: i++, new: j++, cells: [] });
      continue;
    }
    if (part.removed) {
      const next = parts[p + 1];
      const added = next?.added ? (next.count ?? next.value.length) : 0;
      // Pair removed rows with the added rows that replace them, one by one.
      const pairs = Math.min(n, added);
      const pending: RowCompare[] = [];
      for (let k = 0; k < pairs; k++) {
        const cells = changedCells(a.rows[i + k]!, b.rows[j + k]!);
        if (cells !== null) pending.push({ op: 'changed', old: i + k, new: j + k, cells });
        else {
          pending.push({ op: 'removed', old: i + k, new: null, cells: [] });
          pending.push({ op: 'added', old: null, new: j + k, cells: [] });
        }
      }
      for (let k = pairs; k < n; k++) pending.push({ op: 'removed', old: i + k, new: null, cells: [] });
      for (let k = pairs; k < added; k++) pending.push({ op: 'added', old: null, new: j + k, cells: [] });
      rows.push(...pending);
      i += n;
      j += added;
      if (added > 0) p++;
      continue;
    }
    for (let k = 0; k < n; k++) rows.push({ op: 'added', old: null, new: j++, cells: [] });
  }
  const counts = { added: 0, removed: 0, changed: 0 };
  for (const r of rows) if (r.op !== 'same') counts[r.op]++;
  const same = counts.added === 0 && counts.removed === 0 && counts.changed === 0;
  return { name: b.name, status: same ? 'same' : 'changed', old: oi, new: ni, rows, counts };
}

/** Rows end where their last non-empty cell is (`a,b,,` reads like `a,b`). */
function trimRow(r: readonly string[]): readonly string[] {
  let n = r.length;
  while (n > 0 && r[n - 1] === '') n--;
  return n === r.length ? r : r.slice(0, n);
}

/** The columns that differ, or `null` when the rows share no non-empty cell (not the same row). */
function changedCells(a: readonly string[], b: readonly string[]): number[] | null {
  const width = Math.max(trimRow(a).length, trimRow(b).length);
  const cells: number[] = [];
  let shared = false;
  for (let c = 0; c < width; c++) {
    const x = a[c] ?? '';
    if (x !== (b[c] ?? '')) cells.push(c);
    else if (x !== '') shared = true;
  }
  return shared ? cells : null;
}
