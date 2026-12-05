import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Chip, DiffStat, IconButton, SegmentedControl, Spinner, ToggleButton } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import { describeError } from '../services/errors';
import { shortDate, sizeLabel } from '../services/format';
import type { PageDiffView } from '../services/types';
import { useLocation } from '../router';
import {
  applyRenderedFolds,
  applySourceFolds,
  counterLabel,
  expandAllRendered,
  expandAllSource,
  hasExpandableFolds,
  isEmptyDiff,
  navTargets,
  sourceRowForBlock,
  sourceTextsFromRows,
  type DiffLayout,
  type DiffViewMode,
} from './model';
import { RenderedDiffView } from './RenderedDiffView';
import { CodeMirrorSourceDiff, SourceDiffView, type SourceEngineHandle } from './SourceDiffView';
import { FileCompare } from '../files/FileCompare';
import './diff-views.css';

/**
 * The main area of Changes and Compare (Changes.md §2.2, Compare.md §2.2): header (title, path, chip, counts, Diff
 * view / Diff layout segmented controls, Ignore whitespace (Source only), Collapse unchanged, `1 of 3`, previous/next
 * change), the split column labels and the diff body.
 *
 * - View, layout and ignore-whitespace are user settings (`settings.diff`), shared by both screens. The caller
 *   refetches with `settings.diff.ignoreWhitespace` (the service re-diffs, FR-DIFF-11).
 * - Collapse unchanged (FR-DIFF-11) and expanded folds are local; remount with `key={path}` per file.
 * - Change navigation (FR-DIFF-11): `Alt ↓` / `Alt ↑` or the buttons; the counter follows. "Show TeX source diff"
 *   switches to Source and scrolls to the block's hunk (FR-DIFF-08).
 * - Files that are not pages (`diff.file`; FR-ASSET-14, D-40): the views are **Preview** (both versions side by side,
 *   {@link FileCompare}) and **Text** (the source diff of their text: CSV, SVG, and the text of Word, Excel and
 *   PowerPoint files; off for images, PDFs and media). Layout, whitespace and the change counter apply to Text only.
 */
export interface PageDiffPanelProps {
  readonly diff: PageDiffView | null;
  readonly status: 'loading' | 'ready' | 'error';
  readonly error?: unknown;
  readonly onRetry?: () => void;
  /** `changes`: plain column labels (`HEAD 5b20d4e`), 8px tint padding; `compare`: mono branch labels + dates. */
  readonly variant: 'changes' | 'compare';
  /** The panel's header is the top edge of the screen (Changes, Compare): in the desktop frame it moves the window. */
  readonly titlebar?: boolean;
  /** Shown when there is nothing selected (`diff === null` and not loading). */
  readonly placeholder?: ReactNode;
  /** `rows` (default) renders the view-model rows; `codemirror` uses `@gitedit/diff/codemirror` when the rows are complete. */
  readonly sourceEngine?: 'rows' | 'codemirror';
  /**
   * A fixed layout instead of the `settings.diff.layout` setting; hides the Diff layout control. The compare dialogs
   * (D-28: recovery, changed on disk) are always side by side.
   */
  readonly layout?: DiffLayout;
}

export function PageDiffPanel({
  diff,
  status,
  error,
  onRetry,
  variant,
  titlebar,
  placeholder,
  sourceEngine = 'rows',
  layout: fixedLayout,
}: PageDiffPanelProps) {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const { overlay } = useLocation();
  // Only Markdown has a rendered view; other text files (`.gitedit/config.yml`, scripts) always show their source.
  // Files with a preview (PDF, Office, images, tables) show it instead, and their text when they have one (D-40).
  const file = diff?.file ?? null;
  const hasText = !!diff && diff.source.length > 0;
  const renderable = !diff || isMarkdownFile(diff.path) || file !== null;
  const view: DiffViewMode = file ? (hasText ? settings.diff.view : 'rendered') : renderable ? settings.diff.view : 'source';
  const filePreview = file !== null && view === 'rendered';
  const layout: DiffLayout = fixedLayout ?? settings.diff.layout;
  const ignoreWhitespace = settings.diff.ignoreWhitespace;
  const setDiff = (patch: Partial<typeof settings.diff>) => void services.settings.update({ diff: { ...settings.diff, ...patch } });

  const [collapse, setCollapse] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [index, setIndex] = useState(0);
  const [scrollTo, setScrollTo] = useState<{ readonly id: string; readonly n: number } | null>(null);
  const [cmNav, setCmNav] = useState({ changeCount: 0, currentChange: 0 });
  const cmHandle = useRef<SourceEngineHandle | null>(null);
  const body = useRef<HTMLDivElement>(null);

  const blocks = diff ? (collapse ? applyRenderedFolds(diff.rendered, expanded) : expandAllRendered(diff.rendered)) : [];
  const rows = diff ? (collapse ? applySourceFolds(diff.source, expanded) : expandAllSource(diff.source)) : [];
  const texts = sourceEngine === 'codemirror' && diff && view === 'source' ? sourceTextsFromRows(diff.source) : null;
  const useCodeMirror = texts !== null;
  const targets = diff ? navTargets(diff, view, rows) : [];
  const total = useCodeMirror ? cmNav.changeCount : targets.length;
  const current = useCodeMirror ? Math.max(0, cmNav.currentChange - 1) : Math.min(index, Math.max(0, targets.length - 1));
  const currentId = !useCodeMirror && scrollTo !== null ? (targets[current] ?? null) : null;

  const go = (delta: 1 | -1) => {
    if (useCodeMirror) {
      if (delta > 0) cmHandle.current?.next();
      else cmHandle.current?.previous();
      return;
    }
    if (targets.length === 0) return;
    const nextIndex = Math.max(0, Math.min(targets.length - 1, current + delta));
    setIndex(nextIndex);
    setScrollTo({ id: targets[nextIndex]!, n: (scrollTo?.n ?? 0) + 1 });
  };

  // Scroll the current change into view after it rendered (navigation, "Show source diff").
  useEffect(() => {
    if (!scrollTo) return;
    const el = body.current?.querySelector(`[data-nav-id="${cssEscape(scrollTo.id)}"], [data-nav-alt="${cssEscape(scrollTo.id)}"]`);
    el?.scrollIntoView?.({ block: 'center' });
  }, [scrollTo]);

  // Alt ↓ / Alt ↑: next / previous change (not while a dialog is open or while typing).
  const goRef = useRef(go);
  useEffect(() => {
    goRef.current = go;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      const t = e.target as HTMLElement | null;
      if (overlay !== null || (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable))) return;
      e.preventDefault();
      goRef.current(e.key === 'ArrowDown' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [overlay]);

  const showSource = (blockId: string) => {
    if (!diff) return;
    const block = blocks.find((b) => b.id === blockId) ?? diff.rendered.find((b) => b.id === blockId);
    const sourceRows = collapse ? applySourceFolds(diff.source, expanded) : expandAllSource(diff.source);
    const rowId = block ? sourceRowForBlock(block, diff, sourceRows) : null;
    setDiff({ view: 'source' });
    if (rowId) {
      const srcTargets = navTargets(diff, 'source', sourceRows);
      const k = srcTargets.indexOf(rowId);
      if (k >= 0) setIndex(k);
      setScrollTo({ id: rowId, n: (scrollTo?.n ?? 0) + 1 });
    }
  };

  const expandFold = (id: string) => setExpanded((s) => new Set([...s, id]));
  // Long diffs mount only the rows near the visible part of the body (NFR-04); navigation scrolls them in.
  const scrollParent = () => body.current;
  const canCollapse = diff ? !collapse || hasExpandableFolds(diff.rendered, diff.source) : false;

  // ------------------------------------------------------------------------------------------------ body content
  let content: ReactNode;
  if (status === 'error' && !diff) {
    const g = describeError(error);
    content = (
      <div className="ge-dv-message" role="alert">
        <strong>{g.title}</strong>
        {g.message}
        {onRetry ? (
          <div style={{ marginTop: 12 }}>
            <Button size={32} onPress={onRetry}>
              Retry
            </Button>
          </div>
        ) : null}
      </div>
    );
  } else if (!diff) {
    content =
      status === 'loading' ? (
        <div className="ge-dv-message">
          <Spinner label="Loading the diff" />
        </div>
      ) : (
        (placeholder ?? <p className="ge-dv-message">No file selected.</p>)
      );
  } else if (filePreview) {
    content = <FileCompare old={file.old} next={file.new} />;
  } else if (file && !hasText) {
    content = <p className="ge-dv-message">This file has no text to compare.</p>;
  } else if (diff.binary && !file) {
    content = <BinaryDiff binary={diff.binary} />;
  } else if (isEmptyDiff(diff)) {
    content = (
      <p className="ge-dv-message" data-testid="diff-empty">
        <strong>No differences</strong>
        {ignoreWhitespace ? 'Only whitespace changed, and whitespace is ignored.' : 'Both versions of this page are the same.'}
      </p>
    );
  } else if (view === 'rendered') {
    content = (
      <RenderedDiffView
        blocks={blocks}
        layout={layout}
        path={diff.path}
        {...(diff.oldPath ? { oldPath: diff.oldPath } : {})}
        {...(diff.assetRevs ? { assetRevs: diff.assetRevs } : {})}
        frontMatter={diff.frontMatter}
        currentChangeId={currentId}
        onExpandFold={expandFold}
        onShowSource={showSource}
        scrollParent={scrollParent}
        scrollRequest={scrollTo}
      />
    );
  } else if (useCodeMirror) {
    content = (
      <CodeMirrorSourceDiff
        oldText={texts.oldText}
        newText={texts.newText}
        layout={layout}
        ignoreWhitespace={ignoreWhitespace}
        collapseUnchanged={collapse}
        onNavState={setCmNav}
        onHandle={(h) => {
          cmHandle.current = h;
        }}
      />
    );
  } else {
    content = (
      <SourceDiffView rows={rows} layout={layout} currentChangeId={currentId} onExpandFold={expandFold} scrollParent={scrollParent} scrollRequest={scrollTo} />
    );
  }

  const now = services.app.info.now();
  return (
    <div className={`ge-dv-panel ge-dv-panel--${variant}`} data-testid="diff-panel">
      {diff ? (
        <header className={titlebar ? 'ge-dv-header ge-titlebar ge-titlebar--end ge-titlebar--divider' : 'ge-dv-header'}>
          <div className="ge-dv-header__id">
            <h2 className="ge-dv-header__title" title={diff.title}>
              {diff.title}
            </h2>
            <span className="ge-dv-header__path" title={diff.path}>
              {displayPathOf(diff)}
            </span>
            {diff.chip ? <Chip variant="label">{diff.chip}</Chip> : null}
            {diff.binary && !(diff.additions || diff.deletions) ? (
              <DiffStat variant="header" size={sizeLabel(diff.binary.newSize ?? diff.binary.oldSize ?? 0)} />
            ) : diff.additions || diff.deletions ? (
              <DiffStat variant="header" {...(diff.additions ? { added: diff.additions } : {})} {...(diff.deletions ? { removed: diff.deletions } : {})} />
            ) : null}
          </div>
          <SegmentedControl<DiffViewMode>
            size="sm"
            label="Diff view"
            value={view}
            onChange={(v) => setDiff({ view: v })}
            options={[
              { value: 'rendered', label: file ? 'Preview' : 'Rendered', ...(renderable ? {} : { disabled: true }) },
              { value: 'source', label: file ? 'Text' : 'Source', ...(file && !hasText ? { disabled: true } : {}) },
            ]}
          />
          {fixedLayout || filePreview ? null : (
            <SegmentedControl<DiffLayout>
              size="sm"
              label="Diff layout"
              value={layout}
              onChange={(v) => setDiff({ layout: v })}
              options={[
                { value: 'inline', label: 'Inline' },
                { value: 'split', label: 'Side by side' },
              ]}
            />
          )}
          {view === 'source' ? (
            <ToggleButton
              size="sm"
              isSelected={ignoreWhitespace}
              onChange={(on) => setDiff({ ignoreWhitespace: on })}
              hint={ignoreWhitespace ? 'Press to show whitespace changes again' : 'Press to ignore changes that only add or remove whitespace'}
            >
              Ignore whitespace
            </ToggleButton>
          ) : null}
          {canCollapse && !filePreview ? (
            <IconButton
              icon="chevrons-up-down"
              size={28}
              iconSize={14}
              appearance="toggle"
              pressed={collapse}
              label="Collapse unchanged"
              hint={collapse ? 'Press to show the unchanged parts too' : 'Press to collapse the unchanged parts'}
              onPress={() => setCollapse(!collapse)}
            />
          ) : null}
          {filePreview ? null : (
            <>
              <span className="ge-dv-header__divider" aria-hidden="true" />
              <span className="ge-dv-header__counter" aria-live="polite" data-testid="change-counter">
                {counterLabel(current, total)}
              </span>
              <IconButton
                icon="arrow-up"
                size={28}
                iconSize={14}
                appearance="bordered"
                label="Previous change"
                hint="Press to go to the previous change (Alt ↑)"
                isDisabled={total === 0 || current === 0}
                onPress={() => go(-1)}
              />
              <IconButton
                icon="arrow-down"
                size={28}
                iconSize={14}
                appearance="bordered"
                label="Next change"
                hint="Press to go to the next change (Alt ↓)"
                isDisabled={total === 0 || current >= total - 1}
                onPress={() => go(1)}
              />
            </>
          )}
        </header>
      ) : null}
      {diff && (filePreview || (layout === 'split' && !(diff.binary && !file))) ? (
        <div className="ge-dv-columns" data-testid="diff-columns">
          <ColumnLabel side={diff.left} variant={variant} now={now} />
          <ColumnLabel side={diff.right} variant={variant} now={now} />
        </div>
      ) : null}
      <div ref={body} className="ge-dv-body" tabIndex={-1} aria-busy={status === 'loading' ? true : undefined}>
        {content}
      </div>
    </div>
  );
}

function ColumnLabel({ side, variant, now }: { readonly side: PageDiffView['left']; readonly variant: 'changes' | 'compare'; readonly now: Date }) {
  return (
    <div className="ge-dv-columns__cell">
      <span className={variant === 'compare' ? 'ge-dv-columns__label is-mono' : 'ge-dv-columns__label'}>{side.label}</span>
      {side.detail ? <span className="ge-dv-columns__detail">{side.detail}</span> : null}
      {side.date ? <span>{shortDate(side.date, now)}</span> : null}
    </div>
  );
}

/** `guides/deploy.md`, or `guides/setup.md → guides/local-development.md` for renames (FR-DIFF-12). */
export function displayPathOf(diff: Pick<PageDiffView, 'path' | 'displayPath' | 'oldPath'>): string {
  if (!diff.oldPath || diff.oldPath === diff.path || diff.displayPath.includes('→')) return diff.displayPath;
  const prefix = diff.path.endsWith(diff.displayPath) ? diff.path.slice(0, diff.path.length - diff.displayPath.length) : '';
  const old = prefix && diff.oldPath.startsWith(prefix) ? diff.oldPath.slice(prefix.length) : diff.oldPath;
  return `${old} → ${diff.displayPath}`;
}

/** Images and other binary assets: before and after side by side (FR-DIFF-09, minimal 2-up). */
function BinaryDiff({ binary }: { readonly binary: NonNullable<PageDiffView['binary']> }) {
  const side = (label: 'Before' | 'After', url: string | null, size: number | null) => (
    <figure className={label === 'Before' ? 'is-before' : 'is-after'}>
      {url ? <img src={url} alt={label} /> : <div className="ge-dv-binary__none">{label === 'Before' ? 'Not there before' : 'Removed'}</div>}
      <figcaption>
        {label}
        {size !== null ? ` · ${sizeLabel(size)}` : ''}
      </figcaption>
    </figure>
  );
  return (
    <div className="ge-dv-binary" data-testid="binary-diff">
      {side('Before', binary.oldUrl, binary.oldSize)}
      {side('After', binary.newUrl, binary.newSize)}
    </div>
  );
}

function cssEscape(s: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(s) : s.replace(/["\\]/g, '\\$&');
}

/** Markdown files get the rendered diff; every other text file is compared as source. */
function isMarkdownFile(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}
