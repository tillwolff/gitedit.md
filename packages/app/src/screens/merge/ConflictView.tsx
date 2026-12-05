import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { formatShortcut, type OsId } from '@gitedit/platform';
import { Button, Checkbox, Icon, IconButton, SegmentedControl, StatusChip, Swatch } from '@gitedit/ui';
import type { ConflictedPageView, Resolution } from '../../services/types';
import { LiteBlocks } from './lite';
import {
  conflictContext,
  editDraft,
  isTicked,
  linesOf,
  mergeWords,
  pageChip,
  regionName,
  removedCopy,
  renderedFoldLabel,
  resultPieces,
  resultStatus,
  sourceFoldLabel,
  summaryIn,
  toggleSide,
  unchangedLines,
  type ConflictContext,
  type ConflictWords,
  type ContextRow,
  type FoldInfo,
  type PageRegion,
  type RegionPiece,
} from './model';

export type MergeView = 'rendered' | 'source';

export interface ConflictViewProps {
  readonly page: ConflictedPageView;
  readonly region: PageRegion;
  readonly view: MergeView;
  readonly onView: (v: MergeView) => void;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly onStep: (delta: -1 | 1) => void;
  /** `null` resets the region. Every call is one undo step. */
  readonly onResolve: (r: Resolution | null) => void;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  /** Inline editor (UI state, never in the undo history). */
  readonly editing: { readonly draft: string } | null;
  readonly onEditing: (e: { readonly draft: string } | null) => void;
  readonly os: OsId;
  /** The view's words; default: the Merge screen's ({@link mergeWords}). The Two versions window passes its own (D-37). */
  readonly words?: ConflictWords;
}

/**
 * The main column of the Merge screen (Merge.md §2.2): header (title, path, chip, Rendered | Source, "Conflict n of
 * m", previous/next), the Mine and Theirs panes with the active conflict (ticks, word marks, picked/faded looks),
 * and the Result (status, Undo/Redo, placeholder / done / inline editor, renumbered following steps). Also the main
 * part of the Two versions window (`page/DiskConflictDialog.tsx`, D-37), in its own words.
 */
export function ConflictView(props: ConflictViewProps) {
  const { page, region, view, editing } = props;
  const words = props.words ?? mergeWords(page);
  const ctx = conflictContext(page, region.id);
  const pieces = resultPieces(page);
  const piece = pieces.find((p): p is RegionPiece => p.kind === 'region' && p.id === region.id) ?? null;
  const resolvedOnPage = page.regions.filter((r) => r.resolution).length;
  const chip = pageChip(page.regions.length, resolvedOnPage, words);
  const resolution = region.resolution;

  const mineRef = useRef<HTMLDivElement>(null);
  const theirsRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  // Bring the active conflict into view in all three areas (Merge.md note: "scroll in sync around the conflict").
  const activeSelector = `[data-active-conflict="${CSS.escape(`${region.id}:${view}`)}"]`;
  useEffect(() => {
    for (const ref of [mineRef, theirsRef, resultRef]) ref.current?.querySelector(activeSelector)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeSelector]);
  useSyncedScroll(mineRef, theirsRef);

  // A tick goes to the service and comes back as region.resolution a moment later; a second tick in between
  // (Use mine, then Use theirs = both) must build on the first one, not on the value still shown.
  const pending = useRef<{ readonly id: string; readonly base: Resolution | null; readonly next: Resolution | null } | null>(null);
  const pick = (side: 'mine' | 'theirs') => {
    const p = pending.current;
    const current = p && p.id === region.id && p.base === resolution ? p.next : resolution;
    const next = toggleSide(current, side);
    pending.current = { id: region.id, base: resolution, next };
    props.onResolve(next);
  };
  const startEdit = () => props.onEditing({ draft: editDraft(region, pieces) });
  const doneEdit = () => {
    if (!editing) return;
    props.onResolve({ kind: 'edited', text: editing.draft });
  };
  const status = resultStatus(region.index, resolution, editing !== null, words);

  return (
    <div className="ge-mg-main" data-testid="merge-conflict">
      <header className="ge-mg-head ge-titlebar ge-titlebar--end ge-titlebar--divider">
        <div className="ge-mg-head__title">
          <span className="ge-mg-head__name">{page.title}</span>
          <span className="ge-mg-head__path">{page.displayPath}</span>
          <StatusChip tone={chip.tone}>{chip.text}</StatusChip>
        </div>
        <SegmentedControl
          size="sm"
          label="View"
          value={view}
          onChange={props.onView}
          options={[
            { value: 'rendered', label: 'Rendered' },
            { value: 'source', label: 'Source' },
          ]}
        />
        <span className="ge-mg-divider" aria-hidden="true" />
        <span className="ge-mg-head__count">
          {regionName(words, region.index)} of {page.regions.length}
        </span>
        <IconButton
          size={28}
          appearance="bordered"
          icon="arrow-up"
          iconSize={14}
          label={`Previous ${words.one}`}
          hint={`Press to go to the previous ${words.one}`}
          isDisabled={!props.canPrev}
          onPress={() => props.onStep(-1)}
        />
        <IconButton
          size={28}
          appearance="bordered"
          icon="arrow-down"
          iconSize={14}
          label={`Next ${words.one}`}
          hint={`Press to go to the next ${words.one}`}
          isDisabled={!props.canNext}
          onPress={() => props.onStep(1)}
        />
      </header>
      <div className="ge-mg-body">
        <div className="ge-mg-panes">
          {(['mine', 'theirs'] as const).map((side) => (
            <section
              key={side}
              aria-label={words[side].label ? `${words[side].name} · ${words[side].label}` : words[side].name}
              className={`ge-mg-pane ge-mg-pane--${side}`}
            >
              <div className="ge-mg-pane__bar">
                <Swatch side={side} />
                <span className="ge-mg-pane__label">{words[side].name}</span>
                {words[side].label ? <span className="ge-mg-pane__branch">{words[side].label}</span> : null}
                <span className="ge-grow" />
                <span>{words[side].detail}</span>
              </div>
              <div className="ge-mg-pane__body" ref={side === 'mine' ? mineRef : theirsRef}>
                {ctx ? (
                  view === 'rendered' ? (
                    <RenderedPane ctx={ctx} region={region} side={side} words={words} onPick={() => pick(side)} />
                  ) : (
                    <SourcePane ctx={ctx} region={region} side={side} words={words} onPick={() => pick(side)} />
                  )
                ) : null}
              </div>
            </section>
          ))}
        </div>
        <section aria-label="Result" className="ge-mg-result">
          <div className="ge-mg-result__bar">
            <span className="ge-mg-result__title">Result</span>
            <span className={`ge-mg-result__status is-${status.tone}`} aria-live="polite">
              {status.text}
            </span>
            <span className="ge-grow" />
            <span>{words.elsewhere}</span>
            <span className="ge-mg-divider" aria-hidden="true" />
            <IconButton
              size={28}
              appearance="bordered"
              icon="undo"
              iconSize={14}
              label="Undo"
              hint={`Press to undo your last choice or edit (${formatShortcut(props.os, ['Mod', 'Z'])})`}
              isDisabled={!props.canUndo}
              onPress={props.onUndo}
            />
            <IconButton
              size={28}
              appearance="bordered"
              icon="redo"
              iconSize={14}
              label="Redo"
              hint={`Press to redo what you undid (${formatShortcut(props.os, ['Mod', 'Shift', 'Z'])})`}
              isDisabled={!props.canRedo}
              onPress={props.onRedo}
            />
          </div>
          <div className="ge-mg-result__body" ref={resultRef}>
            {ctx ? (
              <ResultArea
                ctx={ctx}
                region={region}
                piece={piece}
                view={view}
                words={words}
                editing={editing}
                onDraft={(draft) => props.onEditing({ draft })}
                onEdit={startEdit}
                onCancelEdit={() => props.onEditing(null)}
                onDoneEdit={doneEdit}
                onReset={() => props.onResolve(null)}
              />
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}

/** Keeps the two panes at the same scroll position (they show the same context around the conflict). */
function useSyncedScroll(a: RefObject<HTMLDivElement | null>, b: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const x = a.current;
    const y = b.current;
    if (!x || !y) return;
    let lock: HTMLElement | null = null;
    const follow = (from: HTMLElement, to: HTMLElement) => () => {
      if (lock && lock !== from) return;
      lock = from;
      to.scrollTop = from.scrollTop;
      requestAnimationFrame(() => (lock = null));
    };
    const fx = follow(x, y);
    const fy = follow(y, x);
    x.addEventListener('scroll', fx, { passive: true });
    y.addEventListener('scroll', fy, { passive: true });
    return () => {
      x.removeEventListener('scroll', fx);
      y.removeEventListener('scroll', fy);
    };
  }, [a, b]);
}

// ------------------------------------------------------------------------------------------------- shared rows

const rowsText = (rows: readonly ContextRow[]) =>
  rows
    .filter((r): r is Extract<ContextRow, { kind: 'line' }> => r.kind === 'line')
    .map((r) => r.text)
    .join('\n');

function FoldIcon({ fold }: { readonly fold: FoldInfo }) {
  if (fold.regions.length === 0) return null;
  const open = fold.regions.some((r) => !r.resolved);
  return open ? (
    <Icon name="alert-triangle" size={13} strokeWidth={2.2} className="ge-mg-danger" />
  ) : (
    <Icon name="check" size={13} strokeWidth={2.4} className="ge-mg-success" />
  );
}

function FoldBar({ fold, words }: { readonly fold: FoldInfo; readonly words: ConflictWords }) {
  return (
    <div className="ge-mg-foldbar">
      <FoldIcon fold={fold} />
      <span>{renderedFoldLabel(fold, words)}</span>
    </div>
  );
}

function FoldRow({ children, fold }: { readonly children: ReactNode; readonly fold?: FoldInfo }) {
  return (
    <div className="ge-mg-foldrow">
      {fold ? <FoldIcon fold={fold} /> : null}
      <span>{children}</span>
    </div>
  );
}

function SourceLine({ no, text, tint }: { readonly no: number | null; readonly text: string; readonly tint?: 'mine' | 'theirs' | 'edited' }) {
  return (
    <div className={`ge-mg-line${tint ? ` is-${tint}` : ''}`}>
      <span className="ge-mg-line__no" aria-hidden="true">
        {no ?? ''}
      </span>
      <span className="ge-mg-line__text">{text === '' ? ' ' : text}</span>
    </div>
  );
}

function SourceRows({ rows }: { readonly rows: readonly ContextRow[] }) {
  return (
    <>
      {rows.map((r, i) => (r.kind === 'fold' ? <FoldRow key={`f${i}`}>{unchangedLines(r.count)}</FoldRow> : <SourceLine key={r.no} no={r.no} text={r.text} />))}
    </>
  );
}

function SmallButton({
  children,
  hint,
  primary,
  onPress,
}: {
  readonly children: string;
  readonly hint: `Press to ${string}`;
  readonly primary?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Button size={24} variant={primary ? 'primary' : 'quiet'} hint={hint} onPress={onPress}>
      {children}
    </Button>
  );
}

// ------------------------------------------------------------------------------------------------- panes

interface PaneProps {
  readonly ctx: ConflictContext;
  readonly region: PageRegion;
  readonly side: 'mine' | 'theirs';
  readonly words: ConflictWords;
  readonly onPick: () => void;
}

/** Board `block(use, other, …)`: the picked version gains its strong tint and ring, the other one fades. */
function versionLook(r: Resolution | null, side: 'mine' | 'theirs'): 'picked' | 'faded' | 'idle' {
  const use = isTicked(r, side);
  const other = isTicked(r, side === 'mine' ? 'theirs' : 'mine');
  return use ? 'picked' : other ? 'faded' : 'idle';
}

function PickBox({
  region,
  side,
  words,
  onPick,
  size,
}: {
  readonly region: PageRegion;
  readonly side: 'mine' | 'theirs';
  readonly words: ConflictWords;
  readonly onPick: () => void;
  readonly size: 14 | 15;
}) {
  return (
    <Checkbox tone={side} size={size} isSelected={isTicked(region.resolution, side)} onChange={onPick} className="ge-mg-pick">
      {words[side].use}
    </Checkbox>
  );
}

function RenderedPane({ ctx, region, side, words, onPick }: PaneProps) {
  const text = side === 'mine' ? region.mine : region.theirs;
  const highlights = side === 'mine' ? region.mineHighlights : region.theirsHighlights;
  const after = ctx.afterPane.join('\n');
  return (
    <div className="ge-mg-rendered">
      {ctx.top ? <FoldBar fold={ctx.top} words={words} /> : null}
      <LiteBlocks text={rowsText(ctx.before)} />
      <div
        role="group"
        aria-label={`${regionName(words, region.index)}, ${words[side].version}`}
        className={`ge-mg-version ge-mg-version--${side} is-${versionLook(region.resolution, side)}`}
        data-active-conflict={`${region.id}:rendered`}
      >
        <div className="ge-mg-version__head">
          <PickBox region={region} side={side} words={words} onPick={onPick} size={15} />
          <span className="ge-grow" />
          <span className="ge-mg-version__index">{regionName(words, region.index)}</span>
        </div>
        <LiteBlocks text={text} highlights={highlights} tone={side} lineClass="ge-mg-step ge-mg-step--in" />
      </div>
      <div className="ge-mg-after">
        <LiteBlocks text={after} />
      </div>
      {ctx.bottom ? <FoldBar fold={ctx.bottom} words={words} /> : null}
    </div>
  );
}

function SourcePane({ ctx, region, side, words, onPick }: PaneProps) {
  const lines = linesOf(side === 'mine' ? region.mine : region.theirs);
  const first = ctx.regionStart + lines.length;
  return (
    <div className="ge-mg-src">
      {ctx.top ? <FoldRow fold={ctx.top}>{sourceFoldLabel(ctx.top, words)}</FoldRow> : null}
      <SourceRows rows={ctx.before} />
      <div
        className={`ge-mg-pickrow ge-mg-pickrow--${side}`}
        data-active-conflict={`${region.id}:source`}
        role="group"
        aria-label={`${regionName(words, region.index)}, ${words[side].version}`}
      >
        <PickBox region={region} side={side} words={words} onPick={onPick} size={14} />
        <span className="ge-grow" />
        <span className="ge-mg-version__index">{regionName(words, region.index)}</span>
      </div>
      {lines.map((l, i) => (
        <SourceLine key={`r${i}`} no={ctx.regionStart + i} text={l} tint={side} />
      ))}
      {ctx.afterPane.map((l, i) => (
        <SourceLine key={`a${i}`} no={first + i} text={l} />
      ))}
      {ctx.bottom ? <FoldRow fold={ctx.bottom}>{sourceFoldLabel(ctx.bottom, words)}</FoldRow> : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------- result

interface ResultProps {
  readonly ctx: ConflictContext;
  readonly region: PageRegion;
  readonly piece: RegionPiece | null;
  readonly view: MergeView;
  readonly words: ConflictWords;
  readonly editing: { readonly draft: string } | null;
  readonly onDraft: (d: string) => void;
  readonly onEdit: () => void;
  readonly onCancelEdit: () => void;
  readonly onDoneEdit: () => void;
  readonly onReset: () => void;
}

function ResultArea(p: ResultProps) {
  const { ctx, region, piece, view, editing, words } = p;
  const name = regionName(words, region.index);
  const r = region.resolution;
  const parts = piece?.parts ?? [];
  // Leaving the inline editor (Esc, Ctrl Enter, Cancel, Done) unmounts the focused control: the focus goes back to the
  // conflict's Edit button (the first button of the placeholder and of the done row) instead of the page (NFR-11).
  // Done's resolution comes back a moment later and replaces the placeholder with the done row, a new Edit button, so
  // until then a focus that fell back to the page is put on it again.
  const regionRef = useRef<HTMLDivElement>(null);
  const refocus = useRef<'now' | 'resolved' | null>(null);
  const leave = (want: 'now' | 'resolved', then: () => void) => () => {
    if (regionRef.current?.contains(document.activeElement)) refocus.current = want;
    then();
  };
  useEffect(() => {
    const want = refocus.current;
    if (editing || want === null) return;
    const active = document.activeElement;
    if (active === null || active === document.body || regionRef.current?.contains(active)) regionRef.current?.querySelector<HTMLElement>('button')?.focus();
    if (want === 'now' || r) refocus.current = null;
  }, [editing, r, refocus, regionRef]);
  const editor = editing ? (
    <InlineEditor
      name={name}
      draft={editing.draft}
      onDraft={p.onDraft}
      onCancel={leave('now', p.onCancelEdit)}
      onDone={leave('resolved', p.onDoneEdit)}
      source={view === 'source'}
    />
  ) : null;

  if (view === 'source') {
    const lines = parts.flatMap((part) => linesOf(part.text).map((text) => ({ text, origin: part.origin })));
    return (
      <div className="ge-mg-src">
        {ctx.top ? <FoldRow fold={ctx.top}>{sourceFoldLabel(ctx.top, words)}</FoldRow> : null}
        <SourceRows rows={ctx.before} />
        <div ref={regionRef} data-active-conflict={`${region.id}:source`}>
          {editor ??
            (r ? (
              <>
                <DoneRow name={name} summary={summaryIn(r, words.keptTheirs)} onEdit={p.onEdit} onReset={p.onReset} source />
                {lines.map((l, i) => (
                  <SourceLine key={i} no={ctx.regionStart + i} text={l.text} tint={l.origin} />
                ))}
              </>
            ) : (
              <div className="ge-mg-placeholder ge-mg-placeholder--source">
                <Icon name="alert-triangle" size={13} strokeWidth={2.1} className="ge-mg-danger" />
                <span className="ge-grow">{name} · choose a version above</span>
                <SmallButton hint="Press to write this change yourself" onPress={p.onEdit}>
                  Edit
                </SmallButton>
              </div>
            ))}
        </div>
        <SourceRows rows={ctx.afterResult} />
        {ctx.bottom ? <FoldRow fold={ctx.bottom}>{sourceFoldLabel(ctx.bottom, words)}</FoldRow> : null}
      </div>
    );
  }

  return (
    <div className="ge-mg-rendered ge-mg-rendered--result">
      {ctx.top ? <FoldBar fold={ctx.top} words={words} /> : null}
      <LiteBlocks text={rowsText(ctx.before)} />
      <div ref={regionRef} className="ge-mg-region" data-active-conflict={`${region.id}:rendered`}>
        {editor ??
          (r ? (
            <>
              <DoneRow name={name} summary={summaryIn(r, words.keptTheirs)} onEdit={p.onEdit} onReset={p.onReset} />
              {parts.length === 0 ? <p className="ge-mg-removed">{removedCopy(region)}</p> : null}
              {parts.map((part, i) => (
                <LiteBlocks key={i} text={part.text} lineClass={`ge-mg-resline is-${part.origin}`} />
              ))}
            </>
          ) : (
            <div className="ge-mg-placeholder">
              <Icon name="alert-triangle" size={15} strokeWidth={2.1} className="ge-mg-danger" />
              <span className="ge-grow">
                <strong>{name}</strong> · tick {words.mine.use}, {words.theirs.use} or both above
              </span>
              <SmallButton hint="Press to write this change yourself" onPress={p.onEdit}>
                Edit
              </SmallButton>
            </div>
          ))}
      </div>
      <div className="ge-mg-after">
        <LiteBlocks text={rowsText(ctx.afterResult)} />
      </div>
      {ctx.bottom ? <FoldBar fold={ctx.bottom} words={words} /> : null}
    </div>
  );
}

function DoneRow({
  name,
  summary,
  onEdit,
  onReset,
  source,
}: {
  readonly name: string;
  readonly summary: string;
  readonly onEdit: () => void;
  readonly onReset: () => void;
  readonly source?: boolean;
}) {
  return (
    <div className={`ge-mg-done${source ? ' ge-mg-done--source' : ''}`}>
      <Icon name="check" size={13} strokeWidth={2.4} className="ge-mg-success" />
      <span className="ge-grow">
        <span className="ge-mg-done__label">{name}</span> · {summary}
      </span>
      <SmallButton hint="Press to write this change yourself" onPress={onEdit}>
        Edit
      </SmallButton>
      <SmallButton hint="Press to undo your choice for this change" onPress={onReset}>
        Reset
      </SmallButton>
    </div>
  );
}

/** InlineMarkdownEditor (Merge.md §2.2): toolbar with Cancel / Done, 100 px mono textarea. Esc cancels, Ctrl Enter is Done. */
function InlineEditor({
  name,
  draft,
  onDraft,
  onCancel,
  onDone,
  source,
}: {
  readonly name: string;
  readonly draft: string;
  readonly onDraft: (d: string) => void;
  readonly onCancel: () => void;
  readonly onDone: () => void;
  readonly source: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onDone();
    }
  };
  return (
    <div className={`ge-mg-editor${source ? ' ge-mg-editor--source' : ''}`}>
      <div className="ge-mg-editor__bar">
        <span className="ge-mg-editor__title">Editing {name.charAt(0).toLowerCase() + name.slice(1)}</span>
        <span>Markdown</span>
        <span className="ge-grow" />
        <SmallButton hint="Press to stop editing without keeping your text" onPress={onCancel}>
          Cancel
        </SmallButton>
        <SmallButton primary hint="Press to use your text for this change" onPress={onDone}>
          Done
        </SmallButton>
      </div>
      <textarea
        ref={ref}
        aria-label={`Result for ${name.charAt(0).toLowerCase() + name.slice(1)}`}
        rows={4}
        className="ge-mg-editor__input"
        value={draft}
        spellCheck={false}
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
