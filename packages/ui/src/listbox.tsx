import type { CSSProperties, ReactNode } from 'react';
import {
  Autocomplete as AriaAutocomplete,
  Header,
  ListBox as AriaListBox,
  ListBoxItem as AriaListBoxItem,
  ListBoxSection as AriaListBoxSection,
  useFilter,
  type AutocompleteProps,
  type ListBoxItemProps as AriaListBoxItemProps,
  type ListBoxProps as AriaListBoxProps,
} from 'react-aria-components';
import { Icon, type IconName } from './icons';
import { Kbd } from './primitives';
import { cx } from './util';

/**
 * Picker lists (QuickOpen results, BranchPicker, CommitPicker panes) on react-aria `ListBox`: arrow keys, Home/End,
 * typeahead, selection, `aria-selected`. Combine with {@link Autocomplete} + {@link SearchField} so the caret stays in
 * the search field while ↑/↓ move the active option (virtual focus), as the boards' key hints describe.
 *
 * Rows (`density`):
 * - `result` (QuickOpen): 52 h, r9, gap 12, 0 10; active `#EFEFEF` + "↵" key hint.
 * - `branch` (BranchPicker): 44 h, r9, gap 12, 0 12; selected/active `#EFEFEF`, name 600.
 * - `compact` (CommitPicker branches): 38 h, r8, gap 10, 0 10; selected `#EBEBEB`.
 * - `commit` (CommitPicker commits): 58 h, r9, gap 12, 0 12; selected `#EFEFEF`.
 * - `menu` (selects): 32 h, r7.
 * Hover (not designed): `#F2F2F2` (proposed in every picker spec).
 */

export type OptionDensity = 'result' | 'branch' | 'compact' | 'commit' | 'menu';

export interface ListBoxProps<T> extends Omit<AriaListBoxProps<T>, 'className' | 'style'> {
  readonly 'aria-label': string;
  readonly className?: string;
  readonly style?: CSSProperties;
  /** Panel background (`#FAFAFA` for the CommitPicker branch pane). */
  readonly tone?: 'paper' | 'panel';
}

export function ListBox<T extends object>({ className, tone = 'paper', ...rest }: ListBoxProps<T>) {
  return <AriaListBox {...rest} className={cx('ge-listbox', tone === 'panel' && 'ge-listbox--panel', className)} />;
}

export interface OptionProps<T> extends Omit<AriaListBoxItemProps<T>, 'children' | 'className' | 'style'> {
  readonly density?: OptionDensity;
  /** Leading icon name, node (IconTile) or a render function of the option state (RadioDot follows selection). */
  readonly icon?: IconName | ReactNode | ((state: { readonly isSelected: boolean; readonly isFocused: boolean }) => ReactNode);
  /** Main line. */
  readonly children: ReactNode;
  /** Sub line (path in Mono 11.5, "in Deploy to production", "Priya Shah · Aug 30"). */
  readonly description?: ReactNode;
  /** Right-aligned meta ("↑2 ↓0", "2 days ago", short SHA). */
  readonly meta?: ReactNode;
  /** Show the "↵" key hint while the option is active (QuickOpen). */
  readonly enterHint?: boolean;
  /** Mono main line (branch names). */
  readonly mono?: boolean;
  /** Mono sub line (file paths). */
  readonly descriptionMono?: boolean;
  readonly className?: string;
}

/** One option row. `textValue` defaults to the string children (typeahead, accessible name). */
export function Option<T extends object>({
  density = 'branch',
  icon,
  children,
  description,
  meta,
  enterHint,
  mono,
  descriptionMono,
  className,
  textValue,
  ...rest
}: OptionProps<T>) {
  const text = textValue ?? (typeof children === 'string' ? children : undefined);
  return (
    <AriaListBoxItem
      {...rest}
      {...(text !== undefined ? { textValue: text } : {})}
      className={cx('ge-option', `ge-option--${density}`, mono && 'is-mono', className)}
    >
      {({ isFocused, isSelected }) => (
        <>
          {typeof icon === 'string' ? (
            <Icon name={icon as IconName} size={density === 'compact' ? 14 : 15} strokeWidth={2} className="ge-option__icon" />
          ) : typeof icon === 'function' ? (
            icon({ isSelected, isFocused })
          ) : (
            icon
          )}
          <span className="ge-option__text">
            <span className="ge-option__label">{children}</span>
            {description !== undefined ? <span className={cx('ge-option__description', descriptionMono && 'is-mono')}>{description}</span> : null}
          </span>
          {meta !== undefined ? <span className="ge-option__meta">{meta}</span> : null}
          {enterHint && (isFocused || isSelected) ? <Kbd variant="row">↵</Kbd> : null}
        </>
      )}
    </AriaListBoxItem>
  );
}

/** Alias under the inventory name. */
export const ListBoxItem = Option;

/**
 * Group of options with a heading.
 * - `picker` (BranchPicker "Local branches" + note): 32 h, bottom-aligned, 11.5/600 `#595959`, note 11.5 `#6B6B6B`.
 * - `group` (QuickOpen "Pages", "Headings"): 28 h, centred, padding 0 10.
 */
export function ListBoxSection({
  title,
  note,
  variant = 'picker',
  children,
  id,
}: {
  readonly title: ReactNode;
  readonly note?: ReactNode;
  readonly variant?: 'picker' | 'group';
  readonly children: ReactNode;
  readonly id?: string;
}) {
  return (
    <AriaListBoxSection className="ge-listbox-section" {...(id ? { id } : {})}>
      <Header className={`ge-listbox-section__header ge-listbox-section__header--${variant}`}>
        <span>{title}</span>
        {note !== undefined ? <span className="ge-listbox-section__note">{note}</span> : null}
      </Header>
      {children}
    </AriaListBoxSection>
  );
}

/**
 * Search field + list with virtual focus (react-aria `Autocomplete`). Pass `filter` for client-side filtering, or
 * filter yourself and leave it out. Put one {@link SearchField} and one {@link ListBox} inside.
 */
export function Autocomplete(props: AutocompleteProps) {
  return <AriaAutocomplete {...props} />;
}

/** Locale-aware `contains` / `startsWith` matchers for {@link Autocomplete} (re-export of react-aria `useFilter`). */
export { useFilter };
