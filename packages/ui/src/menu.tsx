import {
  createContext,
  useContext,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Header,
  Keyboard,
  Menu as AriaMenu,
  MenuItem as AriaMenuItem,
  MenuSection as AriaMenuSection,
  MenuTrigger as AriaMenuTrigger,
  Popover as AriaPopover,
  Separator,
  SubmenuTrigger as AriaSubmenuTrigger,
  type MenuItemProps as AriaMenuItemProps,
  type MenuProps as AriaMenuProps,
  type MenuSectionProps as AriaMenuSectionProps,
  type MenuTriggerProps as AriaMenuTriggerProps,
  type PopoverProps as AriaPopoverProps,
  type SubmenuTriggerProps as AriaSubmenuTriggerProps,
} from 'react-aria-components';
import { Icon, type IconName } from './icons';
import { cx } from './util';

/**
 * Menus (PageMenu, tree context menu on the Folder board, Branch menu, Edit slash menu) and the popover surface.
 *
 * Surface (all menus): 280 wide, padding 6, 1px `#D6D6D6`, radius 12, white, shadow
 * `0 16px 48px rgba(0,0,0,0.16), 0 2px 6px rgba(0,0,0,0.06)`; opens 6px from its trigger.
 * Items: 34 h (`header` density: page and branch menus, icon 15 stroke 1.9) or 32 h (`context` density: tree
 * context menu, icon 15 stroke 1.8); r7, gap 10, 0 10, 13px ink; highlighted `#EFEFEF`; shortcut Mono 11 `#6B6B6B`;
 * meta 11.5 `#595959`; separator 1px `#E8E8E8`, margin 6 4. Destructive items are red `#CF222E` (one style, settled
 * for both boards: red is the allowed colour for destructive actions).
 * Keyboard: arrows, Home/End, typeahead, Enter/Space, Escape, ArrowRight/Left for submenus (react-aria).
 */

export type MenuDensity = 'header' | 'context';

interface MenuLook {
  readonly density: MenuDensity;
  readonly iconSize: number;
  readonly strokeWidth: number | undefined;
}
const MenuLookContext = createContext<MenuLook>({ density: 'header', iconSize: 15, strokeWidth: 1.9 });
/** Items of a {@link MenuSection} with a selection show a trailing check when selected. */
const SectionCheckContext = createContext(false);

export type PopoverPlacement = NonNullable<AriaPopoverProps['placement']>;

export interface PopoverProps extends Omit<AriaPopoverProps, 'className' | 'style' | 'children'> {
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly children: ReactNode;
  /** Width in px (menus 280). */
  readonly width?: number;
}

/** The menu/popover surface (white, `#D6D6D6`, radius 12, menu shadow). Opens 6px from the trigger by default. */
export function Popover({ className, style, width, offset = 6, children, ...rest }: PopoverProps) {
  return (
    <AriaPopover {...rest} offset={offset} className={cx('ge-popover', className)} style={{ ...(width ? { width } : {}), ...style }}>
      {children}
    </AriaPopover>
  );
}

export interface MenuProps<T> extends Omit<AriaMenuProps<T>, 'className' | 'style'> {
  /** Accessible name, e.g. "Page actions". */
  readonly 'aria-label': string;
  readonly density?: MenuDensity;
  /** Icon size and stroke override (Branch menu: 14 and the icon's own stroke). */
  readonly iconSize?: number;
  readonly iconStrokeWidth?: number;
  readonly width?: number;
  readonly placement?: PopoverPlacement;
  /** Controlled popover state (context menus, gallery). Inside a {@link MenuTrigger} these come from the trigger. */
  readonly isOpen?: boolean;
  readonly onOpenChange?: (isOpen: boolean) => void;
  readonly triggerRef?: RefObject<Element | null>;
  /** Render the menu in place, without a popover (gallery, docs, embedded lists). */
  readonly inline?: boolean;
  readonly className?: string;
}

/** A menu in its popover. Use inside {@link MenuTrigger} or {@link SubmenuTrigger}, or controlled with `triggerRef`. */
export function Menu<T extends object>({
  density = 'header',
  iconSize,
  iconStrokeWidth,
  width = 280,
  placement,
  isOpen,
  onOpenChange,
  triggerRef,
  inline,
  className,
  ...rest
}: MenuProps<T>) {
  const look: MenuLook = { density, iconSize: iconSize ?? 15, strokeWidth: iconStrokeWidth ?? (iconSize ? undefined : density === 'header' ? 1.9 : 1.8) };
  const menu = (
    <MenuLookContext.Provider value={look}>
      <AriaMenu {...rest} className={cx('ge-menu-list', `ge-menu-list--${density}`, className)} />
    </MenuLookContext.Provider>
  );
  if (inline) {
    return (
      <div className="ge-popover ge-popover--inline" style={{ width }}>
        {menu}
      </div>
    );
  }
  return (
    <Popover
      width={width}
      {...(placement ? { placement } : {})}
      {...(isOpen !== undefined ? { isOpen } : {})}
      {...(onOpenChange ? { onOpenChange } : {})}
      {...(triggerRef ? { triggerRef } : {})}
    >
      {menu}
    </Popover>
  );
}

export interface MenuItemProps<T> extends Omit<AriaMenuItemProps<T>, 'children' | 'className' | 'style'> {
  readonly icon?: IconName;
  /** Label text. */
  readonly children: ReactNode;
  /** Shortcut label ("Ctrl /", "F2", "Del"). Shown in Mono 11 `#6B6B6B`; the item is described by it (`aria-describedby`). */
  readonly shortcut?: string;
  /** Trailing meta text ("Up to date", "4 min ago"). */
  readonly meta?: ReactNode;
  /** Second line (tree menu "New child page": 11.5/1.4 `#595959`). */
  readonly description?: ReactNode;
  /** Destructive action: label and icon `#CF222E`. */
  readonly destructive?: boolean;
  /** Leading content instead of an icon (slash menu tiles). */
  readonly leading?: ReactNode;
  readonly className?: string;
}

/** Menu item: action (`onAction`) or link (`href`). Submenu parents get a trailing chevron. */
export function MenuItem<T extends object>({
  icon,
  children,
  shortcut,
  meta,
  description,
  destructive,
  leading,
  className,
  textValue,
  ...rest
}: MenuItemProps<T>) {
  const look = useContext(MenuLookContext);
  const sectionCheck = useContext(SectionCheckContext);
  const text = textValue ?? (typeof children === 'string' ? children : undefined);
  return (
    <AriaMenuItem
      {...rest}
      {...(text !== undefined ? { textValue: text } : {})}
      className={cx('ge-menu-item', description !== undefined && 'ge-menu-item--two-line', destructive && 'ge-menu-item--destructive', className)}
    >
      {({ hasSubmenu, isSelected }) => (
        <>
          {leading ?? (icon ? <Icon name={icon} size={look.iconSize} strokeWidth={look.strokeWidth} className="ge-menu-item__icon" /> : null)}
          {description !== undefined ? (
            <span className="ge-menu-item__text">
              <span className="ge-menu-item__label">{children}</span>
              <span className="ge-menu-item__description">{description}</span>
            </span>
          ) : (
            <span className="ge-menu-item__label">{children}</span>
          )}
          {meta !== undefined ? <span className="ge-menu-item__meta">{meta}</span> : null}
          {shortcut ? <Keyboard className="ge-menu-item__shortcut">{shortcut}</Keyboard> : null}
          {hasSubmenu ? <Icon name="chevron-right" size={14} strokeWidth={2} className="ge-menu-item__chevron" /> : null}
          {sectionCheck ? (
            <span className="ge-menu-item__check" aria-hidden="true">
              {isSelected ? <Icon name="check" size={15} strokeWidth={2.2} /> : null}
            </span>
          ) : null}
        </>
      )}
    </AriaMenuItem>
  );
}

/**
 * Group with an optional heading (slash menu "Text" / "Insert": 26 h, 11.5/600 `#595959`). With `selectionMode` its
 * items are radio (`single`) or checkbox (`multiple`) items with a trailing check 15 (stroke 2.2) on the selected ones
 * (Changes board "Show as" / "Names"); `onAction` of the menu still fires for them.
 */
export function MenuSection<T extends object>({
  title,
  children,
  ...rest
}: {
  readonly title?: ReactNode;
  readonly children: ReactNode;
  readonly 'aria-label'?: string;
  readonly id?: string;
  readonly items?: Iterable<T>;
} & Pick<AriaMenuSectionProps<T>, 'selectionMode' | 'selectedKeys' | 'defaultSelectedKeys' | 'onSelectionChange' | 'disallowEmptySelection'>) {
  return (
    <AriaMenuSection {...rest} className="ge-menu-section">
      {title !== undefined ? <Header className="ge-menu-section__header">{title}</Header> : null}
      <SectionCheckContext.Provider value={rest.selectionMode !== undefined && rest.selectionMode !== 'none'}>{children}</SectionCheckContext.Provider>
    </AriaMenuSection>
  );
}

/** 1px `#E8E8E8`, margin 6 4 (`role="separator"`). */
export function MenuSeparator() {
  return <Separator className="ge-menu-separator" />;
}

/** Opens a {@link Menu} from a button (sets `aria-haspopup`, `aria-expanded`; focus returns to the trigger). */
export function MenuTrigger(props: AriaMenuTriggerProps) {
  return <AriaMenuTrigger {...props} />;
}

/** Opens a nested {@link Menu} from a {@link MenuItem} (hover, ArrowRight, Enter). */
export function SubmenuTrigger(props: AriaSubmenuTriggerProps) {
  return <AriaSubmenuTrigger delay={150} {...props} />;
}

/**
 * Context menu (tree rows): right-click, the ContextMenu key or Shift+F10 opens `menu` at the pointer (or below
 * the target for the keyboard). The target shows its "context target" ring while open (`isOpen` render prop).
 */
export function ContextMenu({
  children,
  menu,
}: {
  readonly children: (o: {
    readonly isOpen: boolean;
    readonly targetProps: { onContextMenu: (e: ReactMouseEvent) => void; onKeyDown: (e: ReactKeyboardEvent) => void };
  }) => ReactElement;
  /** Render the menu with the controlled props to spread onto {@link Menu}. */
  readonly menu: (o: {
    readonly isOpen: boolean;
    readonly onOpenChange: (open: boolean) => void;
    readonly triggerRef: RefObject<HTMLSpanElement | null>;
    readonly placement: PopoverPlacement;
  }) => ReactNode;
}) {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const open = (x: number, y: number) => setPoint({ x, y });
  const targetProps = {
    onContextMenu: (e: ReactMouseEvent) => {
      e.preventDefault();
      open(e.clientX, e.clientY);
    },
    onKeyDown: (e: ReactKeyboardEvent) => {
      if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
        e.preventDefault();
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        open(r.left + 24, r.bottom);
      }
    },
  };
  return (
    <>
      {children({ isOpen: point !== null, targetProps })}
      <span ref={anchorRef} aria-hidden="true" className="ge-context-anchor" style={point ? { left: point.x, top: point.y } : { left: 0, top: 0 }} />
      {menu({ isOpen: point !== null, onOpenChange: (o) => (o ? undefined : setPoint(null)), triggerRef: anchorRef, placement: 'bottom start' })}
    </>
  );
}
