import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTaskbarDark, windowIconPath } from '../src/main/window-icon';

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
});
