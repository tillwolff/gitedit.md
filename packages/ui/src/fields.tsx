import type { CSSProperties, ReactNode } from 'react';
import {
  Button as AriaButton,
  Checkbox as AriaCheckbox,
  FieldError,
  Header,
  Input,
  Label,
  ListBox as AriaListBox,
  ListBoxItem as AriaListBoxItem,
  ListBoxSection as AriaListBoxSection,
  Radio as AriaRadio,
  RadioGroup as AriaRadioGroup,
  SearchField as AriaSearchField,
  Select as AriaSelect,
  SelectValue,
  Text,
  TextArea as AriaTextArea,
  TextField as AriaTextField,
  type CheckboxProps as AriaCheckboxProps,
  type Key,
  type RadioGroupProps as AriaRadioGroupProps,
  type RadioProps as AriaRadioProps,
  type SearchFieldProps as AriaSearchFieldProps,
  type SelectProps as AriaSelectProps,
  type TextFieldProps as AriaTextFieldProps,
} from 'react-aria-components';
import { Icon, type IconName } from './icons';
import { Kbd } from './primitives';
import { Popover, type PopoverPlacement } from './menu';
import { cx } from './util';

/**
 * Form fields. None of the boards draws a focus style (inputs have `outline:none`); every spec proposes the border
 * turning `#0A0A0A` on focus. We do that plus a 0.5px ink ring (reads as 1.5px, the Setup selected treatment).
 * Placeholders are `#6B6B6B` (proposed everywhere). Native-looking checkboxes and radios use `accent-color` ink.
 */

// ---------------------------------------------------------------------------------------------------- text fields

interface FieldChrome {
  /** Visible caption (Changes "Commit message": 12/600 `#595959`). */
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly errorMessage?: ReactNode;
  readonly className?: string;
  readonly style?: CSSProperties;
}

export interface TextFieldProps extends Omit<AriaTextFieldProps, 'className' | 'style' | 'children'>, FieldChrome {
  readonly placeholder?: string;
  /** 36 (dialog forms, default) or 32 (compact). */
  readonly size?: 32 | 36;
  readonly mono?: boolean;
}

/** Single-line text field: 1px `#D6D6D6`, r8, 13px, padding 0 12. */
export function TextField({ label, description, errorMessage, placeholder, size = 36, mono, className, style, ...rest }: TextFieldProps) {
  return (
    <AriaTextField {...rest} className={cx('ge-field', className)} style={style}>
      {label !== undefined ? <Label className="ge-field__label">{label}</Label> : null}
      <Input className={cx('ge-input', `ge-input--h${size}`, mono && 'is-mono')} {...(placeholder ? { placeholder } : {})} />
      {description !== undefined ? (
        <Text slot="description" className="ge-field__description">
          {description}
        </Text>
      ) : null}
      <FieldError className="ge-field__error">{errorMessage}</FieldError>
    </AriaTextField>
  );
}

export interface TextAreaProps extends Omit<AriaTextFieldProps, 'className' | 'style' | 'children'>, FieldChrome {
  readonly placeholder?: string;
  readonly rows?: number;
  /** Height in px (Changes 84, Merge 60). */
  readonly height?: number;
  readonly mono?: boolean;
}

/** Multi-line field (commit message): 1px `#D6D6D6`, r8, padding 10 12, 13/1.5, no resize. */
export function TextArea({ label, description, errorMessage, placeholder, rows = 3, height, mono, className, style, ...rest }: TextAreaProps) {
  return (
    <AriaTextField {...rest} className={cx('ge-field', className)} style={style}>
      {label !== undefined ? <Label className="ge-field__label">{label}</Label> : null}
      <AriaTextArea
        className={cx('ge-textarea', mono && 'is-mono')}
        rows={rows}
        {...(placeholder ? { placeholder } : {})}
        style={height ? { height } : undefined}
      />
      {description !== undefined ? (
        <Text slot="description" className="ge-field__description">
          {description}
        </Text>
      ) : null}
      <FieldError className="ge-field__error">{errorMessage}</FieldError>
    </AriaTextField>
  );
}

// ---------------------------------------------------------------------------------------------------- search field

/**
 * - `filter` (PageTree "Filter pages"): 32 h, 1px `#E8E8E8`, r8, white, funnel 14, 13px.
 * - `compact` (Welcome "Filter repositories"): 32 h, 1px `#E3E3E3`, r8, search 14 (stroke 2), 13px.
 * - `large` (Branch/Commit pickers): 40 h, 1px `#D6D6D6`, r9, search 16, 14px.
 * - `palette` (QuickOpen): 58 h, bottom border only, search 18, 16px, "Esc" key hint.
 */
export type SearchFieldVariant = 'filter' | 'compact' | 'large' | 'palette';

const SEARCH_ICON: Record<SearchFieldVariant, { name: IconName; size: number; stroke: number }> = {
  filter: { name: 'funnel', size: 14, stroke: 1.9 },
  compact: { name: 'search', size: 14, stroke: 2 },
  large: { name: 'search', size: 16, stroke: 1.9 },
  palette: { name: 'search', size: 18, stroke: 2 },
};

export interface SearchFieldProps extends Omit<AriaSearchFieldProps, 'className' | 'style' | 'children'> {
  /** Accessible name, rendered visually hidden (boards use an sr-only label). */
  readonly label: string;
  readonly placeholder?: string;
  readonly variant?: SearchFieldVariant;
  /** Key hint at the end ("Esc" in QuickOpen, "Ctrl P"). */
  readonly shortcut?: string;
  readonly width?: number | string;
  readonly className?: string;
}

/** Search/filter input. Escape clears it (and closes the surrounding dialog when already empty). */
export function SearchField({ label, placeholder, variant = 'large', shortcut, width, className, ...rest }: SearchFieldProps) {
  const icon = SEARCH_ICON[variant];
  return (
    <AriaSearchField
      {...rest}
      aria-label={label}
      className={cx('ge-search', `ge-search--${variant}`, className)}
      style={width !== undefined ? { width } : undefined}
    >
      <Icon name={icon.name} size={icon.size} strokeWidth={icon.stroke} />
      <Input className="ge-search__input" placeholder={placeholder ?? label} />
      {shortcut ? <Kbd variant="field">{shortcut}</Kbd> : null}
    </AriaSearchField>
  );
}

// ---------------------------------------------------------------------------------------------------- checkbox and radio

export interface CheckboxProps extends Omit<AriaCheckboxProps, 'className' | 'style' | 'children'> {
  readonly children?: ReactNode;
  /** 14 (Changes, Compare) or 15 (Merge rendered panes). */
  readonly size?: 14 | 15;
  /** Accent: ink (default), or the merge Mine blue / Theirs purple. */
  readonly tone?: 'ink' | 'mine' | 'theirs';
  readonly className?: string;
}

/** Checkbox with the native look the boards use (`accent-color` ink): 14px box, 12.5px `#262626` label, gap 8. */
export function Checkbox({ children, size = 14, tone = 'ink', className, ...rest }: CheckboxProps) {
  return (
    <AriaCheckbox {...rest} className={cx('ge-checkbox', `ge-checkbox--${tone}`, className)}>
      {({ isIndeterminate }) => (
        <>
          <span className="ge-checkbox__box" style={{ width: size, height: size }} aria-hidden="true">
            {isIndeterminate ? <Icon name="minus" size={size - 4} strokeWidth={3} /> : <Icon name="check" size={size - 3} strokeWidth={3.2} />}
          </span>
          {children !== undefined ? <span className="ge-checkbox__label">{children}</span> : null}
        </>
      )}
    </AriaCheckbox>
  );
}

export interface RadioGroupProps extends Omit<AriaRadioGroupProps, 'className' | 'style' | 'children'> {
  /** Group caption (BranchPicker legend 12.5/600 `#262626`; Setup "Save this choice" 13/600). Hidden when `hideLabel`. */
  readonly label: ReactNode;
  readonly hideLabel?: boolean;
  readonly children: ReactNode;
  readonly gap?: number;
  readonly className?: string;
}

/** Radio group (arrow keys move the selection). */
export function RadioGroup({ label, hideLabel, children, gap = 8, className, ...rest }: RadioGroupProps) {
  return (
    <AriaRadioGroup {...rest} className={cx('ge-radio-group', className)} style={{ gap }}>
      <Label className={hideLabel ? 'ge-visually-hidden' : 'ge-radio-group__label'}>{label}</Label>
      {children}
    </AriaRadioGroup>
  );
}

export interface RadioProps extends Omit<AriaRadioProps, 'className' | 'style' | 'children'> {
  readonly children: ReactNode;
  /** Second line (Setup "RadioWithDescription": title 14/500, description 12.5 `#595959`, radio top-aligned). */
  readonly description?: ReactNode;
  /** 15 (BranchPicker) or 16 (Setup). */
  readonly size?: 15 | 16;
  readonly className?: string;
}

/** Radio with the native look (`accent-color` ink). */
export function Radio({ children, description, size = 15, className, ...rest }: RadioProps) {
  return (
    <AriaRadio {...rest} className={cx('ge-radio', description !== undefined && 'ge-radio--described', className)}>
      <span className="ge-radio__circle" style={{ width: size, height: size }} aria-hidden="true" />
      {description !== undefined ? (
        <span className="ge-radio__text">
          <span className="ge-radio__title">{children}</span>
          <span className="ge-radio__description">{description}</span>
        </span>
      ) : (
        <span className="ge-radio__label">{children}</span>
      )}
    </AriaRadio>
  );
}

// ---------------------------------------------------------------------------------------------------- select

export interface SelectOption {
  readonly id: Key;
  readonly label: string;
  /**
   * A mark after the label, in the list and on the button (the AI model picker's provider when several providers offer
   * the model, D-42). It is decorative: put what it means into {@link markLabel}.
   */
  readonly mark?: IconName;
  /** What the mark means (`GitHub Copilot`): read with the label and matched by typeahead. */
  readonly markLabel?: string;
  /** A heading the option is listed under (the AI model picker's provider); consecutive options share one. */
  readonly section?: string;
}

export interface SelectProps<T extends SelectOption> extends Omit<AriaSelectProps<T>, 'className' | 'style' | 'children' | 'items'> {
  readonly options: readonly T[];
  /** Accessible name (e.g. "Sort pages", "Code language"). */
  readonly 'aria-label': string;
  /**
   * `ghost` (Folder sort "Alphabetical ▾": 28 h, 12.5 `#595959`) · `picker` (Edit code-block language: 24 h, 1px
   * `#E3E3E3`, r6, Mono 11.5 `#262626`) · `field` (forms: 36 h, 1px `#D6D6D6`, r8).
   */
  readonly variant?: 'ghost' | 'picker' | 'field';
  readonly placement?: PopoverPlacement;
  readonly className?: string;
}

function SelectItem({ option: o }: { readonly option: SelectOption }) {
  return (
    // `value` hands the option to the button's SelectValue (`selectedItem`), in the sectioned list too.
    <AriaListBoxItem id={o.id} value={o} textValue={o.markLabel ? `${o.label} ${o.markLabel}` : o.label} className="ge-select__option">
      {({ isSelected }) => (
        <>
          <span className="ge-grow ge-select__label">
            {o.label}
            <SelectMark option={o} />
          </span>
          {isSelected ? <Icon name="check" size={14} strokeWidth={2.2} /> : null}
        </>
      )}
    </AriaListBoxItem>
  );
}

/**
 * Consecutive options with the same {@link SelectOption.section}, or `null` when no option has one. A title can come back
 * further down (`A, B, A`): each run is a group of its own, with its own `id`.
 */
function sectionsOf<T extends SelectOption>(options: readonly T[]): { readonly id: string; readonly title: string; readonly options: T[] }[] | null {
  if (!options.some((o) => o.section)) return null;
  const out: { id: string; title: string; options: T[] }[] = [];
  for (const o of options) {
    const title = o.section ?? '';
    const last = out.at(-1);
    if (last && last.title === title) last.options.push(o);
    else out.push({ id: `section:${out.length}:${title}`, title, options: [o] });
  }
  return out;
}

function SelectMark({ option }: { readonly option: SelectOption }) {
  if (!option.mark) return null;
  return (
    <span className="ge-select__mark" title={option.markLabel}>
      <Icon name={option.mark} size={12} />
      {option.markLabel ? <span className="ge-visually-hidden"> · {option.markLabel}</span> : null}
    </span>
  );
}

/**
 * Select: a button that opens a listbox popover (`aria-haspopup="listbox"`), typeahead and arrow keys. The button shows
 * the selected option's label in `.ge-select__text`, which ends in an ellipsis when the button is narrower than the
 * label, and its {@link SelectOption.mark} after it, which never shrinks.
 */
export function Select<T extends SelectOption>({ options, variant = 'ghost', placement = 'bottom start', className, ...rest }: SelectProps<T>) {
  const groups = sectionsOf(options);
  return (
    <AriaSelect {...rest} className={cx('ge-select', className)}>
      <AriaButton className={cx('ge-select__button', `ge-select__button--${variant}`)}>
        <SelectValue<T> className="ge-select__value">
          {({ selectedItem, defaultChildren }) => (
            <>
              {/* One path for every value: the label (a long one gives way with an ellipsis), then the mark, which stays. */}
              <span className="ge-select__text">{selectedItem ? selectedItem.label : defaultChildren}</span>
              {selectedItem ? <SelectMark option={selectedItem} /> : null}
            </>
          )}
        </SelectValue>
        <Icon name="chevron-down" size={12} strokeWidth={2.2} />
      </AriaButton>
      <Popover placement={placement} className="ge-select__popover">
        {groups ? (
          <AriaListBox className="ge-select__list">
            {groups.map((g) => (
              <AriaListBoxSection key={g.id} id={g.id} className="ge-listbox-section">
                <Header className="ge-listbox-section__header ge-listbox-section__header--group">{g.title}</Header>
                {g.options.map((o) => (
                  <SelectItem key={o.id} option={o} />
                ))}
              </AriaListBoxSection>
            ))}
          </AriaListBox>
        ) : (
          <AriaListBox className="ge-select__list" items={options}>
            {(o) => <SelectItem option={o} />}
          </AriaListBox>
        )}
      </Popover>
    </AriaSelect>
  );
}
