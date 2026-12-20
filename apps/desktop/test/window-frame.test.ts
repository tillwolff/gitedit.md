import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, Input } from 'electron';

const menus: unknown[] = [];

// `window-frame.ts` runs in Electron's main process: the application menu is recorded, windows are fakes.
vi.mock('electron', () => ({
  Menu: {
    setApplicationMenu: (m: unknown) => void menus.push(m),
    buildFromTemplate: (template: unknown) => ({ template }),
  },
}));

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
/** Runs the module as it runs on `platform` (the frame is chosen when it loads; shortcuts per key press). */
async function onPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
  vi.resetModules();
  return import('../src/main/window-frame');
}

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  menus.length = 0;
});

describe('window frame and application menu (Window frame board)', () => {
  it('draws its own frame without a menu bar on Windows and Linux, and keeps the macOS frame with its system menus', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      const m = await onPlatform(platform);
      expect(m.appWindowFrame).toBe(true);
      expect(m.windowFrameOptions()).toEqual({ titleBarStyle: 'hidden' });
      m.installApplicationMenu();
    }
    expect(menus).toEqual([null, null]);
    menus.length = 0;
    const mac = await onPlatform('darwin');
    expect(mac.appWindowFrame).toBe(false);
    expect(mac.windowFrameOptions()).toEqual({});
    mac.installApplicationMenu();
    // Cmd+Q, Cmd+C / V, Cmd+W and Cmd+M keep working through the app, Edit and Window menus.
    expect(menus).toEqual([{ template: [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }] }]);
  });
});

/** A window whose events the test fires; `destroyed` stands for a closed window. */
function fakeWindow() {
  const listeners = new Map<string, () => void>();
  const state = { maximized: false, focused: true, destroyed: false };
  const win = {
    on: (event: string, cb: () => void) => void listeners.set(event, cb),
    isMaximized: () => state.maximized,
    isFocused: () => state.focused,
    isDestroyed: () => state.destroyed,
  } as unknown as BrowserWindow;
  return { win, state, fire: (event: string) => listeners.get(event)?.() };
}

describe('window state for the app-drawn buttons', () => {
  it('tells the renderer when the window is maximized, restored, focused or blurred, never after it closed', async () => {
    const { watchWindowState, windowStateOf } = await onPlatform('win32');
    const { win, state, fire } = fakeWindow();
    expect(windowStateOf(win)).toEqual({ maximized: false, focused: true });
    const sent: unknown[] = [];
    watchWindowState(win, (s) => sent.push(s));
    state.maximized = true;
    fire('maximize');
    state.focused = false;
    fire('blur');
    state.maximized = false;
    fire('unmaximize');
    fire('leave-full-screen');
    expect(sent).toEqual([
      { maximized: true, focused: true },
      { maximized: true, focused: false },
      { maximized: false, focused: false },
      { maximized: false, focused: false },
    ]);
    state.destroyed = true;
    fire('focus');
    expect(sent).toHaveLength(4);
  });
});

/** A window that records what its keys did; `press` returns whether the key was taken from the page. */
function shortcutWindow() {
  let handler: ((e: { preventDefault(): void }, input: Input) => void) | undefined;
  const did: string[] = [];
  let zoom = 0;
  const win = {
    webContents: {
      on: (_event: 'before-input-event', cb: typeof handler) => void (handler = cb),
      toggleDevTools: () => void did.push('devtools'),
      reload: () => void did.push('reload'),
      getZoomLevel: () => zoom,
      setZoomLevel: (z: number) => void did.push(`zoom ${(zoom = z)}`),
    },
  } as unknown as BrowserWindow;
  const press = (key: string, o: Partial<Input> = {}) => {
    let taken = false;
    handler!({ preventDefault: () => void (taken = true) }, {
      type: 'keyDown',
      key,
      code: o.code ?? '',
      alt: false,
      control: false,
      meta: false,
      shift: false,
      ...o,
    } as Input);
    return taken;
  };
  return { win, did, press };
}

describe('window shortcuts Electron’s default menu handled', () => {
  it('zooms with Ctrl + = / - / 0 on Windows, within three steps each way', async () => {
    const { handleWindowShortcuts } = await onPlatform('win32');
    const { win, did, press } = shortcutWindow();
    handleWindowShortcuts(win, { dev: false });
    const ctrl = { control: true };
    for (let i = 0; i < 8; i++) expect(press('=', ctrl)).toBe(true);
    expect(did.at(-1)).toBe('zoom 3');
    expect(press('+', { ...ctrl, shift: true })).toBe(true);
    expect(did.at(-1)).toBe('zoom 3');
    expect(press('0', ctrl)).toBe(true);
    expect(did.at(-1)).toBe('zoom 0');
    for (let i = 0; i < 8; i++) press('-', ctrl);
    expect(did.at(-1)).toBe('zoom -3');
  });

  it('leaves every other key to the page: plain keys, Alt, key-up, Shift with - or 0, and Cmd on Windows', async () => {
    const { handleWindowShortcuts } = await onPlatform('win32');
    const { win, did, press } = shortcutWindow();
    handleWindowShortcuts(win, { dev: false });
    expect(press('=')).toBe(false);
    expect(press('=', { control: true, alt: true })).toBe(false);
    expect(press('=', { control: true, type: 'keyUp' })).toBe(false);
    expect(press('-', { control: true, shift: true })).toBe(false);
    expect(press('0', { control: true, shift: true })).toBe(false);
    expect(press('=', { meta: true })).toBe(false);
    expect(press('=', { control: true, meta: true })).toBe(false);
    expect(press('a', { control: true, code: 'KeyA' })).toBe(false);
    // The DevTools and reload only in dev: an installed app never opens them by a key.
    expect(press('F12', { code: 'F12' })).toBe(false);
    expect(press('I', { control: true, shift: true, code: 'KeyI' })).toBe(false);
    expect(press('r', { control: true, code: 'KeyR' })).toBe(false);
    expect(did).toEqual([]);
  });

  it('opens the DevTools with F12 or Ctrl+Shift+I and reloads with Ctrl+R in dev', async () => {
    const { handleWindowShortcuts } = await onPlatform('linux');
    const { win, did, press } = shortcutWindow();
    handleWindowShortcuts(win, { dev: true });
    expect(press('F12', { code: 'F12' })).toBe(true);
    expect(press('I', { control: true, shift: true, code: 'KeyI' })).toBe(true);
    expect(press('r', { control: true, code: 'KeyR' })).toBe(true);
    // Ctrl+Shift+R is no reload.
    expect(press('R', { control: true, shift: true, code: 'KeyR' })).toBe(false);
    expect(did).toEqual(['devtools', 'devtools', 'reload']);
  });

  it('uses Cmd instead of Ctrl on macOS', async () => {
    const { handleWindowShortcuts } = await onPlatform('darwin');
    const { win, did, press } = shortcutWindow();
    handleWindowShortcuts(win, { dev: true });
    expect(press('=', { meta: true })).toBe(true);
    expect(press('=', { control: true })).toBe(false);
    expect(press('=', { meta: true, control: true })).toBe(false);
    expect(press('i', { meta: true, shift: true, code: 'KeyI' })).toBe(true);
    expect(did).toEqual(['zoom 0.5', 'devtools']);
  });
});
