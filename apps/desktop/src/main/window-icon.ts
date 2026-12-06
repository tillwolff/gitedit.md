/**
 * The window icon of each release channel and Windows taskbar theme (D-51).
 *
 * GitEdit.md's app icon is a black page on transparent, which almost disappears on a dark taskbar. Windows gives an app
 * installed outside the Store one icon for every theme (shortcuts, Start menu, a pinned taskbar button), so those keep
 * the black page; the running app's windows switch to the inverted page (`build/dark/`, copied to `dist/icons/dark/`)
 * while the taskbar is dark. The taskbar follows Windows' own mode (`SystemUsesLightTheme`), not the app mode that
 * `nativeTheme` reports and the app's own theme setting overrides, so it is read from the registry.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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
