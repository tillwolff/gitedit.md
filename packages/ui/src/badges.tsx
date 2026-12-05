import type { ReactNode } from 'react';
import { Icon, type IconName } from './icons';
import { IconButton } from './primitives';
import type { PressHint } from './tooltip';
import { cx, MINUS } from './util';

/**
 * Small status and labelling elements: git status letters, chips, pills, badges, dots, diff counts, icon tiles.
 * Colour appears here only for git status, diffs, warnings and errors.
 */

// ---------------------------------------------------------------------------------------------------- git status

/**
 * Git status letters (FR-TREE-10). M Modified `#9A6700`, A Added `#1A7F37`, D Deleted `#CF222E`, R Renamed `#0969DA`,
 * U Conflicted `#CF222E`; C Copied is not designed and uses the renamed blue.
 */
export type StatusLetterValue = 'M' | 'A' | 'D' | 'R' | 'U' | 'C';
export const STATUS_NAMES: Readonly<Record<StatusLetterValue, string>> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  U: 'Conflicted',
  C: 'Copied',
};

/** Git status letter: Geist Mono 11/600, centred in a 14px slot (16 in the page tree). The name is its accessible label. */
export function StatusLetter({ status, width = 14 }: { readonly status: StatusLetterValue; readonly width?: number }) {
  const name = STATUS_NAMES[status];
  return (
    <span className={`ge-status ge-status--${status}`} title={name} role="img" aria-label={name} style={{ width }}>
      {status}
    </span>
  );
}

/** Alias of {@link StatusLetter} under the inventory name. */
export const GitStatusBadge = StatusLetter;

// ---------------------------------------------------------------------------------------------------- chips and badges

export type ChipVariant = 'mono' | 'label' | 'small';

/**
 * - `mono` (Welcome docs-root/branch tags): 24 h, 0 8, 1px `#E3E3E3`, r6, Mono 11.5 `#262626`, optional 12px icon.
 * - `label` ("Current", "Staged"): 20 h (+2 border), 0 7, 1px `#D6D6D6`, r10, 11/500 `#262626`.
 * - `small` (CommitPicker "Current"): 18 h (+2), 0 6, r9, 10.5/500.
 * `tone` turns a label chip into the Merge status chip (`danger`: `#CF222E` on `#FFCECB`; `success`: `#1A7F37` on `#ABF2BC`).
 */
export function Chip({
  children,
  icon,
  variant = 'mono',
  tone,
}: {
  readonly children: ReactNode;
  readonly icon?: IconName;
  readonly variant?: ChipVariant;
  readonly tone?: 'danger' | 'success';
}) {
  return (
    <span className={cx('ge-chip', `ge-chip--${variant}`, tone && `ge-chip--${tone}`)}>
      {icon ? <Icon name={icon} size={12} strokeWidth={2} /> : null}
      {children}
    </span>
  );
}

/** Merge header status chip ("1 of 2 conflicts left" / "All conflicts resolved"). */
export function StatusChip({ tone, children }: { readonly tone: 'danger' | 'success'; readonly children: ReactNode }) {
  return (
    <Chip variant="label" tone={tone}>
      {children}
    </Chip>
  );
}

/**
 * Filled black pill. `suggested` (Setup): 22 h, r11, 11/600; `head` (CommitPicker tip): 18 h, r9, Mono 10/600.
 * Black-filled pills are the monochrome way to highlight.
 */
export function Badge({ children, variant = 'suggested' }: { readonly children: ReactNode; readonly variant?: 'suggested' | 'head' }) {
  return <span className={`ge-solid-badge ge-solid-badge--${variant}`}>{children}</span>;
}

/** Front-matter property (Main, History): 26 h, r13, 1px `#E8E8E8`, 12px value; key in Mono 11 `#6B6B6B`. */
export function PropertyPill({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <span className="ge-property-pill">
      <span className="ge-property-pill__key">{name}</span>
      <span>{children}</span>
    </span>
  );
}

/**
 * Removable mode chip (Source "Markdown source ×"): 28 h, r14, 1px `#D6D6D6`, 12.5/500, leading icon 14, a 20px round
 * close button (`x` 12, stroke 2.2).
 */
export function ModePill({
  icon,
  children,
  closeLabel,
  closeHint,
  onClose,
}: {
  readonly icon?: IconName;
  readonly children: ReactNode;
  readonly closeLabel: string;
  readonly closeHint: PressHint;
  readonly onClose: () => void;
}) {
  return (
    <span className="ge-mode-chip">
      {icon ? <Icon name={icon} size={14} strokeWidth={1.9} /> : null}
      <span>{children}</span>
      <IconButton icon="x" size={20} iconSize={12} strokeWidth={2.2} round label={closeLabel} hint={closeHint} onPress={onClose} />
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------- dots

/**
 * 7×7 dot: black, or purple (`--ge-ai`) for changes an AI made that are not committed yet (`ai`, FR-AI-27, D-36); the
 * label then says so, so the colour is never the only sign.
 */
export function StatusDot({ label, size = 7, ai = false }: { readonly label?: string; readonly size?: number; readonly ai?: boolean }) {
  return (
    <span
      className={ai ? 'ge-dot-mark is-ai' : 'ge-dot-mark'}
      style={{ width: size, height: size }}
      {...(label ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}
    />
  );
}

/** Folder aggregate "contains changes" dot: 6×6 `#BF8700` (FR-TREE-10). */
export function ChangeDot({ label = 'Contains changes' }: { readonly label?: string }) {
  return <span className="ge-change-dot" role="img" aria-label={label} title={label} />;
}

// ---------------------------------------------------------------------------------------------------- diff counts

/**
 * Diff counts ("+18 −3"): Geist Mono, `+N` `#1A7F37`, `−N` (U+2212) `#CF222E`, asset size `#262626`. `row` 11px gap 5
 * (lists), `header` 12px gap 6. Screen readers hear "18 lines added, 3 lines removed".
 */
export function DiffStat({
  added,
  removed,
  size: sizeLabel,
  variant = 'row',
}: {
  readonly added?: number;
  readonly removed?: number;
  /** Asset size label ("84 KB") instead of line counts. */
  readonly size?: string;
  readonly variant?: 'row' | 'header';
}) {
  const spoken = [
    added !== undefined ? `${added} ${added === 1 ? 'line' : 'lines'} added` : '',
    removed !== undefined ? `${removed} ${removed === 1 ? 'line' : 'lines'} removed` : '',
    sizeLabel ?? '',
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <span className={`ge-diffstat ge-diffstat--${variant}`}>
      <span aria-hidden="true" className="ge-diffstat__visual">
        {added !== undefined ? <span className="ge-diffstat__add">+{added}</span> : null}
        {removed !== undefined ? (
          <span className="ge-diffstat__del">
            {MINUS}
            {removed}
          </span>
        ) : null}
        {sizeLabel !== undefined ? <span className="ge-diffstat__size">{sizeLabel}</span> : null}
      </span>
      <span className="ge-visually-hidden">{spoken}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------- tiles, radio dot, swatch

/**
 * Icon tile. 30 (QuickOpen results: 1px `#E3E3E3`, r8, white, `#262626`, icon 15) or 24 (slash menu: r6, icon 14).
 * `inverse`: black tile, white icon (create action). `active`: border `#D6D6D6`, ink (active slash item).
 * Pass an icon name or a glyph ("H1", "1.").
 */
export function IconTile({
  icon,
  glyph,
  size = 30,
  inverse,
  active,
  mono,
}: {
  readonly icon?: IconName;
  readonly glyph?: ReactNode;
  readonly size?: 24 | 30;
  readonly inverse?: boolean;
  readonly active?: boolean;
  /** Mono glyph ("1." in the slash menu). */
  readonly mono?: boolean;
}) {
  return (
    <span className={cx('ge-icon-tile', `ge-icon-tile--s${size}`, inverse && 'is-inverse', active && 'is-active', mono && 'is-mono')} aria-hidden="true">
      {icon ? <Icon name={icon} size={size === 30 ? 15 : 14} strokeWidth={inverse ? 2 : size === 30 ? 1.8 : 2} /> : glyph}
    </span>
  );
}

/** Visual radio indicator for option rows (CommitPicker): 16px ring 1.5px (`#0A0A0A` on / `#BDBDBD` off), 8px dot. */
export function RadioDot({ selected }: { readonly selected: boolean }) {
  return (
    <span className={cx('ge-radio-dot', selected && 'is-selected')} aria-hidden="true">
      <span />
    </span>
  );
}

/** Merge pane swatch: 10×10, r3, Mine `#DDF4FF` + inset `#54AEFF`, Theirs `#FBEFFF` + inset `#C297FF`. */
export function Swatch({ side }: { readonly side: 'mine' | 'theirs' }) {
  return <span className={`ge-swatch ge-swatch--${side}`} aria-hidden="true" />;
}

// ---------------------------------------------------------------------------------------------------- highlighted text

/**
 * Text with matched ranges in bold ink (QuickOpen: matched 700 `#0A0A0A`, others 400 `#262626`). Ranges are
 * `[start, end)` UTF-16 offsets, sorted or not, possibly overlapping.
 */
export function HighlightedText({ text, ranges }: { readonly text: string; readonly ranges: readonly (readonly [number, number])[] }) {
  const marks = Array.from({ length: text.length }, () => false);
  for (const [a, b] of ranges) for (let i = Math.max(0, a); i < Math.min(text.length, b); i++) marks[i] = true;
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = marks[i] === true;
    const last = parts[parts.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else parts.push({ text: text[i]!, hit });
  }
  return (
    <span className="ge-highlight">
      {parts.map((p, i) =>
        p.hit ? (
          <mark key={i} className="ge-highlight__hit">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </span>
  );
}
