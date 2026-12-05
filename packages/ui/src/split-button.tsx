import type { ReactElement, ReactNode } from 'react';
import { Button as AriaButton, MenuTrigger as AriaMenuTrigger } from 'react-aria-components';
import { Icon, type IconName } from './icons';
import { withHint, type PressHint, type TooltipPlacement } from './tooltip';
import { cx } from './util';

/** Props of {@link SplitButton}. */
export interface SplitButtonProps {
  /** Accessible name of the group ("Run checks"). */
  readonly label: string;
  /** The main half's text. */
  readonly children: ReactNode;
  readonly icon?: IconName;
  readonly onPress: () => void;
  readonly hint: PressHint;
  /** Visible text of the menu half: the choice the main half applies to ("All pages"). */
  readonly menuLabel: ReactNode;
  /** Accessible name of the menu half ("Choose pages to check: all pages, this page, pages changed on this branch"). */
  readonly menuAriaLabel: string;
  readonly menuHint: PressHint;
  /** The menu the menu half opens (a `<Menu>` with its items). */
  readonly menu: ReactElement;
  /** Disables the main half (the menu half stays usable). */
  readonly isDisabled?: boolean;
  readonly tooltipPlacement?: TooltipPlacement;
  readonly className?: string;
  /** Test id of the group (`<id>`), the main half (`<id>-main`) and the menu half (`<id>-menu`). */
  readonly 'data-testid'?: string;
}

/**
 * Split button (Problems board "Run checks | All pages ▾"; FR-CHECK-01): a main action joined to a menu button that
 * names what the main action applies to. Secondary look (1px `#D6D6D6`, white, 28 h, 12px): the main half 0 10, r7
 * on the left, 500 ink, icon 13; the menu half 0 6 0 8, r7 on the right, regular `#595959`, chevron 12.
 *
 * Two real buttons in a `role="group"` named by `label`: the main half runs `onPress`, the menu half opens `menu` (a
 * {@link Menu} element; `aria-haspopup`, `aria-expanded` and focus return come from react-aria's MenuTrigger). Both
 * halves carry a "Press to …" hint.
 */
export function SplitButton({
  label,
  children,
  icon,
  onPress,
  hint,
  menuLabel,
  menuAriaLabel,
  menuHint,
  menu,
  isDisabled,
  tooltipPlacement,
  className,
  'data-testid': testId,
}: SplitButtonProps) {
  return (
    <div role="group" aria-label={label} className={cx('ge-split-button', className)} data-testid={testId}>
      {withHint(
        <AriaButton className="ge-split-button__main" onPress={onPress} isDisabled={isDisabled ?? false} data-testid={testId ? `${testId}-main` : undefined}>
          {icon ? <Icon name={icon} size={13} strokeWidth={2} /> : null}
          <span>{children}</span>
        </AriaButton>,
        hint,
        tooltipPlacement,
      )}
      <AriaMenuTrigger>
        {withHint(
          <AriaButton className="ge-split-button__menu" aria-label={menuAriaLabel} data-testid={testId ? `${testId}-menu` : undefined}>
            <span>{menuLabel}</span>
            <Icon name="chevron-down" size={12} strokeWidth={2.2} />
          </AriaButton>,
          menuHint,
          tooltipPlacement,
        )}
        {menu}
      </AriaMenuTrigger>
    </div>
  );
}
