import { useLayoutEffect, type ReactNode } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { withHint, type PressHint } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { WindowFrameService } from '../services/types';
import './window-frame.css';

/**
 * The window buttons of the desktop app on Windows and Linux (Window frame board). The window has no OS title bar and
 * no menu bar: the page header is the top edge of the window, and Minimize, Maximize / Restore down and Close sit at
 * its right end, 51 × 51 each, the full height of the header.
 *
 * Rendered once next to the screens (fixed to the top-right corner) when `system.windowFrame` exists. It sets
 * `data-window-frame="app"` on `<html>`, which turns the screens' top headers (`.ge-titlebar`) into drag areas and
 * keeps room for the buttons at their right end (window-frame.css).
 */
export function WindowControls() {
  const frame = useServices().system.windowFrame;
  useLayoutEffect(() => {
    if (!frame) return;
    const root = document.documentElement;
    root.dataset['windowFrame'] = 'app';
    return () => {
      delete root.dataset['windowFrame'];
    };
  }, [frame]);
  return frame ? <WindowButtons frame={frame} /> : null;
}

function WindowButtons({ frame }: { readonly frame: WindowFrameService }) {
  const { maximized, focused } = useObservable(frame.state);
  return (
    <div role="group" aria-label="Window" className={`ge-window-controls${focused ? '' : ' is-inactive'}`} data-testid="window-controls">
      <WindowButton label="Minimize" hint="Press to minimize the window" onPress={() => void frame.minimize()}>
        <path d="M0 5.5h10" />
      </WindowButton>
      <WindowButton
        label={maximized ? 'Restore down' : 'Maximize'}
        hint={maximized ? 'Press to restore the window to its size' : 'Press to maximize the window'}
        onPress={() => void frame.toggleMaximize()}
      >
        {maximized ? (
          <>
            <rect x="0.5" y="2.5" width="7" height="7" rx="1.2" />
            <path d="M2.5 2.5V1.8A1.3 1.3 0 0 1 3.8 0.5h4.4a1.3 1.3 0 0 1 1.3 1.3v4.4a1.3 1.3 0 0 1-1.3 1.3H7.5" />
          </>
        ) : (
          <rect x="0.5" y="0.5" width="9" height="9" rx="1.5" />
        )}
      </WindowButton>
      <WindowButton label="Close" hint="Press to close the window" close onPress={() => void frame.close()}>
        <path d="M0.5 0.5l9 9" />
        <path d="M9.5 0.5l-9 9" />
      </WindowButton>
    </div>
  );
}

function WindowButton({
  label,
  hint,
  close,
  onPress,
  children,
}: {
  readonly label: string;
  readonly hint: PressHint;
  readonly close?: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return withHint(
    <AriaButton aria-label={label} className={`ge-window-controls__button${close ? ' ge-window-controls__button--close' : ''}`} onPress={onPress}>
      {/* 10 px glyphs with a 1 px stroke (Window frame board). */}
      <svg
        width="10"
        height="10"
        viewBox="0 0 10 10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
        {...(close ? { strokeLinecap: 'round' as const } : {})}
        aria-hidden="true"
      >
        {children}
      </svg>
    </AriaButton>,
    hint,
    'bottom',
  );
}
