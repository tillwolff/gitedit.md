import type { AccountStatus, ErrorCode, FileFilter, PickedFile } from '@gitedit/platform';
import type { PingApi } from '@gitedit/rpc';
import type { AiKeyProviderWire, AiKeyStateWire, GitProgramState } from './host-api';

/**
 * The Electron main-process API for one window (renderer main thread → main over the `'main'` port).
 * Window-level things only: dialogs, shell, windows, theme, app info. File and git I/O go to the host.
 */
export interface MainApi extends PingApi {
  getAppInfo(): Promise<AppInfo>;
  /** Native folder dialog (FR-REPO-01). Absolute host path or `null`. */
  pickFolder(o?: { title?: string; defaultPath?: string; buttonLabel?: string }): Promise<string | null>;
  /** Picked files carry `path` and `size`; the host can read exactly these paths (`HostApi.readPickedFile`). */
  pickFiles(o?: { title?: string; filters?: readonly FileFilter[]; multiple?: boolean }): Promise<PickedFile[]>;
  /**
   * (v4) Settings > Git "Choose…": a native file dialog for the git program (`git.exe` on Windows), opened at the git in
   * use. The host checks the picked file and keeps it only when it is a supported git (`HostMainApi.setGitProgram`:
   * `GIT_NOT_FOUND`, `GIT_TOO_OLD`). Resolves with the new state, or `null` when the dialog was cancelled.
   */
  chooseGitProgram(): Promise<GitProgramState | null>;
  /** (v2) Folder dialog for the clone destination's parent folder (FR-REPO-02). Absolute host path or `null`. */
  pickCloneDestination(o?: { defaultPath?: string }): Promise<string | null>;
  /** (v2) Repositories opened in any window, newest first (persisted under `userData`; also the OS recent list). */
  recentRepositories(): Promise<readonly RecentWindowRepository[]>;
  /** (v2) Removes one entry from {@link MainApi.recentRepositories}. */
  forgetRecentRepository(absRoot: string): Promise<void>;
  /**
   * (v2) A folder this window was opened for (command line, second instance, "open in new window"), once; `null`
   * afterwards. Call it at startup; later requests for a running window arrive as the `open-path` event.
   */
  consumeLaunchPath(): Promise<string | null>;
  /**
   * (v2) Lets the host open, initialize or clone into `absPath` (NFR-07). Folders main already trusts (a folder dialog
   * result, main's recent repositories, a launch path, a folder confirmed before, a new folder inside a picked clone
   * destination) are granted at once; any other path needs the user's OK in a native message box naming the path.
   * `false` when the user declined.
   */
  confirmRepositoryFolder(absPath: string, purpose: RepositoryFolderPurpose): Promise<boolean>;
  /** Allow-listed to `https:` and `mailto:`; others reject `PERMISSION_DENIED`. */
  openExternal(url: string): Promise<void>;
  revealInFileManager(absPath: string): Promise<void>;
  /**
   * (v5) Settings > Checks "Open file": opens one of the shared checks files of this window's repository in the app the
   * OS uses for it (`shell.openPath`). The renderer names only which file ({@link OPENABLE_REPOSITORY_FILES}); main
   * builds the path from the window's repository root (`setWindowRepository`, a folder main trusts) and opens it only
   * when it is a plain file inside the repository (no link on the way). Rejects `INVALID_ARGUMENT` (another name),
   * `NO_REPOSITORY`, `PERMISSION_DENIED` (an untrusted root, a link, not a file), `NOT_FOUND`, `UNSUPPORTED` (no app
   * opened it).
   */
  openRepositoryFile(path: OpenableRepositoryFile): Promise<void>;
  /**
   * One window per repository: focuses the window that already has `absRoot` open, else opens it here if this window
   * has no repository (or `replace`: the window switches to another worktree of its repository), else in a new window.
   */
  openRepositoryWindow(absRoot: string, o?: { readonly replace?: boolean }): Promise<{ readonly where: 'this-window' | 'new-window' | 'existing-window' }>;
  /** Tells main which repository this window shows (`null` = Welcome). Used for the one-window-per-repo rule and the title. */
  setWindowRepository(absRoot: string | null, title: string): Promise<void>;
  /**
   * The renderer's answer to `before-close` (NFR-05, D-36): `false` when its pending edits are written, `true` when some
   * could not be (a locked file, no permission, a full disk); main then asks the user before the window closes, the app
   * quits or an update installs, and Cancel keeps the window open. Not the macOS "edited" dot (D-36: there is none).
   */
  setDocumentEdited(edited: boolean): Promise<void>;
  /** `nativeTheme.themeSource`. */
  setThemeSource(theme: 'system' | 'light' | 'dark'): Promise<void>;
  newWindow(): Promise<void>;
  /**
   * (v3) Maximized and focused state of this window, for the window buttons the app draws in its page header (the
   * window has no OS title bar on Windows and Linux). Changes arrive as the `window-state` event.
   */
  windowState(): Promise<WindowState>;
  /** (v3) Window buttons in the page header. `closeWindow` goes through the close guard like the OS close button. */
  minimizeWindow(): Promise<void>;
  toggleMaximizeWindow(): Promise<void>;
  closeWindow(): Promise<void>;
  /**
   * (v7) Updates of the installed app (D-35): what the updater in main is doing. Changes arrive as the `update-state`
   * event in every window.
   */
  updateState(): Promise<UpdateState>;
  /**
   * (v7) Settings > Updates "Check now": asks the website now (electron-updater) and, when it offers a newer version,
   * downloads and verifies it (SHA-512). Resolves with the state after the check has started; progress and the outcome come
   * as `update-state`. Rejects `UNSUPPORTED` when this copy cannot update itself (`UpdateState.supported`).
   */
  checkForUpdates(): Promise<UpdateState>;
  /** (v7) Settings > Updates "Check for updates automatically" (kept by main in `userData/updates/settings.json`). */
  setAutomaticUpdates(on: boolean): Promise<UpdateState>;
  /**
   * (v7) Installs the downloaded update and starts the new version: every window writes its pending edits first
   * (NFR-05), then electron-updater runs the installer and quits. Rejects `CONFLICT` without a verified download (`phase` not `ready`);
   * a failure that leaves the app running sets `UpdateState.error`, and the state keeps the installer's file so the
   * user can run it by hand ({@link MainApi.openUpdateInstaller}).
   */
  installUpdate(): Promise<void>;
  /** (v7) Opens the downloaded installer with the OS (the fallback when installing failed). `NOT_FOUND` without one. */
  openUpdateInstaller(): Promise<void>;
  /** The GitHub account (FR-REPO-03): its state only, never a token. */
  accountStatus(provider: string): Promise<AccountStatus>;
  /**
   * Signs in to GitHub with a personal access token (`pat`), or (v14) in the browser (`device`: GitHub's device flow
   * in main, IMPLEMENTATION 3.10, F3). The device flow reports `signing-in` with the user code through
   * `account-changed`, and resolves once the user entered it on GitHub; the signal cancels it. `UNSUPPORTED` when the
   * build has no GitHub App.
   */
  accountSignIn(provider: string, o?: { method: 'device' | 'pat'; token?: string }, signal?: AbortSignal): Promise<AccountStatus>;
  accountSignOut(provider: string): Promise<void>;
  /**
   * (v6) The AI provider's API key (FR-AI-29): main keeps it encrypted with the OS keychain (`safeStorage`) under
   * `userData` and hands it to the host, which alone sends requests with it. Renderers only ever get its state and a
   * hint (`sk-ant-…4f2a`). Without a usable keychain (some Linux desktops) the key is kept for this run only
   * (`session`). `setAiKey` rejects `INVALID_ARGUMENT` for an empty or overlong key. (v8) One key per key provider
   * (D-42); GitHub Copilot's is the user's GitHub token, used instead of the runtime's sign-in. (v10) `endpoint`: the
   * OpenAI-compatible endpoint the key is for; the host sends the key to no other server.
   */
  aiKey(provider: AiKeyProviderWire): Promise<AiKeyStateWire>;
  setAiKey(provider: AiKeyProviderWire, key: string, o?: { readonly endpoint?: string }): Promise<AiKeyStateWire>;
  removeAiKey(provider: AiKeyProviderWire): Promise<AiKeyStateWire>;
  /**
   * (v6) The command AI tools start to reach GitEdit.md over MCP (FR-AI-35, FR-AI-39): this program with `--mcp`. Its
   * path stays the same across updates (the installed executable, not a versioned folder); `null` in development
   * builds that cannot be started that way.
   */
  mcpCommand(): Promise<{ path: string; args: string[] } | null>;
  /**
   * (v13) The user's setting "Images from other websites" for main's network-level backstop (B7, Q-28, NFR-08): with
   * `click-to-load`, main lets an `https:` image request of the app through only from a host the user loaded an image
   * from ({@link MainApi.allowRemoteImages}). Every window sends it when it reads or changes the setting; until one
   * has, image requests wait for it. `INVALID_ARGUMENT` for another value.
   */
  setRemoteImageMode(mode: 'load' | 'click-to-load'): Promise<void>;
  /**
   * (v13) Images the user loaded (a placeholder pressed, "Load all images on this page"): their hosts may serve images
   * for the rest of the session. Sent before the image gets its URL. At most 1000 `http(s)` URLs of at most 8192
   * characters; `INVALID_ARGUMENT` otherwise.
   */
  allowRemoteImages(urls: readonly string[]): Promise<void>;
  /**
   * (v11) Print and export (FR-MD-13): the native Save dialog for an export, opened in the user's Documents folder at
   * `suggestedName` (made a safe file name, with the format's extension). Main keeps the chosen path and returns only an
   * id and the file name; `null` when the dialog was cancelled. Rejects `INVALID_ARGUMENT` for another format.
   */
  chooseExportFile(o: { readonly format: ExportFormatWire; readonly suggestedName: string }): Promise<ExportFileTargetWire | null>;
  /**
   * (v11) Writes an export to the file {@link MainApi.chooseExportFile} returned (once; `NOT_FOUND` afterwards or for an
   * unknown id): the HTML as it is, or a PDF that main renders from it in a hidden window without script, with no
   * network but `data:` (and `https:` pictures when `remoteImages`, for at most 20 seconds). The file is written next to
   * the target and renamed into place. `INVALID_ARGUMENT` for a document that is not text, `TOO_LARGE` over 400 Mi
   * characters, `CANCELLED` when `signal` aborts.
   */
  writeExportFile(id: string, doc: ExportDocumentWire, signal?: AbortSignal): Promise<void>;
  /** (v11) The system's print dialog for the document, rendered as for a PDF. Resolves when the dialog closes. */
  printDocument(doc: ExportDocumentWire, signal?: AbortSignal): Promise<void>;
}

/** (v11) {@link MainApi.chooseExportFile}. */
export type ExportFormatWire = 'pdf' | 'html';

/** (v11) A file chosen in the Save dialog: an id for {@link MainApi.writeExportFile}, and its file name to show. */
export interface ExportFileTargetWire {
  readonly id: string;
  readonly name: string;
  readonly format: ExportFormatWire;
}

/** (v11) A self-contained HTML document (`@gitedit/render/dom` `buildExportDocument`). */
export interface ExportDocumentWire {
  readonly html: string;
  readonly title: string;
  /** It keeps pictures from other websites (the user lets them load): the PDF renderer may fetch `https:` images. */
  readonly remoteImages: boolean;
}

export interface AppInfo {
  readonly name: string;
  readonly version: string;
  readonly os: 'win' | 'mac' | 'linux';
  readonly arch: string;
  readonly electron: string;
  readonly chrome: string;
  readonly node: string;
  readonly locale: string;
  readonly dev: boolean;
}

/**
 * (v7) The updater in main ({@link MainApi.updateState}, D-35). Immutable snapshots; every change is a new object.
 */
export interface UpdateState {
  /**
   * Whether this copy can update itself. `dev`: not a packaged build; `not-installed`: packaged but not installed by
   * one of our installers (an unpacked folder); `unsigned`: macOS, where electron-updater needs a signed app (Q-03).
   * New versions then come from the website by hand. `store`: installed from the Microsoft Store, which updates it
   * (D-53).
   */
  readonly supported: boolean;
  readonly unsupportedReason: 'dev' | 'not-installed' | 'unsigned' | 'store' | null;
  /** The running version (`app.getVersion()`). */
  readonly currentVersion: string;
  /** Check at start and every few hours, downloading what is found (default on; Settings > Updates; `userData/updates/settings.json`). */
  readonly automatic: boolean;
  /**
   * `idle`: nothing running (up to date, never checked, or the last check failed: see `error`); `checking`: reading the
   * feed; `downloading`: see `progress`; `ready`: `available` is downloaded and verified; `installing`: the installer
   * is being prepared or runs, the app quits next.
   */
  readonly phase: 'idle' | 'checking' | 'downloading' | 'ready' | 'installing';
  /** The newer version the feed offers, `null` when the running version is the newest (or before the first check). */
  readonly available: UpdateVersion | null;
  /** Bytes of `available` received so far while downloading. */
  readonly progress: { readonly received: number; readonly total: number } | null;
  /** ISO time of the last check that got an answer from the feed. */
  readonly lastCheckedAt: string | null;
  /** Why the last check, download or install failed; cleared by the next attempt. */
  readonly error: { readonly code: ErrorCode; readonly message: string } | null;
  /** Installing asks for the computer's administrator password (Linux packages). */
  readonly asksForPassword: boolean;
  /** A verified installer file is on disk ({@link MainApi.openUpdateInstaller} can open it). */
  readonly installerReady: boolean;
}

/** (v7) A version the update feed offers. */
export interface UpdateVersion {
  readonly version: string;
  /** Installer size in bytes. */
  readonly size: number;
  /** The version on the website's release notes page (https). */
  readonly releaseNotesUrl: string | null;
  /** Its installer on the website (https), for installing it by hand when the download fails. */
  readonly downloadUrl: string | null;
}

/** (v3) {@link MainApi.windowState}. */
export interface WindowState {
  readonly maximized: boolean;
  readonly focused: boolean;
}

/**
 * (v5) The repository files {@link MainApi.openRepositoryFile} opens: the checks settings and the project dictionary
 * (`@gitedit/checks` `CHECKS_CONFIG_PATH`, `PROJECT_DICTIONARY_PATH`; FR-CHECK-15, FR-CHECK-19). Nothing else.
 */
export const OPENABLE_REPOSITORY_FILES = Object.freeze(['.gitedit/checks.json', '.gitedit/dictionary.txt'] as const);
export type OpenableRepositoryFile = (typeof OPENABLE_REPOSITORY_FILES)[number];

/** (v2) What a repository folder is confirmed for ({@link MainApi.confirmRepositoryFolder}). */
export type RepositoryFolderPurpose = 'open' | 'init' | 'clone';

/** (v2) One entry of the main process's recent-repository list. */
export interface RecentWindowRepository {
  readonly absPath: string;
  /** Window title the renderer set (`acme/platform`). */
  readonly title: string;
  /** ISO date. */
  readonly lastOpenedAt: string;
}

export type MainEvents = Record<string, unknown> & {
  /** The OS theme changed (for Mermaid/diagram re-render). */
  'theme-changed': { readonly dark: boolean };
  /** A second instance asked to open a path (single-instance lock). */
  'open-path': { readonly absPath: string };
  /**
   * Main wants to close the window (or quit, or install an update); the renderer writes its pending edits and answers via
   * `setDocumentEdited` (`true`: some could not be written).
   */
  'before-close': Record<string, never>;
  /** (v3) The window was maximized, restored, focused or blurred. */
  'window-state': WindowState;
  /** (v7) The updater's state changed (to every window). */
  'update-state': UpdateState;
  /**
   * (v9) An account was signed in to or out of (FR-REPO-03: GitHub with a personal access token), from any window: its
   * new state, to every window. The account is one for the whole app, so each window shows what main has.
   */
  'account-changed': AccountStatus;
  /**
   * (v12) The host process ended while the app ran (a crash) and main started a new one with the grants of the old one
   * (B3, NFR-05). The window reconnects: new host ports for itself and its workers, its repositories opened again.
   */
  'host-restarted': Record<string, never>;
};
