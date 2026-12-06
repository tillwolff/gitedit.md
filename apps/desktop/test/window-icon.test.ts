import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTaskbarDark, shortcutPaths, syncShortcutIcons, windowIconPath, type ShortcutShell } from '../src/main/window-icon';

describe('window icon for the Windows taskbar theme (D-51)', () => {
  it('reads SystemUsesLightTheme from reg query output', () => {
    const out = (v: string) =>
      `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\r\n    SystemUsesLightTheme    REG_DWORD    ${v}\r\n\r\n`;
    expect(parseTaskbarDark(out('0x0'))).toBe(true);
    expect(parseTaskbarDark(out('0x1'))).toBe(false);
    expect(parseTaskbarDark('ERROR: The system was unable to find the specified registry key or value.')).toBeUndefined();
    expect(parseTaskbarDark('')).toBeUndefined();
  });

  it('takes the dark twin on a dark taskbar, else the channel icon, from the first folder that has it', () => {
    const files = new Set([
      join('dist', 'icon.ico'),
      join('dist', 'dark', 'icon.ico'),
      join('build', 'beta', 'icon.ico'),
      join('build', 'beta', 'dark', 'icon.ico'),
      join('dist', 'icon.png'),
    ]);
    const exists = (p: string) => files.has(p);
    const dirs = ['dist', 'build'];
    expect(windowIconPath(dirs, 'production', false, 'win32', exists)).toBe(join('dist', 'icon.ico'));
    expect(windowIconPath(dirs, 'production', true, 'win32', exists)).toBe(join('dist', 'dark', 'icon.ico'));
    expect(windowIconPath(dirs, 'beta', false, 'win32', exists)).toBe(join('build', 'beta', 'icon.ico'));
    expect(windowIconPath(dirs, 'beta', true, 'win32', exists)).toBe(join('build', 'beta', 'dark', 'icon.ico'));
    // No dark twin: the channel's own icon.
    expect(windowIconPath(dirs, 'production', true, 'linux', exists)).toBe(join('dist', 'icon.png'));
    expect(windowIconPath(dirs, 'production', false, 'darwin', exists)).toBeUndefined();
    expect(windowIconPath(dirs, 'beta', false, 'linux', exists)).toBeUndefined();
  });

  it('finds the Start menu, desktop and pinned taskbar shortcuts by the executable name', () => {
    const paths = shortcutPaths(join('C:', 'Apps', 'GitEdit.md Beta.exe'), { appData: 'R', desktop: 'D' });
    expect(paths).toEqual([
      join('R', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'GitEdit.md Beta.lnk'),
      join('D', 'GitEdit.md Beta.lnk'),
      join('R', 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', 'GitEdit.md Beta.lnk'),
    ]);
  });

  it("points only this app's own shortcuts at the icon for the theme, and only when it differs", () => {
    const exe = 'C:\\Apps\\GitEdit.md.exe';
    const dark = 'C:\\Apps\\resources\\icons\\dark\\icon.ico';
    const links = new Map<string, { target: string; icon?: string; iconIndex?: number }>([
      ['start.lnk', { target: exe }],
      ['desktop.lnk', { target: exe.toLowerCase(), icon: dark.toUpperCase(), iconIndex: 0 }],
      ['other.lnk', { target: 'C:\\Other\\app.exe' }],
    ]);
    const writes: string[] = [];
    const shell: ShortcutShell = {
      readShortcutLink: (p) => {
        const link = links.get(p);
        if (!link) throw new Error('not a shortcut');
        return link;
      },
      writeShortcutLink: (p, _op, options) => {
        writes.push(`${p}=${options.icon}`);
        links.set(p, { ...links.get(p)!, ...options });
        return true;
      },
    };
    const exists = (p: string) => links.has(p) || p === dark || p === 'broken.lnk';
    const paths = ['start.lnk', 'desktop.lnk', 'other.lnk', 'missing.lnk', 'broken.lnk'];
    // Dark: the installer's shortcut gets the dark icon; the one that has it already and another app's stay.
    expect(syncShortcutIcons(paths, exe, dark, true, shell, exists)).toEqual(['start.lnk']);
    expect(writes).toEqual([`start.lnk=${dark}`]);
    // Light: both go back to the executable's icon; a second run changes nothing.
    expect(syncShortcutIcons(paths, exe, dark, false, shell, exists)).toEqual(['start.lnk', 'desktop.lnk']);
    expect(syncShortcutIcons(paths, exe, dark, false, shell, exists)).toEqual([]);
    // No dark icon next to the app: nothing to switch to.
    expect(syncShortcutIcons(paths, exe, 'C:\\nowhere.ico', true, shell, exists)).toEqual([]);
  });

  it('ships the icons next to the app, and the installer picks the dark one on a dark taskbar', async () => {
    const yml = await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8');
    expect(yml).toMatch(/- from: dist\/icons\n\s+to: icons\n/);
    const nsh = await readFile(new URL('../build/installer.nsh', import.meta.url), 'utf8');
    expect(nsh).toContain('!macro customInstall');
    expect(nsh).toContain('"SystemUsesLightTheme"');
    expect(nsh).toContain('$INSTDIR\\resources\\icons\\dark\\icon.ico');
    expect(nsh).toContain('$INSTDIR\\resources\\icons\\beta\\dark\\icon.ico');
  });
});
