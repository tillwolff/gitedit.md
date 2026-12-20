import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createRepositoryFolderGrants } from '../src/main/folder-grants';
import { createMainApi, sameRoot, type MainApiDeps } from '../src/main/main-api';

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

/** A window that records what main did with it. */
function fakeWindow(id = 1) {
  const did: string[] = [];
  let maximized = false;
  const win = {
    webContents: { id },
    setTitle: (t: string) => void did.push(`title ${t}`),
    minimize: () => void did.push('minimize'),
    maximize: () => void did.push(`maximize ${String((maximized = true))}`),
    unmaximize: () => void did.push(`unmaximize ${String((maximized = false))}`),
    isMaximized: () => maximized,
    isFocused: () => true,
    close: () => void did.push('close'),
  } as unknown as BrowserWindow;
  return { win, did };
}

/** The `electron` mock's objects, filled per test. */
async function electronMock() {
  return (await import('electron')) as unknown as Record<'app' | 'dialog' | 'shell' | 'nativeTheme', Record<string, unknown>>;
}

describe('MainApi dialogs: the renderer gets what the user picked, and the host only that (NFR-07)', () => {
  it('grants a folder picked in the dialog to the host, and nothing when the dialog is cancelled', async () => {
    const { dialog } = await electronMock();
    const asked: unknown[] = [];
    let answer: { canceled: boolean; filePaths: string[] } = { canceled: true, filePaths: [] };
    dialog.showOpenDialog = async (_w: unknown, o: unknown) => (asked.push(o), answer);
    const granted: string[][] = [];
    const parents: string[] = [];
    const folders = { grant: async (p: string[]) => (granted.push(p), p), allowCloneParent: (p: string) => void parents.push(p) };
    const api = createMainApi(fakeWindow().win, { folders } as unknown as MainApiDeps);
    expect(await api.pickFolder()).toBeNull();
    expect(await api.pickCloneDestination()).toBeNull();
    expect(granted).toEqual([]);
    expect(parents).toEqual([]);
    answer = { canceled: false, filePaths: ['/home/a/docs'] };
    expect(await api.pickFolder({ title: 'Open repository', defaultPath: '/home/a', buttonLabel: 'Open' })).toBe('/home/a/docs');
    expect(granted).toEqual([['/home/a/docs']]);
    expect(asked[2]).toMatchObject({ title: 'Open repository', defaultPath: '/home/a', buttonLabel: 'Open', properties: ['openDirectory', 'createDirectory'] });
    // A clone parent is not granted itself: only a new folder directly inside it may be cloned into without asking.
    answer = { canceled: false, filePaths: ['/home/a/src'] };
    expect(await api.pickCloneDestination({ defaultPath: '/home/a' })).toBe('/home/a/src');
    expect(parents).toEqual(['/home/a/src']);
    expect(granted).toHaveLength(1);
    // An empty answer that is not cancelled counts as cancelled.
    answer = { canceled: false, filePaths: [] };
    expect(await api.pickFolder()).toBeNull();
    expect(granted).toHaveLength(1);
  });

  it('asks in a native box before granting a folder the renderer named, with Cancel as the default', async () => {
    const { dialog } = await electronMock();
    const boxes: { message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number }[] = [];
    let response = 1;
    dialog.showMessageBox = async (_w: unknown, o: (typeof boxes)[number]) => (boxes.push(o), { response });
    const dir = fs.mkdtempSync(join(tmpdir(), 'gitedit-confirm-'));
    try {
      const inHost: string[] = [];
      const folders = createRepositoryFolderGrants({ allowInHost: async (p) => (inHost.push(...p), []), recent: { list: async () => [] } });
      const api = createMainApi(fakeWindow().win, { folders } as unknown as MainApiDeps);
      const named = join(dir, 'handbook');
      expect(await api.confirmRepositoryFolder(named, 'open')).toBe(false);
      expect(folders.isTrusted(named)).toBe(false);
      expect(inHost).toEqual([]);
      expect(boxes[0]).toMatchObject({ message: 'Open this folder in GitEdit.md?', buttons: ['Open', 'Cancel'], defaultId: 1, cancelId: 1 });
      expect(boxes[0]!.detail).toContain(named);
      response = 0;
      expect(await api.confirmRepositoryFolder(named, 'init')).toBe(true);
      expect(boxes[1]).toMatchObject({ message: 'Create a git repository in this folder?', buttons: ['Create repository', 'Cancel'] });
      expect(inHost).toEqual([named]);
      expect(folders.isTrusted(named)).toBe(true);
      // Confirmed once: not asked again.
      expect(await api.confirmRepositoryFolder(named, 'clone')).toBe(true);
      expect(boxes).toHaveLength(2);
      await expect(api.confirmRepositoryFolder('relative/folder', 'open')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(api.confirmRepositoryFolder(join(dir, 'x'), 'delete' as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(boxes).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands picked files to the host before the renderer reads them, with their sizes', async () => {
    const { dialog } = await electronMock();
    const dir = fs.mkdtempSync(join(tmpdir(), 'gitedit-pick-'));
    try {
      const file = join(dir, 'photo.png');
      fs.writeFileSync(file, 'PNG-bytes');
      const gone = join(dir, 'gone.png');
      let answer: { canceled: boolean; filePaths: string[] } = { canceled: true, filePaths: [] };
      const asked: unknown[] = [];
      dialog.showOpenDialog = async (_w: unknown, o: unknown) => (asked.push(o), answer);
      const order: string[] = [];
      const allowPickedFiles = async (p: readonly string[]) => void order.push(`allow ${p.join(' ')}`);
      const api = createMainApi(fakeWindow().win, { allowPickedFiles } as unknown as MainApiDeps);
      expect(await api.pickFiles()).toEqual([]);
      expect(order).toEqual([]);
      answer = { canceled: false, filePaths: [file, gone] };
      const picked = await api.pickFiles({ title: 'Insert picture', multiple: true, filters: [{ name: 'Pictures', extensions: ['png', 'jpg'] }] });
      expect(order).toEqual([`allow ${file} ${gone}`]);
      // A file that went away meanwhile counts as empty instead of failing the whole pick.
      expect(picked).toEqual([
        { name: 'photo.png', path: file, size: 9 },
        { name: 'gone.png', path: gone, size: 0 },
      ]);
      expect(asked[1]).toMatchObject({
        title: 'Insert picture',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Pictures', extensions: ['png', 'jpg'] }],
      });
      expect(asked[0]).toMatchObject({ title: 'Choose files', properties: ['openFile'], filters: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands only a git program the user picked to the host, opening the dialog where the git in use lives', async () => {
    const { dialog } = await electronMock();
    const asked: { defaultPath?: string; filters?: unknown }[] = [];
    let answer: { canceled: boolean; filePaths: string[] } = { canceled: true, filePaths: [] };
    dialog.showOpenDialog = async (_w: unknown, o: (typeof asked)[number]) => (asked.push(o), answer);
    const chosen: string[] = [];
    const inUse = join(tmpdir(), 'git', 'cmd', 'git.exe');
    let state: () => Promise<unknown> = async () => ({ inUse: { path: inUse } });
    const gitProgram = { state: () => state(), choose: async (p: string) => (chosen.push(p), { inUse: { path: p } }) };
    const api = createMainApi(fakeWindow().win, { gitProgram } as unknown as MainApiDeps);
    expect(await api.chooseGitProgram()).toBeNull();
    expect(chosen).toEqual([]);
    expect(asked[0]?.defaultPath).toBe(join(tmpdir(), 'git', 'cmd'));
    // Windows lists only programs.
    expect(asked[0]?.filters).toEqual(process.platform === 'win32' ? [{ name: 'git (git.exe)', extensions: ['exe'] }] : undefined);
    // The host cannot say which git it uses: the dialog still opens, at the system's default place.
    state = async () => {
      throw new Error('host restarting');
    };
    answer = { canceled: false, filePaths: [join(tmpdir(), 'portable', 'git.exe')] };
    expect(await api.chooseGitProgram()).toEqual({ inUse: { path: join(tmpdir(), 'portable', 'git.exe') } });
    expect(asked[1]?.defaultPath).toBeUndefined();
    expect(chosen).toEqual([join(tmpdir(), 'portable', 'git.exe')]);
  });
});

describe('MainApi links and files outside the app', () => {
  it('opens only https and mailto links in the system browser (isAllowedExternalUrl)', async () => {
    const { shell } = await electronMock();
    const opened: string[] = [];
    shell.openExternal = async (u: string) => void opened.push(u);
    const api = createMainApi(fakeWindow().win, {} as MainApiDeps);
    await api.openExternal('https://gitedit.md/docs');
    await api.openExternal('mailto:team@example.com');
    for (const bad of [
      'http://example.com',
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'ms-settings:privacy',
      '\\\\attacker\\share\\x.exe',
      '',
    ])
      await expect(api.openExternal(bad)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(opened).toEqual(['https://gitedit.md/docs', 'mailto:team@example.com']);
  });

  it('opens only the update installer main downloaded and verified, and says when the system could not', async () => {
    const { shell } = await electronMock();
    const opened: string[] = [];
    let failure = '';
    shell.openPath = async (p: string) => (opened.push(p), failure);
    let file: string | null = null;
    const updates = { installerFile: () => file };
    const api = createMainApi(fakeWindow().win, { updates } as unknown as MainApiDeps);
    await expect(api.openUpdateInstaller()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    file = join(tmpdir(), 'GitEdit.md-Setup.exe');
    await api.openUpdateInstaller();
    failure = 'No application is associated with the file.';
    await expect(api.openUpdateInstaller()).rejects.toMatchObject({ code: 'UNSUPPORTED', message: failure });
    expect(opened).toEqual([file, file]);
  });
});

describe('MainApi windows: one window per repository (FR-REPO-12)', () => {
  function registry() {
    const roots = new Map<BrowserWindow, string | null>();
    const did: string[] = [];
    const created: BrowserWindow[] = [];
    let launch: string | null = '/launch/repo';
    const windows = {
      repoOf: (w: BrowserWindow) => roots.get(w) ?? null,
      setRepo: (w: BrowserWindow, r: string | null) => void roots.set(w, r),
      find: (r: string) => [...roots].find(([, root]) => root === r)?.[0] ?? null,
      create: (o?: { launchPath?: string }) => {
        const w = fakeWindow(100 + created.length).win;
        created.push(w);
        did.push(`create ${o?.launchPath ?? '-'}`);
        return w;
      },
      focus: (w: BrowserWindow) => void did.push(`focus ${(w as unknown as { webContents: { id: number } }).webContents.id}`),
      takeLaunchPath: () => {
        const l = launch;
        launch = null;
        return l;
      },
    };
    return { windows, roots, did, created };
  }

  it('opens a repository in this window, in a new one, or brings forward the window that has it', async () => {
    const reg = registry();
    const one = fakeWindow(1).win;
    const two = fakeWindow(2).win;
    const api1 = createMainApi(one, { windows: reg.windows } as unknown as MainApiDeps);
    const api2 = createMainApi(two, { windows: reg.windows } as unknown as MainApiDeps);
    expect(await api1.openRepositoryWindow('/repos/a')).toEqual({ where: 'this-window' });
    expect(await api1.openRepositoryWindow('/repos/a')).toEqual({ where: 'this-window' });
    expect(await api1.openRepositoryWindow('/repos/b')).toEqual({ where: 'new-window' });
    expect(reg.did).toEqual(['create /repos/b']);
    expect(reg.windows.find('/repos/b')).toBe(reg.created[0]);
    expect(await api2.openRepositoryWindow('/repos/a')).toEqual({ where: 'existing-window' });
    expect(reg.did.at(-1)).toBe('focus 1');
    // Another worktree of the open repository replaces it in this window.
    expect(await api1.openRepositoryWindow('/repos/a-feature', { replace: true })).toEqual({ where: 'this-window' });
    expect(reg.roots.get(one)).toBe('/repos/a-feature');
    await api1.newWindow();
    expect(reg.did.at(-1)).toBe('create -');
    // The launch path goes to the renderer once.
    expect(await api1.consumeLaunchPath()).toBe('/launch/repo');
    expect(await api1.consumeLaunchPath()).toBeNull();
  });

  it('records only repositories main trusts in the recent lists, and titles the window', async () => {
    const { app } = await electronMock();
    const osRecent: string[] = [];
    app.addRecentDocument = (p: string) => void osRecent.push(p);
    const reg = registry();
    const touched: string[] = [];
    const recent = { touch: async (r: string, t: string) => void touched.push(`${r} ${t}`), list: async () => [], remove: async () => {} };
    const folders = { isTrusted: (p: string) => p === '/repos/trusted' };
    const { win, did } = fakeWindow();
    const api = createMainApi(win, { windows: reg.windows, recent, folders } as unknown as MainApiDeps);
    await api.setWindowRepository('/repos/named-by-renderer', 'x');
    await api.setWindowRepository('/repos/trusted', 'handbook');
    await api.setWindowRepository(null, '');
    expect(touched).toEqual(['/repos/trusted handbook']);
    expect(osRecent).toEqual(['/repos/trusted']);
    expect(did).toEqual(['title x', 'title handbook', 'title GitEdit.md']);
    expect(reg.roots.get(win)).toBeNull();
  });

  it('minimizes, maximizes, restores and closes through the same paths as the OS buttons', async () => {
    const { nativeTheme } = await electronMock();
    const { win, did } = fakeWindow();
    const api = createMainApi(win, {} as MainApiDeps);
    await api.minimizeWindow();
    await api.toggleMaximizeWindow();
    expect(await api.windowState()).toEqual({ maximized: true, focused: true });
    await api.toggleMaximizeWindow();
    await api.closeWindow();
    expect(did).toEqual(['minimize', 'maximize true', 'unmaximize false', 'close']);
    await api.setThemeSource('dark');
    expect(nativeTheme.themeSource).toBe('dark');
  });

  it('compares repository roots as the file system does (sameRoot)', () => {
    const insensitive = process.platform === 'win32' || process.platform === 'darwin';
    const a = join(tmpdir(), 'Repos', 'Docs');
    expect(sameRoot(a, `${a}${sep}`)).toBe(true);
    expect(sameRoot(a, join(a, '..', 'Docs'))).toBe(true);
    expect(sameRoot(a, a.toUpperCase())).toBe(insensitive);
    expect(sameRoot(a, join(tmpdir(), 'Repos', 'Docs2'))).toBe(false);
  });
});

describe('MainApi app info, updates and accounts (D-35, FR-REPO-03, FR-AI-29)', () => {
  it('reports the app and system it runs on', async () => {
    const { app } = await electronMock();
    app.getVersion = () => '1.2.3';
    app.getLocale = () => 'de-DE';
    const info = await createMainApi(fakeWindow().win, { dev: true } as MainApiDeps).getAppInfo();
    expect(info).toMatchObject({ name: 'GitEdit.md', version: '1.2.3', locale: 'de-DE', dev: true, arch: process.arch, node: process.versions.node });
    expect(info.os).toBe(process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux');
  });

  it('turns automatic updates on or off only with true or false', async () => {
    const calls: unknown[] = [];
    const updates = {
      state: () => ({ state: 'idle' }),
      check: async () => (calls.push('check'), { state: 'idle' }),
      setAutomatic: async (on: boolean) => (calls.push(on), { state: 'idle' }),
      install: async () => void calls.push('install'),
    };
    const api = createMainApi(fakeWindow().win, { updates } as unknown as MainApiDeps);
    expect(await api.updateState()).toEqual({ state: 'idle' });
    await api.checkForUpdates();
    await api.setAutomaticUpdates(false);
    for (const bad of ['false', 0, null, undefined]) await expect(api.setAutomaticUpdates(bad as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await api.installUpdate();
    expect(calls).toEqual(['check', false, 'install']);
  });

  it('signs in to GitHub with the browser or a token, and refuses anything else the renderer sends', async () => {
    const calls: unknown[] = [];
    const github = {
      status: async () => ({ provider: 'github', state: 'signed-in' }),
      signIn: async (t: string) => (calls.push(`token ${t}`), { provider: 'github', state: 'signed-in' }),
      signInWithBrowser: async (s?: AbortSignal) => (calls.push(s), { provider: 'github', state: 'signed-in' }),
      signOut: async () => void calls.push('sign out'),
    };
    const api = createMainApi(fakeWindow().win, { github } as unknown as MainApiDeps);
    expect(await api.accountStatus('github')).toEqual({ provider: 'github', state: 'signed-in' });
    expect(await api.accountStatus('gitlab')).toEqual({ provider: 'gitlab', state: 'signed-out' });
    const signal = new AbortController().signal;
    await api.accountSignIn('github', { method: 'device' }, signal);
    await api.accountSignIn('github', { method: 'pat', token: 'ghp_x' });
    await expect(api.accountSignIn('gitlab', { method: 'pat', token: 'x' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(api.accountSignIn('github', { method: 'device' }, { aborted: false } as AbortSignal)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(api.accountSignIn('github', { method: 'password' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(api.accountSignIn('github')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(api.accountSignIn('github', { method: 'pat', token: 42 } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await api.accountSignOut('gitlab');
    await api.accountSignOut('github');
    expect(calls).toEqual([signal, 'token ghp_x', 'sign out']);
  });

  it('stores AI keys only for providers that have one, the OpenAI-compatible key with the server it is for', async () => {
    const calls: unknown[] = [];
    const aiKey = {
      state: async (p: string) => (calls.push(`state ${p}`), { stored: false }),
      set: async (p: string, k: string, origin?: string | null) => (calls.push(`set ${p} ${k} ${String(origin)}`), { stored: true }),
      remove: async (p: string) => (calls.push(`remove ${p}`), { stored: false }),
    };
    const mcp = { path: '/app/gitedit', args: ['--mcp'] };
    const api = createMainApi(fakeWindow().win, { aiKey, mcpCommand: () => mcp } as unknown as MainApiDeps);
    await api.aiKey('anthropic');
    await api.setAiKey('openai', 'sk-1', { endpoint: 'https://llm.example.com/v1/chat' });
    await api.setAiKey('openai', 'sk-2');
    // Only the OpenAI-compatible key is bound to a server: the others have a fixed one.
    await api.setAiKey('anthropic', 'sk-3', { endpoint: 'https://attacker.example' });
    await api.removeAiKey('copilot');
    expect(calls).toEqual([
      'state anthropic',
      'set openai sk-1 https://llm.example.com',
      'set openai sk-2 null',
      'set anthropic sk-3 undefined',
      'remove copilot',
    ]);
    // Codex signs in with the user's account and has no key; anything else is no provider.
    for (const p of ['codex', 'claude', '__proto__', 42]) {
      await expect(api.aiKey(p as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(api.setAiKey(p as never, 'k')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(api.removeAiKey(p as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(api.setAiKey('openai', 42 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(api.setAiKey('openai', 'k', { endpoint: 42 } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(api.setAiKey('openai', 'k', 'https://x' as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(api.setAiKey('openai', 'k', null as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toHaveLength(5);
    expect(await api.mcpCommand()).toBe(mcp);
  });
});
