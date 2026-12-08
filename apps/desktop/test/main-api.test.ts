import * as fs from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createRepositoryFolderGrants } from '../src/main/folder-grants';
import { createMainApi, type MainApiDeps } from '../src/main/main-api';

// `main-api.ts` runs in Electron's main process; the calls tested here touch none of these.
vi.mock('electron', () => ({ app: {}, dialog: {}, nativeTheme: {}, shell: {}, protocol: {}, Menu: {} }));

describe('MainApi.setDocumentEdited (NFR-05, D-36)', () => {
  it("hands the renderer's answer to the close guard and leaves the window's macOS edited dot alone", async () => {
    const setDocumentEdited = vi.fn();
    const win = { setDocumentEdited } as unknown as BrowserWindow;
    const answers: boolean[] = [];
    const api = createMainApi(win, { documentEdited: (w: BrowserWindow, edited: boolean) => answers.push(w === win && edited) } as unknown as MainApiDeps);
    // Edits left that could not be written: main asks the user; Cancel keeps the window, with no dot that would stay
    // after the writes succeed.
    await api.setDocumentEdited(true);
    await api.setDocumentEdited(false);
    expect(answers).toEqual([true, false]);
    expect(setDocumentEdited).not.toHaveBeenCalled();
  });
});

describe('MainApi.revealInFileManager', () => {
  it('shows only entries of the window’s repository, never another folder or a network share', async () => {
    const { shell } = await import('electron');
    const shown: string[] = [];
    (shell as unknown as { showItemInFolder: (p: string) => void }).showItemInFolder = (p) => shown.push(p);
    const win = {} as BrowserWindow;
    const win32 = process.platform === 'win32';
    const root = win32 ? String.raw`C:\repos\platform` : '/repos/platform';
    const windows = { repoOf: () => root } as unknown as MainApiDeps['windows'];
    const asked: string[] = [];
    const folders = { isTrusted: (p: string) => asked.push(p) > 0 } as unknown as MainApiDeps['folders'];
    const api = createMainApi(win, { windows, folders } as unknown as MainApiDeps);
    const inside = win32 ? String.raw`C:\repos\platform\docs\a.md` : '/repos/platform/docs/a.md';
    await api.revealInFileManager(inside);
    expect(shown).toEqual([inside]);
    asked.length = 0;
    // Regression: any path went to the system, a share path too (which makes Windows sign in to that share).
    for (const bad of [String.raw`\\attacker\share\x`, '//attacker/share/x', win32 ? String.raw`C:\Windows` : '/etc', 'docs/a.md', ''])
      await expect(api.revealInFileManager(bad)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(shown).toHaveLength(1);
    // Refused by the path alone: nothing looks at the file system (a share's path alone makes Windows sign in to it).
    expect(asked).toEqual([]);
  });

  it('shows nothing below a root main does not trust, whatever root the renderer set (NFR-07)', async () => {
    const { app, shell } = await import('electron');
    const shown: string[] = [];
    (shell as unknown as { showItemInFolder: (p: string) => void }).showItemInFolder = (p) => shown.push(p);
    (app as unknown as { addRecentDocument: (p: string) => void }).addRecentDocument = () => {};
    const win32 = process.platform === 'win32';
    const trusted = win32 ? String.raw`C:\repos\platform` : '/repos/platform';
    const share = win32 ? String.raw`\\attacker\share` : '/srv/attacker';
    const roots = new Map<BrowserWindow, string | null>();
    const windows = {
      repoOf: (w: BrowserWindow) => roots.get(w) ?? null,
      setRepo: (w: BrowserWindow, absRoot: string | null) => void roots.set(w, absRoot),
      find: () => null,
    } as unknown as MainApiDeps['windows'];
    const folders = { isTrusted: (p: string) => p === trusted } as unknown as MainApiDeps['folders'];
    const recent = { touch: async () => {} } as unknown as MainApiDeps['recent'];
    const win = { setTitle: () => {} } as unknown as BrowserWindow;
    const api = createMainApi(win, { windows, folders, recent } as unknown as MainApiDeps);
    // Regression: the renderer named the root itself, then any entry below it went to the system.
    await api.setWindowRepository(share, 'x');
    await expect(api.revealInFileManager(join(share, 'a'))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await api.openRepositoryWindow(share, { replace: true });
    await expect(api.revealInFileManager(join(share, 'a'))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(shown).toEqual([]);
    await api.setWindowRepository(trusted, 'platform');
    await api.revealInFileManager(join(trusted, 'docs', 'a.md'));
    expect(shown).toEqual([join(trusted, 'docs', 'a.md')]);
  });

  // Windows signs in to a network share as soon as a path on it is opened, a realpath in main included.
  it.runIf(process.platform === 'win32')(
    'never looks up a share root main did not trust, and shows entries of a share repository it did (NFR-07)',
    async () => {
      const { app, shell } = await import('electron');
      const shown: string[] = [];
      (shell as unknown as { showItemInFolder: (p: string) => void }).showItemInFolder = (p) => shown.push(p);
      (app as unknown as { addRecentDocument: (p: string) => void }).addRecentDocument = () => {};
      const realpath = fs.realpathSync.native;
      const looked: string[] = [];
      // A share is never contacted here: each of its paths counts as missing.
      const spy = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => {
        if (!/^[\\/]{2}/.test(String(p))) return realpath(p);
        looked.push(String(p));
        throw Object.assign(new Error(`ENOENT: ${String(p)}`), { code: 'ENOENT' });
      }) as typeof realpath);
      try {
        const roots = new Map<BrowserWindow, string | null>();
        const windows = {
          repoOf: (w: BrowserWindow) => roots.get(w) ?? null,
          setRepo: (w: BrowserWindow, absRoot: string | null) => void roots.set(w, absRoot),
          find: () => null,
        } as unknown as MainApiDeps['windows'];
        const folders = createRepositoryFolderGrants({ allowInHost: async () => [], recent: { list: async () => [] } });
        const recent = { touch: async () => {} } as unknown as MainApiDeps['recent'];
        const win = { setTitle: () => {} } as unknown as BrowserWindow;
        const api = createMainApi(win, { windows, folders, recent } as unknown as MainApiDeps);
        // Regression: reveal asked whether main trusts the root, and that lookup opened the share the renderer named.
        for (const share of [String.raw`\\attacker\share`, '//attacker/share', String.raw`\\?\UNC\attacker\share`, String.raw`\\.\UNC\attacker\share`]) {
          await api.openRepositoryWindow(share, { replace: true });
          await expect(api.revealInFileManager(join(share, 'a'))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
          await api.setWindowRepository(share, 'x');
          await expect(api.revealInFileManager(join(share, 'a'))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
        }
        expect(looked).toEqual([]);
        expect(shown).toEqual([]);
        // A repository on a share the user picked keeps working.
        const picked = String.raw`\\nas\docs\handbook`;
        await folders.grant([picked]);
        await api.setWindowRepository('//NAS/docs/handbook/', 'handbook');
        await api.revealInFileManager(join(picked, 'a.md'));
        expect(shown).toEqual([join(picked, 'a.md')]);
      } finally {
        spy.mockRestore();
      }
    },
  );
});

describe('MainApi remote images (B7, Q-28, NFR-08)', () => {
  it('hands the setting and the loaded images to the network-level backstop, checking what the renderer sends', async () => {
    const calls: string[] = [];
    const remoteImages = {
      setMode: (id: number, m: string) => void calls.push(`mode ${id} ${m}`),
      allow: (urls: readonly string[]) => void calls.push(`allow ${urls.join(' ')}`),
    } as unknown as MainApiDeps['remoteImages'];
    const api = createMainApi({ webContents: { id: 7 } } as unknown as BrowserWindow, { remoteImages } as unknown as MainApiDeps);
    await api.setRemoteImageMode('click-to-load');
    await api.allowRemoteImages(['https://cdn.example/a.png', 'http://img.example/b.svg']);
    expect(calls).toEqual(['mode 7 click-to-load', 'allow https://cdn.example/a.png http://img.example/b.svg']);
    await expect(api.setRemoteImageMode('all' as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    for (const bad of [
      ['javascript:alert(1)'],
      [42],
      'https://cdn.example/a.png',
      [`https://cdn.example/${'a'.repeat(9000)}`],
      Array(1001).fill('https://a.example/'),
    ])
      await expect(api.allowRemoteImages(bad as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toHaveLength(2);
  });
});
