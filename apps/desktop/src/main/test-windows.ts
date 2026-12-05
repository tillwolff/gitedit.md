import type { BrowserWindowConstructorOptions } from 'electron';

/**
 * e2e only: `GITEDIT_TEST_HIDDEN_WINDOWS=1` in the environment of an unpackaged build keeps the app out of the way of
 * whoever runs the tests (apps/e2e sets it for every launch; `GITEDIT_E2E_SHOW=1` there shows the windows again).
 * Windows open off screen, without taking the focus and without a taskbar button, and never ask for the focus later.
 * They still count as visible to Chromium (its native occlusion tracking is off, nothing is throttled), so pages
 * render, animate and take screenshots as on screen. Packaged builds ignore it.
 */
export const TEST_HIDDEN_WINDOWS_ENV = 'GITEDIT_TEST_HIDDEN_WINDOWS';

export function testWindowsHidden(o: { readonly packaged: boolean; readonly env: NodeJS.ProcessEnv }): boolean {
  return !o.packaged && o.env[TEST_HIDDEN_WINDOWS_ENV] === '1';
}

/** What a new window gets while windows are hidden for tests (its `webPreferences` add `backgroundThrottling: false`). */
export const HIDDEN_WINDOW_OPTIONS: BrowserWindowConstructorOptions = { x: -32000, y: -32000, skipTaskbar: true };
