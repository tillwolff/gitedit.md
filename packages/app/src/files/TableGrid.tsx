'use no memo';
import { useRef, type CSSProperties, type ReactNode, type UIEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { CellRange } from '@gitedit/preview';

/** One body row of a {@link TableGrid}: its cells, or `null` for the filler of a row the other side of a diff has. */
export interface GridRow {
  readonly key: string;
  readonly cells: readonly string[] | null;
  /** The row number shown in the first column (1-based), `null` for fillers. */
  readonly number: number | null;
  /** Diff tint of the whole row. */
  readonly tone?: 'add' | 'del' | null;
  /** Columns whose cell changed (word tint). */
  readonly changed?: ReadonlySet<number>;
}

export interface TableGridProps {
  readonly rows: readonly GridRow[];
  /** Column titles: a header row's cells (CSV), or spreadsheet letters. */
  readonly header: readonly string[] | 'letters';
  readonly columnCount: number;
  readonly label: string;
  /** Merged cells (spreadsheets): spans within one row; the other cells of a taller merge stay empty. */
  readonly merges?: readonly CellRange[];
  /** Diff panes: the scroll element, for scrolling both sides together. */
  readonly scrollRef?: (el: HTMLDivElement | null) => void;
  readonly onScroll?: (e: UIEvent<HTMLDivElement>) => void;
}

const ROW_HEIGHT = 28;
/** Numbers, percentages and amounts are right-aligned, as in a spreadsheet. */
const NUMBER = /^[-+(]?[$€£¥]?\s?\d[\d,. ]*%?\)?$/;
const MIN_COL = 56;
const MAX_COL = 320;

/** `0` → `A`, `27` → `AB`. */
export function columnLetter(col: number): string {
  let s = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Column widths from the header and the first rows' text (monospace-ish estimate, clamped). */
function columnWidths(header: readonly string[] | 'letters', rows: readonly GridRow[], count: number): number[] {
  const longest = Array.from({ length: count }, (): number => (header === 'letters' ? 2 : 0));
  if (header !== 'letters') header.forEach((h, i) => (longest[i] = Math.max(longest[i] ?? 0, h.length)));
  for (const r of rows.slice(0, 300)) r.cells?.forEach((c, i) => i < count && (longest[i] = Math.max(longest[i] ?? 0, c.length)));
  return longest.map((n) => Math.max(MIN_COL, Math.min(MAX_COL, Math.round(n * 7.4 + 22))));
}

/**
 * A read-only table (FR-ASSET-12, D-40): CSV, TSV and Excel sheets, and both sides of a table diff (FR-ASSET-14). Rows
 * have one height and are virtualized, so a sheet of thousands of rows scrolls smoothly; the header and the row
 * numbers stay in view. Cells show one line (line breaks as spaces); the full text is the cell's tooltip. Give each
 * sheet its own `key`, so another sheet starts at the top. `'use no memo'`: TanStack Virtual's instance reads fresh state
 * in its methods (as in the page tree). The scroll container is keyboard-focusable by itself (Chromium's focusable
 * scrollers).
 */
export function TableGrid(props: TableGridProps) {
  const { rows, header, columnCount, merges } = props;
  const scroller = useRef<HTMLDivElement | null>(null);
  const widths = columnWidths(header, rows, columnCount);
  const numberWidth = Math.max(40, String(rows.length).length * 8 + 20);
  const template = `${numberWidth}px ${widths.map((w) => `${w}px`).join(' ')}`;
  const width = numberWidth + widths.reduce((a, b) => a + b, 0);
  // oxlint-disable-next-line react/incompatible-library -- this component opts out of the compiler ('use no memo').
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    // Rows on the first paint, before the scroll element was measured.
    initialRect: { width: 960, height: 560 },
  });
  // Spans of merged cells that stay within one row: `row:col` → span; the cells they cover are skipped.
  const spans = new Map<string, number>();
  const covered = new Set<string>();
  for (const m of merges ?? []) {
    if (m.right <= m.left) continue;
    for (let r = m.top; r <= m.bottom; r++) {
      if (r === m.top) spans.set(`${r}:${m.left}`, m.right - m.left + 1);
      for (let c = m.left + (r === m.top ? 1 : 0); c <= m.right; c++) covered.add(`${r}:${c}`);
    }
  }
  const setRef = (el: HTMLDivElement | null) => {
    scroller.current = el;
    props.scrollRef?.(el);
  };
  const titles =
    header === 'letters' ? Array.from({ length: columnCount }, (_, i) => columnLetter(i)) : Array.from({ length: columnCount }, (_, i) => header[i] ?? '');
  return (
    <div
      ref={setRef}
      className="ge-fp-grid"
      role="table"
      aria-label={props.label}
      aria-rowcount={rows.length + 1}
      aria-colcount={columnCount + 1}
      onScroll={props.onScroll}
      data-testid="file-table"
    >
      <div className="ge-fp-grid__inner" style={{ width, height: virtualizer.getTotalSize() + ROW_HEIGHT }}>
        <div className="ge-fp-grid__row ge-fp-grid__head" role="row" aria-rowindex={1} style={{ gridTemplateColumns: template, width }}>
          <span className="ge-fp-grid__num" role="columnheader" aria-label="Row" />
          {titles.map((t, i) => (
            <span key={i} role="columnheader" className="ge-fp-grid__cell" title={t}>
              {t}
            </span>
          ))}
        </div>
        {virtualizer.getVirtualItems().map((v) => {
          const row = rows[v.index]!;
          const style: CSSProperties = { gridTemplateColumns: template, width, transform: `translateY(${v.start + ROW_HEIGHT}px)` };
          if (!row.cells) return <div key={row.key} className="ge-fp-grid__row is-filler" role="row" aria-hidden="true" style={style} />;
          const cells: ReactNode[] = [];
          for (let c = 0; c < columnCount; c++) {
            const at = `${row.number === null ? -1 : row.number - 1}:${c}`;
            if (covered.has(at)) continue;
            const text = row.cells[c] ?? '';
            const span = spans.get(at);
            cells.push(
              <span
                key={c}
                role="cell"
                className={`ge-fp-grid__cell${NUMBER.test(text) ? ' is-number' : ''}${row.changed?.has(c) ? ' is-changed' : ''}`}
                title={text.length > 24 || text.includes('\n') ? text : undefined}
                style={span ? { gridColumn: `span ${span}` } : undefined}
              >
                {text.replace(/\s*\n\s*/g, ' ')}
              </span>,
            );
          }
          return (
            <div key={row.key} className={`ge-fp-grid__row${row.tone ? ` is-${row.tone}` : ''}`} role="row" aria-rowindex={v.index + 2} style={style}>
              <span className="ge-fp-grid__num" role="rowheader">
                {row.number}
              </span>
              {cells}
            </div>
          );
        })}
      </div>
    </div>
  );
}
