/**
 * Electron main process (IMPLEMENTATION 2.3, 3.1, 3.11). Owner: desktop.
 *
 * - Askpass client mode first (packaged builds: git's askpass launcher re-enters this binary; see askpass-client.ts).
 * - Single-instance lock; one window per repository (a second launch with a folder focuses or opens a window).
 * - Sandboxed renderer: `sandbox`, `contextIsolation`, no `nodeIntegration`; the preload only hands over ports.
 * - `app://gitedit/` serves the built renderer with the strict CSP (Trusted Types); in dev the Vite dev server is
 *   loaded and an equivalent CSP header is injected.
 * - `gitedit-asset://<repoId>/<rev|worktree>/<path>` serves repository assets through the host (working tree or any
 *   revision), `gitedit-render://mermaid/` the Mermaid sandbox built with `@gitedit/render`'s `sandboxViteConfig`,
 *   `gitedit-drawio://app/<version>/` the bundled draw.io webapp (D-17; `dist/drawio`, in dev the fetched folder).
 * - The host utilityProcess (fs, watcher, git) is started once; main keeps its own connection to it (asset reads,
 *   picked-file and repository-folder grants, the git program picked in Settings; the host asks main for
 *   `shell.trashItem`) and brokers
 *   `MessageChannelMain` ports per window and worker. Folder arguments (first launch, second instance) are trusted
 *   repository folders (NFR-07, `folder-grants.ts`).
 * - No menu bar and no OS title bar on Windows and Linux: the app draws the window buttons in its page header
 *   (`window-frame.ts`).
 * - Navigation and `window.open` are blocked; external URLs go through the https/mailto allow-list; sandbox frames
 *   have no network; permissions are denied; spellcheck dictionaries are never downloaded.
 * - Updates (D-35, `updater.ts`): electron-updater checks the website's `/updates/`, downloads and verifies newer
 *   versions and installs them on request (`installUpdate`), after the windows wrote their pending edits.
 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  MessageChannelMain,
  nativeTheme,
  net,
  powerMonitor,
  safeStorage,
  session,
  shell,
  utilityProcess,
  type IpcMainEvent,
  type UtilityProcess,
  type WebContents,
} from 'electron';
import { autoUpdater } from 'electron-updater';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DRAWIO_VERSION } from '@gitedit/drawio';
import { GitEditError } from '@gitedit/platform';
import { createRpc, fromElectronPort, type Rpc } from '@gitedit/rpc';
import {
  APP_ORIGIN,
  IPC,
  buildRendererCsp,
  originOf,
  type HostMainApi,
  type HostMainPortMessage,
  type HostPortMessage,
  type MainEvents,
  type MainForHostApi,
  type PortPurpose,
} from '@gitedit/platform-electron';
import {
  blockSpellcheckDownloads,
  createRemoteImageBackstop,
  denyPermissions,
  handleAppProtocol,
  handleAssetProtocol,
  handleDrawioProtocol,
  handleRenderProtocol,
  hardenWebContents,
  registerPrivilegedSchemes,
  restrictNetwork,
} from '@gitedit/platform-electron/main';
import {
  appIdFor,
  ARG_DEV,
  ARG_MCP,
  ARG_VERSION,
  DEV_DRAWIO_DIR_ENV,
  DEV_SERVER_ENV,
  installerDownloadUrl,
  releaseChannelOf,
  STORE_APP_USER_MODEL_ID,
  STORE_EXECUTION_ALIAS,
  WEBSITE_URL,
  type InstallerDownload,
} from '../shared/constants';
import { bundledGitDir, hostEnv, isHostWritesMessage } from '../host/host-env';
import { createAiKeyStore, settingsFileIn } from './ai-key';
import { createGitHubAccountStore } from './github-account';
import { gitHubApp, testGitHubOrigin } from './github-app';
import { askpassInvocation, runAskpassClient } from './askpass-client';
import { HOST_LOSS_WAIT_MS, PICKED_FILES_PER_CALL, createRestartBudget, inChunks } from './host-restart';
import { CLOSE_FLUSH_MS, SAVING_CHANGES_BOX, UNSAVED_CHANGES_BOX, createCloseGuard, createWriteActivity, stopHostForQuit } from './close-guard';
import { HIDDEN_WINDOW_OPTIONS, testWindowsHidden } from './test-windows';
import { createRepositoryFolderGrants } from './folder-grants';
import { createMainApi, sameRoot, type MainUpdates, type WindowRegistry } from './main-api';
import { createRecentRepositoryStore } from './recent';
import { cachedBlockmapPath, createUpdater, forgetInstallationId, withoutInstallationId, type UnsupportedReason, type Updater } from './updater';
import { handleWindowShortcuts, installApplicationMenu, watchWindowState, windowFrameOptions } from './window-frame';
import { readTaskbarDark, shortcutPaths, syncShortcutIcons, windowIconPath } from './window-icon';

const here = dirname(fileURLToPath(import.meta.url));
const devUrl = process.env[DEV_SERVER_ENV];
const dev = devUrl !== undefined && devUrl !== '';
/** e2e: the app opens its windows off screen and never takes the focus (`test-windows.ts`; unpackaged builds only). */
const hiddenForTests = testWindowsHidden({ packaged: app.isPackaged, env: process.env });
/** Whether this copy was installed from the Microsoft Store (D-53): Electron sets `process.windowsStore` inside a package. */
const fromStore = process.platform === 'win32' && process.windowsStore === true;
const devOrigin = dev ? originOf(devUrl) : undefined;
const appOrigins = devOrigin ? [APP_ORIGIN, devOrigin] : [APP_ORIGIN];
const PURPOSES = new Set<PortPurpose>(['main', 'host', 'host:workspace-worker', 'host:markdown-worker', 'host:checks-worker']);

const askpass = askpassInvocation(process.argv, process.env);
// FR-AI-35: an AI tool started this program as its MCP server. It relays to the running app (or waits for it) and
// never opens a window, so it comes before the single-instance lock. The relay is its own bundle, loaded only here.
const mcpRelay = !askpass && process.argv.includes(ARG_MCP);
if (mcpRelay) {
  void import(pathToFileURL(join(here, '../mcp/index.mjs')).href)
    .then((m: { runMcpRelay: () => Promise<void> }) => m.runMcpRelay())
    .catch((err: unknown) => {
      console.error('[mcp] the relay failed', err);
      app.exit(1);
    });
} else if (askpass) {
  runAskpassClient(askpass.prompt, process.env, (code) => app.exit(code));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // The installer's shortcuts carry APP_ID (the beta's BETA_APP_ID, D-41) as their AppUserModelID; without the same ID
  // here a taskbar pin made from the Start menu and the running window are two taskbar buttons. Dev builds keep
  // Electron's own ID. A Microsoft Store copy sets the ID Windows gives its package (D-53), so that Electron does not make
  // up another one later (for the recent documents), which would split its pin from its window the same way.
  if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId(fromStore ? STORE_APP_USER_MODEL_ID : appIdFor(releaseChannelOf(app.getVersion())));
  // e2e: windows off screen still render as visible ones (`test-windows.ts`).
  if (hiddenForTests) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  registerPrivilegedSchemes();
  hardenWebContents({ appOrigins });
  app.on('second-instance', (_event, argv, cwd) => {
    const path = folderArgument(argv.slice(1), cwd);
    if (path) {
      void openFolder(path);
      return;
    }
    const win = BrowserWindow.getAllWindows()[0];
    if (win) focus(win);
    else windows.create();
  });
  app.whenReady().then(onReady, (err: unknown) => {
    console.error('[main] failed to start', err);
    app.exit(1);
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) windows.create();
  });
  // Quitting (Cmd/Ctrl+Q, app.quit()): the windows write their pending edits first (NFR-05, D-36), because the host
  // that writes them stops next. Before D-28, a quit stopped the host first and the windows' close guard then flushed
  // into a dead host, losing what was typed in the last moment. When some edits could not be written and the user
  // keeps the window open (`close-guard.ts`), the app keeps running; another quit while the user is asked waits for
  // the answer instead of stopping the host.
  // Let the host finish the file writes that reached it (a page's last edits on a slow disk: it reports them, and waits
  // for them itself for up to 30 s), then stop its git children (long-lived cat-file, running commands) before it goes;
  // kill it 2 s after its writes ended. The windows are hidden while it does (`stopHostForQuit` in `close-guard.ts`).
  app.on('before-quit', (event) => {
    if (closeGuard.beforeQuit(BrowserWindow.getAllWindows(), () => app.quit())) {
      event.preventDefault();
      return;
    }
    const child = host;
    if (hostStopped) return;
    // From here on no host starts again (B3 restarts only a host that ended while the app runs).
    hostStopped = true;
    if (!child) return;
    event.preventDefault();
    stopWaitingForWrites = stopHostForQuit({
      host: {
        shutdown: () => child.postMessage({ type: 'gitedit:shutdown' }),
        kill: () => {
          hostLink?.close();
          child.kill();
        },
        onceExit: (listener) => void child.once('exit', listener),
      },
      inFlight: () => hostWrites.inFlight(),
      windows: () => BrowserWindow.getAllWindows(),
      quit: () => {
        stopWaitingForWrites = null;
        app.quit();
      },
    }).writesChanged;
  });
  app.on('quit', () => {
    updater?.dispose();
    github.dispose();
  });
}

// --- host utilityProcess ---------------------------------------------------------------------------------------------
let host: UtilityProcess | null = null;
let hostLink: Rpc<HostMainApi> | null = null;
/** Set when quitting stops the host: no host starts after that, and its end is no crash. */
let hostStopped = false;
/**
 * Resolves once the host started last has the grants main handed the one before (B3: after a crash); renderer ports
 * wait for it, so no window reaches a restarted host before its folders are granted there.
 */
let hostPrepared: Promise<void> = Promise.resolve();
/** Files the user picked (`MainApi.pickFiles`), granted again in a restarted host (B3). */
const pickedFiles = new Set<string>();
const hostRestarts = createRestartBudget();
/** Hosts started so far: the first one has nothing to be granted again. */
let hostStarts = 0;
/**
 * B3: since when the windows may have writes waiting for a host (it ended unexpectedly, and is not back or was back only
 * a moment ago): the close guard waits for their answer meanwhile instead of letting a silent window go. `null`: none.
 */
let hostLostAt: number | null = null;
/** A host ended unexpectedly and the windows were not told about a new one yet (the restart budget was used up). */
let windowsUntold = false;
/** The host's file writes per window (`gitedit:writes`): the close guard and the quit wait for them (NFR-05, D-36). */
const hostWrites = createWriteActivity();
/** While the quit waits for the host: re-arms its kill timer when the host's writes change. */
let stopWaitingForWrites: (() => void) | null = null;

function startHost(): UtilityProcess {
  // The e2e hooks (the link check's local test server, the slow-disk delay) never reach an installed app.
  const env: NodeJS.ProcessEnv = hostEnv({
    env: process.env,
    packaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    bundledGitDir: bundledGitDir({
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      distDir: join(here, '..'),
      platform: process.platform,
      arch: process.arch,
    }),
  });
  const child = utilityProcess.fork(join(here, '../host/index.mjs'), [], {
    serviceName: 'GitEdit.md host',
    stdio: 'pipe',
    env,
  });
  child.stdout?.on('data', (d: Buffer) => process.stdout.write(`[host] ${d.toString()}`));
  child.stderr?.on('data', (d: Buffer) => process.stderr.write(`[host] ${d.toString()}`));
  child.on('message', (message: unknown) => {
    if (host !== child || !isHostWritesMessage(message)) return;
    hostWrites.update(message.windowId, message.inFlight);
    stopWaitingForWrites?.();
  });
  child.on('exit', (code) => {
    console.error(`[main] host exited with code ${code}`);
    if (host === child) {
      host = null;
      hostWrites.clear();
      hostLink?.close();
      hostLink = null;
      if (!hostStopped) {
        hostLostAt = Date.now();
        windowsUntold = true;
        restartHost();
      }
    }
  });
  // Main's own connection: asset reads and picked-file grants; the host calls back for the trash.
  const { port1, port2 } = new MessageChannelMain();
  const message: HostMainPortMessage = { type: 'gitedit:connect-main' };
  child.postMessage(message, [port1]);
  const forHost: MainForHostApi = {
    async trashItem(absPath) {
      await shell.trashItem(absPath);
    },
  };
  hostLink = createRpc<HostMainApi, MainForHostApi>(fromElectronPort(port2), forHost, { name: 'main->host' });
  // FR-AI-29: the (re)started host gets the stored API keys; FR-REPO-03: and the GitHub sign-in; B3: and the folders
  // and files main granted the host before (after `host` is set: the grants go through `ensureHostLink`).
  const regrant = ++hostStarts > 1;
  let prepared: () => void = () => {};
  hostPrepared = regrant ? new Promise<void>((done) => (prepared = done)) : Promise.resolve();
  queueMicrotask(() => {
    void aiKey.load();
    void github.load().catch((err: unknown) => console.error('[main] the GitHub sign-in could not be handed to the host', err));
    if (!regrant) return;
    void Promise.allSettled([
      folders.regrant(),
      (async () => {
        for (const part of inChunks([...pickedFiles], PICKED_FILES_PER_CALL)) await ensureHostLink().remote.allowPickedFiles(part);
      })(),
    ]).then((results) => {
      for (const r of results) if (r.status === 'rejected') console.error('[main] the grants could not be handed to the host', r.reason);
      prepared();
      // Windows that were not told about a host started after a crash (a Reload, an asset read once the restart budget
      // was used up) reconnect to this one.
      if (windowsUntold) {
        windowsUntold = false;
        hostLostAt = Date.now();
        for (const list of mainRpcs.values()) for (const rpc of list) rpc.emit('host-restarted', {});
      }
    });
  });
  return child;
}

/**
 * B3 (NFR-05): the host ended while the app runs (a crash). Main starts a new one and tells every window, which then
 * reconnects to it (`host-restart.ts`). A host that keeps crashing is left stopped: the windows then offer Reload.
 */
function restartHost(): void {
  if (!hostRestarts.take()) {
    console.error('[main] the host stopped too often; it starts again when a window is reloaded');
    return;
  }
  ensureHost();
}

/** The AI providers' keys, encrypted with the OS keychain; only the host gets them (FR-AI-29, D-42). */
const aiKey = createAiKeyStore({
  dir: join(app.getPath('userData'), 'ai'),
  // The move of the one key of versions with one provider follows the provider their settings name.
  settingsFile: settingsFileIn(app.getPath('userData')),
  safeStorage,
  toHost: (provider, key, status, origin) =>
    origin === undefined ? ensureHostLink().remote.aiUseKey(provider, key, status) : ensureHostLink().remote.aiUseKey(provider, key, status, origin),
  log: (m, e) => console.error(`[main] ${m}`, e ?? ''),
});

/**
 * The GitHub sign-in (FR-REPO-03): in the browser through the GitEdit.md GitHub App (device flow, F3) or with a personal
 * access token, encrypted with the OS keychain; only the host gets the token.
 */
const githubTestOrigin = testGitHubOrigin(process.env, app.isPackaged);
const github = createGitHubAccountStore({
  dir: join(app.getPath('userData'), 'accounts'),
  ...(githubTestOrigin ? { apiBase: githubTestOrigin, webBase: githubTestOrigin } : {}),
  safeStorage,
  app: gitHubApp(process.env, app.isPackaged),
  // A session of its own: the default session's webRequest filter (`restrictNetwork`) cancels every https request but
  // images, and main's `net.fetch` goes through it. The system proxy settings apply here too.
  fetch: (url, init) => session.fromPartition('gitedit-github', { cache: false }).fetch(url, init),
  toHost: (account) => ensureHostLink().remote.githubUseAccount(account),
  // The account is one for the whole app: every window shows a sign-in or sign-out made in any of them.
  onChange: (status) => {
    for (const list of mainRpcs.values()) for (const rpc of list) rpc.emit('account-changed', status);
  },
  log: (m, e) => console.error(`[main] ${m}`, e ?? ''),
});

/**
 * The command AI tools start (FR-AI-35, FR-AI-39): the installed program with `--mcp`. Its path stays the same across
 * updates (the AppImage file on Linux, not its temporary mount; a Microsoft Store copy's app execution alias, D-53); in
 * development, Electron with this app folder.
 */
function mcpCommand(): { path: string; args: string[] } {
  if (!app.isPackaged) return { path: process.execPath, args: [app.getAppPath(), ARG_MCP] };
  const localAppData = process.env['LOCALAPPDATA'];
  if (fromStore && localAppData) return { path: join(localAppData, 'Microsoft', 'WindowsApps', STORE_EXECUTION_ALIAS), args: [ARG_MCP] };
  const appImage = process.platform === 'linux' ? process.env['APPIMAGE'] : undefined;
  return { path: appImage || app.getPath('exe'), args: [ARG_MCP] };
}

function ensureHost(): UtilityProcess {
  host ??= startHost();
  return host;
}

function ensureHostLink(): Rpc<HostMainApi> {
  ensureHost();
  if (!hostLink) throw new GitEditError('RPC_CLOSED', 'The host process is not running.');
  return hostLink;
}

// --- windows ---------------------------------------------------------------------------------------------------------
const repoByWindow = new Map<number, string | null>();
const launchPathByWindow = new Map<number, string>();
const mainRpcs = new Map<number, Rpc<Record<string, never>, Record<string, never>, MainEvents>[]>();
/**
 * Close guard (NFR-05, D-36; `close-guard.ts`): before a window closes, the app quits or an update installs, the
 * window's renderer writes what its open pages and diagram editor have pending; edits it could not write are the
 * user's call ("Some changes could not be saved"). While its writes still run on the host (a slow disk), main waits
 * and shows "Saving your changes…".
 */
const closeGuard = createCloseGuard<BrowserWindow>({
  hasRenderer: (win) => (mainRpcs.get(win.id)?.length ?? 0) > 0,
  askToWrite: (win) => {
    for (const rpc of mainRpcs.get(win.id) ?? []) rpc.emit('before-close', {});
  },
  confirmClose: async (win) => (await dialog.showMessageBox(win, { ...UNSAVED_CHANGES_BOX, buttons: [...UNSAVED_CHANGES_BOX.buttons] })).response === 1,
  // The host knows the window by its webContents id (the `windowId` it gets with each port).
  // B3: after a host crash a window's writes wait in the window for the new host, where main does not see them: wait for
  // its answer while the host is gone and a moment after it came back (`HOST_LOSS_WAIT_MS`).
  writing: (win) =>
    !win.isDestroyed() &&
    (hostWrites.writing(win.webContents.id, CLOSE_FLUSH_MS) ||
      (hostLostAt !== null && (host === null || windowsUntold || Date.now() - hostLostAt < HOST_LOSS_WAIT_MS))),
  showSaving: async (win, signal) =>
    (await dialog.showMessageBox(win, { ...SAVING_CHANGES_BOX, buttons: [...SAVING_CHANGES_BOX.buttons], signal })).response === 1,
});
/** "Images from other websites: Click to load" at the network level (B7): every window tells it the setting and what the user loaded. */
const remoteImages = createRemoteImageBackstop();
const recent = createRecentRepositoryStore(join(app.getPath('userData'), 'recent-repositories.json'));
/** Repository folders main trusts; the host opens, inits and clones only what main granted (NFR-07). */
const folders = createRepositoryFolderGrants({ allowInHost: (paths) => ensureHostLink().remote.allowRepositoryFolders(paths), recent });

const windows: WindowRegistry = {
  repoOf: (win) => repoByWindow.get(win.id) ?? null,
  setRepo: (win, absRoot) => void repoByWindow.set(win.id, absRoot),
  find: (absRoot) =>
    BrowserWindow.getAllWindows().find((w) => {
      const r = repoByWindow.get(w.id);
      return r !== null && r !== undefined && sameRoot(r, absRoot);
    }) ?? null,
  create: (o) => createWindow(o?.launchPath),
  takeLaunchPath: (win) => {
    const p = launchPathByWindow.get(win.id) ?? null;
    launchPathByWindow.delete(win.id);
    return p;
  },
  focus: (win) => focus(win),
};

function focus(win: BrowserWindow): void {
  if (hiddenForTests) return;
  if (win.isMinimized()) win.restore();
  win.focus();
}

/**
 * One window per repository: focus the window showing `absPath`'s repository, else hand it to a Welcome window, else a
 * new one. A launch path is trusted, and so is the repository root above it (the renderer opens that root), so a
 * subfolder of a repository neither asks to be confirmed nor opens a second window for an open repository.
 */
async function openFolder(absPath: string): Promise<void> {
  folders.trust([absPath]);
  const roots = await folders.grant([absPath]).catch((err: unknown) => {
    console.error('[main] the launch folder could not be granted', err);
    return [] as readonly string[];
  });
  const existing = (roots[0] ? windows.find(roots[0]) : null) ?? windows.find(absPath);
  if (existing) return focus(existing);
  const idle = BrowserWindow.getAllWindows().find((w) => !repoByWindow.get(w.id) && mainRpcs.has(w.id));
  if (idle) {
    for (const rpc of mainRpcs.get(idle.id) ?? []) rpc.emit('open-path', { absPath });
    return focus(idle);
  }
  createWindow(absPath);
}

/** First non-flag argument that is an existing folder (command line / second instance). */
function folderArgument(args: readonly string[], cwd: string): string | null {
  const appPath = resolve(app.getAppPath());
  for (const a of args.toReversed()) {
    if (!a || a.startsWith('-')) continue;
    const p = resolve(cwd, a);
    if (p === appPath) continue;
    try {
      if (statSync(p).isDirectory()) return p;
    } catch {
      // not a folder
    }
  }
  return null;
}

/** Whether Windows' taskbar was dark when last read (D-51): the windows then take the inverted icon. */
let taskbarDark = false;
/** Whether the taskbar's theme has been read once: the first read also brings the shortcuts in line. */
let taskbarRead = false;

/** The window icon of this release channel (GitEdit.md Beta's has its banner, D-41) for the taskbar's theme (D-51). */
function windowIcon(): string | undefined {
  return windowIconPath([join(here, '../icons'), join(here, '../../build')], releaseChannelOf(app.getVersion()), taskbarDark);
}

/**
 * Reads the taskbar's theme again and, when it changed (or on the first read), gives every window and the installed
 * app's own shortcuts the icon for it (Windows only, D-51).
 */
async function refreshWindowIcons(): Promise<void> {
  const dark = await readTaskbarDark();
  if (dark === undefined || (taskbarRead && dark === taskbarDark)) return;
  taskbarRead = true;
  taskbarDark = dark;
  const icon = windowIcon();
  if (icon) for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.setIcon(icon);
  // A Microsoft Store copy has no shortcuts of ours: Windows draws its Start and taskbar icons from the package, in the
  // taskbar's theme (build/appx/, D-53).
  if (!app.isPackaged || fromStore) return;
  const channelDir = releaseChannelOf(app.getVersion()) === 'beta' ? 'beta' : '';
  const darkIcon = join(process.resourcesPath, 'icons', channelDir, 'dark', 'icon.ico');
  try {
    const folders = { appData: app.getPath('appData'), desktop: app.getPath('desktop') };
    syncShortcutIcons(shortcutPaths(process.execPath, folders), process.execPath, darkIcon, dark, shell);
  } catch (err) {
    console.error('[main] the shortcut icons could not be updated', err);
  }
}

function createWindow(launchPath?: string): BrowserWindow {
  const icon = process.platform === 'darwin' ? undefined : windowIcon();
  const win = new BrowserWindow({
    width: 1440,
    height: 1024,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: 'GitEdit.md',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0A0A0A' : '#FFFFFF',
    ...windowFrameOptions(),
    ...(icon ? { icon } : {}),
    ...(hiddenForTests ? HIDDEN_WINDOW_OPTIONS : {}),
    webPreferences: {
      preload: join(here, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      // Chromium's spellchecker stays available (D-33): the editor switches its `spellcheck` attribute per page and
      // turns it off while the app's own Checks have spelling results for that page or "Check spelling" is off, so
      // words are never underlined twice. Its dictionaries are never downloaded (`blockSpellcheckDownloads`).
      spellcheck: true,
      additionalArguments: [...(dev ? [ARG_DEV] : []), `${ARG_VERSION}${app.getVersion()}`],
      ...(hiddenForTests ? { backgroundThrottling: false } : {}),
    },
  });
  const id = win.id;
  const contentsId = win.webContents.id;
  repoByWindow.set(id, null);
  if (launchPath) launchPathByWindow.set(id, launchPath);
  win.once('ready-to-show', () => (hiddenForTests ? win.showInactive() : win.show()));
  handleWindowShortcuts(win, { dev });
  watchWindowState(win, (state) => {
    for (const rpc of mainRpcs.get(id) ?? []) rpc.emit('window-state', state);
  });
  // Close guard (NFR-05, D-36): the renderer writes what its open pages and diagram editor have not written yet
  // (`before-close`) and answers with `setDocumentEdited`; edits it could not write keep the window open unless the
  // user closes without saving. A renderer that does not answer and has no writes running lets the window go after
  // CLOSE_FLUSH_MS; one whose writes still run is waited for (CLOSE_MAX_WAIT_MS at most).
  win.on('close', (event) => {
    if (closeGuard.onClose(win)) event.preventDefault();
  });
  win.on('closed', () => {
    closeGuard.closed(id);
    remoteImages.forget(contentsId);
    repoByWindow.delete(id);
    launchPathByWindow.delete(id);
    for (const r of mainRpcs.get(id) ?? []) r.close();
    mainRpcs.delete(id);
  });
  void win.loadURL(dev ? devUrl! : `${APP_ORIGIN}/index.html`);
  return win;
}

// --- updates (D-35) ----------------------------------------------------------------------------------------------------
/** Created in `onReady` (electron-updater's `autoUpdater`, or none for copies that cannot update themselves). */
let updater: Updater | null = null;

/**
 * Why this copy cannot update itself, or `null`: development builds, macOS (electron-updater needs a signed app there,
 * Q-03), copies from the Microsoft Store (the Store updates them, D-53; electron-updater cannot update a package), and
 * packaged copies our installers did not install (no NSIS uninstaller next to the executable; no deb / rpm
 * `package-type` file).
 */
function updateSupport(): UnsupportedReason | null {
  if (!app.isPackaged) return 'dev';
  if (fromStore) return 'store';
  if (process.platform === 'darwin') return 'unsigned';
  if (!existsSync(join(process.resourcesPath, 'app-update.yml'))) return 'not-installed';
  if (process.platform === 'win32') {
    // NSIS names the uninstaller after the executable (`Uninstall GitEdit.md.exe` next to `GitEdit.md.exe`).
    const exe = app.getPath('exe');
    return existsSync(join(dirname(exe), `Uninstall ${basename(exe, extname(exe))}.exe`)) ? null : 'not-installed';
  }
  return existsSync(join(process.resourcesPath, 'package-type')) ? null : 'not-installed';
}

function createAppUpdater(): Updater {
  const unsupported = updateSupport();
  // No installation id with the checks (privacy policy): every copy sends the same one, and the id that earlier
  // versions saved is removed.
  void forgetInstallationId(app.getPath('userData'), (m, err) => console.warn('[main] updates:', m, err));
  const updates = unsupported ? null : withoutInstallationId(autoUpdater);
  if (updates) {
    updates.logger = {
      info: (m?: unknown) => console.log('[main] updates:', m),
      warn: (m?: unknown) => console.warn('[main] updates:', m),
      error: (m?: unknown) => console.error('[main] updates:', m),
    };
  }
  // Windows: electron-updater's base folder for its cache is LOCALAPPDATA (`cachedBlockmapPath` says why it goes).
  const blockmap =
    updates && process.platform === 'win32'
      ? cachedBlockmapPath(
          readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8'),
          process.env['LOCALAPPDATA'] || join(homedir(), 'AppData', 'Local'),
        )
      : null;
  const installer = installerDownload();
  const windowsWithRenderer = () => BrowserWindow.getAllWindows().filter((w) => mainRpcs.get(w.id)?.length);
  return createUpdater({
    updater: updates,
    unsupported,
    currentVersion: app.getVersion(),
    asksForPassword: process.platform === 'linux',
    settingsDir: join(app.getPath('userData'), 'updates'),
    // Betas have no release notes (D-41).
    releaseNotesUrl: (version) => (releaseChannelOf(version) === 'beta' ? null : `${WEBSITE_URL}/release-notes#v${version}`),
    downloadUrl: (version) => (installer ? installerDownloadUrl(version, installer) : null),
    // The installer stops the app soon after it starts: every window writes its pending edits first (NFR-05, D-36). The
    // quit that follows then closes the windows without asking them again. Edits that could not be written, kept by the
    // user's Cancel, stop the update.
    prepareInstall: async () => {
      if (!(await closeGuard.writeAll(windowsWithRenderer()))) throw new GitEditError('CANCELLED', 'Some changes could not be saved yet.');
    },
    installFailed: () => closeGuard.holdAgain(),
    ...(blockmap ? { forgetCachedBlockmap: () => rmSync(blockmap, { force: true }) } : {}),
    onState: (state) => {
      for (const list of mainRpcs.values()) for (const rpc of list) rpc.emit('update-state', state);
    },
    log: (message, err) => console.error(`[main] updates: ${message}`, err ?? ''),
  });
}

/** The website's installer for this computer (Windows, or the Linux package type electron-builder wrote), or `null`. */
function installerDownload(): InstallerDownload | null {
  if (process.platform === 'win32') return 'windows';
  if (process.platform !== 'linux') return null;
  try {
    const type = readFileSync(join(process.resourcesPath, 'package-type'), 'utf8').trim();
    return type === 'deb' ? 'linux-deb' : type === 'rpm' ? 'linux-rpm' : null;
  } catch {
    return null;
  }
}

/** The updater for MainApi; before `onReady` (no window exists yet) it is never asked. */
const updates: MainUpdates = {
  state: () => updater!.state(),
  check: () => updater!.check(),
  setAutomatic: (on) => updater!.setAutomatic(on),
  install: () => updater!.install(),
  installerFile: () => updater!.installerFile(),
};

// --- port brokering ---------------------------------------------------------------------------------------------------
function isTrustedSender(event: IpcMainEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return false;
  try {
    return appOrigins.includes(originOf(frame.url));
  } catch {
    return false;
  }
}

function onRequestPort(event: IpcMainEvent, purpose: unknown, nonce: unknown): void {
  if (!isTrustedSender(event) || typeof purpose !== 'string' || typeof nonce !== 'string' || nonce.length > 200 || !PURPOSES.has(purpose as PortPurpose))
    return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  const { port1, port2 } = new MessageChannelMain();
  if (purpose === 'main') {
    const api = createMainApi(win, {
      windows,
      dev,
      recent,
      folders,
      documentEdited: (w, edited) => closeGuard.answer(w, edited),
      allowPickedFiles: (paths) => {
        for (const p of paths) pickedFiles.add(p);
        return ensureHostLink().remote.allowPickedFiles(paths);
      },
      gitProgram: {
        state: () => ensureHostLink().remote.gitProgram(),
        choose: (absPath) => ensureHostLink().remote.setGitProgram(absPath),
      },
      aiKey,
      github,
      mcpCommand,
      updates,
      remoteImages,
    });
    const rpc = createRpc<Record<string, never>, typeof api, Record<string, never>, MainEvents>(fromElectronPort(port1), api, {
      name: `main<-window${win.id}`,
    });
    mainRpcs.set(win.id, [...(mainRpcs.get(win.id) ?? []), rpc]);
    rpc.onClose(() =>
      mainRpcs.set(
        win.id,
        (mainRpcs.get(win.id) ?? []).filter((r) => r !== rpc),
      ),
    );
  } else {
    // Quitting stopped the host: none starts again for a window that still asks.
    if (hostStopped) return;
    const message: HostPortMessage = { type: 'gitedit:connect', purpose: purpose as PortPurpose, windowId: event.sender.id };
    ensureHost().postMessage(message, [port1]);
    // A restarted host first gets the grants of the one before (B3).
    const sender = event.sender;
    void hostPrepared.then(() => {
      if (!sender.isDestroyed()) sendPort(sender, purpose, nonce, port2);
    });
    return;
  }
  sendPort(event.sender, purpose, nonce, port2);
}

function sendPort(contents: WebContents, purpose: string, nonce: string, port: Electron.MessagePortMain): void {
  contents.postMessage(IPC.port, { purpose, nonce }, [port]);
}

function sandboxDir(): string | undefined {
  const candidates = dev ? [join(here, '../render-sandbox-dev'), join(here, '../render-sandbox')] : [join(here, '../render-sandbox')];
  return candidates.find((d) => existsSync(join(d, 'index.html')));
}

/** The Word and PowerPoint viewer (D-40): `dist/office-viewer`, in dev the one built for the dev origins. */
function officeDir(): string | undefined {
  const candidates = dev ? [join(here, '../office-viewer-dev'), join(here, '../office-viewer')] : [join(here, '../office-viewer')];
  return candidates.find((d) => existsSync(join(d, 'index.html')));
}

/** The draw.io webapp: `dist/drawio` (copied by the build), in dev the fetched folder `scripts/dev.mjs` names. */
function drawioDir(): string | undefined {
  const candidates = [...(dev && process.env[DEV_DRAWIO_DIR_ENV] ? [process.env[DEV_DRAWIO_DIR_ENV]] : []), join(here, '../drawio')];
  return candidates.find((d) => existsSync(join(d, 'gitedit.html')));
}

// --- ready ------------------------------------------------------------------------------------------------------------
async function onReady(): Promise<void> {
  const ses = session.defaultSession;
  const csp = buildRendererCsp({ dev, ...(devOrigin ? { devOrigin } : {}) });
  handleAppProtocol(ses, join(here, '../renderer'), csp);
  handleAssetProtocol(ses, (req) => ensureHostLink().remote.readAsset(req.repoId, req.rev, req.path), {
    log: (message, err) => console.error(`[main] ${message}`, err),
  });
  const sandbox = sandboxDir();
  if (!sandbox) console.warn('[main] Mermaid sandbox not built; gitedit-render:// serves a placeholder');
  const office = officeDir();
  if (!office) console.warn('[main] Word and PowerPoint viewer not built; gitedit-render://office/ serves a placeholder');
  handleRenderProtocol(ses, { ...(sandbox ? { sandboxDir: sandbox } : {}), ...(office ? { officeDir: office } : {}), appOrigins });
  const drawio = drawioDir();
  if (!drawio) console.warn('[main] draw.io webapp not found; gitedit-drawio:// serves a placeholder (pnpm --filter @gitedit/drawio run fetch)');
  handleDrawioProtocol(ses, { ...(drawio ? { webappDir: drawio } : {}), version: DRAWIO_VERSION, appOrigins });
  denyPermissions(ses, { appOrigins });
  restrictNetwork(ses, { ...(devOrigin ? { devOrigin } : {}), remoteImages });
  blockSpellcheckDownloads(ses);
  if (dev) {
    ses.webRequest.onHeadersReceived({ urls: [`${devOrigin}/*`] }, (details, callback) => {
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
    });
  }
  // F3: timers stand still while the computer sleeps, so a GitHub token that came due meanwhile is refreshed on wake.
  powerMonitor.on('resume', () => github.wake());
  nativeTheme.on('updated', () => {
    for (const list of mainRpcs.values()) for (const rpc of list) rpc.emit('theme-changed', { dark: nativeTheme.shouldUseDarkColors });
    void refreshWindowIcons();
  });
  // The taskbar's theme is Windows' own mode, which nativeTheme does not report while the app's theme setting overrides
  // it: read it again whenever a window comes back to the front (after a change in Settings, say).
  if (process.platform === 'win32') {
    app.on('browser-window-focus', () => void refreshWindowIcons());
    void refreshWindowIcons();
  }
  ipcMain.on(IPC.requestPort, onRequestPort);
  installApplicationMenu();
  ensureHost();
  updater = createAppUpdater();
  void updater.start().catch((err: unknown) => console.error('[main] updates: could not start', err));
  const launchPath = folderArgument(process.argv.slice(1), process.cwd());
  if (launchPath) {
    folders.trust([launchPath]);
    // The repository root above it too (its window opens that root without asking).
    void folders.grant([launchPath]).catch((err: unknown) => console.error('[main] the launch folder could not be granted', err));
  }
  createWindow(launchPath ?? undefined);
}
