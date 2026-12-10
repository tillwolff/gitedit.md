import type { ReactNode } from 'react';
import { pairRenderedForSplit, runsForSide, srRunText, type DiffRun, type PropertyRow, type RenderedDiffBlock } from '@gitedit/diff';
import { Button, Icon, VisuallyHidden, cx } from '@gitedit/ui';
import { useQuery, useServices } from '../services/context';
import type { PageDiffView, RepoPath } from '../services/types';
import { Rendered } from '../components/Rendered';
import { FRONT_MATTER_ID, visualBadge, type DiffLayout } from './model';
import { VirtualRows, type ScrollRequest } from './VirtualRows';

/**
 * Rendered diff (FR-DIFF-05 side by side with aligned blocks, FR-DIFF-06 inline with insertions highlighted and
 * deletions struck through, FR-DIFF-07 tables per cell and code per line, FR-DIFF-08 Mermaid/math before and after,
 * FR-DIFF-10 front matter property table, FR-DIFF-11 folds; NFR-11 screen-reader labels). Layout and metrics:
 * Changes.md §2.2.1, Compare.md §2.2 "Rendered view".
 *
 * One scroll container holds both sides (rows are grid rows), so the two columns of the split layout always scroll
 * together. Every block cell carries `data-nav-id` (its block id) for change navigation; the current change gets
 * `.is-current-change`. With a `scrollParent`, a diff of many blocks mounts only those near the visible part
 * ({@link VirtualRows}; NFR-04: each mounted inline formula or diagram is rendered by the page pipeline).
 */
export interface RenderedDiffViewProps {
  readonly blocks: readonly RenderedDiffBlock[];
  readonly layout: DiffLayout;
  /** Page the snippets (math, Mermaid, images) render for (links and relative images resolve against it). */
  readonly path: RepoPath;
  /** The page's path on the old side when it was renamed or moved (its relative images resolve against it). */
  readonly oldPath?: RepoPath;
  /**
   * Revision each side's images and diagrams load from (`null` = working tree; {@link PageDiffView.assetRevs}).
   * Default: both from the working tree.
   */
  readonly assetRevs?: PageDiffView['assetRevs'];
  readonly frontMatter?: readonly PropertyRow[] | null;
  readonly currentChangeId?: string | null;
  readonly onExpandFold?: (foldId: string) => void;
  /** "Show TeX source diff" / "Show source diff" on a math or Mermaid block (FR-DIFF-08). */
  readonly onShowSource?: (blockId: string) => void;
  /** The scroll container: a long diff mounts only the blocks near the visible part ({@link VIRTUAL_MIN_ROWS}). */
  readonly scrollParent?: () => HTMLElement | null;
  /** Brings a block (`data-nav-id`) into view, also one that is not mounted. */
  readonly scrollRequest?: ScrollRequest | null;
}

type Side = 'inline' | 'old' | 'new';

interface SnippetSource {
  readonly path: RepoPath;
  readonly rev: string | null;
}

export function RenderedDiffView({
  blocks,
  layout,
  path,
  oldPath,
  assetRevs,
  frontMatter,
  currentChangeId,
  onExpandFold,
  onShowSource,
  scrollParent,
  scrollRequest,
}: RenderedDiffViewProps) {
  const ctx: CellContext = {
    path,
    sides: { old: { path: oldPath ?? path, rev: assetRevs?.old ?? null }, new: { path, rev: assetRevs?.new ?? null } },
    currentChangeId: currentChangeId ?? null,
    ...(onExpandFold ? { onExpandFold } : {}),
    ...(onShowSource ? { onShowSource } : {}),
  };
  const props = frontMatter?.some((r) => r.op !== 'equal') ? <PropertyTable rows={frontMatter} current={currentChangeId === FRONT_MATTER_ID} /> : null;
  if (layout === 'inline') {
    return (
      <div className="ge-dv-r ge-dv-r--inline" data-testid="rendered-diff">
        {props}
        <VirtualRows
          count={blocks.length}
          keyOf={(i) => blocks[i]!.id}
          estimate={(i) => blockHeight(blocks[i]!)}
          scrollParent={scrollParent}
          scrollTo={scrollRequest}
          indexOf={(id) => blocks.findIndex((b) => b.id === id)}
          render={(i, slot) => {
            const b = blocks[i]!;
            return (
              <div key={b.id} className="ge-dv-r__row" {...slot}>
                <Cell block={b} side="inline" ctx={ctx} />
              </div>
            );
          }}
        />
      </div>
    );
  }
  const pairs = pairRenderedForSplit(blocks);
  const keyOf = (i: number) => {
    const row = pairs[i]!;
    return row.kind === 'full' ? row.block.id : `${row.old?.id ?? '-'}|${row.new?.id ?? '-'}|${i}`;
  };
  return (
    <div className="ge-dv-r ge-dv-r--split" data-testid="rendered-diff">
      <div className="ge-dv-r__rule" aria-hidden="true" />
      {props}
      <VirtualRows
        count={pairs.length}
        keyOf={keyOf}
        estimate={(i) => {
          const row = pairs[i]!;
          return row.kind === 'full' ? blockHeight(row.block) : Math.max(row.old ? blockHeight(row.old) : 0, row.new ? blockHeight(row.new) : 0);
        }}
        scrollParent={scrollParent}
        scrollTo={scrollRequest}
        indexOf={(id) => pairs.findIndex((p) => (p.kind === 'full' ? p.block.id === id : p.old?.id === id || p.new?.id === id))}
        render={(i, slot) => {
          const row = pairs[i]!;
          return row.kind === 'full' ? (
            <div key={keyOf(i)} className="ge-dv-r__row is-full" {...slot}>
              <Cell block={row.block} side="inline" ctx={ctx} />
            </div>
          ) : (
            <div key={keyOf(i)} className="ge-dv-r__row" {...slot}>
              {row.old ? <Cell block={row.old} side="old" ctx={ctx} /> : <EmptyCell partner={row.new} />}
              {row.new ? <Cell block={row.new} side="new" ctx={ctx} /> : <EmptyCell partner={row.old} />}
            </div>
          );
        }}
      />
    </div>
  );
}

/**
 * A block's height before it is measured (diff-views.css: the cell's top margin plus its content; text wraps at about
 * 90 characters of the 720 px column). Only the scroll bar's first guess: every mounted row is measured.
 */
function blockHeight(b: RenderedDiffBlock): number {
  const textLines = (runs: readonly DiffRun[]) => Math.max(1, Math.ceil(runs.reduce((n, r) => n + r.text.length, 0) / 90));
  switch (b.type) {
    case 'heading':
      return (b.level <= 2 ? 28 : 20) + 36;
    case 'paragraph':
    case 'listItem':
      return 12 + 26 * textLines(b.runs);
    case 'alert':
      return 12 + 48 + 26 * textLines(b.runs);
    case 'code':
      return 12 + 32 + 20 * b.lines.length;
    case 'table':
      return 12 + 36 * (b.rows.length + 1);
    case 'fold':
      return 12 + 32;
    case 'thematicBreak':
      return 12 + 24;
    default:
      return 12 + 160;
  }
}

interface CellContext {
  readonly path: RepoPath;
  /** Where each side's snippets render: the page path its images resolve against and the revision they load from. */
  readonly sides: { readonly old: SnippetSource; readonly new: SnippetSource };
  readonly currentChangeId: string | null;
  readonly onExpandFold?: (foldId: string) => void;
  readonly onShowSource?: (blockId: string) => void;
}

/** Hatched empty side of a split row (the block exists on the other side only). */
function EmptyCell({ partner }: { readonly partner: RenderedDiffBlock | null }) {
  return <div className={cx('ge-dv-cell', 'ge-dv-cell--empty', partner && `ge-dv-cell--t-${typeClass(partner)}`)} aria-hidden="true" />;
}

function typeClass(b: RenderedDiffBlock): string {
  switch (b.type) {
    case 'heading':
      return `h${b.level}`;
    case 'listItem':
      return 'li';
    case 'alert':
      return 'alert';
    case 'mermaid':
    case 'math':
    case 'image':
    case 'raw':
      return 'visual';
    case 'code':
      return 'code';
    case 'table':
      return 'table';
    case 'fold':
      return 'fold';
    default:
      return 'p';
  }
}

/** Tint of a cell: the whole block is new (inline add, split new side of an add) or gone. */
function tintOf(b: RenderedDiffBlock, side: Side): 'add' | 'del' | null {
  if (b.type === 'fold') return null;
  if (b.change === 'add' && side !== 'old') return 'add';
  if (b.change === 'del' && side !== 'new') return 'del';
  return null;
}

function Cell({ block: b, side, ctx }: { readonly block: RenderedDiffBlock; readonly side: Side; readonly ctx: CellContext }) {
  const tint = tintOf(b, side);
  const current = ctx.currentChangeId !== null && ctx.currentChangeId === b.id;
  let body = <BlockBody block={b} side={side} ctx={ctx} />;
  if (b.quote) for (let q = 0; q < b.quote; q++) body = <div className="ge-dv-quote">{body}</div>;
  return (
    <div
      className={cx('ge-dv-cell', `ge-dv-cell--t-${typeClass(b)}`, tint && `ge-dv-cell--${tint}`, current && 'is-current-change')}
      data-nav-id={b.id}
      data-change={b.change}
      style={b.nest ? { paddingLeft: 16 + b.nest * 28 } : undefined}
    >
      {b.srLabel ? <VisuallyHidden>{`${b.srLabel}. `}</VisuallyHidden> : null}
      {b.moved ? <span className="ge-dv-moved">{b.moved === 'from' ? 'Moved from here' : 'Moved here'}</span> : null}
      {body}
    </div>
  );
}

function BlockBody({ block: b, side, ctx }: { readonly block: RenderedDiffBlock; readonly side: Side; readonly ctx: CellContext }) {
  switch (b.type) {
    case 'heading':
      return (
        <div className={`ge-dv-text ge-dv-text--h${b.level}`}>
          <div>
            <Runs runs={b.runs} side={side} path={ctx.path} />
          </div>
        </div>
      );
    case 'paragraph':
      return (
        <div className="ge-dv-text">
          <div>
            <Runs runs={b.runs} side={side} path={ctx.path} />
          </div>
        </div>
      );
    case 'listItem':
      return (
        <div className="ge-dv-text" style={b.depth ? { paddingLeft: b.depth * 28 } : undefined}>
          {b.checked !== undefined ? (
            <input type="checkbox" className="ge-dv-text__check" checked={b.checked} readOnly disabled aria-label={b.checked ? 'Done' : 'Not done'} />
          ) : (
            <span className="ge-dv-text__marker">{b.marker === '-' || b.marker === '*' || b.marker === '+' ? '•' : b.marker}</span>
          )}
          <div>
            <Runs runs={b.runs} side={side} path={ctx.path} />
          </div>
        </div>
      );
    case 'alert': {
      const kind = b.alertType.toLowerCase();
      return (
        <div role="note" className={`ge-dv-alert ge-dv-alert--${kind}`}>
          <div className="ge-dv-alert__title">
            <Icon
              name={kind === 'warning' ? 'alert-triangle' : kind === 'caution' || kind === 'important' ? 'alert-circle' : 'info'}
              size={16}
              strokeWidth={1.9}
            />
            {ALERT_TITLE[b.alertType] ?? b.alertType}
          </div>
          <div className="ge-dv-alert__body">
            <Runs runs={b.runs} side={side} path={ctx.path} />
          </div>
        </div>
      );
    }
    case 'code':
      return (
        <pre className="ge-dv-codeblock">
          {b.lang ? <span className="ge-dv-codeblock__lang">{b.lang}</span> : null}
          <code>
            {b.lines
              .filter((l) => (side === 'old' ? l.op !== 'add' : side === 'new' ? l.op !== 'del' : true))
              .map((l, i) => (
                <span key={i} className={cx('ge-dv-codeline', l.op && `ge-dv-codeline--${l.op}`)}>
                  {l.op ? <VisuallyHidden>{l.op === 'add' ? 'added line: ' : 'removed line: '}</VisuallyHidden> : null}
                  {l.runs && l.runs.length
                    ? runsForSide(l.runs, side).map((w, k) => (
                        <span key={k} className={w.op ? `ge-dv-w--${w.op}` : undefined}>
                          {w.text}
                        </span>
                      ))
                    : l.text || ' '}
                </span>
              ))}
          </code>
        </pre>
      );
    case 'mermaid':
      return (
        <Visual
          kind="mermaid"
          block={b}
          side={side}
          ctx={ctx}
          old={b.oldSource !== undefined ? '```mermaid\n' + b.oldSource + '\n```' : null}
          next={b.newSource !== undefined ? '```mermaid\n' + b.newSource + '\n```' : null}
          fallbackOld={b.oldSource ?? null}
          fallbackNew={b.newSource ?? null}
          sourceLabel="Show source diff"
          sourceHint="Press to show the Mermaid source diff"
        />
      );
    case 'math':
      return (
        <Visual
          kind="math"
          block={b}
          side={side}
          ctx={ctx}
          old={b.oldTex !== undefined ? `$$\n${b.oldTex}\n$$` : null}
          next={b.newTex !== undefined ? `$$\n${b.newTex}\n$$` : null}
          fallbackOld={b.oldTex ?? null}
          fallbackNew={b.newTex ?? null}
          sourceLabel="Show TeX source diff"
          sourceHint="Press to show the TeX source diff"
        />
      );
    case 'image':
      return (
        <Visual
          kind="image"
          block={b}
          side={side}
          ctx={ctx}
          old={b.oldSrc !== undefined ? `![${b.alt}](${b.oldSrc})` : null}
          next={b.newSrc !== undefined ? `![${b.alt}](${b.newSrc})` : null}
          fallbackOld={b.oldSrc ?? null}
          fallbackNew={b.newSrc ?? null}
          sourceLabel="Show source diff"
          sourceHint="Press to show the source diff"
        />
      );
    case 'raw':
      return (
        <Visual
          kind="raw"
          block={b}
          side={side}
          ctx={ctx}
          old={null}
          next={null}
          fallbackOld={b.oldSource ?? null}
          fallbackNew={b.newSource ?? null}
          sourceLabel="Show source diff"
          sourceHint="Press to show the source diff"
        />
      );
    case 'table':
      return <TableDiff block={b} side={side} path={ctx.path} />;
    case 'thematicBreak':
      return <hr className="ge-dv-hr" />;
    case 'fold': {
      const expandable = b.blocks !== undefined && ctx.onExpandFold !== undefined;
      return (
        <button
          type="button"
          className="ge-dv-rfold"
          disabled={!expandable}
          title={expandable ? `Press to show the ${b.label}` : b.label}
          onClick={() => ctx.onExpandFold?.(b.id)}
        >
          <Icon name="chevrons-up-down" size={14} strokeWidth={2} />
          {b.label}
        </button>
      );
    }
  }
}

const ALERT_TITLE: Readonly<Record<string, string>> = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };

// ---------------------------------------------------------------------------------------------------------- runs

/**
 * Word/inline runs with the board's segment styles; the old side drops insertions, the new side deletions. A changed
 * inline code span or image chip (`ge-dv-seg--box`) is tinted as a whole instead of showing the tint only around its
 * edges (FR-DIFF-05, F50).
 */
export function Runs({ runs, side, path }: { readonly runs: readonly DiffRun[]; readonly side: Side; readonly path: RepoPath }) {
  return (
    <>
      {runsForSide(runs, side).map((r, i) => (
        <span key={i} className={cx('ge-dv-seg', r.op && `ge-dv-seg--${r.op}`, r.op && (r.kind === 'code' || r.kind === 'image') && 'ge-dv-seg--box')}>
          {r.op ? <VisuallyHidden>{srRunText(r)}</VisuallyHidden> : null}
          <RunContent run={r} path={path} />
        </span>
      ))}
    </>
  );
}

function RunContent({ run: r, path }: { readonly run: DiffRun; readonly path: RepoPath }) {
  let node: ReactNode;
  switch (r.kind) {
    case 'code':
      node = <code>{r.text}</code>;
      break;
    case 'math':
      node = <InlineMath tex={r.text} path={path} />;
      break;
    case 'image':
      node = (
        <span className="ge-dv-code">
          <Icon name="image" size={12} strokeWidth={1.9} /> {r.text || 'image'}
        </span>
      );
      break;
    case 'link':
      node = <span className="ge-dv-link">{r.text}</span>;
      break;
    case 'strong':
      node = <strong>{r.text}</strong>;
      break;
    case 'em':
      node = <em>{r.text}</em>;
      break;
    default:
      node = r.text;
  }
  const marks = r.marks ?? [];
  if (r.kind !== 'strong' && marks.includes('strong')) node = <strong>{node}</strong>;
  if (r.kind !== 'em' && marks.includes('em')) node = <em>{node}</em>;
  if (r.kind !== 'link' && marks.includes('link')) node = <span className="ge-dv-link">{node}</span>;
  if (marks.includes('strike')) node = <s>{node}</s>;
  return <>{node}</>;
}

/** Inline math as an atomic token, rendered by the page pipeline (KaTeX, FR-MD-05); the TeX shows until it is ready. */
function InlineMath({ tex, path }: { readonly tex: string; readonly path: RepoPath }) {
  return (
    <Snippet
      path={path}
      markdown={`$${tex.replace(/\$/g, '\\$')}$`}
      className="ge-dv-inline-rendered"
      inline
      fallback={<span className="ge-dv-math-inline">{tex}</span>}
    />
  );
}

/**
 * A Markdown snippet rendered through `services.pages.render` (the real pipeline: KaTeX, Mermaid sandbox, assets)
 * and committed by {@link Rendered} (Trusted Types). Shows `fallback` while loading or when rendering fails.
 */
function Snippet({
  path,
  rev = null,
  markdown,
  fallback,
  className,
  inline,
}: {
  readonly path: RepoPath;
  /** Revision images load from (`null` = working tree). */
  readonly rev?: string | null;
  readonly markdown: string;
  readonly fallback: ReactNode;
  readonly className?: string;
  readonly inline?: boolean;
}) {
  const services = useServices();
  const q = useQuery((signal) => services.pages.render({ path, text: markdown, variant: 'diff', rev, signal }), [path, rev, markdown]);
  if (q.status !== 'ready' || q.value.blocks.length === 0) return <>{fallback}</>;
  const r = <Rendered result={q.value} path={path} rev={rev} {...(className ? { className } : {})} />;
  return inline ? <span className="ge-dv-math-inline">{r}</span> : r;
}

// ---------------------------------------------------------------------------------------------------------- visuals

type VisualKind = 'mermaid' | 'math' | 'image' | 'raw';

/**
 * Mermaid, math, image and raw HTML blocks (FR-DIFF-08/09): a modified block shows "Before" and "After" cards (split:
 * Before on the old side, After + the source toggle on the new side), an added or removed one a single figure with
 * a badge (`mermaid · new`).
 */
function Visual({
  kind,
  block: b,
  side,
  ctx,
  old,
  next,
  fallbackOld,
  fallbackNew,
  sourceLabel,
  sourceHint,
}: {
  readonly kind: VisualKind;
  readonly block: RenderedDiffBlock;
  readonly side: Side;
  readonly ctx: CellContext;
  readonly old: string | null;
  readonly next: string | null;
  readonly fallbackOld: string | null;
  readonly fallbackNew: string | null;
  readonly sourceLabel: string;
  readonly sourceHint: `Press to ${string}`;
}) {
  const content = (which: 'old' | 'new') => {
    const md = which === 'old' ? old : next;
    const fb = which === 'old' ? fallbackOld : fallbackNew;
    if (fb === null) return null;
    const fallback = kind === 'math' ? <span className="ge-dv-tex">{fb}</span> : <pre className="ge-dv-raw">{fb}</pre>;
    // Each version shows its own images and diagrams: the old one from the old side's revision (FR-DIFF-05/08).
    const at = ctx.sides[which];
    return md === null ? fallback : <Snippet path={at.path} rev={at.rev} markdown={md} fallback={fallback} className="ge-dv-snippet" />;
  };
  const toggle =
    ctx.onShowSource && side !== 'old' ? (
      <div className="ge-dv-showsource">
        <Button variant="ghost" size={26} icon="code" iconSize={13} hint={sourceHint} onPress={() => ctx.onShowSource?.(b.id)}>
          {sourceLabel}
        </Button>
      </div>
    ) : null;

  if (b.change === 'mod' && fallbackOld !== null && fallbackNew !== null) {
    const before = (
      <div className="ge-dv-ba__card ge-dv-ba__card--before">
        <div className="ge-dv-ba__label">
          <Icon name="minus" size={12} strokeWidth={2.4} />
          Before
        </div>
        <div className="ge-dv-ba__content">{content('old')}</div>
      </div>
    );
    const after = (
      <div className="ge-dv-ba__card ge-dv-ba__card--after">
        <div className="ge-dv-ba__label">
          <Icon name="plus" size={12} strokeWidth={2.4} />
          After
        </div>
        <div className="ge-dv-ba__content">{content('new')}</div>
      </div>
    );
    return (
      <>
        <div className="ge-dv-ba">
          {side !== 'new' ? before : null}
          {side !== 'old' ? after : null}
        </div>
        {toggle}
      </>
    );
  }
  const which: 'old' | 'new' = b.change === 'del' || side === 'old' ? (fallbackOld !== null ? 'old' : 'new') : fallbackNew !== null ? 'new' : 'old';
  const tint = b.change === 'add' ? 'add' : b.change === 'del' ? 'del' : null;
  const badge = kind === 'mermaid' || kind === 'math' ? visualBadge(kind, b.change) : null;
  return (
    <>
      <div className={cx('ge-dv-figure', tint && `ge-dv-figure--${tint}`)}>
        {content(which)}
        {badge ? <span className="ge-dv-figure__badge">{badge}</span> : null}
      </div>
      {b.change !== 'same' ? toggle : null}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------- tables

function TableDiff({ block: b, side, path }: { readonly block: Extract<RenderedDiffBlock, { type: 'table' }>; readonly side: Side; readonly path: RepoPath }) {
  const cols = Math.max(1, b.head.length, ...b.rows.map((r) => r.cells.length));
  const align = (j: number) => (b.align[j] === 'right' ? 'is-right' : b.align[j] === 'center' ? 'is-center' : null);
  return (
    <div className="ge-dv-table" role="table" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, auto))` }}>
      <div role="row" style={{ display: 'contents' }}>
        {Array.from({ length: cols }, (_, j) => (
          <div key={j} role="columnheader" className={cx('ge-dv-table__cell', 'is-head', align(j))}>
            <Runs runs={b.head[j] ?? []} side={side} path={path} />
          </div>
        ))}
      </div>
      {b.rows.map((row, i) => {
        const missing = (side === 'old' && row.change === 'add') || (side === 'new' && row.change === 'del');
        const tint = missing ? null : row.change === 'add' ? 'is-add' : row.change === 'del' ? 'is-del' : null;
        return (
          <div key={i} role="row" className={row.change === 'del' && !missing ? 'ge-dv-row-del' : undefined} style={{ display: 'contents' }}>
            {Array.from({ length: cols }, (_, j) =>
              missing ? (
                <div key={j} role="cell" className="ge-dv-table__cell is-empty" aria-hidden="true">
                  {' '}
                </div>
              ) : (
                <div key={j} role="cell" className={cx('ge-dv-table__cell', tint, align(j), row.change === 'del' && 'ge-dv-row-del')}>
                  {j === 0 && row.change !== 'same' ? <VisuallyHidden>{row.change === 'add' ? 'Inserted row: ' : 'Deleted row: '}</VisuallyHidden> : null}
                  <Runs runs={row.cells[j] ?? []} side={side} path={path} />
                </div>
              ),
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------- properties

/** Front matter as a property table (FR-DIFF-10): key, before, after; changed rows tinted. */
export function PropertyTable({ rows, current }: { readonly rows: readonly PropertyRow[]; readonly current?: boolean }) {
  return (
    <section aria-label="Properties" className={cx('ge-dv-props', current && 'is-current-change')} data-nav-id={FRONT_MATTER_ID}>
      <h3 className="ge-dv-props__title">Properties</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Property</th>
            <th scope="col">Before</th>
            <th scope="col">After</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={`is-${r.op}`}>
              <td>
                {r.key}
                {r.op !== 'equal' ? <VisuallyHidden>{` ${r.op === 'insert' ? 'added' : r.op === 'delete' ? 'removed' : 'changed'}`}</VisuallyHidden> : null}
              </td>
              <td className={r.op === 'equal' ? undefined : 'ge-dv-props__old'}>{r.old ?? ''}</td>
              <td className={r.op === 'equal' ? undefined : 'ge-dv-props__new'}>{r.op === 'equal' ? (r.new ?? r.old ?? '') : (r.new ?? '')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
