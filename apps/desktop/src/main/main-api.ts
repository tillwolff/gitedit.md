import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, normalize, relative } from 'node:path';
import { app, dialog, nativeTheme, shell, type BrowserWindow } from 'electron';
import { GitEditError } from '@gitedit/platform';
import { createPingHandler } from '@gitedit/rpc';
import type { AiKeyProviderWire, GitProgramState, MainApi, RepositoryFolderPurpose, UpdateState } from '@gitedit/platform-electron';
import { openExternalSafely, type RemoteImageBackstop } from '@gitedit/platform-electron/main';
import type { RepositoryFolderGrants } from './folder-grants';
import type { RecentRepositoryStore } from './recent';
import { endpointOrigin } from '@gitedit/ai';
import { openRepositoryFile } from './repo-files';
import { createWindowDocuments } from './documents';
import { windowStateOf } from './window-frame';
import type { AiKeyStore } from './ai-key';
import type { GitHubAccountStore } from './github-account';

/** Window registry for the one-window-per-repository rule (FR-REPO-12). */
export interface WindowRegistry {
  repoOf(win: BrowserWindow): string | null;
  setRepo(win: BrowserWindow, absRoot: string | null): void;
  find(absRoot: string): BrowserWindow | null;
  /** Opens a window; `launchPath` is handed to its renderer through `consumeLaunchPath()`. */
  create(o?: { launchPath?: string }): BrowserWindow;
  /** Takes the pending launch path of a window (once). */
  takeLaunchPath(win: BrowserWindow): string | null;
  /** Brings a window to the front (restored when minimized; never while windows are hidden for tests). */
  focus(win: BrowserWindow): void;
}

export interface MainApiDeps {
  readonly windows: WindowRegistry;
  readonly dev: boolean;
  readonly recent: RecentRepositoryStore;
  /** Lets the host read files the user picked (HostMainApi.allowPickedFiles). */
  readonly allowPickedFiles: (absPaths: readonly string[]) => Promise<void>;
  /** Repository folders main trusts and grants to the host (NFR-07; shared by every window). */
  readonly folders: RepositoryFolderGrants;
  /**
   * The close guard learns that the window wrote its pending edits (`before-close` flow, D-36): `false` when all are
   * written, `true` when some could not be (main then asks the user; `close-guard.ts`).
   */
  readonly documentEdited?: (win: BrowserWindow, edited: boolean) => void;
  /**
   * The git program in the host (Settings > Git): its state (`HostApi.gitProgram`), and a file the user picked in
   * main's dialog for the host to check and keep (`HostMainApi.setGitProgram`, main-only).
   */
  readonly gitProgram: { state(): Promise<GitProgramState>; choose(absPath: string): Promise<GitProgramState> };
  /** The AI provider's API key (FR-AI-29; `ai-key.ts`). */
  readonly aiKey: AiKeyStore;
  /** The GitHub sign-in with a personal access token (FR-REPO-03; `github-account.ts`). */
  readonly github: GitHubAccountStore;
  /** The command AI tools start (FR-AI-39). */
  readonly mcpCommand: () => { path: string; args: string[] } | null;
  /** The updater (`updater.ts`, D-35), shared by every window. */
  readonly updates: MainUpdates;
  /** The network-level backstop of "Images from other websites: Click to load" (B7), shared by every window. */
  readonly remoteImages?: RemoteImageBackstop;
}

/** {@link MainApi.allowRemoteImages}: at most this many URLs per call, each at most this long. */
export const MAX_REMOTE_IMAGE_URLS = 1000;
export const MAX_REMOTE_IMAGE_URL_LENGTH = 8192;

/** What the windows may ask of the updater (MainApi v7). */
export interface MainUpdates {
  state(): UpdateState;
  check(): Promise<UpdateState>;
  setAutomatic(on: boolean): Promise<UpdateState>;
  install(): Promise<void>;
  /** The verified installer on disk, or `null`. */
  installerFile(): string | null;
}

/** Path comparison of the one-window-per-repository rule (case-insensitive on Windows and macOS). */
export function sameRoot(a: string, b: string): boolean {
  const na = normalize(a).replace(/[\\/]+$/, '');
  const nb = normalize(b).replace(/[\\/]+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

const CONFIRM_TEXT: Record<RepositoryFolderPurpose, { readonly message: string; readonly button: string }> = {
  open: { message: 'Open this folder in GitEdit.md?', button: 'Open' },
  init: { message: 'Create a git repository in this folder?', button: 'Create repository' },
  clone: { message: 'Clone the repository into this folder?', button: 'Clone' },
};

/**
 * The MainApi for one window (owner: desktop). Dialogs, shell, windows, theme, recent repositories, the git program's
 * file dialog, opening the repository's checks files (`repo-files.ts`), updates (D-35), print and export
 * (`documents.ts`, FR-MD-13). Accounts are deferred.
 */
export function createMainApi(win: BrowserWindow, deps: MainApiDeps): MainApi {
  const { windows, dev, recent, folders } = deps;
  /** The native confirmation for a repository folder the renderer named (NFR-07): Cancel is the default button. */
  const askForFolder = async (absPath: string, purpose: RepositoryFolderPurpose) => {
    const text = CONFIRM_TEXT[purpose];
    const r = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'GitEdit.md',
      message: text.message,
      detail: `${absPath}\n\nGitEdit.md will be able to read and change the files in this folder.`,
      buttons: [text.button, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    return r.response === 0;
  };
  const documents = createWindowDocuments(win);
  const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
  return {
    ...createPingHandler('main'),
    async getAppInfo() {
      return {
        name: 'GitEdit.md',
        version: app.getVersion(),
        os: platform,
        arch: process.arch,
        electron: process.versions.electron ?? '',
        chrome: process.versions.chrome ?? '',
        node: process.versions.node,
        locale: app.getLocale(),
        dev,
      };
    },
    async pickFolder(o) {
      const r = await dialog.showOpenDialog(win, {
        title: o?.title ?? 'Open folder',
        properties: ['openDirectory', 'createDirectory'],
        ...(o?.defaultPath ? { defaultPath: o.defaultPath } : {}),
        ...(o?.buttonLabel ? { buttonLabel: o.buttonLabel } : {}),
      });
      const picked = r.canceled ? null : (r.filePaths[0] ?? null);
      // The user chose it in a native dialog: the host may open or initialize it (NFR-07).
      if (picked) await folders.grant([picked]);
      return picked;
    },
    async pickCloneDestination(o) {
      const r = await dialog.showOpenDialog(win, {
        title: 'Choose where to clone the repository',
        buttonLabel: 'Choose folder',
        properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
        ...(o?.defaultPath ? { defaultPath: o.defaultPath } : {}),
      });
      const parent = r.canceled ? null : (r.filePaths[0] ?? null);
      // A new folder directly inside the picked parent may be cloned into without asking again (NFR-07).
      if (parent) folders.allowCloneParent(parent);
      return parent;
    },
    confirmRepositoryFolder: (absPath, purpose) => folders.confirm(absPath, purpose, askForFolder),
    async chooseGitProgram() {
      // Opens where the git in use lives. The renderer names no path: only a file picked here reaches the host.
      const inUse = await deps.gitProgram.state().then(
        (s) => s.inUse?.path ?? null,
        () => null,
      );
      const r = await dialog.showOpenDialog(win, {
        title: 'Choose the git program',
        buttonLabel: 'Choose',
        properties: ['openFile', 'dontAddToRecent', 'showHiddenFiles', 'treatPackageAsDirectory'],
        ...(process.platform === 'win32' ? { filters: [{ name: 'git (git.exe)', extensions: ['exe'] }] } : {}),
        ...(inUse ? { defaultPath: dirname(inUse) } : {}),
      });
      const picked = r.canceled ? null : (r.filePaths[0] ?? null);
      if (!picked) return null;
      // The host checks it (named git, runs as git, new enough) before it keeps or uses anything.
      return deps.gitProgram.choose(picked);
    },
    async pickFiles(o) {
      const r = await dialog.showOpenDialog(win, {
        title: o?.title ?? 'Choose files',
        properties: o?.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
        filters: (o?.filters ?? []).map((f) => ({ name: f.name, extensions: [...f.extensions] })),
      });
      if (r.canceled) return [];
      await deps.allowPickedFiles(r.filePaths);
      return Promise.all(
        r.filePaths.map(async (p) => ({
          name: basename(p),
          path: p,
          size: await stat(p).then(
            (s) => s.size,
            () => 0,
          ),
        })),
      );
    },
    openExternal: (url) => openExternalSafely(url),
    // Only an entry of this window's repository, and only when main trusts that root (NFR-07): the renderer sets the
    // root itself (`setWindowRepository`), so it names no other place. A path outside the root is refused by its text,
    // and a root on a network share only counts when main trusted that very spelling: it is not looked up otherwise
    // (on Windows a share's path alone makes the system sign in to it; `RepositoryFolderGrants.isTrusted`).
    async revealInFileManager(absPath) {
      const root = windows.repoOf(win);
      const p = typeof absPath === 'string' && absPath ? normalize(absPath) : '';
      const rel = root && p && isAbsolute(p) ? relative(normalize(root), p) : null;
      if (!root || rel === null || rel.startsWith('..') || isAbsolute(rel) || !folders.isTrusted(root))
        throw new GitEditError('PERMISSION_DENIED', 'Only files and folders of the open repository can be shown in the file manager.');
      shell.showItemInFolder(p);
    },
    // Settings > Checks "Open file": the renderer names one of two files; the path comes from this window's trusted root.
    openRepositoryFile: (file) =>
      openRepositoryFile(file, {
        repoRoot: () => windows.repoOf(win),
        isTrusted: (absRoot) => folders.isTrusted(absRoot),
        // Looked up per call (the e2e suite replaces it to record the call instead of starting an editor).
        openPath: (absPath) => shell.openPath(absPath),
      }),
    async openRepositoryWindow(absRoot, o) {
      const existing = windows.find(absRoot);
      if (existing && existing !== win) {
        windows.focus(existing);
        return { where: 'existing-window' };
      }
      // `replace` (another worktree of the open repository): this window's renderer closes its repository and opens this one.
      if (!windows.repoOf(win) || existing === win || o?.replace === true) {
        windows.setRepo(win, absRoot);
        return { where: 'this-window' };
      }
      const next = windows.create({ launchPath: absRoot });
      windows.setRepo(next, absRoot);
      return { where: 'new-window' };
    },
    async setWindowRepository(absRoot, title) {
      windows.setRepo(win, absRoot);
      win.setTitle(title || 'GitEdit.md');
      // Main's recent list is a trusted source for opening, so it only records folders main granted (NFR-07).
      if (absRoot && folders.isTrusted(absRoot)) {
        await recent.touch(absRoot, title);
        app.addRecentDocument(absRoot);
      }
    },
    recentRepositories: () => recent.list(),
    forgetRecentRepository: (absRoot) => recent.remove(absRoot),
    async consumeLaunchPath() {
      return windows.takeLaunchPath(win);
    },
    async setDocumentEdited(edited) {
      // Only the close guard's answer: no macOS "edited" dot (D-36), which would stay after the writes succeed.
      deps.documentEdited?.(win, edited);
    },
    async setThemeSource(theme) {
      nativeTheme.themeSource = theme;
    },
    async setRemoteImageMode(mode) {
      if (mode !== 'load' && mode !== 'click-to-load') throw new GitEditError('INVALID_ARGUMENT', 'setRemoteImageMode takes "load" or "click-to-load".');
      deps.remoteImages?.setMode(win.webContents.id, mode);
    },
    async allowRemoteImages(urls) {
      const valid =
        Array.isArray(urls) &&
        urls.length <= MAX_REMOTE_IMAGE_URLS &&
        urls.every((u: unknown) => typeof u === 'string' && u.length <= MAX_REMOTE_IMAGE_URL_LENGTH && /^https?:/i.test(u));
      if (!valid) throw new GitEditError('INVALID_ARGUMENT', `allowRemoteImages takes at most ${MAX_REMOTE_IMAGE_URLS} http(s) URLs.`);
      deps.remoteImages?.allow(urls);
    },
    async newWindow() {
      windows.create();
    },
    async windowState() {
      return windowStateOf(win);
    },
    async minimizeWindow() {
      win.minimize();
    },
    async toggleMaximizeWindow() {
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    },
    async closeWindow() {
      // Same path as the OS close button: the close guard writes pending edits first (NFR-05, D-36).
      win.close();
    },
    updateState: async () => deps.updates.state(),
    checkForUpdates: () => deps.updates.check(),
    async setAutomaticUpdates(on) {
      if (typeof on !== 'boolean') throw new GitEditError('INVALID_ARGUMENT', 'setAutomaticUpdates takes true or false.');
      return deps.updates.setAutomatic(on);
    },
    installUpdate: () => deps.updates.install(),
    async openUpdateInstaller() {
      // Only the file main downloaded and verified; the renderer names nothing.
      const file = deps.updates.installerFile();
      if (!file) throw new GitEditError('NOT_FOUND', 'No downloaded update to open.');
      const failure = await shell.openPath(file);
      if (failure) throw new GitEditError('UNSUPPORTED', failure);
    },
    // FR-REPO-03: GitHub in the browser (device flow, F3) or with a personal access token; the token stays in main and
    // the host, the renderer gets the state.
    async accountStatus(provider) {
      return provider === 'github' ? deps.github.status() : { provider: String(provider), state: 'signed-out' };
    },
    async accountSignIn(provider, o, signal) {
      if (provider !== 'github') throw new GitEditError('UNSUPPORTED', 'Only GitHub accounts can be signed in to.');
      if (signal !== undefined && !(signal instanceof AbortSignal)) throw new GitEditError('INVALID_ARGUMENT', 'accountSignIn takes an AbortSignal last.');
      if (o?.method === 'device') return deps.github.signInWithBrowser(signal);
      if (o?.method !== 'pat') throw new GitEditError('INVALID_ARGUMENT', 'Sign in with the browser or a personal access token.');
      if (typeof o.token !== 'string') throw new GitEditError('INVALID_ARGUMENT', 'Paste a GitHub personal access token.');
      return deps.github.signIn(o.token);
    },
    // AI (FR-AI-29, FR-AI-39, D-42): each key goes to main's keychain store and on to the host, never back to a renderer.
    // GitHub Copilot's key is the user's GitHub token (D-42); Codex has none (the user's account) and is refused as a
    // rejection, like any other.
    aiKey: async (provider) => deps.aiKey.state(keyProvider(provider)),
    async setAiKey(provider, key, o) {
      const p = keyProvider(provider);
      if (typeof key !== 'string') throw new GitEditError('INVALID_ARGUMENT', 'Enter an API key.');
      if (o !== undefined && (typeof o !== 'object' || o === null || (o.endpoint !== undefined && typeof o.endpoint !== 'string')))
        throw new GitEditError('INVALID_ARGUMENT', 'setAiKey takes the endpoint as text.');
      // The OpenAI-compatible key goes only to the server of the endpoint it is saved with (`host/ai-key-origin.ts`).
      return deps.aiKey.set(p, key, p === 'openai' ? endpointOrigin(o?.endpoint) : undefined);
    },
    removeAiKey: async (provider) => deps.aiKey.remove(keyProvider(provider)),
    mcpCommand: async () => deps.mcpCommand(),
    // Print and export (FR-MD-13): main's Save dialog and the files it writes; the renderer never names a path.
    chooseExportFile: (o) => documents.chooseExportFile(o),
    writeExportFile: (id, doc, signal) => documents.writeExportFile(id, doc, signal),
    printDocument: (doc, signal) => documents.printDocument(doc, signal),
    async accountSignOut(provider) {
      if (provider === 'github') await deps.github.signOut();
    },
  };
}

/** A key provider named by a renderer (anything else is refused). */
function keyProvider(v: unknown): AiKeyProviderWire {
  if (v === 'anthropic' || v === 'openai' || v === 'copilot') return v;
  throw new GitEditError('INVALID_ARGUMENT', 'This AI provider has no API key.');
}
