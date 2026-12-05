/**
 * Window frame and application menu (Window frame board). Owner: desktop.
 *
 * - Windows and Linux: no OS title bar and no menu bar. The page header is the top edge of the window; the app draws
 *   the minimize / maximize / close buttons at its right end (`MainApi.minimizeWindow` & co.) and marks the empty parts
 *   of the header as drag areas. `titleBarStyle: 'hidden'` keeps the native resize borders, snapping and the
 *   double-click-to-maximize of drag areas.
 * - macOS keeps its frame with the traffic lights; its menu bar (outside the window) keeps the app, Edit and Window
 *   menus, so Cmd+Q, Cmd+C / V, Cmd+W and Cmd+M keep working.
 * - What Electron's default menu did with keys and the app still wants (zoom, and in dev the DevTools and reload) is
 *   handled per window in {@link handleWindowShortcuts}.
 */
import { Menu, type BrowserWindow, type BrowserWindowConstructorOptions, type Input } from 'electron';
import type { WindowState } from '@gitedit/platform-electron';
import { usesAppWindowFrame } from '../shared/constants';

/** Whether this platform's windows have the app-drawn frame. */
export const appWindowFrame = usesAppWindowFrame(process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux');

/** No menu bar on Windows and Linux; on macOS only the menus the system menu bar needs. */
export function installApplicationMenu(): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
}

/** `BrowserWindow` options for the frame. */
export function windowFrameOptions(): BrowserWindowConstructorOptions {
  return appWindowFrame ? { titleBarStyle: 'hidden' } : {};
}

export function windowStateOf(win: BrowserWindow): WindowState {
  return { maximized: win.isMaximized(), focused: win.isFocused() };
}

/** Calls `emit` with the new state whenever the window is maximized, restored, focused or blurred. */
export function watchWindowState(win: BrowserWindow, emit: (state: WindowState) => void): void {
  const send = () => {
    if (!win.isDestroyed()) emit(windowStateOf(win));
  };
  win.on('maximize', send);
  win.on('unmaximize', send);
  win.on('restore', send);
  win.on('focus', send);
  win.on('blur', send);
  win.on('enter-full-screen', send);
  win.on('leave-full-screen', send);
}

const ZOOM_STEP = 0.5;
const ZOOM_LIMIT = 3;

/**
 * Keys Electron's default menu handled: Ctrl/Cmd + `=` / `-` / `0` zoom the window; in dev F12 or Ctrl+Shift+I toggle
 * the DevTools and Ctrl/Cmd+R reloads.
 */
export function handleWindowShortcuts(win: BrowserWindow, o: { readonly dev: boolean }): void {
  const contents = win.webContents;
  contents.on('before-input-event', (event, input) => {
    const action = shortcutOf(input, o.dev);
    if (!action) return;
    event.preventDefault();
    if (action === 'devtools') contents.toggleDevTools();
    else if (action === 'reload') contents.reload();
    else {
      const level = action === 'zoom-reset' ? 0 : contents.getZoomLevel() + (action === 'zoom-in' ? ZOOM_STEP : -ZOOM_STEP);
      contents.setZoomLevel(Math.max(-ZOOM_LIMIT, Math.min(ZOOM_LIMIT, level)));
    }
  });
}

type Shortcut = 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'devtools' | 'reload';

function shortcutOf(input: Input, dev: boolean): Shortcut | null {
  if (input.type !== 'keyDown' || input.alt) return null;
  const mod = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
  if (dev && (input.key === 'F12' || (mod && input.shift && input.code === 'KeyI'))) return 'devtools';
  if (!mod) return null;
  if (dev && !input.shift && input.code === 'KeyR') return 'reload';
  if (input.key === '=' || input.key === '+') return 'zoom-in';
  if (input.shift) return null;
  if (input.key === '-') return 'zoom-out';
  if (input.key === '0') return 'zoom-reset';
  return null;
}
