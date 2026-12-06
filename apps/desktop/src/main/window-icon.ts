/**
 * The window icon of each release channel and Windows taskbar theme (D-51).
 *
 * GitEdit.md's app icon is a black page on transparent, which almost disappears on a dark taskbar. Windows does not
 * switch the icons of an app installed outside the Store with the theme, so the running app's windows switch to the
 * inverted page themselves (`build/dark/`, copied to `dist/icons/dark/`) while the taskbar is dark. The taskbar follows Windows' own mode (`SystemUsesLightTheme`), not the app mode that
 * `nativeTheme` reports and the app's own theme setting overrides, so it is read from the registry.
 *
 * The shortcuts follow too, as far as Windows lets them: the installer gives the ones it creates the icon for the mode
 * at install time (build/installer.nsh), and the running app points its own shortcuts at the icon for the current mode
 * (`syncShortcutIcons`). The icons for that lie next to the app in `resources/icons/` (electron-builder.yml).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ReleaseChannel } from '../shared/constants';

/** Where Windows keeps the light/dark mode of the taskbar and Start (`SystemUsesLightTheme`) and of apps. */
export const PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

/**
 * Reads `reg query <PERSONALIZE_KEY> /v SystemUsesLightTheme` output: true when the taskbar is dark (0), false when it
 * is light, undefined when the value is missing (Windows 10 before version 1903 has none): then the icon stays as it is.
 */
export function parseTaskbarDark(stdout: string): boolean | undefined {
  const m = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
  return m ? Number.parseInt(m[1]!, 16) === 0 : undefined;
}

/** Whether Windows' taskbar is dark now; undefined off Windows or when it cannot be read. */
export function readTaskbarDark(): Promise<boolean | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined);
  const reg = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'reg.exe');
  return new Promise((resolve) => {
    execFile(reg, ['query', PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'], { windowsHide: true }, (err, stdout) => {
      resolve(err ? undefined : parseTaskbarDark(stdout));
    });
  });
}

/**
 * The window icon file for `channel` and the taskbar theme, searched in `dirs` (the built `dist/icons`, then `build/`
 * when running from the sources): `<channel dir>/dark/<name>` on a dark taskbar if there is one, else
 * `<channel dir>/<name>`. `icon.ico` on Windows, `icon.png` elsewhere; macOS takes no window icon.
 */
export function windowIconPath(
  dirs: readonly string[],
  channel: ReleaseChannel,
  taskbarDark: boolean,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (platform === 'darwin') return undefined;
  const name = platform === 'win32' ? 'icon.ico' : 'icon.png';
  const base = channel === 'beta' ? 'beta' : '';
  const candidates = taskbarDark ? [join(base, 'dark'), base] : [base];
  for (const sub of candidates)
    for (const dir of dirs) {
      const p = join(dir, sub, name);
      if (exists(p)) return p;
    }
  return undefined;
}

/** The parts of Electron's `shell` that read and change a Windows shortcut (`.lnk`). */
export interface ShortcutShell {
  readShortcutLink(path: string): { target: string; icon?: string; iconIndex?: number };
  writeShortcutLink(path: string, operation: 'update', options: { target: string; icon: string; iconIndex: number }): boolean;
}

/** Where the installer (and the user, by pinning) put this app's shortcuts: Start menu, desktop, taskbar. */
export function shortcutPaths(execPath: string, folders: { appData: string; desktop: string }): string[] {
  const name = `${basename(execPath).replace(/\.exe$/i, '')}.lnk`;
  return [
    join(folders.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', name),
    join(folders.desktop, name),
    join(folders.appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', name),
  ];
}

/**
 * Points this app's own shortcuts at the icon for the taskbar's theme (D-51): the dark twin (`darkIcon`, a file next to
 * the app, since a shortcut cannot point into app.asar) on a dark taskbar, else the icon in the executable. Only a
 * shortcut that exists and starts this executable is changed, and only when its icon differs. Returns the changed paths.
 * Explorer may show the new icon only after it refreshes (a pinned button often after the next sign-in).
 */
export function syncShortcutIcons(
  paths: readonly string[],
  execPath: string,
  darkIcon: string | undefined,
  taskbarDark: boolean,
  shell: ShortcutShell,
  exists: (path: string) => boolean = existsSync,
): string[] {
  const icon = taskbarDark && darkIcon && exists(darkIcon) ? darkIcon : execPath;
  const same = (a: string | undefined, b: string) => (a ?? '').toLowerCase() === b.toLowerCase();
  const changed: string[] = [];
  for (const path of paths) {
    if (!exists(path)) continue;
    let link: ReturnType<ShortcutShell['readShortcutLink']>;
    try {
      link = shell.readShortcutLink(path);
    } catch {
      continue; // not a shortcut Windows can read
    }
    if (!same(link.target, execPath)) continue;
    // The installer's shortcuts have no icon of their own (the executable's) or one of ours.
    if ((link.icon ? same(link.icon, icon) : icon === execPath) && (link.iconIndex ?? 0) === 0) continue;
    if (shell.writeShortcutLink(path, 'update', { target: link.target, icon, iconIndex: 0 })) changed.push(path);
  }
  return changed;
}
