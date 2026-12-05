import { useRef, useState, type UIEvent } from 'react';
import type { OfficeSync } from './office/OfficeView';
import type { SheetCompare, TableCompare, TableSheet } from '@gitedit/preview';
import { describeError } from '../services/errors';
import { plural } from '../services/format';
import type { FilePreviewView, FileVersion } from '../services/types';
import { fileSummary, FileView, Loading, SheetTabs } from './FileView';
import { useFileCompare } from './useFilePreview';
import { TableGrid, type GridRow } from './TableGrid';
import './files.css';

export interface FileCompareProps {
  /** `null`: the file is not on that side (added, deleted), or that side is not a stored version. */
  readonly old: FileVersion | null;
  readonly next: FileVersion | null;
}

/**
 * The Preview view of a diff for a file that is not a page (FR-ASSET-14, D-40): both versions side by side, scrolled
 * together. Tables (CSV, TSV, Excel) are aligned row by row: added rows and the new cells of changed rows in the
 * added colour, removed rows and the old cells in the removed colour, a hatched row where the other side has one;
 * workbooks keep one sheet tab row for both sides. Every other kind shows each version with its own viewer.
 */
export function FileCompare({ old, next }: FileCompareProps) {
  const q = useFileCompare(old, next);
  if (q.status === 'loading') return <Loading label="Loading both versions" />;
  if (q.status === 'error') {
    const g = describeError(q.error);
    return (
      <div className="ge-fp-message" role="alert">
        <strong>{g.title}</strong> {g.message}
      </div>
    );
  }
  const { value } = q;
  if (value.tables && (value.old ?? value.new)) return <TablesCompare view={value.old ?? value.new!} old={value.old} next={value.new} tables={value.tables} />;
  return <PanesCompare old={value.old} next={value.new} />;
}

/** Scrolls two elements together: by position (aligned tables) or by share of the height (documents, PDFs). */
function useScrollSync(mode: 'position' | 'ratio') {
  const els = useRef<[HTMLDivElement | null, HTMLDivElement | null]>([null, null]);
  const syncing = useRef<HTMLElement | null>(null);
  const onScroll = (side: 0 | 1) => (e: UIEvent<HTMLDivElement>) => {
    const from = e.currentTarget;
    const to = els.current[side === 0 ? 1 : 0];
    if (!to || syncing.current === from) {
      syncing.current = null;
      return;
    }
    syncing.current = to;
    if (mode === 'position') to.scrollTop = from.scrollTop;
    else {
      const range = from.scrollHeight - from.clientHeight;
      to.scrollTop = range > 0 ? (from.scrollTop / range) * (to.scrollHeight - to.clientHeight) : 0;
    }
  };
  const ref = (side: 0 | 1) => (el: HTMLDivElement | null) => {
    els.current[side] = el;
  };
  return { ref, onScroll };
}

function Caption({ side, view }: { readonly side: 'before' | 'after'; readonly view: FilePreviewView | null }) {
  return (
    <div className={`ge-fp-pane__caption is-${side}`}>
      <strong>{side === 'before' ? 'Before' : 'After'}</strong>
      <span>{view ? fileSummary(view) : side === 'before' ? 'Not there before' : 'Removed'}</span>
    </div>
  );
}

function PanesCompare({ old, next }: { readonly old: FilePreviewView | null; readonly next: FilePreviewView | null }) {
  const sync = useScrollSync('ratio');
  // Word and PowerPoint versions scroll inside their viewer frames: each tells the other where it is.
  const [frameScroll, setFrameScroll] = useState<{ readonly from: 0 | 1; readonly ratio: number; readonly n: number } | null>(null);
  const frameSync = (i: 0 | 1): OfficeSync => ({
    scrollTo: frameScroll && frameScroll.from !== i ? { ratio: frameScroll.ratio, n: frameScroll.n } : null,
    onScrolled: (ratio) => setFrameScroll((s) => (s && s.from === i && Math.abs(s.ratio - ratio) < 0.001 ? s : { from: i, ratio, n: (s?.n ?? 0) + 1 })),
  });
  const pane = (side: 'before' | 'after', view: FilePreviewView | null, i: 0 | 1) => (
    <section className={`ge-fp-pane is-${side}`} aria-label={side === 'before' ? 'Before' : 'After'}>
      <Caption side={side} view={view} />
      <div className="ge-fp-pane__body" ref={sync.ref(i)} onScroll={sync.onScroll(i)}>
        {view ? (
          <FileView view={view} variant="pane" {...(view.content.kind === 'office' ? { sync: frameSync(i) } : {})} />
        ) : (
          <p className="ge-fp-pane__none">{side === 'before' ? 'This file is new.' : 'This file was deleted.'}</p>
        )}
      </div>
    </section>
  );
  return (
    <div className="ge-fp-compare" data-testid="file-compare">
      {pane('before', old, 0)}
      {pane('after', next, 1)}
    </div>
  );
}

function rowsOf(sheet: SheetCompare, oldSheet: TableSheet | null, newSheet: TableSheet | null, skipFirst: boolean): { left: GridRow[]; right: GridRow[] } {
  const left: GridRow[] = [];
  const right: GridRow[] = [];
  sheet.rows.forEach((r, i) => {
    if (skipFirst && i === 0) return;
    const changed = r.op === 'changed' ? new Set(r.cells) : undefined;
    const o = r.old !== null ? (oldSheet?.rows[r.old] ?? []) : null;
    const n = r.new !== null ? (newSheet?.rows[r.new] ?? []) : null;
    left.push({
      key: String(i),
      cells: o,
      number: r.old !== null ? r.old + 1 : null,
      tone: r.op === 'removed' || r.op === 'changed' ? 'del' : null,
      ...(changed ? { changed } : {}),
    });
    right.push({
      key: String(i),
      cells: n,
      number: r.new !== null ? r.new + 1 : null,
      tone: r.op === 'added' || r.op === 'changed' ? 'add' : null,
      ...(changed ? { changed } : {}),
    });
  });
  return { left, right };
}

function summaryOf(sheet: SheetCompare): string {
  if (sheet.status === 'added') return `New sheet · ${plural(sheet.counts.added, 'row')}`;
  if (sheet.status === 'removed') return `Removed sheet · ${plural(sheet.counts.removed, 'row')}`;
  const parts = [
    sheet.counts.added ? `${plural(sheet.counts.added, 'row')} added` : null,
    sheet.counts.removed ? `${plural(sheet.counts.removed, 'row')} removed` : null,
    sheet.counts.changed ? `${plural(sheet.counts.changed, 'row')} changed` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'No changes in this sheet';
}

function TablesCompare({
  view,
  old,
  next,
  tables,
}: {
  readonly view: FilePreviewView;
  readonly old: FilePreviewView | null;
  readonly next: FilePreviewView | null;
  readonly tables: TableCompare;
}) {
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      tables.sheets.findIndex((s) => s.status !== 'same'),
    ),
  );
  const sync = useScrollSync('position');
  const sheet = tables.sheets[Math.min(index, tables.sheets.length - 1)];
  const oldSheets = old?.content.kind === 'table' ? old.content.sheets : [];
  const newSheets = next?.content.kind === 'table' ? next.content.sheets : [];
  if (!sheet) return <PanesCompare old={old} next={next} />;
  const oldSheet = sheet.old !== null ? (oldSheets[sheet.old] ?? null) : null;
  const newSheet = sheet.new !== null ? (newSheets[sheet.new] ?? null) : null;
  // CSV and TSV files have their column names in the first row: the header of both sides when it did not change.
  const csv = view.type.kind === 'table';
  const first = sheet.rows[0];
  const headerRow = csv && first?.op === 'same' && first.old === 0 && first.new === 0 ? (newSheet?.rows[0] ?? null) : null;
  const { left, right } = rowsOf(sheet, oldSheet, newSheet, headerRow !== null);
  const width = (rows: readonly GridRow[]) => Math.max(headerRow?.length ?? 0, ...rows.map((r) => r.cells?.length ?? 0));
  const columns = Math.max(width(left), width(right));
  const header = headerRow ?? 'letters';
  const grid = (side: 'before' | 'after', rows: GridRow[], s: TableSheet | null, i: 0 | 1) => (
    <section className={`ge-fp-pane is-${side}`} aria-label={side === 'before' ? 'Before' : 'After'}>
      <Caption side={side} view={side === 'before' ? old : next} />
      <div className="ge-fp-pane__grid">
        {s ? (
          <TableGrid
            key={`${index}:${sheet.name}`}
            rows={rows}
            header={header}
            columnCount={columns}
            label={`${side === 'before' ? 'Before' : 'After'}, ${sheet.name}`}
            scrollRef={sync.ref(i)}
            onScroll={sync.onScroll(i)}
          />
        ) : (
          <p className="ge-fp-pane__none">{side === 'before' ? 'This sheet is new.' : 'This sheet was removed.'}</p>
        )}
      </div>
    </section>
  );
  return (
    <div className="ge-fp-tablecompare" data-testid="file-compare">
      <div className="ge-fp-tablecompare__bar">
        {tables.sheets.length > 1 ? (
          <SheetTabs names={tables.sheets.map((s) => s.name)} index={index} onSelect={setIndex} marks={tables.sheets.map((s) => s.status)} />
        ) : null}
        <span className="ge-fp-tablecompare__summary" aria-live="polite" data-testid="file-compare-summary">
          {summaryOf(sheet)}
        </span>
      </div>
      <div className="ge-fp-compare">
        {grid('before', left, oldSheet, 0)}
        {grid('after', right, newSheet, 1)}
      </div>
    </div>
  );
}
