import type { CSSProperties, ReactNode } from 'react';
import { Switch as AriaSwitch, type SwitchProps as AriaSwitchProps } from 'react-aria-components';
import { cx } from './util';

export interface SwitchProps extends Omit<AriaSwitchProps, 'children' | 'className' | 'style'> {
  /**
   * Visible label after the switch. Without one, pass `aria-label` (the Settings rows: the row title names the
   * switch, e.g. "Save automatically").
   */
  readonly children?: ReactNode;
  readonly className?: string;
  readonly style?: CSSProperties;
}

/**
 * On/off switch (Settings board): a 40 × 24 track, radius 12, ink when on and grey (`--ge-border-dashed`) when off,
 * with an 18px knob in the inverse colour that slides 16px. Built on react-aria `Switch`: a native checkbox with
 * `role="switch"` (`aria-checked`), Space toggles, focus-visible ring on the track, `isDisabled` / `isReadOnly`.
 * Settings rows apply at once (`onChange`), there is no Save step.
 */
export function Switch({ children, className, style, ...rest }: SwitchProps) {
  return (
    <AriaSwitch {...rest} className={cx('ge-switch', className)} style={style}>
      <span className="ge-switch__track" aria-hidden="true">
        <span className="ge-switch__knob" />
      </span>
      {children !== undefined && children !== null ? <span className="ge-switch__label">{children}</span> : null}
    </AriaSwitch>
  );
}
