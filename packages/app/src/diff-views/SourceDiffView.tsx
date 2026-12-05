import { useEffect, useRef } from 'react';
import { pairSourceForSplit, type SourceDiffRow, type SourceLine } from '@gitedit/diff';
import { createSourceDiffView, type SourceDiffController } from '@gitedit/diff/codemirror';
import { Icon, VisuallyHidden, cx } from '@gitedit/ui';
import { foldLabel, type DiffLayout } from './model';
import { VirtualRows, type RowSlot, type ScrollRequest } from './VirtualRows';

/**
 * Source diff, git style (FR-DIFF-04: inline and side by side with word highlights; FR-DIFF-11 folds). Rows come
 * from `@gitedit/diff` `toSourceDiffRows` (hunk headers with the heading context, folds `Show 3 unchanged lines`,
 * lines with word runs). Layout: Changes.md §2.2.2, Compare.md "Source view".
 *
 * Side by side pairs rows with `pairSourceForSplit` (ctx with itself, del/add runs zipped, the shorter side padded
 * with hatched fillers). Both halves are cells of one grid row, so they scroll together. Rows carry `data-nav-id`.
 * With a `scrollParent`, a diff of many rows mounts only those near the visible part ({@link VirtualRows}; NFR-04).
 */
export interface SourceDiffViewProps {
  readonly rows: readonly SourceDiffRow[];
  readonly layout: DiffLayout;
  readonly currentChangeId?: string | null;
  readonly onExpandFold?: (foldId: string) => void;
  /** The scroll container: a long diff mounts only the rows near the visible part ({@link VIRTUAL_MIN_ROWS}). */
  readonly scrollParent?: () => HTMLElement | null;
  /** Brings a row (`data-nav-id` or `data-nav-alt`) into view, also one that is not mounted. */
  readonly scrollRequest?: ScrollRequest | null;
}

type Line = SourceLine & { readonly id: string };

const MARKER = { ctx: '', add: '+', del: '−' } as const;
const SPOKEN = { ctx: '', add: 'Added line: ', del: 'Removed line: ' } as const;
/** Row heights before they are measured (diff-views.css; long lines wrap). */
const HEIGHT = { hunk: 32, fold: 30, line: 22 } as const;
const rowHeight = (r: SourceDiffRow) => (r.kind === 'hunk' ? HEIGHT.hunk : r.kind === 'fold' ? HEIGHT.fold : HEIGHT.line);

export function SourceDiffView({ rows, layout, currentChangeId, onExpandFold, scrollParent, scrollRequest }: SourceDiffViewProps) {
  const current = currentChangeId ?? null;
  const full = (r: Extract<SourceDiffRow, { kind: 'hunk' | 'fold' }>, slot: RowSlot | null) =>
    r.kind === 'hunk' ? (
      <div key={r.id} className="ge-dv-hunk" data-nav-id={r.id} {...slot}>
        <span>{r.header}</span>
        {r.context ? <span className="ge-dv-hunk__context">{r.context}</span> : null}
      </div>
    ) : (
      <button
        key={r.id}
        type="button"
        className="ge-dv-sfold"
        data-nav-id={r.id}
        disabled={r.rows === undefined || !onExpandFold}
        title={r.rows !== undefined && onExpandFold ? `Press to ${foldLabel(r.hiddenLines).toLowerCase()}` : foldLabel(r.hiddenLines)}
        onClick={() => onExpandFold?.(r.id)}
        {...slot}
      >
        <Icon name="chevrons-up-down" size={14} strokeWidth={2} />
        {foldLabel(r.hiddenLines)}
      </button>
    );

  if (layout === 'split') {
    const pairs = pairSourceForSplit(rows);
    const keyOf = (i: number) => {
      const row = pairs[i]!;
      return row.kind === 'full' ? row.row.id : `${row.left?.id ?? '-'}|${row.right?.id ?? '-'}|${i}`;
    };
    return (
      <div className="ge-dv-s ge-dv-s--split" data-testid="source-diff">
        <VirtualRows
          count={pairs.length}
          keyOf={keyOf}
          estimate={(i) => {
            const row = pairs[i]!;
            return row.kind === 'full' ? rowHeight(row.row) : HEIGHT.line;
          }}
          scrollParent={scrollParent}
          scrollTo={scrollRequest}
          indexOf={(id) => pairs.findIndex((p) => (p.kind === 'full' ? p.row.id === id : p.left?.id === id || p.right?.id === id))}
          render={(i, slot) => {
            const row = pairs[i]!;
            return row.kind === 'full' ? (
              full(row.row, slot)
            ) : (
              <div
                key={keyOf(i)}
                className={cx('ge-dv-sline', current !== null && (row.left?.id === current || row.right?.id === current) && 'is-current-change')}
                data-nav-id={row.left?.id ?? row.right?.id}
                {...(row.right && row.left && row.right.id !== row.left.id ? { 'data-nav-alt': row.right.id } : {})}
                {...slot}
              >
                <Half line={row.left} side="old" />
                <Half line={row.right} side="new" />
              </div>
            );
          }}
        />
      </div>
    );
  }
  return (
    <div className="ge-dv-s ge-dv-s--inline" data-testid="source-diff">
      <VirtualRows
        count={rows.length}
        keyOf={(i) => rows[i]!.id}
        estimate={(i) => rowHeight(rows[i]!)}
        scrollParent={scrollParent}
        scrollTo={scrollRequest}
        indexOf={(id) => rows.findIndex((r) => r.id === id)}
        render={(i, slot) => {
          const r = rows[i]!;
          return r.kind === 'hunk' || r.kind === 'fold' ? (
            full(r, slot)
          ) : (
            <div key={r.id} className={cx('ge-dv-line', `ge-dv-k-${r.kind}`, current === r.id && 'is-current-change')} data-nav-id={r.id} {...slot}>
              <span className="ge-dv-no" aria-hidden="true">
                {r.oldNo ?? ''}
              </span>
              <span className="ge-dv-no" aria-hidden="true">
                {r.newNo ?? ''}
              </span>
              <span className="ge-dv-mark" aria-hidden="true">
                {MARKER[r.kind]}
              </span>
              <LineText line={r} />
            </div>
          );
        }}
      />
    </div>
  );
}

function Half({ line, side }: { readonly line: Line | null; readonly side: 'old' | 'new' }) {
  if (!line) return <div className="ge-dv-half ge-dv-k-none" aria-hidden="true" />;
  return (
    <div className={cx('ge-dv-half', `ge-dv-k-${line.kind}`)} data-nav-id={line.id}>
      <span className="ge-dv-no" aria-hidden="true">
        {(side === 'old' ? line.oldNo : line.newNo) ?? ''}
      </span>
      <span className="ge-dv-mark" aria-hidden="true">
        {MARKER[line.kind]}
      </span>
      <LineText line={line} />
    </div>
  );
}

function LineText({ line }: { readonly line: Line }) {
  // A del line shows its old text (drop insertions), an add line its new text (drop deletions); ctx shows all.
  const runs = line.kind === 'del' ? line.runs.filter((r) => r.op !== 'add') : line.kind === 'add' ? line.runs.filter((r) => r.op !== 'del') : line.runs;
  const empty = runs.every((r) => r.text === '');
  return (
    <span className="ge-dv-src">
      {SPOKEN[line.kind] ? <VisuallyHidden>{SPOKEN[line.kind]}</VisuallyHidden> : null}
      {empty
        ? ' '
        : runs.map((r, i) => (
            <span key={i} className={r.op ? `ge-dv-w--${r.op}` : undefined}>
              {r.op ? <VisuallyHidden>{r.op === 'add' ? 'inserted ' : 'deleted '}</VisuallyHidden> : null}
              {r.text}
            </span>
          ))}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------- CodeMirror engine

/** Imperative navigation of the CodeMirror engine (next/previous chunk). */
export interface SourceEngineHandle {
  next(): void;
  previous(): void;
}

/**
 * The `@gitedit/diff/codemirror` source diff (`MergeView` side by side, `unifiedMergeView` inline, word highlights,
 * collapse unchanged, chunk navigation). Opt-in engine: it needs both complete file texts, which a
 * {@link PageDiffView} only carries implicitly (see `sourceTextsFromRows`); the row renderer above is the default.
 */
export function CodeMirrorSourceDiff({
  oldText,
  newText,
  layout,
  ignoreWhitespace,
  collapseUnchanged,
  onNavState,
  onHandle,
}: {
  readonly oldText: string;
  readonly newText: string;
  readonly layout: DiffLayout;
  readonly ignoreWhitespace: boolean;
  readonly collapseUnchanged: boolean;
  readonly onNavState?: (s: { readonly changeCount: number; readonly currentChange: number }) => void;
  /** Receives the navigation handle once the view exists (and `null` when it is destroyed). */
  readonly onHandle?: (handle: SourceEngineHandle | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const ctrl = useRef<SourceDiffController | null>(null);
  const latest = useRef({ onNavState, onHandle, oldText, newText, layout, ignoreWhitespace, collapseUnchanged });
  useEffect(() => {
    latest.current = { onNavState, onHandle, oldText, newText, layout, ignoreWhitespace, collapseUnchanged };
  });
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const l = latest.current;
    const c = createSourceDiffView(
      el,
      l.oldText,
      l.newText,
      { layout: l.layout, ignoreWhitespace: l.ignoreWhitespace, collapseUnchanged: l.collapseUnchanged, readOnly: true },
      (s) => latest.current.onNavState?.(s),
    );
    ctrl.current = c;
    l.onHandle?.({ next: () => c.next(), previous: () => c.previous() });
    return () => {
      c.destroy();
      ctrl.current = null;
      latest.current.onHandle?.(null);
    };
  }, []);
  useEffect(() => {
    ctrl.current?.update({ layout, ignoreWhitespace, collapseUnchanged });
  }, [layout, ignoreWhitespace, collapseUnchanged]);
  const docs = useRef({ oldText, newText });
  useEffect(() => {
    if (docs.current.oldText === oldText && docs.current.newText === newText) return;
    docs.current = { oldText, newText };
    ctrl.current?.setDocuments(oldText, newText);
  }, [oldText, newText]);
  return <div ref={host} className="ge-dv-cm" data-testid="source-diff-codemirror" />;
}
