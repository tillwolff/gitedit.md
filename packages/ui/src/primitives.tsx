import type { CSSProperties, ReactNode } from 'react';
import {
  Button as AriaButton,
  Link as AriaLink,
  ToggleButton as AriaToggleButton,
  type ButtonProps as AriaButtonProps,
  type LinkProps as AriaLinkProps,
  type ToggleButtonProps as AriaToggleButtonProps,
} from 'react-aria-components';
import { Icon, type IconName } from './icons';
import { withHint, type PressHint, type TooltipPlacement } from './tooltip';
import { cx } from './util';

/**
 * Base primitives (buttons, icon buttons, toggles, keyboard keys, segmented control). Product rules enforced here:
 * - Black and white; colour only for diffs, git status, warnings and errors (`danger` is the destructive red).
 * - Every icon button and ghost/link button has a hover hint phrased "Press to …" (`hint` is required by the types)
 *   shown in the house {@link Tooltip} on hover and keyboard focus.
 * - Built on react-aria-components: keyboard, focus-visible ring, press events, `isDisabled` (NFR-11).
 */

// ---------------------------------------------------------------------------------------------------- Button

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'ghost' | 'link' | 'danger' | 'on-dark' | 'on-dark-solid';

/** Board heights. 24 SmallButton · 26 ghost Copy · 28 ghost dropdown · 30 banner · 32 header · 36 dialogs · 40 callout · 42 Setup · 48 Welcome. */
export type ButtonHeight = 24 | 26 | 28 | 30 | 32 | 36 | 40 | 42 | 48;
/** Named sizes: sm 24 · md 32 · lg 40 · xl 48; or an exact board height. */
export type ButtonSize = 'sm' | 'md' | 'lg' | 'xl' | ButtonHeight;

const NAMED_HEIGHT: Record<'sm' | 'md' | 'lg' | 'xl', ButtonHeight> = { sm: 24, md: 32, lg: 40, xl: 48 };
const ICON_BY_HEIGHT: Record<ButtonHeight, number> = { 24: 13, 26: 14, 28: 14, 30: 14, 32: 15, 36: 15, 40: 15, 42: 16, 48: 18 };

export function buttonHeight(size: ButtonSize): ButtonHeight {
  return typeof size === 'number' ? size : NAMED_HEIGHT[size];
}

interface ButtonLookProps {
  /** `primary` black · `secondary` bordered · `quiet` light border (SmallButton) · `ghost` · `link` underlined ·
   *  `danger` destructive red · `on-dark` / `on-dark-solid` for inverse surfaces (time-travel banner, toasts). */
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly icon?: IconName;
  readonly trailingIcon?: IconName;
  readonly iconSize?: number;
  /** A shortcut shown as a Kbd inside the button ("Save Ctrl S", Welcome "Ctrl O"). */
  readonly shortcut?: string;
  /** Trailing hint text (Welcome "HTTPS or SSH"). */
  readonly trailing?: ReactNode;
  /** Fill the remaining width (Finish merge, Commit). */
  readonly grow?: boolean;
  readonly tooltipPlacement?: TooltipPlacement;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly children?: ReactNode;
}

/** Ghost and link buttons must carry a "Press to …" hint; other variants may. */
type HintRule =
  | { readonly variant: 'ghost' | 'link'; readonly hint: PressHint }
  | { readonly variant?: Exclude<ButtonVariant, 'ghost' | 'link'>; readonly hint?: PressHint };

export type ButtonProps = Omit<AriaButtonProps, 'children' | 'className' | 'style'> & Omit<ButtonLookProps, 'variant'> & HintRule;

function buttonClass(variant: ButtonVariant, h: ButtonHeight, o: { icon?: IconName | undefined; grow?: boolean | undefined; className?: string | undefined }) {
  return cx('ge-button', `ge-button--${variant}`, `ge-button--h${h}`, o.icon && 'has-icon', o.grow && 'ge-button--grow', o.className);
}

function ButtonContent({
  variant,
  h,
  icon,
  trailingIcon,
  iconSize,
  shortcut,
  trailing,
  children,
}: Pick<ButtonLookProps, 'icon' | 'trailingIcon' | 'iconSize' | 'shortcut' | 'trailing' | 'children'> & { variant: ButtonVariant; h: ButtonHeight }) {
  return (
    <>
      {icon ? <Icon name={icon} size={iconSize ?? ICON_BY_HEIGHT[h]} /> : null}
      {children !== undefined && children !== null ? <span className="ge-button__label">{children}</span> : null}
      {trailing !== undefined ? <span className="ge-button__trailing">{trailing}</span> : null}
      {shortcut ? <Kbd variant={variant === 'primary' || variant === 'danger' ? 'onDark' : 'inButton'}>{shortcut}</Kbd> : null}
      {trailingIcon ? <Icon name={trailingIcon} size={h <= 30 ? 12 : 16} strokeWidth={h <= 30 ? 2.2 : undefined} /> : null}
    </>
  );
}

/**
 * Text button. Primary `#0A0A0A`/white 600 (disabled `#A6A6A6`); secondary 1px `#D6D6D6` white 500; ghost
 * transparent `#595959`; link underlined 500 offset 3. Heights/paddings/radii per board (see {@link ButtonHeight}).
 */
export function Button(props: ButtonProps) {
  const {
    variant = 'secondary',
    size = 'md',
    icon,
    trailingIcon,
    iconSize,
    shortcut,
    trailing,
    hint,
    grow,
    tooltipPlacement,
    className,
    style,
    children,
    ...rest
  } = props;
  const h = buttonHeight(size);
  const button = (
    <AriaButton {...rest} className={buttonClass(variant, h, { icon, grow, className })} style={style}>
      <ButtonContent variant={variant} h={h} icon={icon} trailingIcon={trailingIcon} iconSize={iconSize} shortcut={shortcut} trailing={trailing}>
        {children}
      </ButtonContent>
    </AriaButton>
  );
  return withHint(button, hint, tooltipPlacement);
}

export type LinkButtonProps = Omit<AriaLinkProps, 'children' | 'className' | 'style'> & Omit<ButtonLookProps, 'variant'> & HintRule;

/** A link that looks like a {@link Button} (dialog "Cancel" anchors on the boards, "Compare" in the conflict banner). */
export function LinkButton(props: LinkButtonProps) {
  const {
    variant = 'secondary',
    size = 'md',
    icon,
    trailingIcon,
    iconSize,
    shortcut,
    trailing,
    hint,
    grow,
    tooltipPlacement,
    className,
    style,
    children,
    ...rest
  } = props;
  const h = buttonHeight(size);
  const link = (
    <AriaLink {...rest} className={buttonClass(variant, h, { icon, grow, className })} style={style}>
      <ButtonContent variant={variant} h={h} icon={icon} trailingIcon={trailingIcon} iconSize={iconSize} shortcut={shortcut} trailing={trailing}>
        {children}
      </ButtonContent>
    </AriaLink>
  );
  return withHint(link, hint, tooltipPlacement);
}

export interface TextLinkProps extends Omit<AriaLinkProps, 'children' | 'className' | 'style'> {
  /** `plain` (no underline), `underline` (alert/body links, offset 3), `arrow` ("View page history →", 500 + arrow 14). */
  readonly variant?: 'plain' | 'underline' | 'arrow';
  readonly hint?: PressHint;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly children: ReactNode;
}

/** Inline text link in ink. */
export function TextLink({ variant = 'underline', hint, className, style, children, ...rest }: TextLinkProps) {
  const link = (
    <AriaLink {...rest} className={cx('ge-text-link', `ge-text-link--${variant}`, className)} style={style}>
      {children}
      {variant === 'arrow' ? <Icon name="arrow-right" size={14} strokeWidth={1.9} /> : null}
    </AriaLink>
  );
  return withHint(link, hint);
}

// ---------------------------------------------------------------------------------------------------- IconButton

export type IconButtonAppearance = 'ghost' | 'bordered' | 'outlined' | 'toggle' | 'inverse' | 'on-dark';

export interface IconButtonProps extends Omit<AriaButtonProps, 'children' | 'className' | 'style'> {
  readonly icon: IconName;
  /** Accessible name, e.g. "More page actions". Always required (icon-only control). */
  readonly label: string;
  /** Hover/focus hint, e.g. "Press to see more page actions". Always required (product rule). */
  readonly hint: PressHint;
  /** 20 (pill close, tree add) · 24 (swap, row action) · 28 (panel, prev/next) · 32 (header). */
  readonly size?: 20 | 24 | 28 | 32;
  readonly iconSize?: number;
  readonly strokeWidth?: number;
  /**
   * `ghost` (default; open → `#EBEBEB`/ink) · `bordered` (prev/next: 1px `#E3E3E3`, white, ink) · `outlined` (row
   * action: 1px `#D6D6D6`) · `toggle` (assets: on `#E6E6E6`/ink, sets `aria-pressed`) · `inverse` (History: on =
   * black/white) · `on-dark` (formatting toolbar: white, on `#3A3A3A`).
   */
  readonly appearance?: IconButtonAppearance;
  /** Open/pressed look. Menus also set `aria-expanded` (MenuTrigger does it); `toggle` sets `aria-pressed`. */
  readonly pressed?: boolean;
  /** Fully rounded (Source mode-pill close). */
  readonly round?: boolean;
  readonly tooltipPlacement?: TooltipPlacement;
  readonly className?: string;
  readonly style?: CSSProperties;
}

const DEFAULT_ICON_SIZE = { 20: 12, 24: 13, 28: 14, 32: 17 } as const;

/** Icon-only button. Always labelled, always hinted. */
export function IconButton({
  icon,
  label,
  hint,
  size = 32,
  iconSize,
  strokeWidth,
  appearance = 'ghost',
  pressed,
  round,
  tooltipPlacement,
  className,
  style,
  ...rest
}: IconButtonProps) {
  const toggleProps = appearance === 'toggle' || appearance === 'on-dark' ? { 'aria-pressed': pressed ?? false } : {};
  const button = (
    <AriaButton
      {...toggleProps}
      {...rest}
      aria-label={label}
      className={cx('ge-icon-button', `ge-icon-button--${appearance}`, `ge-icon-button--s${size}`, pressed && 'is-pressed', round && 'is-round', className)}
      style={style}
    >
      <Icon name={icon} size={iconSize ?? DEFAULT_ICON_SIZE[size]} strokeWidth={strokeWidth} />
    </AriaButton>
  );
  return withHint(button, hint, tooltipPlacement);
}

// ---------------------------------------------------------------------------------------------------- ToggleButton

export interface ToggleButtonProps extends Omit<AriaToggleButtonProps, 'children' | 'className' | 'style'> {
  readonly icon?: IconName;
  readonly hint?: PressHint;
  /** 13px (Source "Split") or 12.5px (Changes "Ignore whitespace"). */
  readonly size?: 'md' | 'sm';
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly children: ReactNode;
}

/** Text toggle (Source "Split", Changes "Ignore whitespace"): off = secondary, on = black fill, `aria-pressed`. */
export function ToggleButton({ icon, hint, size = 'md', className, style, children, ...rest }: ToggleButtonProps) {
  const button = (
    <AriaToggleButton {...rest} className={cx('ge-toggle-button', `ge-toggle-button--${size}`, className)} style={style}>
      {icon ? <Icon name={icon} size={15} strokeWidth={1.8} /> : null}
      <span>{children}</span>
    </AriaToggleButton>
  );
  return withHint(button, hint);
}

// ---------------------------------------------------------------------------------------------------- Kbd

/**
 * Keyboard key label (`Ctrl S`, `↵`, `Esc`).
 * - `light` (hint bars): 18 h, 1px `#D6D6D6`, white, Mono 10.5 `#262626`
 * - `inButton` (Save): 18 h, 1px `#E3E3E3`, no bg, `#595959`
 * - `onDark` (Welcome primary): 20 h, 1px `#404040`, `#D4D4D4`
 * - `field` (QuickOpen "Esc"): 20 h, radius 5, 11px `#595959`, no bg
 * - `row` (QuickOpen active-row "↵"): 20 h, radius 5, white, 11px `#262626`
 */
export type KbdVariant = 'light' | 'inButton' | 'onDark' | 'field' | 'row';

export function Kbd({ children, variant = 'light' }: { readonly children: ReactNode; readonly variant?: KbdVariant }) {
  return <kbd className={`ge-kbd ge-kbd--${variant}`}>{children}</kbd>;
}

/** One key hint: Kbd + word ("↑↓ Navigate"). */
export function KeyHint({ keys, children }: { readonly keys: string | readonly string[]; readonly children: ReactNode }) {
  const list = typeof keys === 'string' ? [keys] : keys;
  return (
    <span className="ge-key-hint">
      {list.map((k) => (
        <Kbd key={k}>{k}</Kbd>
      ))}
      <span>{children}</span>
    </span>
  );
}

/**
 * Footer hint bar. `md`: QuickOpen (40 h, gap 18, `#FAFAFA`, top border); `sm`: slash menu (36 h, gap 16);
 * `inline`: dialog footers (no bar, gap 12, grows). `end` is pushed to the right ("3 results").
 */
export function KeyHintBar({ children, end, size = 'md' }: { readonly children: ReactNode; readonly end?: ReactNode; readonly size?: 'md' | 'sm' | 'inline' }) {
  return (
    <div className={`ge-key-hint-bar ge-key-hint-bar--${size}`}>
      {children}
      {end !== undefined ? (
        <>
          <span className="ge-grow" />
          <span>{end}</span>
        </>
      ) : null}
    </div>
  );
}

export function VisuallyHidden({ children }: { readonly children: ReactNode }) {
  return <span className="ge-visually-hidden">{children}</span>;
}

// ---------------------------------------------------------------------------------------------------- SegmentedControl

export interface SegmentOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly icon?: IconName;
  readonly disabled?: boolean;
  readonly hint?: PressHint;
}

/**
 * Segmented control (Read | Edit, Rendered | Source, Inline | Side by side, List | Page tree). `role="group"` with
 * `aria-pressed` buttons, as on the boards.
 * - `md`: track `#F0F0F0` r9 p3 gap 2; segment 28 h, 0 12, r7, 13/500, icon 15; active white + shadow.
 * - `sm`: segment 26 h, 12.5/500 (Changes, Compare, Merge).
 * - `xs`: track r8 p2; segment 24 h, 0 10, r6, 12/500 (Problems panel "All pages | This page", FR-CHECK-05).
 * - `variant="icon"`: compact icon-only (Compare "Show changed files as"): track `#EBEBEB` r7 p2; 28×24 r5;
 *   `label` of each option is its accessible name and `hint` its tooltip.
 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  size = 'md',
  variant = 'text',
}: {
  readonly label: string;
  readonly options: readonly SegmentOption<T>[];
  readonly value: T;
  readonly onChange: (v: T) => void;
  readonly size?: 'xs' | 'sm' | 'md';
  readonly variant?: 'text' | 'icon';
}) {
  return (
    <div role="group" aria-label={label} className={cx('ge-segmented', `ge-segmented--${size}`, variant === 'icon' && 'ge-segmented--icon')}>
      {options.map((o) => {
        const active = o.value === value;
        const button = (
          <AriaButton
            key={o.value}
            className={cx('ge-segmented__item', active && 'is-active')}
            aria-pressed={active}
            aria-label={variant === 'icon' ? o.label : undefined}
            isDisabled={o.disabled ?? false}
            onPress={() => onChange(o.value)}
          >
            {o.icon ? <Icon name={o.icon} size={variant === 'icon' ? 14 : 15} strokeWidth={variant === 'icon' ? 2 : 1.75} /> : null}
            {variant === 'icon' ? null : <span>{o.label}</span>}
          </AriaButton>
        );
        return o.hint ? (
          <span key={o.value} className="ge-segmented__slot">
            {withHint(button, o.hint)}
          </span>
        ) : (
          button
        );
      })}
    </div>
  );
}
