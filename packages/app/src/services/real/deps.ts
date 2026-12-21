import type { AccountStatus, AppDataStore, Dialogs, OpenExternal, OsId, PlatformCapabilities, RelPath, ShellIntegration } from '@gitedit/platform';
import type { Rpc } from '@gitedit/rpc';
import type { ChecksWorkerApi, ChecksWorkerEvents, MarkdownWorkerApi, WorkspaceWorkerApi, WorkspaceWorkerEvents } from '../../workers/api';
import type { PageParser } from '../../workers/parseGuard';
import type { AppHostClient } from '../../workers/host';
import type { ChecksFilePath } from '../checksFiles';
import type {
  CompareService,
  DocumentOutputService,
  GitHostId,
  GitProgramView,
  GitService,
  MergeService,
  UpdateView,
  WebShellService,
  WindowFrameService,
} from '../types';
import type { RealContext } from './context';
import type { AiBackend } from '../ai/env';

/**
 * What a shell hands to {@link createRealServices}. The desktop renderer entry builds it from the preload bridge,
 * `MainApi` (window, dialogs, accounts) and `HostApi` (repositories, app data); `@gitedit/app` never imports the
 * Electron packages itself (CONTRIBUTING layering).
 */
export interface RealServicesDeps {
  readonly os: OsId;
  readonly capabilities: PlatformCapabilities;
  readonly version: string;
  readonly shell?: 'desktop' | 'web';
  /** The web app's shell (`shell: 'web'`): the demo and its updates; becomes `app.web`. */
  readonly web?: WebShellService;
  /** Component versions for Help / About (`Electron 44.5.1`, `Chromium …`, `Node …`). */
  readonly versions?: readonly { readonly name: string; readonly version: string }[];
  /** The user's home folder, for `~/…` display paths and the clone destination (`~/src/<name>`). */
  readonly homeDir?: string | null;
  /**
   * How a repository's folder is shown (Welcome's rows, worktrees). Default: home-abbreviated (`~/src/platform`). The
   * web app shows the git host instead (WebStart board), as its folders are its own.
   */
  readonly displayPath?: (absPath: string) => string;
  /**
   * Where a clone of `url` goes (`repositories.suggestCloneDestination`). Default: `~/src/<name>` under `homeDir`. The
   * web app keeps one folder per address (`/repos/<host>+<owner>+<name>`).
   */
  readonly cloneDestination?: (url: string) => string;
  readonly dialogs: Dialogs & {
    /** The clone destination's parent folder (desktop `MainApi.pickCloneDestination`); default `pickFolder`. */
    pickCloneDestination?(o?: { defaultPath?: string }): Promise<string | null>;
  };
  readonly external: OpenExternal & ShellIntegration;
  /** Main-thread host connection: folder inspection, init, clone, open/close, app data. */
  readonly host: AppHostClient;
  /** App data (settings, recent repositories, tree state). Default: the host's app data. */
  readonly appData?: AppDataStore;
  readonly workers: {
    readonly workspace: Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents>;
    readonly markdown: Rpc<MarkdownWorkerApi>;
    /** The checks worker (D-33, FR-CHECK-01) with its own host port (`attachHost` before `ready` resolves). */
    readonly checks: Rpc<ChecksWorkerApi, ChecksWorkerEvents>;
  };
  /** Resolves once the workers have their host ports (`attachHost`); calls wait for it. */
  readonly ready?: Promise<void>;
  /**
   * The main thread's parse guard (R3-15, #186): `createPageParser` over `spawnParseWorker`
   * (`@gitedit/app/workers/parse`), so a page that takes the Markdown parser too long is shown as its source instead
   * of freezing the window or the markdown worker. Default: in this thread without a time limit (tests).
   */
  readonly pages?: PageParser;
  /** One window per repository, title, edited dot, theme source (desktop `MainApi`). */
  readonly window?: RealWindowApi;
  /** GitHub account in main / host (tokens never reach the renderer). Absent: sign-in is unavailable. */
  readonly accounts?: RealAccountsApi;
  /**
   * Settings > Git "Choose…" (desktop `MainApi.chooseGitProgram`): main's native file dialog, the host checks and keeps
   * the file; `null` = cancelled. Absent: the shell has no git program to choose, and `app.gitProgram` is absent too.
   */
  readonly chooseGitProgram?: () => Promise<GitProgramView | null>;
  /** Updates of the installed app (desktop `MainApi` v7, D-35); becomes `app.updates`. Absent: no Updates section. */
  readonly updates?: RealUpdatesApi;
  /**
   * Settings → Checks "Open file" (desktop `MainApi.openRepositoryFile`): opens one of the open repository's checks files
   * in the app the OS uses for it. Main builds the path from the window's repository root and allows only these two
   * files; the renderer never names an absolute path. Absent: `checks.openFile` is absent too.
   */
  readonly openRepositoryFile?: (path: ChecksFilePath) => Promise<void>;
  /**
   * Print and export (FR-MD-13; desktop `MainApi` v11): main's Save dialog, the file written by main (a PDF rendered in
   * a hidden window without script), the system's print dialog. The renderer never names a path. Becomes
   * `system.documents`; absent: no Print or Export items.
   */
  readonly documents?: DocumentOutputService;
  /** Absolute path of a dropped folder (`webUtils.getPathForFile` through the bridge). */
  readonly pathForFile?: (file: File) => string | null;
  /**
   * The Mermaid sandbox page (default `gitedit-render://mermaid/index.html`); `null` where the shell has none (the web
   * app built without its sandbox origin): diagrams then show a note instead of waiting for a frame that never loads.
   */
  readonly mermaidUrl?: string | null;
  /**
   * The Word and PowerPoint viewer page (D-40): default the desktop's `gitedit-render://office/index.html`; `null` where
   * the shell has none (Word and PowerPoint files then show their simple views).
   */
  readonly officeViewerUrl?: string | null;
  /** Base URL of the bundled draw.io webapp (desktop `gitedit-drawio://app/<version>/`); absent: no diagram editor. */
  readonly drawioBase?: string;
  /**
   * The draw.io frames at `drawioBase` run in a process of their own (desktop: their own site and scheme, so Chromium's
   * site isolation gives them their own renderer); becomes `diagrams.editorIsolated`, which lets the editor boot on
   * idle after start-up (D-30). Default `false`: a same-origin frame would boot on the page's main thread.
   */
  readonly drawioIsolated?: boolean;
  /** URL of a repository asset (default `gitedit-asset://<repoId>/<rev|worktree>/<path>`). */
  readonly assetUrl?: (repoId: string, rev: string | null, path: RelPath) => string;
  readonly clipboard?: { writeText(text: string): Promise<void> };
  readonly now?: () => Date;
  /** Idle time after the last change before an open page is written (D-36). Default 500 ms. */
  readonly writeDelayMs?: number;
  /** Longest wait from the first change not written yet, while changes keep coming (D-36). Default 2000 ms. */
  readonly writeMaxWaitMs?: number;
  /** Background failures (default `console.error`). */
  readonly onError?: (err: unknown) => void;
  /**
   * AI (FR-AI-08 to FR-AI-43, desktop): the provider requests, the API key and the MCP server, all in main and the
   * host process; the key never reaches the renderer. Absent: AI is not available in this shell.
   */
  readonly ai?: { readonly backend: AiBackend };
}

export interface RealWindowApi {
  openRepositoryWindow?(absRoot: string, o?: { readonly replace?: boolean }): Promise<{ readonly where: 'this-window' | 'new-window' | 'existing-window' }>;
  setWindowRepository?(absRoot: string | null, title: string): Promise<void>;
  /**
   * Lets the host open, initialize or clone into a folder (desktop `MainApi.confirmRepositoryFolder`, NFR-07): main
   * grants folders it trusts at once and asks the user about any other path. `false` = the user declined. Absent: the
   * shell's host needs no grants.
   */
  confirmRepositoryFolder?(absPath: string, purpose: 'open' | 'init' | 'clone'): Promise<boolean>;
  setThemeSource?(theme: 'system' | 'light' | 'dark'): Promise<void>;
  /**
   * The network-level backstop of "Images from other websites: Click to load" (desktop `MainApi.setRemoteImageMode`
   * and `allowRemoteImages`, B7): the setting, and the images the user loaded (their hosts may then serve images).
   * Absent: nothing below the app holds remote images back.
   */
  setRemoteImageMode?(mode: 'load' | 'click-to-load'): Promise<void>;
  allowRemoteImages?(urls: readonly string[]): Promise<void>;
  /** Window buttons drawn by the app (desktop on Windows and Linux); becomes `SystemService.windowFrame`. */
  readonly frame?: WindowFrameService;
}

/** The desktop updater in main (`MainApi.updateState`, `checkForUpdates`, …; event `update-state`). */
export interface RealUpdatesApi {
  state(): Promise<UpdateView>;
  check(): Promise<UpdateView>;
  setAutomatic(on: boolean): Promise<UpdateView>;
  install(): Promise<void>;
  openInstaller(): Promise<void>;
  /** Every new state main reports; returns the unsubscribe. */
  onState(listener: (state: UpdateView) => void): () => void;
}

export interface RealAccountsApi {
  status(provider: string): Promise<AccountStatus>;
  /**
   * `pat`: a personal access token. `device`: in the browser (F3): reports `signing-in` with the user code through
   * {@link RealAccountsApi.onChange} and resolves once the user entered it on GitHub; the signal cancels it.
   * `UNSUPPORTED` when the shell has no browser sign-in.
   */
  signIn(provider: string, o?: { method: 'device' | 'pat'; token?: string }, signal?: AbortSignal): Promise<AccountStatus>;
  signOut(provider: string): Promise<void>;
  /**
   * Every change of an account, made in this window or another (desktop: main's `account-changed`, FR-REPO-03);
   * returns the unsubscribe. Absent: only this window's own sign-in and sign-out change what it shows.
   */
  onChange?(listener: (status: AccountStatus) => void): () => void;
  /** Web: "Stay signed in on this browser" for the sign-in by code that runs now (`AccountsService.setStaySignedIn`). */
  setStaySignedIn?(on: boolean): Promise<void>;
  /** Web: the other git hosts this shell signs in to by token (`gitlab`, …); absent: GitHub only. */
  readonly hosts?: readonly GitHostId[];
}

/**
 * Replacements for the git, compare and merge services (tests, shells without git). Each factory gets the shared
 * {@link RealContext}; without one, `real/gitModule.ts` builds the real services over the host's git calls.
 */
export interface RealServicesOverrides {
  readonly git?: (ctx: RealContext) => GitService;
  readonly compare?: (ctx: RealContext) => CompareService;
  readonly merge?: (ctx: RealContext) => MergeService;
}
