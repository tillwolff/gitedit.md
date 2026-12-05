import type { ReactElement, ReactNode } from 'react';
import { OverlayArrow, Tooltip as AriaTooltip, TooltipTrigger, type TooltipProps as AriaTooltipProps } from 'react-aria-components';

/**
 * A hover hint. Product rule: every icon button and ghost button has one, phrased "Press to …" (design owner).
 * The type makes the phrasing a compile-time check.
 */
export type PressHint = `Press to ${string}`;

export type TooltipPlacement = NonNullable<AriaTooltipProps['placement']>;

export interface TooltipProps {
  /** A one-line hint ("Press to …"). Renders the house bubble with the title line only. */
  readonly content?: ReactNode;
  /** Rich variant (Merge board "Cancel merge"): a bold title line… */
  readonly title?: ReactNode;
  /** …followed by a bulleted list. */
  readonly items?: readonly ReactNode[];
  /**
   * The trigger. It must be a react-aria pressable/focusable element: every @gitedit/ui button, a react-aria `Link`,
   * or anything wrapped in react-aria's `Focusable`.
   */
  readonly children: ReactElement;
  readonly placement?: TooltipPlacement;
  /** Hover delay in ms (keyboard focus shows it immediately). Default 500. */
  readonly delay?: number;
  readonly isDisabled?: boolean;
  readonly isOpen?: boolean;
  readonly defaultOpen?: boolean;
  readonly onOpenChange?: (isOpen: boolean) => void;
}

/**
 * House tooltip (Merge board RichTooltip, proposed there as the bubble for every "Press to …" hint): `#0A0A0A`
 * bubble, white 12px/1.5 text, radius 8 (10 for the rich variant), `0 8px 24px rgba(0,0,0,0.18)`, 10px arrow.
 * Shows on hover after `delay` and immediately on keyboard focus; Escape closes it; it is referenced by
 * `aria-describedby` while open (NFR-11).
 */
export function Tooltip({ content, title, items, children, placement = 'top', delay = 500, isDisabled, isOpen, defaultOpen, onOpenChange }: TooltipProps) {
  const rich = title !== undefined || items !== undefined;
  return (
    <TooltipTrigger
      delay={delay}
      closeDelay={80}
      {...(isDisabled !== undefined ? { isDisabled } : {})}
      {...(isOpen !== undefined ? { isOpen } : {})}
      {...(defaultOpen !== undefined ? { defaultOpen } : {})}
      {...(onOpenChange ? { onOpenChange } : {})}
    >
      {children}
      <AriaTooltip className={`ge-tooltip${rich ? ' ge-tooltip--rich' : ''}`} placement={placement} offset={10} containerPadding={8}>
        <OverlayArrow className="ge-tooltip__arrow">
          <svg width={10} height={6} viewBox="0 0 10 6" aria-hidden="true">
            <path d="M0 0 L5 6 L10 0 Z" />
          </svg>
        </OverlayArrow>
        <TooltipBody content={content} title={title} items={items} />
      </AriaTooltip>
    </TooltipTrigger>
  );
}

function TooltipBody({ content, title, items }: Pick<TooltipProps, 'content' | 'title' | 'items'>) {
  return (
    <>
      {title !== undefined ? <span className="ge-tooltip__title">{title}</span> : null}
      {content}
      {items && items.length > 0 ? (
        <ul className="ge-tooltip__list">
          {items.map((item, i) => (
            <li key={i}>
              <span className="ge-tooltip__bullet" aria-hidden="true" />
              <span>{item}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/**
 * The tooltip bubble without the overlay machinery: for the gallery and for docs. Not interactive and not a
 * `role="tooltip"` (it describes nothing).
 */
export function TooltipBubble({ content, title, items }: Pick<TooltipProps, 'content' | 'title' | 'items'>) {
  const rich = title !== undefined || items !== undefined;
  return (
    <div className={`ge-tooltip ge-tooltip--static${rich ? ' ge-tooltip--rich' : ''}`} data-placement="top">
      <TooltipBody content={content} title={title} items={items} />
      <span className="ge-tooltip__static-arrow" aria-hidden="true" />
    </div>
  );
}

/** Wraps `trigger` in a {@link Tooltip} when a hint is given; returns it unchanged otherwise. */
export function withHint(trigger: ReactElement, hint: ReactNode | undefined, placement?: TooltipPlacement): ReactElement {
  if (hint === undefined || hint === null || hint === '') return trigger;
  return (
    <Tooltip content={hint} {...(placement ? { placement } : {})}>
      {trigger}
    </Tooltip>
  );
}
