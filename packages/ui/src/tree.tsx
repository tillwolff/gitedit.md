import type { CSSProperties, HTMLAttributes, ReactNode } from 'react';
import { Button as AriaButton, Link as AriaLink, type LinkProps as AriaLinkProps } from 'react-aria-components';
import { ChangeDot, StatusDot, StatusLetter, type StatusLetterValue } from './badges';
import { Icon, type IconName } from './icons';
import { Tooltip, withHint, type PressHint } from './tooltip';
import { cx } from './util';

/**
 * Tree and file-list row visuals (PageTree, Compare file tree, Changes/Compare/Merge file lists). Presentational:
 * the tree semantics (`role="treeitem"`, `aria-level`, `aria-expanded`, roving focus, arrow keys, F2, Del) come
 * from the tree container (app: @headless-tree), so every extra attribute is spread onto the row element.
 */

/** `diagram`: a draw.io file (`.drawio`, `.drawio.svg`, `.drawio.png`) shown like a document, with the shapes icon (FR-DIO-01). */
export type TreeNodeKind = 'home' | 'page' | 'folder-page' | 'folder' | 'asset-folder' | 'asset' | 'diagram';

export const TREE_KIND_ICON: Readonly<Record<TreeNodeKind, IconName>> = {
  home: 'home',
  page: 'page',
  'folder-page': 'folder-page',
  folder: 'folder',
  'asset-folder': 'folder-dashed',
  asset: 'image',
  diagram: 'shapes',
};

export interface TreeRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  readonly depth: number;
  readonly kind: TreeNodeKind;
  readonly label: ReactNode;
  /** `title` (Geist 13.5) or `filename` (Geist Mono 12.5), FR-TREE-03. */
  readonly labelMode?: 'title' | 'filename';
  /** Native tooltip of the label: the other value (path in title mode, title in file-name mode). */
  readonly tooltip?: string;
  /** `tree` (PageTree: 30 h, padding 4 + depth·16, icon 16) or `compact` (Compare: 32 h, 6 + depth·16, icon 15, 13px). */
  readonly density?: 'tree' | 'compact';
  readonly hasChildren?: boolean;
  readonly expanded?: boolean;
  /** Pointer toggle on the chevron (keyboard: ArrowLeft/Right on the tree item). */
  readonly onToggle?: () => void;
  readonly selected?: boolean;
  /** Forced hover look (gallery); real hover uses `:hover`. */
  readonly hovered?: boolean;
  /** Context-menu target / keyboard-focused ring: `inset 0 0 0 1.5px #0A0A0A`. Also shows the add button. */
  readonly contextTarget?: boolean;
  readonly status?: StatusLetterValue;
  /** Folder aggregate "contains changes" dot (FR-TREE-10). */
  readonly changeDot?: boolean;
  /** Structural warning (FR-TREE-15, not drawn): warning triangle `#9A6700` with this message as tooltip. */
  readonly warning?: string;
  /**
   * AI changes not committed yet (FR-AI-27, D-36; not drawn): the AI's name (`Claude Code`). A purple 7px dot whose
   * label says who changed the page, so the colour is never the only sign.
   */
  readonly aiChanged?: string;
  /**
   * Checks problems of the page (FR-CHECK-20; PageTree board): with errors a red pill with the number of all problems
   * (Mono 10.5/600, 16 high), with warnings only an amber 6px dot, with info only a grey one. Decorative
   * (`aria-hidden`): give the row an `aria-description` ("3 problems"); `label` is the tooltip ("3 problems, 1 error").
   */
  readonly problems?: { readonly count: number; readonly errors: number; readonly warnings: number; readonly label: string } | null;
  /** Compare tree: unchanged rows are `#6B6B6B` with `#9A9A9A` icons. */
  readonly dimmed?: boolean;
  /** Trailing stats (Compare: {@link DiffStat}). */
  readonly stats?: ReactNode;
  /**
   * Row actions after the status letter (Changes tree: Revert and the outlined 20px Stage / Unstage), shown on the
   * selected row, on hover and with focus inside. Use react-aria buttons: their presses do not reach the row.
   */
  readonly action?: ReactNode;
  /** Add-page button on hover / context target (never on assets). */
  readonly addHint?: PressHint;
  readonly onAdd?: () => void;
  /** Indent guides (not drawn on the boards; off by default). */
  readonly guides?: boolean;
  readonly style?: CSSProperties;
}

/**
 * PageTree row. Rows stack with no gap, radius 6; selected `#EBEBEB` (label 600 ink, icon ink), hover `#F2F2F2`,
 * assets `#6B6B6B`; chevron 12 (stroke 2.5) rotates 90° when expanded; status letter Mono 11/600 in a 16px slot.
 */
export function TreeRow({
  depth,
  kind,
  label,
  labelMode = 'title',
  tooltip,
  density = 'tree',
  hasChildren,
  expanded,
  onToggle,
  selected,
  hovered,
  contextTarget,
  status,
  changeDot,
  warning,
  aiChanged,
  problems,
  dimmed,
  stats,
  action,
  addHint,
  onAdd,
  guides,
  className,
  style,
  ...rest
}: TreeRowProps) {
  const isAsset = kind === 'asset' || kind === 'asset-folder';
  const pad = (density === 'tree' ? 4 : 6) + depth * 16;
  return (
    <div
      {...rest}
      className={cx(
        'ge-tree-row',
        `ge-tree-row--${density}`,
        selected && 'is-selected',
        hovered && 'is-hovered',
        contextTarget && 'is-context-target',
        isAsset && 'is-asset',
        dimmed && 'is-dimmed',
        className,
      )}
      style={{ paddingLeft: pad, ...style }}
    >
      {guides && depth > 0
        ? Array.from({ length: depth }, (_, i) => (
            <span key={i} aria-hidden="true" className="ge-tree-row__guide" style={{ left: (density === 'tree' ? 4 : 6) + i * 16 + 8 }} />
          ))
        : null}
      {hasChildren ? (
        <span
          aria-hidden="true"
          className={cx('ge-tree-row__chevron', expanded && 'is-expanded')}
          onClick={(e) => {
            e.stopPropagation();
            onToggle?.();
          }}
        >
          <Icon name="chevron-right" size={12} strokeWidth={2.5} />
        </span>
      ) : (
        <span aria-hidden="true" className="ge-tree-row__spacer" />
      )}
      <span className="ge-tree-row__icon" aria-hidden="true">
        <Icon name={TREE_KIND_ICON[kind]} size={density === 'tree' ? 16 : 15} strokeWidth={1.8} />
      </span>
      <span className={cx('ge-tree-row__label', labelMode === 'filename' && 'is-filename')} title={tooltip}>
        {label}
      </span>
      {stats}
      {problems && problems.count > 0 ? (
        problems.errors > 0 ? (
          <span className="ge-tree-row__problems" aria-hidden="true" title={problems.label}>
            {problems.count > 999 ? '999+' : problems.count}
          </span>
        ) : (
          <span className={cx('ge-tree-row__problem-dot', problems.warnings > 0 ? 'is-warning' : 'is-info')} aria-hidden="true" title={problems.label}>
            <span />
          </span>
        )
      ) : null}
      {aiChanged ? <StatusDot ai label={aiChangedLabel(aiChanged)} /> : null}
      {warning ? (
        <span className="ge-tree-row__warning" role="img" aria-label={warning} title={warning}>
          <Icon name="alert-triangle" size={13} strokeWidth={2.1} />
        </span>
      ) : null}
      {changeDot && !status ? (
        <span className="ge-tree-row__dot">
          <ChangeDot />
        </span>
      ) : null}
      {status ? <StatusLetter status={status} width={density === 'tree' ? 16 : 14} /> : null}
      {action !== undefined ? <span className="ge-tree-row__action">{action}</span> : null}
      {!isAsset && addHint ? (
        <span className={cx('ge-tree-row__add', contextTarget && 'is-visible')}>
          <Tooltip content={addHint}>
            <AriaButton
              aria-label={addHint.replace(/^Press to /, '').replace(/^./, (c) => c.toUpperCase())}
              excludeFromTabOrder
              className="ge-tree-row__add-button"
              {...(onAdd ? { onPress: onAdd } : {})}
            >
              <Icon name="plus" size={15} strokeWidth={2.2} />
            </AriaButton>
          </Tooltip>
        </span>
      ) : null}
    </div>
  );
}

export interface FileRowProps extends Omit<AriaLinkProps, 'children' | 'className' | 'style'> {
  readonly title: ReactNode;
  /** `title` (Geist 13) or `filename` (Geist Mono 12.5): the title is a page title or a file name (Changes "Names"). */
  readonly labelMode?: 'title' | 'filename';
  /** Native tooltip of the title: the other value (path for a page title, page title for a file name). */
  readonly tooltip?: string;
  readonly path?: ReactNode;
  /** Leading 14px slot: a status letter or a conflict mark. */
  readonly mark?: { readonly kind: 'status'; readonly status: StatusLetterValue } | { readonly kind: 'conflict'; readonly resolved?: boolean };
  /**
   * AI changes not committed yet (FR-AI-27, D-36): the AI's name. A purple 7px dot before the trailing content, labelled
   * "Changed by Claude Code, not committed yet".
   */
  readonly aiChanged?: string;
  /** Trailing content ({@link DiffStat}, "84 KB", "1 left"). */
  readonly trailing?: ReactNode;
  /** Row action (Changes: outlined 24px IconButton, shown on the selected row and on hover). */
  readonly action?: ReactNode;
  readonly selected?: boolean;
  readonly hovered?: boolean;
  readonly hint?: PressHint;
  readonly className?: string;
}

/**
 * Changed-file row (Changes, Compare, Merge): 50 h, r8; selected `#EBEBEB` + title 600 (`aria-current="true"`);
 * title 13px, path Mono 11 `#6B6B6B`, both with ellipsis.
 */
export function FileRow({
  title,
  labelMode = 'title',
  tooltip,
  path,
  mark,
  aiChanged,
  trailing,
  action,
  selected,
  hovered,
  hint,
  className,
  ...rest
}: FileRowProps) {
  const link = (
    <AriaLink {...rest} aria-current={selected ? 'true' : undefined} className="ge-file-row__link">
      <span className="ge-file-row__mark">
        {mark?.kind === 'status' ? <StatusLetter status={mark.status} /> : null}
        {mark?.kind === 'conflict' ? (
          <span
            role="img"
            aria-label={mark.resolved ? 'Conflict resolved' : 'Conflict'}
            title={mark.resolved ? 'Conflict resolved' : 'Conflict'}
            className={cx('ge-file-row__conflict', mark.resolved && 'is-resolved')}
          >
            <Icon name={mark.resolved ? 'check' : 'alert-triangle'} size={13} strokeWidth={2.2} />
          </span>
        ) : null}
      </span>
      <span className="ge-file-row__text">
        <span className={cx('ge-file-row__title', labelMode === 'filename' && 'is-filename')} title={tooltip}>
          {title}
        </span>
        {path !== undefined ? <span className="ge-file-row__path">{path}</span> : null}
      </span>
      {aiChanged ? <StatusDot ai label={aiChangedLabel(aiChanged)} /> : null}
      {trailing !== undefined ? <span className="ge-file-row__trailing">{trailing}</span> : null}
    </AriaLink>
  );
  return (
    <div className={cx('ge-file-row', selected && 'is-selected', hovered && 'is-hovered', action !== undefined && 'has-action', className)}>
      {withHint(link, hint)}
      {action !== undefined ? <span className="ge-file-row__action">{action}</span> : null}
    </div>
  );
}

/** "Changed by Claude Code, not committed yet" (the AI dot's label, FR-AI-27, D-36). */
export function aiChangedLabel(by: string): string {
  return `Changed by ${by}, not committed yet`;
}
