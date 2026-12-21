/**
 * AppServices — the ONLY API the React UI calls (packages/app). Every screen of the "GitEdit MVP" design is driven
 * through it, so every designed state must be reachable from here. Two implementations exist:
 * - `services/mock` — in-memory data mirroring the design's sample content (dev:web, tests, the UI gallery),
 * - `services/real` — composed from the workspace/markdown workers, the host (git, fs) and main (dialogs) over RPC.
 *
 * Rules
 * - **No Node or Electron types.** Only plain data, `Observable`/`EventSource`/`Task` from @gitedit/platform, DOM
 *   `File` where a browser object is unavoidable (drag and drop), and data types from DOM-free domain packages.
 * - **Everything that does work is async.** Methods return Promises or {@link Task}s (long operations with progress
 *   and cancel). Nothing blocks the typing path.
 * - **Observable state** (`get()` + `subscribe(listener) → unsubscribe`) for hot, shared state: current repository,
 *   tree, git state, changes, settings, tasks, merge session. Snapshots are immutable and identity-stable between
 *   changes (use with `useSyncExternalStore`, see `useObservable`).
 * - **Invalidation events** for everything fetched on demand (`invalidations`): when a page, folder, history or
 *   branch list may have changed, the UI refetches.
 * - **Errors** reject with `GitEditError` (`code`, `retryable`, `details`). The UI maps codes to guided actions with
 *   `describeError` (services/errors.ts). Methods list their notable codes; `NO_REPOSITORY` applies to every
 *   repository-scoped method when nothing is open.
 * - **Paths**: `RepoPath` = repository-relative POSIX path (`docs/guides/deploy.md`). Absolute host paths appear only
 *   where a native dialog or the OS is involved (`absPath`), and are displayed home-abbreviated (`displayPath`).
 * - **Dates** are ISO 8601 strings; relative formatting ("2 hours ago", "Sep 24") is the UI's job
 *   (`format.ts`), using `app.info.now()` in tests.
 *
 * Screen → service map (design boards in parentheses)
 * - Welcome: `repositories.recent`, `.pickFolder`, `.pathForDroppedFile`, `.open`, `.openRecent`, `.init`, `.clone`,
 *   `accounts.github`, `app.info` (Ctrl vs ⌘), `app.attributions` (Help/About).
 * - Setup: `repositories.docsRootCandidates`, `.previewDocsRoot`, `.confirmDocsRoot`.
 * - Page tree: `workspace.tree`, `.treeState` + setters, `git.changes` (changes card), `repositories.current`.
 * - Main (Read): `pages.view`, `pages.resolveLink`, `pages.renderMermaid`, `system.copyText`, `system.openExternal`.
 * - Edit / Source: `pages.openEditor` → `PageEditSession` (every change written to the file, D-36; changes on disk
 *   arrive as `incoming` with change marks), `pages.render` (split preview), `workspace.plan` for asset inserts,
 *   `workspace.config` (markdown style, line wrap), `search.quickOpen` (link picker).
 * - Recover unsaved changes (D-28, not designed; drafts of earlier versions only since D-36): `pages.drafts`, `.listDrafts`, `.draftDiff`, `.restoreDraft`,
 *   `.discardDraft`; diagram drafts: `diagrams.drafts`, `.listDrafts`, `.draft`,
 *   `.discardDraft`, `.renderSvg` (pictures).
 * - Diagram editor (D-27, D-36): `diagrams.open`, `.save`, `.create`, `.createAt`, `.registerWriter`, `.flushWrites`,
 *   `.track` ("This diagram changed on disk").
 * - Page menu / tree context menu: `workspace.plan` (+ `apply`/`undo`), `workspace.relativeLink`,
 *   `system.revealInFileManager`, `compare.open`.
 * - Folder index: `workspace.folderIndex`, `workspace.plan({ kind: 'createFolderReadme' | 'setOrderMode' })`.
 * - Quick open: `search.quickOpen`, `search.recentPages`, `search.recordVisit`.
 * - Search (full text, Ctrl Shift F; not designed): `search.fullText`, `workspace.tree` (folder filter).
 * - Status bar + Branch menu: `git.state`, `git.sync/fetch/pull/push`.
 * - Branch picker: `git.branches`, `git.workInProgress`, `git.checkout`, `git.createBranch`.
 * - Changes: `git.changes`, `git.fileDiff`, `git.stage/unstage/discard`, `pages.changeMarks`, `git.commitContext`,
 *   `git.commit`.
 * - Compare + Commit picker: `compare.open`, `compare.pageDiff`, `git.revisionBranches`, `git.listCommits`,
 *   `git.searchRevisions`.
 * - History: `git.pageHistory`, `pages.atRevision`, `pages.restoreRevision`.
 * - File (read-only preview of a file that is not a page, D-40): `files.preview`, `workspace.breadcrumbs`; diffs and
 *   merge panes of such files `files.compare` / `files.preview`.
 * - Merge start + Merge: `merge.preview`, `merge.start`, `merge.openPullRequest`, `merge.session`,
 *   `merge.conflictedPage`, `merge.resolve`, `merge.undo/redo`, `merge.setMessage`, `merge.finish`, `merge.abort`.
 * - Checks (D-33; Problems, ProblemsFooter, StatusBar, PageMenu, Edit boards): status bar entry and Problems panel
 *   `checks.state`, `.run`, `.rerun`, `.cancel`, `.clear`, `.autofix`; problem card and editor underlines
 *   `checks.forPage`, `.applyFix`, `.applyAllOnPage`, `.ignore`, `.addWord`, `.suggestions`; Settings → Spelling
 *   `checks.dictionaries`, `.installDictionary`, `.removeDictionary`, `.personalWords`, `.setPersonalWords`;
 *   Settings → Checks `checks.externalLinks`, `.setExternalLinks`, `.files`, `.openFile`; the panel's open state and
 *   height in settings `problemsPanel`.
 */
import type { ErrorCode, EventSource, Observable, PlatformCapabilities, OsId, Task, TaskProgress, TaskState } from '@gitedit/platform';
import type { FileEncoding, TextEdit } from '@gitedit/text';
import type { GitStatusLetter, GitCapabilities } from '@gitedit/git';
import type {
  EditRequest,
  EditWarning,
  PlannedFileChange,
  TreeLabelMode,
  TreeNodeId,
  TreeSnapshot,
  DocsRootCandidate,
  DocsRootPreview,
  AssetStrategy,
  LineWrap,
} from '@gitedit/workspace';
import type { RenderResult, MermaidRenderRequest, MermaidRenderResult, OutlineItem, FrontMatterView } from '@gitedit/render';
import type { RenderedDiffBlock, SourceDiffRow, PropertyRow, ConflictRegion, Resolution, MergeDocument, MergeSegment, MergeResult } from '@gitedit/diff';
import type { DiagramFormat } from '@gitedit/drawio';
import type { FileContent, FileKind, FileType, OfficeFormat, TableCompare } from '@gitedit/preview';
import type { Category, Fix, Problem, ProblemAction, RuleId, Severity } from '@gitedit/checks';
import type {
  AccountProviderKind,
  ConnectionTest,
  Effort,
  KeyProviderKind,
  ModelInfo,
  ModelRef,
  ProviderKind,
  RewriteAction,
  TokenProviderKind,
} from '@gitedit/ai';

export type { Category as ProblemCategory, Fix, Problem, ProblemAction, RuleId, Severity as ProblemSeverity };
export type { AccountProviderKind, ConnectionTest, Effort, KeyProviderKind, ModelInfo, ModelRef, ProviderKind, RewriteAction, TokenProviderKind };
export type {
  Observable,
  EventSource,
  Task,
  TaskProgress,
  TaskState,
  ErrorCode,
  GitStatusLetter,
  TreeSnapshot,
  TreeNodeId,
  TreeLabelMode,
  EditRequest,
  RenderResult,
  OutlineItem,
  FrontMatterView,
  RenderedDiffBlock,
  SourceDiffRow,
  PropertyRow,
  ConflictRegion,
  Resolution,
  DocsRootCandidate,
  DocsRootPreview,
  FileEncoding,
  TextEdit,
  DiagramFormat,
  OfficeFormat,
  FileContent,
  FileKind,
  FileType,
  TableCompare,
};

/** Repository-relative POSIX path, e.g. `docs/guides/deploy.md`. */
export type RepoPath = string;
/** ISO 8601 date-time string. */
export type IsoDate = string;

export interface AppServices {
  readonly app: AppInfoService;
  readonly repositories: RepositoryService;
  readonly accounts: AccountsService;
  readonly settings: SettingsService;
  readonly workspace: WorkspaceService;
  readonly search: SearchService;
  readonly pages: PageService;
  /** draw.io diagrams (FR-DIO-*). */
  readonly diagrams: DiagramService;
  /** Read-only previews of the files that are not pages: PDF, Office, images, tables, code (FR-ASSET-12..14, D-40). */
  readonly files: FileService;
  readonly git: GitService;
  readonly compare: CompareService;
  readonly merge: MergeService;
  /** Checks: problems found on request, fixes, spelling dictionaries (FR-CHECK-01..20, D-33). */
  readonly checks: ChecksService;
  /** The AI assistant and the MCP server for the user's AI tools (FR-AI-08 to FR-AI-43). */
  readonly ai: AiService;
  readonly tasks: TaskService;
  readonly system: SystemService;
  /** Toasts and inline notices (e.g. "Moved Deploy · 12 links in 9 files · Undo"). */
  readonly notifications: EventSource<AppNotification>;
  /** "Refetch this" signals for on-demand data. */
  readonly invalidations: EventSource<Invalidation>;
  dispose(): void;
}

// =====================================================================================================================
// App info
// =====================================================================================================================

export interface AppInfo {
  readonly name: 'GitEdit.md';
  readonly version: string;
  readonly os: OsId;
  /** Which implementation runs (`mock` in dev:web and tests). */
  readonly shell: 'desktop' | 'web' | 'mock';
  readonly capabilities: PlatformCapabilities;
  /** Clock used for relative dates (fixed in the mock: 2026-09-28T10:00:00Z, the design's "today"). */
  now(): Date;
}

export interface Attribution {
  readonly subject: string;
  /** The credit as Help / About shows it, e.g. the GitHub Copilot icon's MIT notice. */
  readonly text: string;
  readonly license: string;
  readonly url?: string;
}

/** Help / About details (dialogs/repo/AboutDialog). */
export interface AboutInfo {
  /** Component versions in display order, e.g. `Electron 44.5.1`, `Chromium …`, `Node …` (the app version is `info.version`). */
  readonly versions: readonly { readonly name: string; readonly version: string }[];
  /**
   * The git in use (`"git 2.53.0 (system)"` + executable path, where it comes from, whether it is new enough); `null`
   * when no git was found (`GIT_NOT_FOUND`).
   */
  readonly git: {
    readonly version: string;
    readonly path: string | null;
    readonly source: GitProgramSource;
    readonly supported: boolean;
  } | null;
}

/** Where the git in use comes from: chosen in Settings, found automatically (PATH, install places) or shipped with the app. */
export type GitProgramSource = 'found' | 'chosen' | 'bundled';

/** The git program the app runs (Settings > Git; IMPLEMENTATION 3.7 "Finding git"). */
export interface GitProgramView {
  /** The git in use; `null` when none was found (`GIT_NOT_FOUND`). */
  readonly inUse: {
    /** Absolute path of the executable. */
    readonly path: string;
    /** `2.47.1`. */
    readonly version: string;
    readonly source: GitProgramSource;
    /** At least `MIN_GIT_VERSION` (`@gitedit/git`); older ones fail with `GIT_TOO_OLD`. */
    readonly supported: boolean;
  } | null;
  /** The program chosen in Settings, also while it cannot be used (then `inUse` is the git found automatically); `null` = none. */
  readonly chosenPath: string | null;
}

/**
 * Choosing the git program (Settings > Git, desktop). The desktop host owns the choice: the file comes from a native
 * dialog in main and is checked by the host before it is kept, so nothing the renderer stores can make the app run a
 * program. A change applies without a restart (open repositories switch at their next git call).
 */
export interface GitProgramService {
  /** `null` until the first answer ({@link GitProgramService.refresh}). */
  readonly state: Observable<GitProgramView | null>;
  /** Asks again (Settings > Git does when it opens). */
  refresh(): Promise<GitProgramView>;
  /**
   * The native file dialog for the git program (`git.exe` on Windows). Only a file that runs as git, at least
   * `MIN_GIT_VERSION`, is kept and used: otherwise `GIT_NOT_FOUND` (not git, or it does not run) or `GIT_TOO_OLD`, and
   * nothing changes. `null` when the dialog was cancelled.
   */
  choose(): Promise<GitProgramView | null>;
  /** Forgets the chosen program and goes back to the git found automatically. */
  resetToAutomatic(): Promise<GitProgramView>;
}

/**
 * Updates of the installed desktop app (Settings > Updates, the status bar's "Update to …"; D-35). Main checks the
 * website with electron-updater, downloads newer versions and verifies them (SHA-512) before they are offered;
 * installing restarts the app after every window wrote its pending changes. The same shape as the desktop's `UpdateState`.
 */
export interface UpdateView {
  /**
   * Whether this copy can update itself; else `unsupportedReason` says why (a development build, not installed by our
   * installer, macOS without signing, or installed from the Microsoft Store, which updates it: D-53).
   */
  readonly supported: boolean;
  readonly unsupportedReason: 'dev' | 'not-installed' | 'unsigned' | 'store' | null;
  readonly currentVersion: string;
  /** Check at start and every few hours and download what is found (default on). */
  readonly automatic: boolean;
  readonly phase: 'idle' | 'checking' | 'downloading' | 'ready' | 'installing';
  /** The newer version the website offers; `null` when this is the newest (or nothing was checked yet). */
  readonly available: {
    readonly version: string;
    readonly size: number;
    readonly releaseNotesUrl: string | null;
    /** Its installer on the website, for installing it by hand when the download fails. */
    readonly downloadUrl: string | null;
  } | null;
  readonly progress: { readonly received: number; readonly total: number } | null;
  /** ISO time of the last check that reached the website. */
  readonly lastCheckedAt: string | null;
  /** Why the last check, download or install failed (cleared by the next attempt). */
  readonly error: { readonly code: ErrorCode; readonly message: string } | null;
  /** Installing asks for the computer's administrator password (Linux). */
  readonly asksForPassword: boolean;
  /** The verified installer is on disk ({@link UpdateService.openInstaller}). */
  readonly installerReady: boolean;
}

/** {@link AppInfoService.updates}. */
export interface UpdateService {
  /** `null` until the first answer from main. */
  readonly state: Observable<UpdateView | null>;
  /** Checks now and downloads a newer version (progress and outcome arrive in `state`). `UNSUPPORTED` when `supported` is false. */
  check(): Promise<void>;
  setAutomatic(on: boolean): Promise<void>;
  /** Restarts into the downloaded version: pending changes are written, the installer runs, the new version starts. */
  install(): Promise<void>;
  /** Opens the downloaded installer with the OS (when installing failed). */
  openInstaller(): Promise<void>;
}

export interface AppInfoService {
  readonly info: AppInfo;
  /** Effective theme (settings `theme`, following the OS when `system`) — FR-UX-03. */
  readonly theme: Observable<'light' | 'dark'>;
  attributions(): Promise<readonly Attribution[]>;
  /** Versions and the git in use for Help / About. Optional: the About dialog falls back to `info` and `git.state`. */
  about?(): Promise<AboutInfo>;
  /** The git program and choosing it (desktop). Absent in shells without a git program (web): Settings hides its Git section. */
  readonly gitProgram?: GitProgramService;
  /** Updates of the installed app (desktop, D-35). Absent elsewhere: Settings hides its Updates section. */
  readonly updates?: UpdateService;
  /** What only the web app has (`info.shell === 'web'`): the demo and its updates. Absent in the desktop app. */
  readonly web?: WebShellService;
}

/**
 * The web app's shell (apps/web) as the shared app sees it (the WebEditor boards). The web app has no AI features: where
 * the desktop app has one, it invites to the desktop app instead (`DesktopInvite`).
 */
export interface WebShellService {
  /**
   * The open repository is the website's demo (`/demo`): it lives only in this browser and has nowhere to push. The
   * page shows the demo banner (WebEditorDemo).
   */
  readonly demo: boolean;
  /** Puts the demo back the way it started (the tab reloads). */
  startOverDemo(): void;
  /** Leaves the demo for the web app's start, where your own repositories open. */
  leaveDemo(): void;
  /** Opens the demo from the start page ("Open the demo", WebStart board's first visit). */
  openDemo(): void;
  /**
   * The browser can open folders of the computer (the local folder mode: Chromium's File System Access API, experimental;
   * F59). The start page then offers "Open local folder…" (`repositories.pickFolder`). Absent: not offered.
   */
  readonly localFolders?: boolean;
  /**
   * A newer version was deployed and is ready to use (the service worker installed it, or another tab already switched
   * to it; WebEditorUpdate). `false` until then.
   */
  readonly updateReady: Observable<boolean>;
  /** Switches to the new version: the tab reloads and opens the same place again (other tabs are not reloaded). */
  reloadToUpdate(): void;
  /**
   * The commit of GitEdit.md's repository this build was made from (40 hex digits), when the build knew it. Help / About
   * and "How this works" link the source code of exactly this version (AGPL-3.0 section 13: whoever uses the web app
   * gets the source of the version they use; D-46, F58), and the build is reproducible from it (`pnpm verify:web`).
   */
  readonly sourceCommit?: string;
  /**
   * The browser's storage for this site (NFR-05, F58): `null` until measured. Pages and the start page warn when it is
   * nearly full (at the quota edits and downloads fail; a disk that runs full may make the browser clear the site's
   * data); the start page says when
   * the browser clears the data of a site not visited for some days (Safari). Absent: never shown (the demo).
   */
  readonly storage?: Observable<WebStorageView | null>;
}

/** {@link WebShellService.storage}. */
export interface WebStorageView {
  /** Bytes this site uses and may use (`navigator.storage.estimate()`), `null` where the browser does not say. */
  readonly usage: number | null;
  readonly quota: number | null;
  /** Little room left: 90% of the quota used, or under 500 MB left of a quota of 2 GB or more (`apps/web` `storageView`). */
  readonly nearlyFull: boolean;
  /** The browser clears the site's data after this many days without a visit (Safari outside a web app: 7), else `null`. */
  readonly clearsAfterIdleDays: number | null;
}

// =====================================================================================================================
// Repositories: Welcome, Setup, clone, init (FR-REPO-01..07)
// =====================================================================================================================

export interface RecentRepository {
  /** Stable key (absolute path hash on desktop). */
  readonly id: string;
  /** `acme/platform` (owner/name from origin, else folder name). */
  readonly displayName: string;
  readonly absPath: string;
  /** Home-abbreviated: `~/src/platform`. */
  readonly displayPath: string;
  /** Docs root (`docs`) or `null` for the repo root ("repo root" chip). */
  readonly docsRoot: RepoPath | null;
  /** Chip label: `docs/`, `docs/adr/`, `repo root`. */
  readonly docsRootLabel: string;
  readonly lastBranch: string | null;
  readonly lastOpenedAt: IsoDate;
}

export interface SpaceView {
  readonly name: string;
  readonly root: RepoPath;
  /** `docs/` or `repo root`. */
  readonly label: string;
  readonly active: boolean;
}

/** The repository open in this window (null on Welcome/Setup). */
export interface CurrentRepository {
  readonly id: string;
  readonly displayName: string;
  readonly absPath: string;
  readonly displayPath: string;
  /** Active docs root (`docs`, or `''` for the repo root). */
  readonly docsRoot: RepoPath;
  /** Tree header label `docs/`. */
  readonly docsRootLabel: string;
  readonly spaces: readonly SpaceView[];
  /** `'shared'` when the docs root comes from `.gitedit/config.yml`, `'local'` for a user override, `'default'` for none. */
  readonly docsRootSource: 'shared' | 'local' | 'default';
  /**
   * Why this repository cannot be changed here (the git engine's `readOnlyReason`), or `null`. The web app shows
   * repositories read-only until it writes (D-60, the web plan's phase 3): while set, the tree, the page menu and the
   * folder page leave out their write actions (new page or diagram, rename, move, duplicate, convert, delete, fixes),
   * and pages open read-only.
   */
  readonly readOnlyReason: string | null;
  /**
   * Files of the checked-out commit the app shows (pages, images, diagrams) that this copy of the repository does not
   * have, because each alone is over the browser's download limit (the web app's sparse clone, D-60). They are in git
   * but not on disk; the tree tells the user (WebLeftOut). Always empty on the desktop.
   */
  readonly leftOut: readonly RepoPath[];
}

export interface FolderInspectionView {
  readonly absPath: string;
  readonly displayPath: string;
  readonly exists: boolean;
  readonly isRepository: boolean;
  readonly displayName: string;
  /** A docs root is configured (repo config or local override) → Setup is skipped. */
  readonly hasDocsRoot: boolean;
}

/** Context shown on Setup ("Open repository · Step 2 of 2"). */
export interface SetupContext {
  readonly absPath: string;
  readonly displayName: string;
  readonly displayPath: string;
}

export type OpenResult =
  /** `landing.folder`: the docs have no page yet (a new or empty repository), so the docs folder is shown. */
  | { readonly kind: 'opened'; readonly repository: CurrentRepository; readonly landing: { readonly path: RepoPath; readonly folder?: boolean } }
  /** No docs root configured yet → go to Setup. */
  | { readonly kind: 'needs-docs-root'; readonly context: SetupContext }
  /** Not a git repository → offer `git init` (FR-REPO-01; dialog not designed). */
  | { readonly kind: 'not-a-repository'; readonly absPath: string; readonly displayPath: string }
  /** Desktop: one window per repository; the other window was focused or a new one opened. */
  | { readonly kind: 'opened-elsewhere'; readonly where: 'existing-window' | 'new-window' };

export type DocsRootScope = 'shared' | 'local';

export interface CloneRequest {
  /** HTTPS or SSH URL (FR-REPO-02). */
  readonly url: string;
  /** Absolute destination folder (must not exist or be empty). */
  readonly destination: string;
}

export interface CloneUrlCheck {
  readonly ok: boolean;
  readonly transport: 'https' | 'ssh' | null;
  /** `acme/platform` when recognizable. */
  readonly displayName: string | null;
  readonly message?: string;
}

/** {@link RepositoryService.localOnlyWork}. */
export interface LocalOnlyWorkView {
  readonly commits: number;
  readonly branches: number;
  readonly files: number;
  /** Set-aside changes (stash entries). */
  readonly stashes: number;
}

export interface RepositoryService {
  readonly current: Observable<CurrentRepository | null>;
  /** Sorted by `lastOpenedAt` desc (FR-REPO-04). */
  readonly recent: Observable<readonly RecentRepository[]>;
  /** Native folder dialog (Ctrl O). `null` when cancelled. */
  pickFolder(): Promise<string | null>;
  /** Absolute path of a dropped folder (drop zone), or `null` (e.g. dev:web). */
  pathForDroppedFile(file: File): string | null;
  inspect(absPath: string): Promise<FolderInspectionView>;
  /**
   * Opens a folder: straight to the page view when a docs root is known, else Setup. `GIT_NOT_FOUND`, `DUBIOUS_OWNERSHIP`.
   * `replace`: the folder is another worktree of the open repository and takes its place in this window (unless another
   * window already shows it); without a docs root of its own it uses the open repository's.
   */
  open(absPath: string, o?: { readonly replace?: boolean }): Promise<OpenResult>;
  /** Opens at the stored docs root and last branch (skips Setup). `NOT_FOUND` if the folder is gone. */
  openRecent(id: string): Promise<OpenResult>;
  removeRecent(id: string): Promise<void>;
  /**
   * The web app only (F58 security review, S1 and S2): what exists only in this browser of the recent repository `id`
   * (commits on any branch that no remote has, those branches, changed files, set-aside changes): what {@link removeFromBrowser} loses.
   * Absent elsewhere, and on the start page it is not offered for local folders.
   */
  localOnlyWork?(id: string): Promise<LocalOnlyWorkView>;
  /** The web app only: deletes the repository `id` from this browser (files, history, drafts, its data) and the list. `LOCKED` while it is open. */
  removeFromBrowser?(id: string): Promise<void>;
  /** The web app only: the repository `id` with its history as a zip ("Download a copy", without opening it). */
  exportCopyOf?(id: string, signal?: AbortSignal): Promise<{ readonly fileName: string; readonly bytes: Uint8Array }>;
  /** `git init` (FR-REPO-01), then `open`. */
  init(absPath: string): Promise<OpenResult>;
  checkCloneUrl(url: string): Promise<CloneUrlCheck>;
  /** Suggested destination (`~/src/<name>`). */
  suggestCloneDestination(url: string): Promise<string>;
  pickCloneDestination(): Promise<string | null>;
  /** Progress + cancel (FR-REPO-02). Resolves with the result of opening the clone (usually `needs-docs-root`). `AUTH_REQUIRED`, `AUTH_FAILED`, `NETWORK`, `ALREADY_EXISTS`. */
  clone(request: CloneRequest): Task<OpenResult>;
  /** Setup (FR-REPO-05, FR-REPO-08): candidates with Markdown counts; exactly one `suggested`. */
  docsRootCandidates(absPath: string): Promise<readonly DocsRootCandidate[]>;
  /** Read-only preview ("Opening changes no files."). `nodes: null` → dashed placeholder. */
  previewDocsRoot(absPath: string, root: RepoPath): Promise<DocsRootPreview>;
  /**
   * Saves the choice and opens (FR-REPO-06): `shared` writes `.gitedit/config.yml` `spaces` (uncommitted; appears in
   * Changes), `local` stores a user override (repository unchanged).
   */
  confirmDocsRoot(absPath: string, choice: { readonly root: RepoPath; readonly scope: DocsRootScope; readonly spaceName?: string }): Promise<OpenResult>;
  /** Switches the active space (FR-REPO-07). */
  switchSpace(name: string): Promise<void>;
  /** Closes the repository in this window (repo switcher → Welcome). Writes pending changes first. */
  close(): Promise<void>;
}

// =====================================================================================================================
// Accounts (FR-REPO-03). Desktop: GitHub in the browser (device flow, F3) or a personal access token.
// =====================================================================================================================

export type GitHubAccountState =
  | { readonly status: 'signed-out' }
  | {
      readonly status: 'signing-in';
      readonly userCode?: string;
      readonly verificationUri?: string;
      /** Web: "Stay signed in on this browser" for this sign-in (WebSignIn board); absent on the desktop. */
      readonly staySignedIn?: boolean;
    }
  | {
      readonly status: 'signed-in';
      readonly login: string;
      readonly avatarUrl?: string;
      /** How the user signed in: in the browser, or with a personal access token. */
      readonly method?: 'browser' | 'token';
      /**
       * Browser sign-in through the GitEdit.md GitHub App: the GitHub page where the user chooses the repositories the
       * app may reach (its sign-in works only there).
       */
      readonly accessUrl?: string;
      /** Web, sign-in by code: whether it renews itself; otherwise it ends at `expiresAt` (ms since the epoch). */
      readonly staySignedIn?: boolean;
      readonly expiresAt?: number;
    }
  | { readonly status: 'unavailable'; readonly reason: string };

/** The git hosts other than GitHub the web app signs in to with a personal access token (D-60, WebSignIn board). */
export type GitHostId = 'gitlab' | 'bitbucket' | 'azure' | 'codeberg';

/** The web app's sign-in to one of those hosts; `login` is absent where the host's token is kept without a check. */
export type HostAccountState = { readonly status: 'signed-out' } | { readonly status: 'signed-in'; readonly login?: string };

export interface AccountsService {
  readonly github: Observable<GitHubAccountState>;
  /**
   * Signs in by code: GitHub's device flow, on the desktop in main (F3), on the web in the repo worker through the relay
   * (D-60). While it runs, `github` is `signing-in` with the code to enter on GitHub; the task ends once the user did.
   * `UNSUPPORTED` when the shell has no browser sign-in (the dialog then asks for a token); `AUTH_FAILED` when the user
   * declined on GitHub or the code expired.
   */
  signIn(): Task<GitHubAccountState>;
  signInWithToken(token: string): Promise<GitHubAccountState>;
  signOut(): Promise<void>;
  /**
   * Web only (WebSignIn board): "Stay signed in on this browser" for the sign-in by code that runs now. On: the refresh
   * token is kept (encrypted) and the sign-in renews itself; off: it ends when the browser closes, or after 8 hours.
   */
  setStaySignedIn?(on: boolean): Promise<void>;
  /** Web only: the sign-ins to the other git hosts, by personal access token (D-60). Absent on the desktop. */
  readonly hosts?: Observable<Readonly<Record<GitHostId, HostAccountState>>>;
  /** Web only: checks the token with the host where it can (GitLab.com, Codeberg), then keeps it encrypted in this browser. */
  signInToHost?(host: GitHostId, token: string): Promise<HostAccountState>;
  signOutOfHost?(host: GitHostId): Promise<void>;
}

// =====================================================================================================================
// Settings (user layer, REQUIREMENTS §12)
// =====================================================================================================================

export interface UserSettings {
  readonly theme: 'system' | 'light' | 'dark';
  /** `null` = use the repo default (`pages.treeLabel`). The tree toggle writes the per-repo override instead. */
  readonly treeLabels: TreeLabelMode | null;
  /**
   * The app-wide Read | Edit mode (FR-EDIT-01): every page opens in it, so editing goes on from page to page until
   * the page header's switch goes back to Read. Kept across restarts.
   */
  readonly pageMode: 'read' | 'edit';
  /** Source mode split preview (Source.md: default on). */
  readonly sourceSplit: boolean;
  readonly diff: {
    readonly view: 'rendered' | 'source';
    readonly layout: 'inline' | 'split';
    readonly ignoreWhitespace: boolean;
    readonly compareFileView: 'list' | 'tree';
    /** Changes "Show as" (Changes board ⋯ menu): the changed files as a flat list or in their folders. */
    readonly changesFileView: 'list' | 'tree';
    /** Changes "Names": rows are labelled by page title or by file name (like the page tree's Aa / .md). */
    readonly changesLabels: TreeLabelMode;
  };
  /**
   * Width of the text column in Read and Edit in CSS px at 100 % text size (#180), set by dragging the column's edges or
   * by the presets in Settings > Appearance. Default: the design width (680, Main.md §2.4); see `clampContentWidth` in
   * `services/contentWidth.ts`, which also reads the `'normal'` / `'wide'` of earlier versions.
   */
  readonly contentWidth: number;
  /**
   * The last Custom page width (neither Default nor Full width) in CSS px (#180): Settings > Appearance > Page width >
   * Custom goes back to it. Default: 880 (the "Wide" of earlier versions); see `customContentWidth`.
   */
  readonly contentWidthCustom: number;
  /**
   * Width of the left panel (page tree, or the side panel of Changes/Compare/Merge) in CSS px, set by dragging its
   * divider. The design size (280, Main.md §2.1) is the minimum; see `clampTreeWidth` in `shell/Appearance.tsx`.
   */
  readonly treeWidth: number;
  /**
   * Width of the chat panel (beside the page and in the diagram editor) in CSS px, set by dragging the divider on its
   * left edge. Default: the design size (380, AiChat board); see `clampChatWidth` in `shell/Appearance.tsx`.
   */
  readonly chatWidth: number;
  /** Percent, 100 = design size (FR-UX-03). */
  readonly fontScale: number;
  readonly spellcheck: { readonly enabled: boolean; readonly languages: readonly string[] };
  /**
   * Settings > Spelling "Check grammar and style" (FR-CHECK-22, D-56): English pages get grammar findings from Harper
   * when checks run. Off by default.
   */
  readonly grammar: { readonly enabled: boolean };
  /**
   * Settings > Spelling "Check while typing" (F31, FR-CHECK-23, D-57): the page open in the editor is checked with the cheap rules
   * (`LIVE_RULES`: spelling, repeated words, the glossary, conflict markers, possible secrets) when it opens and after
   * each pause in typing; other rules still wait for a run. Off by default.
   */
  readonly checksWhileTyping: boolean;
  readonly remoteImages: 'load' | 'click-to-load';
  /**
   * Which page the image of a multi-page `.drawio.svg` / `.drawio.png` shows (FR-DIO-07): `first` = the repo's export
   * page (`diagrams.exportPage`, 0 = the first page), whichever page is open when saving; `current` = the page open
   * when saving.
   */
  readonly diagramImagePage: DiagramImagePage;
  /**
   * Boot the draw.io editor before the first "Edit diagram", when the repository has diagrams, so that open is fast
   * (IMPLEMENTATION 3.9 "Start-up", D-30): in the background once the app is idle after start-up where the editor runs
   * in a process of its own (desktop, `DiagramService.editorIsolated`), otherwise on the first hover or focus of an
   * "Edit diagram" action. Without it the first open boots the editor (2–3 s); either way the editor is kept warm after
   * an open, so later opens are fast.
   */
  readonly diagramEditorPreload: boolean;
  /**
   * The bottom Problems panel (FR-CHECK-05, Problems board): whether it is open and its height in CSS px, set by
   * dragging its divider. Default closed, 280.
   */
  readonly problemsPanel: { readonly open: boolean; readonly height: number };
  /** AI on this computer (FR-AI-09, FR-AI-29): the master switch, the provider and the chat's model. */
  readonly ai: AiUserSettings;
}

/** {@link UserSettings.ai}. Per-repository AI settings live in {@link AiService.settings}. */
export interface AiUserSettings {
  /** "Use AI features": every AI feature on this computer (FR-AI-09). Off: nothing is sent, no AI buttons show. */
  readonly enabled: boolean;
  /**
   * The providers the user set up on this computer ("Use" in Settings > AI, D-42). Several can be on at once: each one
   * that is on and ready (an API key, an endpoint, or a signed-in account) offers its models in the model pickers.
   */
  readonly providers: Readonly<Record<ProviderKind, boolean>>;
  /** OpenAI-compatible base URL (`http://localhost:11434/v1`). */
  readonly endpoint: string;
  /**
   * The model new conversations start with, with its provider; the commit message suggestion and Agent on a selection
   * use it too. When its provider is off or not ready, the first model of a ready provider is used instead.
   */
  readonly model: ModelRef;
  /**
   * The effort last chosen next to the message box for each model, by `modelRefKey` (`copilot:gpt-6`; FR-AI-30): a
   * model the user has not chosen one for starts with Medium, or the level nearest to it the model offers.
   */
  readonly efforts: Readonly<Record<string, Effort>>;
  /**
   * The models turned on or off for the chat in Settings, by `modelRefKey` (D-42). A model that is not in it is on,
   * unless it is outdated (`outdatedModels`).
   */
  readonly models: Readonly<Record<string, boolean>>;
  /**
   * The chat's mode (FR-AI-30), chosen next to the message box; the last choice stays for new conversations. `ask`:
   * the agent only reads and answers, even where the repository allows edits; `edit`: it may change pages, diagrams
   * and assets when the repository's chat access is Edit (it never widens that access).
   */
  readonly chatMode: AiChatMode;
  /** Most tokens one request may use (FR-AI-33); 0 = no budget. */
  readonly tokenBudget: number;
  /**
   * Settings > AI "Note AI help in commits" (FR-AI-45, D-59): a commit that holds changes still marked as AI changes
   * gets an `Assisted-by:` trailer per AI by default. The commit form's checkbox can leave it out for one commit. On by
   * default.
   */
  readonly assistedBy: boolean;
}

/** See {@link UserSettings.diagramImagePage}. */
export type DiagramImagePage = 'first' | 'current';

export interface SettingsService {
  readonly value: Observable<UserSettings>;
  update(patch: Partial<UserSettings>): Promise<void>;
  reset(): Promise<void>;
}

// =====================================================================================================================
// Workspace: tree, folder index, structural edits (FR-TREE-*, FR-LINK-02, FR-ASSET-*)
// =====================================================================================================================

/** Per-repository tree UI state, persisted in app data (FR-TREE-13). */
export interface TreeUiState {
  /** Effective label mode (user override or repo default). */
  readonly labels: TreeLabelMode;
  readonly showAssets: boolean;
  /** Collapsed flags by node id. Missing = expanded. The design starts with `runbooks` and `adr` collapsed. */
  readonly collapsed: Readonly<Record<TreeNodeId, boolean>>;
}

/** The parts of the repo config the UI needs. */
export interface WorkspaceConfigView {
  readonly docsRoot: RepoPath;
  readonly markdown: {
    readonly bullet: '-' | '*' | '+';
    readonly emphasis: '_' | '*';
    readonly strong: '**' | '__';
    readonly headingStyle: 'atx' | 'setext';
    readonly lineWrap: LineWrap;
  };
  readonly assets: { readonly strategy: AssetStrategy; readonly warnSizeKB: number };
  readonly git: {
    readonly protectedBranches: readonly string[];
    readonly branchPrefix: string;
    readonly commitTemplate: string;
    readonly pullStrategy: 'merge' | 'rebase' | 'ff-only';
  };
  readonly pages: { readonly order: 'alphabetical' | 'frontmatter' | 'orderFile'; readonly folderPageFiles: readonly string[] };
  readonly configFileExists: boolean;
  readonly diagnostics: readonly { readonly severity: 'info' | 'warning' | 'error'; readonly message: string; readonly line?: number }[];
}

export type BreadcrumbKind = 'home' | 'folderpage' | 'folder' | 'page';

export interface BreadcrumbItem {
  readonly label: string;
  /** Target of the crumb: a page path, or a folder path for plain folders. */
  readonly path: RepoPath;
  readonly kind: BreadcrumbKind;
  readonly current: boolean;
}

/** What the content area shows for a path (FR-TREE-02). */
export type RouteTarget =
  | { readonly kind: 'page'; readonly path: RepoPath; readonly nodeId: TreeNodeId }
  | { readonly kind: 'folder-index'; readonly folder: RepoPath; readonly nodeId: TreeNodeId }
  | { readonly kind: 'asset'; readonly path: RepoPath; readonly nodeId: TreeNodeId }
  | { readonly kind: 'missing'; readonly path: RepoPath };

export type LastChange =
  | { readonly kind: 'working-tree'; readonly editedAt: IsoDate }
  | { readonly kind: 'commit'; readonly date: IsoDate; readonly sha: string; readonly shortSha: string; readonly subject: string; readonly authorName: string };

/**
 * A page of a folder index, or one of its folders without README.md (`kind: 'folder'`: `path` is the folder, which
 * opens its own folder index; `fileName` ends in `/`; `pageCount` pages at or below it).
 */
export interface FolderIndexEntry {
  readonly kind: 'page' | 'folder';
  readonly id: TreeNodeId;
  readonly title: string;
  readonly description: string | null;
  readonly fileName: string;
  readonly path: RepoPath;
  readonly status: GitStatusLetter | null;
  readonly lastChange: LastChange | null;
  readonly pageCount?: number;
}

/** Plain folder index (Folder board). */
export interface FolderIndexView {
  readonly folder: { readonly name: string; readonly path: RepoPath; readonly displayPath: string; readonly readmePath: string };
  readonly breadcrumbs: readonly BreadcrumbItem[];
  readonly sort: 'alphabetical' | 'frontmatter' | 'orderFile';
  /** Pages and folders without README.md, in tree order. */
  readonly pages: readonly FolderIndexEntry[];
  /** Hidden asset folder names while the tree hides assets (`["deploy.assets"]`). */
  readonly hiddenAssetFolders: readonly string[];
}

/** A planned structural edit, ready for preview/confirmation. */
export interface EditPlanView {
  readonly id: string;
  readonly label: string;
  readonly request: EditRequest;
  readonly files: readonly PlannedFileChange[];
  readonly summary: { readonly files: number; readonly linksRewritten: number; readonly assetsMoved: number };
  readonly warnings: readonly EditWarning[];
  readonly needsConfirmation: boolean;
  /** Page to open after applying (new page, moved page, new README). */
  readonly resultPath: RepoPath | null;
  /** For `insertAsset`: the Markdown to insert, the stored path and the link to it from the page (encoded like a Markdown link). */
  readonly asset?: { readonly path: RepoPath; readonly markdown: string; readonly link: string; readonly oversize: boolean };
}

export interface AppliedEditView {
  readonly id: string;
  readonly planId: string;
  readonly label: string;
  /** Toast text: `Moved "Deploy to production" · 12 links in 9 files`. */
  readonly message: string;
  readonly resultPath: RepoPath | null;
  readonly undoable: boolean;
  readonly appliedAt: IsoDate;
}

/** One file of the "Unused files" report ({@link WorkspaceService.unusedFiles}). */
export interface UnusedFile {
  readonly path: RepoPath;
  /** File name (`pipeline-old.png`). */
  readonly name: string;
  /** Its folder relative to the docs root, with a trailing `/` (`guides/deploy.assets/`; `''` for the docs root). */
  readonly folder: string;
  /** `null` when the size is not known. */
  readonly sizeBytes: number | null;
}

/** FR-ASSET-09: the files of a folder that no page links to. */
export interface UnusedFilesView {
  /** The folder searched (the docs root when none was given). */
  readonly folder: RepoPath;
  /** The folder for display (`docs/`, `guides/`). */
  readonly displayFolder: string;
  /** Sorted by path. */
  readonly files: readonly UnusedFile[];
  /** Sum of the known sizes. */
  readonly totalBytes: number;
  /** `false` while pages are still being read: `files` is empty then, try again in a moment. */
  readonly complete: boolean;
}

export interface WorkspaceService {
  /** `null` while no repository is open or the first build runs. On a cold cache titles patch in (`titlesComplete`). */
  readonly tree: Observable<TreeSnapshot | null>;
  readonly treeState: Observable<TreeUiState>;
  readonly config: Observable<WorkspaceConfigView | null>;
  /** Quick toggle in the tree header (FR-TREE-03); persisted as the per-repo user override. `null` resets to the repo default. */
  setTreeLabels(mode: TreeLabelMode | null): Promise<void>;
  setShowAssets(show: boolean): Promise<void>;
  setCollapsed(id: TreeNodeId, collapsed: boolean): Promise<void>;
  /** "Reveal current page": expands all ancestors (FR-TREE-13). */
  reveal(path: RepoPath): Promise<void>;
  resolveRoute(path: RepoPath): Promise<RouteTarget>;
  breadcrumbs(path: RepoPath): Promise<readonly BreadcrumbItem[]>;
  folderIndex(folder: RepoPath): Promise<FolderIndexView>;
  /** Plans a structural edit (create, child page, rename, move, duplicate, delete, README, reorder, asset insert, restore). */
  plan(request: EditRequest): Promise<EditPlanView>;
  /**
   * Applies a plan. `STALE_PLAN` if files changed since planning (re-plan), `LOCKED`, `OPERATION_IN_PROGRESS`, `CASE_CLASH`.
   * `by`: an AI caller (`Chat`, an MCP client) whose change it is: what it changes in the open pages, such as the links a
   * move rewrites, is marked as that caller's (FR-AI-27, D-36).
   */
  apply(planId: string, o?: { readonly by?: string }): Promise<AppliedEditView>;
  discardPlan(planId: string): Promise<void>;
  undo(appliedId: string): Promise<AppliedEditView>;
  readonly lastApplied: Observable<AppliedEditView | null>;
  /** Relative link from `fromPage` to `target` ("Copy relative link"; Q-13 folder pages as `foo/README.md`). */
  relativeLink(fromPage: RepoPath | null, target: RepoPath): Promise<string>;
  /** Absolute host path for "Reveal in file manager" (`null` without host paths). */
  absolutePath(path: RepoPath): Promise<string | null>;
  /**
   * "Find unused files" (FR-ASSET-09): images, diagrams and other files at or below `folder` (default: the docs root)
   * that no page links to or embeds. Open pages write what is pending first, so a link typed moments ago counts. Delete
   * them with `plan({ kind: 'delete', targets })`.
   */
  unusedFiles(folder?: RepoPath | null): Promise<UnusedFilesView>;
}

// =====================================================================================================================
// Search: quick open (FR-LINK-01)
// =====================================================================================================================

export interface QuickOpenPageResult {
  readonly title: string;
  readonly path: RepoPath;
  /** Indices into `title` to render bold. */
  readonly highlight: readonly number[];
}

export interface QuickOpenHeadingResult {
  readonly text: string;
  readonly anchor: string;
  readonly level: number;
  readonly pageTitle: string;
  readonly pagePath: RepoPath;
  readonly highlight: readonly number[];
}

export interface QuickOpenResult {
  readonly query: string;
  /** `recent` = empty query ("Recent pages"), `headings` = `#` prefix. */
  readonly mode: 'recent' | 'search' | 'headings';
  readonly pages: readonly QuickOpenPageResult[];
  readonly headings: readonly QuickOpenHeadingResult[];
  readonly total: number;
  /** Folder for "Create page “…” in guides/" (the current page's folder). */
  readonly createTarget: { readonly folder: RepoPath; readonly label: string } | null;
  /** Index still building ("Indexing pages…"). */
  readonly indexing: boolean;
}

export interface SearchService {
  /** Top 5 pages + top 4 headings. `currentPage` decides the create target. */
  quickOpen(query: string, o?: { readonly currentPage?: RepoPath | null; readonly signal?: AbortSignal }): Promise<QuickOpenResult>;
  readonly recentPages: Observable<readonly { readonly title: string; readonly path: RepoPath }[]>;
  recordVisit(path: RepoPath): Promise<void>;
  /**
   * Full-text search over the docs root (FR-SRCH-01): ranked pages with a highlighted snippet each. Words are ANDed
   * and match as prefixes and as other forms of the word (English and German stemming by the page's `lang`, else the
   * Settings languages), a word found nowhere also a typo away (F36); `"…"` is a phrase, `-word` excludes; case and
   * accents are ignored. An empty query with filters lists the matching pages by title. `CANCELLED` when `signal`
   * aborts.
   */
  fullText(query: string, o?: { readonly filters?: FullTextFilters; readonly limit?: number; readonly signal?: AbortSignal }): Promise<FullTextResult>;
}

// =====================================================================================================================
// Search: full text (FR-SRCH-01)
// =====================================================================================================================

/** Half-open UTF-16 range into the text it belongs to. */
export interface TextRange {
  readonly from: number;
  readonly to: number;
}

export interface FullTextFilters {
  /** Folder (`docs/guides`): pages inside it. Absent = the whole docs root. */
  readonly folder?: RepoPath;
  /** Pages with any of these front matter tags. */
  readonly tags?: readonly string[];
  /** Pages with any of these front matter statuses. */
  readonly statuses?: readonly string[];
}

export interface FullTextHit {
  readonly path: RepoPath;
  readonly title: string;
  /** Matched words in `title`. */
  readonly titleMarks: readonly TextRange[];
  /** One line of the page's text around the best match, `…` where cut. */
  readonly snippet: string;
  /** Matched words in `snippet`. */
  readonly marks: readonly TextRange[];
  /**
   * The section of the best match: opening the hit scrolls to `anchor`. `null` above the first heading. `marks`:
   * matched words in the heading (the snippet then shows the section's text).
   */
  readonly heading: { readonly text: string; readonly anchor: string; readonly marks: readonly TextRange[] } | null;
  /** Matching words on the whole page. */
  readonly matches: number;
  readonly tags: readonly string[];
  readonly status: string | null;
}

export interface FullTextFacet {
  readonly value: string;
  /** Pages carrying it (whole docs root). */
  readonly count: number;
}

export interface FullTextResult {
  readonly query: string;
  readonly hits: readonly FullTextHit[];
  /** Every matching page, not only the returned hits. */
  readonly total: number;
  /** `false` when there was nothing to search for (empty query, no filters). */
  readonly searched: boolean;
  /** Index still building ("Indexing pages…"); results may be incomplete. */
  readonly indexing: boolean;
  /** Tags and statuses in the docs root, most used first (filter menus). */
  readonly facets: { readonly tags: readonly FullTextFacet[]; readonly statuses: readonly FullTextFacet[] };
}

// =====================================================================================================================
// Pages: read, render, edit sessions, time travel (FR-MD-*, FR-EDIT-*, FR-REPO-09, FR-GIT-09)
// =====================================================================================================================

export interface FileInfo {
  /** Status bar: `LF` | `CRLF` | `CR` | `Mixed`. */
  readonly eolLabel: string;
  /** `UTF-8`, `UTF-8 BOM`, `UTF-16 LE`. */
  readonly encodingLabel: string;
  readonly language: 'Markdown';
}

export interface PageView {
  readonly path: RepoPath;
  readonly nodeId: TreeNodeId;
  readonly kind: 'page' | 'folderPage';
  readonly title: string;
  readonly breadcrumbs: readonly BreadcrumbItem[];
  readonly gitStatus: GitStatusLetter | null;
  /** Right panel "Last change" (null for a new, uncommitted page). */
  readonly lastCommit: Extract<LastChange, { kind: 'commit' }> | null;
  /** Page menu "Compare with previous version" enabled. */
  readonly hasPreviousVersion: boolean;
  readonly fileInfo: FileInfo;
  /** Sanitized blocks, outline (right panel), front matter (properties row). */
  readonly rendered: RenderResult;
  /** Blob oid of the bytes rendered. */
  readonly oid: string;
  /** Set when the page cannot be edited (Edit segment disabled with this tooltip). */
  readonly readOnlyReason: string | null;
  /**
   * Set when the Markdown parser is not given the page (R3-15, #186): it is longer, deeper nested or slower to read
   * than its limits allow. The sentence says which; {@link rendered} is the text as it is written, and Edit shows the
   * page in Source. Absent or `null`: the page is rendered.
   */
  readonly tooComplex?: string | null;
}

/**
 * A recovery draft that an earlier version of GitEdit.md kept (NFR-05, D-28): the "Recover unsaved changes" list. Since
 * D-36 every edit is written to disk as it is made and no new drafts are written.
 */
export interface PageDraftView {
  readonly path: RepoPath;
  readonly title: string;
  readonly savedAt: IsoDate;
}

/**
 * What restoring a kept draft gives, compared with the file on disk now (NFR-05, D-28, D-36). `diff.left` is the file on
 * disk, `diff.right` what Restore writes.
 * - `unchanged`: the file is still the version the draft was edited from; the right side is the draft.
 * - `merged`: the file changed since, and the draft's edits apply cleanly to it (3-way); the right side is the merge.
 * - `conflict`: the file changed since and the edits overlap; the right side is the draft as written. Restoring
 *   replaces the version on disk with it.
 * - `deleted`: the file is gone; the left side is empty and restoring writes the draft back as the file.
 */
export interface PageDraftCompareView {
  readonly path: RepoPath;
  readonly title: string;
  readonly savedAt: IsoDate;
  readonly disk: 'unchanged' | 'merged' | 'conflict' | 'deleted';
  readonly diff: PageDiffView;
}

/** Two texts of a page to diff (`null` = that side does not exist), with their column labels (D-28). */
export interface TextDiffRequest {
  readonly path: RepoPath;
  readonly oldText: string | null;
  readonly newText: string | null;
  readonly left: PageDiffView['left'];
  readonly right: PageDiffView['right'];
  readonly chip?: string | null;
  readonly ignoreWhitespace?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * The write state of an open page (D-36): every edit is written to the working tree shortly after it is made, so there
 * is no unsaved state to show, only writes that failed and changes made outside GitEdit.md.
 */
export interface EditSessionState {
  /** A change is waiting to be written (at most ~2 s) or a write runs. */
  readonly writing: boolean;
  readonly lastWrittenAt: IsoDate | null;
  /**
   * The file was deleted outside GitEdit.md while the page was open (FR-REPO-09): writes stop until "Put it back"
   * ({@link PageEditSession.putBack}) writes the editor's text as the file again.
   */
  readonly deleted: boolean;
  /**
   * Edits not written yet and a change made outside GitEdit.md changed the same words (D-37): the editor keeps the
   * user's version, nothing is written, and the page asks which version to keep where they differ
   * ({@link PageEditSession.resolveConflict}). Everything else of both is combined on its own.
   */
  readonly conflict: DiskConflictView | null;
  readonly readOnlyReason: string | null;
  /**
   * The last write failed (`LOCKED`, `PERMISSION_DENIED`, `CONFLICT` when another program keeps changing the file, …):
   * the edits are only in the editor until a write succeeds or the text is the file's again.
   */
  readonly error: { readonly code: ErrorCode; readonly message: string } | null;
  /**
   * The page's text is not given to the Markdown parser (R3-15, #186: longer, deeper nested or slower to read than its
   * limits allow; checked when the session opens and for every change taken from disk): the sentence says why. The
   * editor shows it in Source only, never as the visual editor. Absent or `null`: it may be shown either way.
   */
  readonly tooComplex?: string | null;
  /**
   * The file moved while the page was open (a rename or move in the tree or by the AI, the Undo of one; D-36): this
   * session ended with the move, and the page follows the file to this path, where it opens it again. What is typed into
   * the ended session is not written ({@link error} says so). `null`: the file did not move.
   */
  readonly movedTo: RepoPath | null;
}

/**
 * Two versions of one open page to choose from (FR-REPO-09, D-37): the user's, with edits not written yet, and the
 * file's on disk, which another program changed at the same words meanwhile. Not a git merge: nothing is committed and
 * no branch is involved; the page's file is written once the user chose.
 */
export interface DiskConflictView {
  readonly at: IsoDate;
  /**
   * The places to decide (whole blocks; `mine` = the user's version, `theirs` = the file's) and everything else of both
   * versions, combined already. Resolutions apply to it as on the Merge screen (`applyResolutions`).
   */
  readonly doc: MergeDocument;
  /**
   * 1: the user's edits met a change on disk. 2 and up: the version the user chose met a newer change on disk at the
   * same words while they chose (`mine` is then the chosen version, `theirs` the newer file).
   */
  readonly round: number;
  /** The file changed on disk again since this conflict came: that change is combined in when the user has chosen. */
  readonly changedAgain: boolean;
}

/**
 * A changed range of a page (FR-AI-27, D-36): canonical offsets, what changed it, who and when. Marks stay for the rest
 * of the run (closing the page keeps them) until their text is replaced (Undo, retyping) or the file is committed.
 * - `ai`: an AI edit (`by`: `Chat`, or the MCP client's name);
 * - `external`: changed outside GitEdit.md while the page was open in Edit or Source (`by`: `outside GitEdit.md`).
 */
export interface ChangeMarkView {
  readonly id: string;
  readonly kind: 'ai' | 'external';
  readonly from: number;
  readonly to: number;
  readonly by: string;
  readonly at: IsoDate;
}

/**
 * Per path with marks: who made the last AI change still marked (`null`: none), every AI with a change still marked
 * (`ais`, in the order of their last change; FR-AI-45), and whether an outside change is.
 */
export type ChangeMarksSummary = ReadonlyMap<RepoPath, ChangeMarksEntry>;

/** One path of {@link ChangeMarksSummary}. */
export interface ChangeMarksEntry {
  readonly ai: string | null;
  readonly ais: readonly string[];
  readonly external: boolean;
}

/**
 * One open editor session for a page (Edit and Source modes share it; mode switches never reopen). The editor owns
 * the canonical text (md-bridge `CanonicalDocument`); the session mirrors it through `update` and writes it to the
 * working tree shortly after every change (D-36), reloads changes made on disk, and keeps the page's change marks.
 */
export interface PageEditSession {
  readonly id: string;
  readonly path: RepoPath;
  /** Initial canonical document: the file's text when the session opened (or the current text, see the implementation). */
  readonly initial: {
    readonly text: string;
    readonly encoding: FileEncoding;
    readonly baseOid: string | null;
    readonly selection?: { readonly anchor: number; readonly head: number };
  };
  readonly fileInfo: FileInfo;
  /**
   * git's conflict markers in the page as Read finds them (FR-GIT-03, FR-GIT-07): `size` is its `conflict-marker-size`
   * (`.gitattributes`; absent: git's default, longer runs count too), `conflicted` whether git reports the file as
   * conflicted (then marker lines left without their region are git's too). The editor shows each region as one atomic
   * block; it reads this when it is created for the session and again on {@link conflictMarkersChanged}. Absent: markers
   * are Markdown.
   */
  readonly conflictMarkers?: { readonly size?: number; readonly conflicted: boolean };
  /**
   * Fires when {@link conflictMarkers} changed while the session is open (git now reports the file as conflicted, or no
   * longer): the editor projects the page with them again. Absent: they do not change while it is open.
   */
  readonly conflictMarkersChanged?: EventSource<void>;
  readonly state: Observable<EditSessionState>;
  /**
   * Mirrors every canonical change (`edits` relative to the previous text). Cheap and synchronous; schedules the write
   * (500 ms after the last change, at the latest 2 s after the first one not written, D-36).
   */
  update(change: { readonly edits: readonly TextEdit[]; readonly text: string; readonly selection?: { readonly anchor: number; readonly head: number } }): void;
  /**
   * Writes a pending change now and resolves when the file has the text (Mod+S, leaving the page, pagehide, an AI
   * edit). Rejects with a `GitEditError` when it does not: `NOT_FOUND` while the file is deleted on disk
   * ({@link EditSessionState.deleted}), `CONFLICT` while the user has to choose between their version and a change
   * on disk ({@link EditSessionState.conflict}) or another program keeps changing the file, else the failed write's
   * code ({@link EditSessionState.error}).
   */
  flush(): Promise<void>;
  /** "Put it back" after the file was deleted outside GitEdit.md: writes the editor's text as the file again. */
  putBack(): Promise<void>;
  /**
   * The user chose what to keep of the two versions ({@link EditSessionState.conflict}): one resolution per region of
   * `conflict.doc` (a region without one keeps the user's version). The result becomes the page's text as one undoable
   * change (the parts taken from the file are marked "Changed outside GitEdit.md") and is written at once. A change on
   * disk since then is combined with it; where it changed the same words, the page asks again (`round` + 1).
   */
  resolveConflict(resolutions: Readonly<Record<string, Resolution | null>>): void;
  /**
   * Checks the current text against the Markdown parser's limits again (R3-15, #186) and updates
   * {@link EditSessionState.tooComplex}: after the page was changed in Source, the visual editor may show it again.
   * Absent: the session's pages are never checked (the mock services).
   */
  checkMarkdown?(): Promise<void>;
  /**
   * Text the editor must apply without user input: changes made on disk (`external-reload`: not an undo step, except
   * the version the user chose after a conflict, {@link resolveConflict}), link rewrites by structural edits, restores,
   * and fixes applied by {@link ChecksService} while the page is open (`fix`: one undoable change, FR-CHECK-08).
   */
  readonly incoming: EventSource<{
    readonly edits: readonly TextEdit[];
    readonly text: string;
    readonly reason: 'external-reload' | 'link-rewrite' | 'restore' | 'fix' | 'ai';
    readonly addToHistory: boolean;
  }>;
  /**
   * An AI edit (FR-AI-22): `edits` relative to the current text, applied as one undoable change (`incoming`, reason
   * `ai`) that never joins the user's typing, marked (FR-AI-27) and written like the user's edits. `expect`: the text
   * the edits were computed against; `CONFLICT` when the session's text is another one by now (the user typed
   * meanwhile). `created`: the AI just created the page (create_page), so what the edits insert is marked even when it
   * is the text the new page has already (a title only). Optional for test doubles.
   */
  applyAiEdit?(edits: readonly TextEdit[], o: { readonly by: string; readonly expect?: string; readonly created?: boolean }): void;
  /** The page's change marks (FR-AI-27, D-36); absent where the session has none. */
  readonly changeMarks?: Observable<readonly ChangeMarkView[]>;
  /** Lets go of the session (writes what is pending first); the session ends when no holder is left. */
  close(): Promise<void>;
}

export interface PageRevisionView {
  readonly path: RepoPath;
  /** Path at that commit (following renames). */
  readonly pathAtRevision: RepoPath;
  readonly sha: string;
  readonly shortSha: string;
  readonly date: IsoDate;
  readonly subject: string;
  readonly authorName: string;
  readonly title: string;
  readonly breadcrumbs: readonly BreadcrumbItem[];
  readonly rendered: RenderResult;
  readonly fileInfo: FileInfo;
}

/**
 * Cache-busting state of `pages.assetUrl` ({@link PageService.assetVersions}). Tokens are unique in the window's
 * lifetime: a URL that was shown once never stands for other bytes later.
 */
export interface AssetVersions {
  /**
   * Working-tree files that changed while the window is open, by lower-cased path (Windows and macOS file systems
   * ignore case, so a page may name a file in another case than the file system reports it), with their token. A folder
   * that changed as a whole gives its token to the files below it (`assetToken`).
   */
  readonly files: ReadonlyMap<string, string>;
  /**
   * The token of every other working-tree file once files changed that were not named (a checkout, more changes at once
   * than the watcher names, a lost watch, another repository); `null` before.
   */
  readonly worktree: string | null;
  /** The token of assets at the index (`:`) or a named revision (`HEAD`, a branch); `null` until one of them moved. */
  readonly revs: string | null;
}

export type LinkTargetView =
  | { readonly kind: 'page'; readonly path: RepoPath; readonly anchor: string | null }
  | { readonly kind: 'folder'; readonly path: RepoPath }
  | { readonly kind: 'asset'; readonly path: RepoPath }
  | { readonly kind: 'anchor'; readonly anchor: string }
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'broken'; readonly href: string; readonly reason: string };

export interface PageService {
  /** Read mode data. `NOT_FOUND`, `ENCODING_UNSUPPORTED` (shown read-only as text). */
  view(path: RepoPath, o?: { readonly signal?: AbortSignal }): Promise<PageView>;
  /** Live render of arbitrary text for a page (Source split preview, `variant: 'preview'`). Runs in the markdown worker. */
  render(request: {
    readonly path: RepoPath;
    readonly text: string;
    readonly variant?: 'page' | 'preview' | 'diff';
    /** Revision images resolve at (the old side of a diff); `null`/absent = working tree. */
    readonly rev?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<RenderResult>;
  /** Mermaid in the sandbox (FR-MD-04). Errors come back as data (`error.line`), not rejections. */
  renderMermaid(request: MermaidRenderRequest): Promise<MermaidRenderResult>;
  /**
   * URL for `<img src>` of a repository asset (`gitedit-asset://…` on desktop). It carries a cache-busting token
   * (`?v=<token>`) once the file may have changed since it was first shown ({@link PageService.assetVersions}): the
   * browser keeps an image it loaded once by its URL, so an unchanged URL would show the old picture.
   */
  assetUrl(path: RepoPath, rev?: string | null): string;
  /**
   * What {@link PageService.assetUrl} returns may have changed (FR-MD-08, FR-DIO-05, FR-REPO-09): a working-tree file
   * changed (written here, like a saved diagram, or on disk by another program or a git operation), or the index, HEAD
   * or a branch moved (assets at `:` or a named revision). Views showing assets ask `assetUrl` again and reload the ones
   * whose URL changed; compare snapshots with `assetToken` (`services/assetVersions.ts`).
   */
  readonly assetVersions: Observable<AssetVersions>;
  /**
   * The bytes of a repository file in the working tree, for a picture an export carries inside it (FR-MD-13). `null`
   * when the file does not exist.
   */
  assetBytes(path: RepoPath, o?: { readonly signal?: AbortSignal }): Promise<Uint8Array | null>;
  /**
   * "Download into repo" (F15, FR-ASSET-01): fetches the image at `url` (an `http(s)` address the page shows) once and
   * stores it as an asset of `page` per the repository's asset settings (one undoable edit, like a pasted image). The
   * caller points the page at `link` (relative to the page, encoded like a Markdown link). Public websites only
   * (`PERMISSION_DENIED`); not an image or larger than 25 MB `INVALID_ARGUMENT`; `NETWORK`, `TIMEOUT`, `CANCELLED`;
   * `UNSUPPORTED` where the app cannot download.
   */
  downloadImage(
    page: RepoPath,
    url: string,
    o?: { readonly alt?: string; readonly signal?: AbortSignal },
  ): Promise<{ readonly path: RepoPath; readonly link: string }>;
  /** FR-MD-07: classify a clicked link. */
  resolveLink(fromPage: RepoPath, href: string): Promise<LinkTargetView>;
  /**
   * The page's Markdown (canonical text of the open editor, which is the file plus at most the last moment's change, or
   * of the working-tree file) for "Copy page as Markdown" (FR-AI-04, page menu). `NOT_FOUND`.
   */
  markdown(path: RepoPath): Promise<string>;
  /**
   * Opens (or returns the existing) edit session; every call is one holder until `close` (the page screen, an AI edit of
   * a page that is not open). `READ_ONLY`, `ENCODING_UNSUPPORTED`.
   */
  openEditor(path: RepoPath): Promise<PageEditSession>;
  /** Writes every open page's pending change now (before git operations, closing the window, quitting; D-36). */
  flushAll(): Promise<void>;
  /** Pages with change marks (FR-AI-27, D-36): the AI dot in Changes and the page tree. */
  readonly changeMarks: Observable<ChangeMarksSummary>;
  /** Time travel (FR-GIT-09): the page at a revision, read-only. */
  atRevision(path: RepoPath, sha: string): Promise<PageRevisionView>;
  /** Restore option (FR-GIT-09; placement not designed): writes that revision's content as an uncommitted change. */
  restoreRevision(path: RepoPath, sha: string): Promise<AppliedEditView>;
  /**
   * Recovery drafts kept by an earlier version of GitEdit.md (NFR-05, D-28; none are written since D-36), newest first.
   * Identity-stable; updated when drafts are restored or discarded.
   */
  readonly drafts: Observable<readonly PageDraftView[]>;
  /** Reads the kept drafts again (e.g. right after a repository opened) and returns what {@link drafts} now holds. */
  listDrafts(): Promise<readonly PageDraftView[]>;
  /** "Recover unsaved changes": the kept draft of `path` against the file on disk (D-28). `NOT_FOUND` without a draft. */
  draftDiff(path: RepoPath, o?: { readonly ignoreWhitespace?: boolean; readonly signal?: AbortSignal }): Promise<PageDraftCompareView>;
  /**
   * "Restore" in the recovery dialog (D-28, D-36): writes what the comparison showed on the right (the draft, or its
   * clean merge with the file) as the file, through the open editor as one undoable change when the page is open, and
   * drops the draft. `recreated`: the file had been deleted. `NOT_FOUND` without a draft.
   */
  restoreDraft(path: RepoPath): Promise<{ readonly recreated: boolean }>;
  /** "Discard" in the recovery dialog (D-28): drops the kept draft of `path`; the file stays as it is. */
  discardDraft(path: RepoPath): Promise<void>;
  /** Rendered + source diff of two texts of a page (markdown worker), e.g. an editor buffer against the disk (D-28). */
  diffTexts(request: TextDiffRequest): Promise<PageDiffView>;
}

// =====================================================================================================================
// Diagrams: the draw.io editor (FR-DIO-01..05, 08; IMPLEMENTATION 3.9)
// =====================================================================================================================

/** A diagram opened for editing. */
export interface DiagramFileView {
  readonly path: RepoPath;
  readonly format: DiagramFormat;
  /** The `mxfile` XML to load into the editor (a blank diagram for an empty file). */
  readonly xml: string;
  /** Blob oid of the file as read (`CONFLICT` on save if the disk no longer has it). */
  readonly oid: string;
}

export interface DiagramSaveRequest {
  readonly path: RepoPath;
  /** draw.io's uncompressed `mxfile` XML (export format `xml`). */
  readonly xml: string;
  /**
   * The exported image: SVG text (`.drawio.svg`) or PNG bytes (`.drawio.png`); absent for `.drawio`. For an image format
   * without it, the service renders the image from `xml` in the hidden render instance, which runs in its own process on
   * the desktop, so the open editor never exports while the user draws (D-36).
   */
  readonly image?: string | Uint8Array;
  /**
   * Index of the page the image shows (FR-DIO-07): the page rendered when `image` is absent (default: the export
   * page), otherwise only the blank-image guard reads it (default 0).
   */
  readonly imagePage?: number;
  /**
   * The page chosen for this file's image (F22, `gitedit-image-page`): a page id to store, `null` to remove the choice.
   * Without it the file keeps the choice it has. With a page id and no `imagePage`, that page is rendered.
   */
  readonly imagePageId?: string | null;
  /**
   * Blob oid the editor last loaded or wrote (`CONFLICT` when the disk has another one). `null`: the file must not exist
   * (it was deleted outside GitEdit.md and "Put it back" writes it again, FR-REPO-09, D-36).
   */
  readonly expectOid: string | null;
}

/**
 * What a diagram recovery draft (kept by an earlier version, NFR-05, D-28, D-36) belongs to: an existing file, a file
 * the page tree's "New diagram" was creating (FR-DIO-03), or a new diagram from a page's slash menu (stored next to
 * `page` by its first write; `token` tells two such drafts of one page apart).
 */
export type DiagramDraftTarget =
  | { readonly kind: 'file'; readonly path: RepoPath }
  | { readonly kind: 'new-file'; readonly path: RepoPath }
  | { readonly kind: 'new'; readonly page: RepoPath; readonly token: string };

/** A recovery draft of a diagram kept by an earlier version (NFR-05, D-28, D-36): the "Recover unsaved changes" list. */
export interface DiagramDraftView {
  /** `path` for files, `<page>#new-diagram-<token>` for slash-menu diagrams ({@link DiagramDraftTarget}). */
  readonly id: string;
  readonly target: DiagramDraftTarget;
  readonly format: DiagramFormat;
  /** The blob the edits started from (`null`: a new diagram, or the file was deleted on disk). */
  readonly baseOid: string | null;
  readonly savedAt: IsoDate;
}

export interface DiagramDraft extends DiagramDraftView {
  /** draw.io's uncompressed `mxfile` XML as it was when the draft was written. */
  readonly xml: string;
}

/** The diagram file open in the editor changed on disk (FR-REPO-09; another app wrote or deleted it). */
export type DiagramDiskChange = { readonly kind: 'changed'; readonly diskOid: string } | { readonly kind: 'deleted' };

/** Watching one diagram file while its editor is open ({@link DiagramService.track}). */
export interface DiagramTracking {
  /** The blob the editor has now (after a write or a reload; `null`: the file does not exist). */
  update(oid: string | null): void;
  dispose(): void;
}

export interface DiagramService {
  /**
   * Base URL of the bundled draw.io webapp (`gitedit-drawio://app/32.6.1/` on desktop), or `null` when this shell
   * cannot edit diagrams. The editor never talks to diagrams.net (FR-DIO-08).
   */
  readonly editorBase: string | null;
  /**
   * Whether the editor's frame runs in a process of its own (desktop: its own site on the `gitedit-drawio://` scheme,
   * and Chromium's site isolation; the web app: its sandbox origin in a browser that isolates sites), so booting it in
   * the background never holds up the page. `false` where it shares the app's main thread (dev:web serves draw.io on
   * the app's origin; Safari and phones): there the editor warms up on the first hover or
   * focus of an "Edit diagram" action instead of on idle (IMPLEMENTATION 3.9 "Start-up", D-30). Always `false` without
   * `editorBase`.
   */
  readonly editorIsolated: boolean;
  /** Format of new diagrams (repo config `diagrams.defaultFormat`, default `drawio.png`; FR-DIO-03). */
  defaultFormat(): DiagramFormat;
  /**
   * The page the saved image shows (FR-DIO-07): a page index (repo config `diagrams.exportPage`, default 0 = the first
   * page, whichever page is open), or `current` for the page open when saving (user setting `diagramImagePage`).
   */
  exportPage(): number | 'current';
  /** Reads a diagram file. `NOT_FOUND`; `PARSE_ERROR` when an image holds no diagram. */
  open(path: RepoPath): Promise<DiagramFileView>;
  /**
   * Writes through the `DrawioNormalizer` (FR-DIO-02): image regenerated, XML re-embedded, no-op writes write nothing.
   * `CONFLICT` if the file changed on disk since `expectOid`. The diagram editor calls it shortly after every change
   * (D-36), without `image`: the service renders it in the render instance; independent of the page's own writes.
   * `imageDownscaled`: the PNG it rendered is smaller than the diagram, which is over the browser's 64 megapixel canvas
   * limit (B6); the editor warns.
   */
  save(request: DiagramSaveRequest): Promise<{ readonly oid: string; readonly unchanged: boolean; readonly imageDownscaled?: true }>;
  /**
   * Stores a new diagram next to `page` per the asset strategy (FR-DIO-03/04) and returns the Markdown to insert
   * (`![alt](path.drawio.png)`).
   */
  create(request: {
    readonly page: RepoPath;
    readonly format: DiagramFormat;
    readonly xml: string;
    readonly image?: string | Uint8Array;
    readonly imagePage?: number;
    /** File name without the extension (default `diagram`); the asset settings still decide the folder and collisions. */
    readonly name?: string;
    /**
     * Sees the path the asset settings chose before anything is written, and refuses it by throwing: then nothing is
     * written and the error is passed on (AI's write scope, FR-AI-10).
     */
    readonly check?: (path: RepoPath) => void;
  }): Promise<{ readonly path: RepoPath; readonly oid: string; readonly markdown: string }>;
  /**
   * Stores a new diagram at exactly `path` ("New diagram" from the page tree, FR-DIO-03; format by extension) as an
   * undoable `createFile` edit. Never overwrites: `ALREADY_EXISTS` / `CASE_CLASH` when the name is taken.
   */
  createAt(request: {
    readonly path: RepoPath;
    readonly xml: string;
    readonly image?: string | Uint8Array;
    readonly imagePage?: number;
  }): Promise<{ readonly path: RepoPath; readonly oid: string }>;
  /**
   * Renders diagram XML to SVG (first page, light theme) in the hidden, sandboxed render instance
   * (`DrawioRenderer` from `@gitedit/drawio/dom`; FR-DIO-06, later FR-DIO-10 and draft previews). `UNSUPPORTED` when
   * this shell has no draw.io (`editorBase` is `null`), `CANCELLED` through `signal`.
   */
  renderSvg(xml: string, o?: { readonly signal?: AbortSignal }): Promise<string>;
  /**
   * The picture of a plain `.drawio` file (FR-DIO-06): read, rendered by {@link DiagramService.renderSvg} and kept in
   * {@link DiagramService.previews} (re-rendered only when the file's blob oid changed). Never rejects: failures are
   * an `error` preview. With `rev` (a commit, `HEAD`, `MERGE_HEAD`, `:` for the index): the file at that revision
   * (the old side of a diff), rendered once per blob and not kept in {@link DiagramService.previews}. One read and
   * render per path at a time; a call meanwhile reads again after it (at most one waits). The file an open diagram
   * editor holds is rendered again only once the editor closed (D-36).
   */
  preview(path: RepoPath, rev?: string | null): Promise<DiagramPreview>;
  /** Previews of plain `.drawio` files by path; views showing them re-point their images when an entry changes. */
  readonly previews: Observable<ReadonlyMap<RepoPath, DiagramPreview>>;
  /**
   * FR-DIO-06 "Convert to .drawio.svg": renders the plain `.drawio` file at `path` into `format` (default: the
   * configured default when it is an image format, else `.drawio.svg`) and returns the `convertDiagram` edit request
   * (rename + rewrite + link updates, one undoable WorkspaceEdit) for the structure flow to apply.
   */
  convertRequest(path: RepoPath, format?: DiagramFormat): Promise<Extract<EditRequest, { kind: 'convertDiagram' }>>;
  /**
   * FR-REPO-09 for diagrams (D-28): reports changes on disk to the file at `path` while its editor is open, compared
   * with `oid` (the blob the editor loaded; {@link DiagramTracking.update} after every write or reload). Own writes are
   * echo-suppressed and never reported.
   */
  track(path: RepoPath, oid: string | null, onChange: (change: DiagramDiskChange) => void): DiagramTracking;
  /**
   * Recovery drafts of diagrams kept by an earlier version (NFR-05, D-28; none are written since D-36), newest first.
   * Identity-stable; updated when drafts are restored or dropped.
   */
  readonly drafts: Observable<readonly DiagramDraftView[]>;
  /** Reads the kept drafts again (e.g. right after a repository opened) and returns what {@link drafts} now holds. */
  listDrafts(): Promise<readonly DiagramDraftView[]>;
  /** The kept draft `id` with its XML, `null` when there is none. */
  draft(id: string): Promise<DiagramDraft | null>;
  /** Drops the kept draft (recovery "Discard", or after Restore wrote it); the file stays as it is. */
  discardDraft(id: string): Promise<void>;
  /**
   * The open diagram editor's pending write (D-36): the editor registers it while open; {@link flushWrites} runs it.
   * The writer tries a failed write once more and rejects with a `GitEditError` carrying the failure's code
   * (`LOCKED`, `PERMISSION_DENIED`, `CONFLICT`, `PARSE_ERROR`, `INTERNAL`) when the diagram is still not written.
   * Returns the unregister.
   */
  registerWriter(flush: () => Promise<void>): () => void;
  /**
   * Writes the open diagram editor's pending change now (before git operations, closing the window, quitting). Runs
   * every writer to completion and rejects with the first failure, so closing the window can ask before changes are
   * lost.
   */
  flushWrites(): Promise<void>;
}

/** A rendered plain `.drawio` file (FR-DIO-06). `url` is a `data:image/svg+xml` URL for an `<img>`. */
export type DiagramPreview =
  | { readonly status: 'rendering' }
  | { readonly status: 'ready'; readonly url: string; readonly oid: string }
  | { readonly status: 'error'; readonly code: ErrorCode; readonly message: string };

// =====================================================================================================================
// Git: status bar, branch menu/picker, changes, history, revisions (FR-GIT-*, FR-DIFF-01/02)
// =====================================================================================================================

export type OperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'am' | 'bisect';

export interface GitStateView {
  /**
   * `null` when detached (show the short sha), also while a pull or rebase is stopped: views name the branch being
   * rebased then (`shownBranch`).
   */
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly headShortSha: string | null;
  /**
   * The current branch's upstream; while a pull or rebase is stopped, the upstream of the branch being rebased.
   * `deleted`: a `gone` upstream that was deleted on the remote (its remote has other branches), as GitHub does after
   * merging a pull request; without it a `gone` upstream was never there (a clone of an empty repository), and
   * publishing the branch is what Sync does.
   */
  readonly upstream: { readonly name: string; readonly ahead: number; readonly behind: number; readonly gone: boolean; readonly deleted?: boolean } | null;
  readonly lastFetchedAt: IsoDate | null;
  /**
   * In-progress operation (FR-GIT-14), also when started by another tool. `id`: which operation it is, the same from
   * one stop of it to the next and another for one another tool started in its place (`operationId` of @gitedit/git).
   * `branch`: a rebase's branch (`main`), which the user is still on while HEAD is detached (the views name it).
   */
  readonly operation: {
    readonly kind: OperationKind;
    readonly id: string;
    readonly oursLabel: string;
    readonly theirsLabel: string;
    readonly startedByGitEdit: boolean;
    readonly branch?: string;
  } | null;
  /** Another tool holds a git lock right now. */
  readonly locked: boolean;
  /** `main` ("Compare with main"). */
  readonly defaultBranch: string;
  readonly protectedBranches: readonly string[];
  readonly currentIsProtected: boolean;
  readonly identity: { readonly name: string | null; readonly email: string | null };
  readonly caps: Pick<GitCapabilities, 'hooks' | 'signing' | 'version'>;
  /** A sync/fetch/pull/push task is running (status bar spins the icon). */
  readonly syncing: boolean;
  /**
   * `false` when the repository has no remote at all (a folder made a repository with `git init`): there is nothing to
   * sync with or publish to. Absent while not known yet.
   */
  readonly hasRemote?: boolean;
  /**
   * The web app only: commits of this branch that no remote has, which exist only in this browser's storage (NFR-05;
   * the "only in this browser" banner). Absent elsewhere and until counted.
   */
  readonly unpushed?: number;
}

export type ChangeGroup = 'unstaged' | 'staged' | 'conflicted';

export interface ChangeEntry {
  /** Repo path of the changed file (for assets: the file itself). */
  readonly path: RepoPath;
  /** Display path relative to the docs root (`guides/deploy.md`; assets: the folder `guides/deploy.assets/`). */
  readonly displayPath: string;
  readonly oldPath?: RepoPath;
  /** Page title, or the asset file name. */
  readonly title: string;
  readonly isAsset: boolean;
  /** The page this change belongs to (assets count toward their page). */
  readonly pagePath: RepoPath | null;
  readonly status: GitStatusLetter;
  readonly added?: number;
  readonly removed?: number;
  readonly sizeBytes?: number;
  /**
   * A linked repository (a git submodule) instead of a file: the row says "new commits" (another commit is checked out
   * or staged) and "local edits" (uncommitted changes inside it), which Discard leaves alone. `nested`: a folder that
   * is a git repository of its own and no submodule ("separate repository"): it is not staged, committed or discarded.
   */
  readonly linkedRepository?: { readonly newCommits: boolean; readonly localEdits: boolean; readonly nested?: boolean };
}

export interface ChangesView {
  readonly groups: Readonly<Record<ChangeGroup, readonly ChangeEntry[]>>;
  /** PageTree card: "4 changes / in 3 pages, not committed". */
  readonly summary: { readonly changeCount: number; readonly pageCount: number };
}

export interface CommitContextView {
  readonly authorName: string | null;
  readonly authorEmail: string | null;
  /** Hooks that will run (`["pre-commit"]` → "pre-commit hook runs first"). */
  readonly hooks: readonly string[];
  /** Prefilled message from `git.commitTemplate` / `commit.template`. */
  readonly suggestedMessage: string;
  readonly signoffDefault: boolean;
  readonly signing: { readonly enabled: boolean; readonly format: 'openpgp' | 'ssh' | 'x509' | null };
  readonly stagedCount: number;
  readonly hasUpstream: boolean;
  /** The branch was deleted on the remote (`GitStateView.upstream.deleted`): Commit & push commits and does not publish it again. */
  readonly upstreamDeleted: boolean;
  /** Committing directly to a protected branch → offer "Start a change" (FR-GIT-05). */
  readonly protectedBranch: boolean;
  /**
   * What the repository asks for that the commit here goes ahead without: its git hooks, and signing its config turns
   * on. Only the web app's local folders (D-61: "say that hooks and signing do not run"); `null` everywhere else.
   */
  readonly notRun: { readonly hooks: boolean; readonly signing: boolean } | null;
}

export interface CommitOutcomeView {
  readonly sha: string;
  readonly shortSha: string;
  readonly branch: string | null;
  readonly files: number;
  readonly pushed: boolean;
  readonly hookOutput: readonly { readonly name: string; readonly output: string }[];
  /**
   * "Commit all" with only overlapping files to commit (a pull's or a stash's edits that did not go back cleanly,
   * FR-GIT-03), each sorted out to the version already committed (the remote's, kept): staging them marked them resolved,
   * and no commit was made, so `sha` and `shortSha` are empty and `files` is 0. With `push`, the commits waiting on the
   * branch (Sync holds them back when it finds an overlap) were pushed when `pushed` is true. How many were marked
   * resolved.
   */
  readonly markedResolved?: number;
}

export interface SyncOutcomeView {
  /**
   * `overlaps`: the pull brought the new commits, but uncommitted edits it set aside could not go back cleanly: the
   * pages in {@link SyncOutcomeView.overlaps} hold both versions between conflict markers (no merge is in progress).
   */
  readonly pulled: 'up-to-date' | 'fast-forward' | 'merged' | 'rebased' | 'conflicts' | 'overlaps' | 'skipped';
  readonly pushed: 'up-to-date' | 'pushed' | 'created' | 'skipped';
  readonly ahead: number;
  readonly behind: number;
  /** `pulled: 'overlaps'`: the files whose uncommitted edits overlap the pulled changes (repo path and title). */
  readonly overlaps?: readonly OverlapView[];
}

/**
 * A file whose uncommitted edit overlaps a pulled change, and how the pull left it (FR-GIT-03). `kind`: `markers` (the
 * default) both versions between conflict markers; `copy` a file git cannot combine (an image): it has the remote's
 * version, and the user's is next to it at `copy` (`diagram (mine).png`); `deleted-remote` deleted on the remote, the
 * user's version is still on disk; `deleted-mine` the user had deleted it, and the remote's changed version is back.
 */
export interface OverlapView {
  readonly path: RepoPath;
  readonly title: string;
  readonly kind?: 'markers' | 'copy' | 'deleted-remote' | 'deleted-mine';
  readonly copy?: { readonly path: RepoPath; readonly title: string };
}

/**
 * Changes GitEdit set aside for a branch switch or a merge and could not put back (FR-GIT-04): the stash entry that
 * keeps them, by its commit id. Errors carry it as `details.stash` ({@link GitService.putBackSetAside} takes it).
 */
export interface KeptStashView {
  readonly oid: string;
  /** Its message in git's stash list (`GitEdit: Changes set aside on main before switching to … [tag]`). */
  readonly message?: string;
}

/**
 * {@link GitService.putBackSetAside}: `overlaps`, the files where the changes overlap what changed since they were set
 * aside (none when they went back cleanly), left as after Sync's overlap ({@link OverlapView}; "the remote" reads
 * "since": `deleted-remote` was deleted since, `copy` has the version there now).
 */
export interface PutBackOutcomeView {
  readonly overlaps: readonly OverlapView[];
}

export interface BranchListItem {
  /** Local: `docs/deploy-guide`; remote: `origin/docs/api-reference`. */
  readonly name: string;
  readonly kind: 'local' | 'remote';
  readonly isCurrent: boolean;
  readonly isProtected: boolean;
  /** Local with upstream only. */
  readonly ahead?: number;
  readonly behind?: number;
  /** Remote rows: the remote (`origin`; remote names may contain `/`, so never parse it from `name`). */
  readonly remote?: string;
  /**
   * Local rows: the same-named remote branch it tracks (`origin/docs/deploy-guide`) while it exists there, which
   * deleting the branch can delete too ({@link GitService.deleteRemoteBranch}). Never the default or a protected branch.
   */
  readonly remoteCopy?: { readonly name: string; readonly remote: string };
  readonly lastActivity: IsoDate;
  /** Remote rows: first name of the last author ("Jonas"). */
  readonly lastAuthorShortName?: string;
  /**
   * Local rows checked out in another folder of this repository (a git worktree). git does not check such a branch
   * out twice, so opening it opens that folder (`repositories.open(absPath)`) instead of switching this one.
   */
  readonly worktree?: {
    readonly absPath: string;
    readonly displayPath: string;
    /** The folder is gone: git forgets it when the branch is deleted or opened here. */
    readonly missing?: boolean;
    /** The repository's main folder (this window is another one): deleting the branch never removes it. */
    readonly main?: boolean;
  };
}

export interface BranchListView {
  readonly current: string | null;
  readonly defaultBranch: string;
  /** MRU, excludes current, up to 3. */
  readonly recent: readonly BranchListItem[];
  readonly local: readonly BranchListItem[];
  /** Remote-only branches (no local copy yet). */
  readonly remote: readonly BranchListItem[];
}

export interface WorkInProgressView {
  readonly uncommittedChanges: number;
}

export interface CheckoutOutcomeView {
  readonly branch: string;
  /** Local changes were stashed (policy `stash`). */
  readonly stashed: boolean;
  /** A local tracking branch was created from a remote one. */
  readonly createdFrom: string | null;
}

export interface PageHistoryEntry {
  readonly kind: 'uncommitted' | 'commit';
  readonly sha?: string;
  readonly shortSha?: string;
  /** "Uncommitted changes" for the pending entry. */
  readonly subject: string;
  readonly authorName?: string;
  readonly date?: IsoDate;
  /** Follows renames. */
  readonly pathAtCommit: RepoPath;
  /** "renamed from docs/deploy.md". */
  readonly renamedFrom?: RepoPath;
  /** "Staged in the working tree". */
  readonly pendingSummary?: string;
}

export interface PageHistoryView {
  readonly path: RepoPath;
  readonly title: string;
  readonly entries: readonly PageHistoryEntry[];
  readonly cursor: string | null;
}

export interface CommitSummary {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly authorName: string;
  readonly date: IsoDate;
}

/** Commit picker branch (CommitPicker board). */
export interface PickerBranch {
  readonly name: string;
  readonly group: 'Local' | 'Remote' | 'Tags';
  readonly isCurrent: boolean;
  /** Newest first; the first one is the tip ("HEAD" badge). May be a partial page (see `cursor`). */
  readonly commits: readonly CommitSummary[];
  readonly tipSha: string;
  readonly cursor: string | null;
}

/** A branch or tag label on a commit of the git graph (FR-GIT-16; Git graph board). */
export interface GraphRefView {
  /** `docs/deploy-guide`, `v2.13.0`. Remote branches drop the remote (`origin/`) unless the repository has several. */
  readonly name: string;
  /** `head`: a detached HEAD (named by its short sha). */
  readonly kind: 'branch' | 'tag' | 'head';
  /** A local branch of this name points here. */
  readonly local: boolean;
  /** The remote-tracking branch of this name points here: its remote (`origin`); `null` otherwise. */
  readonly remote: string | null;
  /** The checked-out branch, or the detached HEAD. */
  readonly current: boolean;
  /**
   * A remote-tracking branch without a local branch of the same name anywhere (like {@link GraphBranchView.remoteOnly}).
   * A remote label with neither this nor {@link sameAsLocal} has a local branch at another commit (behind or diverged).
   */
  readonly remoteOnly?: boolean;
  /**
   * A remote label of its own although the local branch of the same name points at this commit too: another remote's
   * branch (a fork's `upstream/main` next to `origin/main`), or one that is not the local branch's upstream.
   */
  readonly sameAsLocal?: boolean;
}

/** One commit of the git graph. */
export interface GraphCommitView {
  readonly sha: string;
  readonly shortSha: string;
  /** First parent first; merges have several, the root commit none. */
  readonly parents: readonly string[];
  readonly subject: string;
  /** The message after the subject, `''` when there is none. */
  readonly body: string;
  readonly authorName: string;
  readonly date: IsoDate;
  readonly refs: readonly GraphRefView[];
}

/** A row of the git graph's branch list (local branches, then each remote's, then tags). */
export interface GraphBranchView {
  /** Shown name: `main`, `docs/search-service` (remote branches without their remote), `v2.13.0`. */
  readonly name: string;
  /** The ref to act on: `main`, `origin/docs/search-service`, `v2.13.0`. */
  readonly ref: string;
  readonly kind: 'local' | 'remote' | 'tag';
  /** Remote branches: the remote (`origin`). */
  readonly remote?: string;
  readonly tipSha: string;
  readonly isCurrent: boolean;
  /** Local branches with an upstream. */
  readonly ahead?: number;
  readonly behind?: number;
  /** A remote branch without a local branch of the same name. */
  readonly remoteOnly?: boolean;
}

/** The git graph (FR-GIT-16): every local and remote branch and tag, children before parents, newest first. */
export interface GitGraphView {
  /** One page of commits (`--date-order` over every ref). Parents of the last commits may be on the next page. */
  readonly commits: readonly GraphCommitView[];
  readonly branches: readonly GraphBranchView[];
  readonly headSha: string | null;
  /** The checked-out branch, `null` when detached. */
  readonly branch: string | null;
  /** Its lane is the first one. */
  readonly defaultBranch: string;
  /** Pass back for older commits; `null` at the beginning of history. */
  readonly cursor: string | null;
}

export interface GitService {
  readonly state: Observable<GitStateView | null>;
  readonly changes: Observable<ChangesView | null>;
  /** Re-reads status (Changes "Refresh status"; FR-GIT-13 also refreshes automatically). */
  refresh(): Promise<void>;
  /**
   * Staging a conflicted file while no operation is in progress marks it resolved ("Mark resolved"): `MERGE_CONFLICT`
   * with `details.reason: 'overlap'` (and `paths`) while one still has git's conflict markers.
   */
  stage(paths: readonly RepoPath[]): Promise<void>;
  unstage(paths: readonly RepoPath[]): Promise<void>;
  /**
   * Stages every unstaged change (FR-GIT-01). Files with conflicts only while no merge or rebase is in progress (those
   * are resolved in the merge screen, FR-GIT-07), and only once their conflict markers are gone: staging one marks it
   * resolved. With nothing else to stage, the `overlap` error names the files whose markers are still in them.
   */
  stageAll(): Promise<void>;
  unstageAll(): Promise<void>;
  /**
   * Destructive: the UI confirms first (FR-GIT-01, NFR-05). By default only working-tree changes are discarded (a
   * file returns to its staged version, or its committed one when nothing is staged). `includeStaged` reverts the
   * file to its last committed version, dropping staged changes too (a staged new file is removed). Files that exist
   * only in the working tree go to the OS trash.
   */
  discard(paths: readonly RepoPath[], o?: { readonly includeStaged?: boolean }): Promise<void>;
  /** Diff for one row of the Changes list: staged = HEAD vs index, unstaged = index vs working tree. */
  fileDiff(request: { readonly group: ChangeGroup; readonly path: RepoPath; readonly ignoreWhitespace?: boolean }): Promise<PageDiffView>;
  commitContext(): Promise<CommitContextView>;
  /**
   * The web app only (there is no git config file to edit in a browser): saves the name and email git writes into each
   * commit, for every repository in this browser that does not set its own. `INVALID_ARGUMENT` for an empty name, an
   * email without `@`, or `<`, `>` or a line break in either. Absent in the desktop app (set them in git there).
   */
  saveIdentity?(identity: { readonly name: string; readonly email: string }): Promise<void>;
  /**
   * The web app only: the open repository with its git history as a zip file, to keep a copy outside the browser's
   * storage ("Download a copy"; git and the desktop app open it as it is). Cancelled with `signal` (`CANCELLED`).
   */
  exportCopy?(signal?: AbortSignal): Promise<{ readonly fileName: string; readonly bytes: Uint8Array }>;
  /**
   * Commit (optionally "Commit & push"). Hooks stream into the task log. `NOTHING_TO_COMMIT`, `HOOK_FAILED`,
   * `SIGNING_FAILED`, `LOCKED`. Conflicted files with no operation in progress (edits a pull or a stash could not put
   * back cleanly): `MERGE_CONFLICT` with `details.reason: 'overlap'` while one has git's markers; once sorted out,
   * `all` commits them, a commit of the staged files marks them resolved and leaves their edits unstaged.
   */
  commit(request: {
    readonly message: string;
    readonly signoff: boolean;
    readonly push?: boolean;
    /** Stage every unstaged change first (tracked and new files), then commit. */
    readonly all?: boolean;
  }): Task<CommitOutcomeView>;
  /** Status bar sync button: pull (configured strategy) then push (FR-GIT-03). */
  sync(): Task<SyncOutcomeView>;
  fetch(): Task<void>;
  /**
   * Pull with the configured strategy. `strategy`: the user's choice for this one pull, over their git settings (their
   * pull.ff=only on a branch that diverged: `NON_FAST_FORWARD` with `details.reason: 'ff-only'`; Q-18).
   */
  pull(o?: { readonly strategy: 'rebase' | 'merge' }): Task<SyncOutcomeView>;
  /** Sets the upstream when missing. `NON_FAST_FORWARD` (guided: pull then push), `PROTECTED_BRANCH`, `AUTH_REQUIRED`. */
  push(): Task<SyncOutcomeView>;
  branches(): Promise<BranchListView>;
  workInProgress(): Promise<WorkInProgressView>;
  /** `null` when valid. The branch picker uses it while typing. */
  branchNameProblem(name: string): Promise<string | null>;
  /** Creates (from `start`, default current) and optionally checks out. `BRANCH_EXISTS`, `INVALID_REF`. */
  createBranch(request: {
    readonly name: string;
    readonly start?: string;
    readonly checkout: boolean;
    readonly localChanges?: 'carry' | 'stash';
  }): Task<CheckoutOutcomeView | null>;
  /**
   * FR-GIT-04: remote rows create a local tracking branch without `origin/`. `OPERATION_IN_PROGRESS`, `DIRTY_WORKTREE`,
   * `BRANCH_IN_WORKTREE` (checked out in another worktree; `details.worktreePath`).
   */
  checkout(request: { readonly name: string; readonly localChanges: 'carry' | 'stash' }): Task<CheckoutOutcomeView>;
  /**
   * Puts back changes a branch switch or a merge set aside and could not put back itself (an error's `details.stash`,
   * the guided action `restore-stash`; FR-GIT-04): applies that stash entry by its commit id, with the staging as the
   * user left it where git allows, and drops the entry once they are back. Refused with nothing touched:
   * `OPERATION_IN_PROGRESS` while a merge or rebase is in progress, `MERGE_CONFLICT` (`details.reason: 'overlap'`,
   * `paths`) while files of an earlier overlap still have both versions, `DIRTY_WORKTREE` (`details.paths`) when files
   * it changes have uncommitted edits it would overwrite, `NOT_FOUND` when the entry is gone. Where the changes overlap
   * what changed since, the files hold both versions as after Sync's overlap (`overlaps`; Conflicted in Changes, Mark
   * resolved) and the entry stays until every one of them is sorted out (marked resolved or committed).
   */
  putBackSetAside(stash: KeptStashView): Task<PutBackOutcomeView>;
  /**
   * FR-GIT-04. Checks before it changes anything: `CONFLICT` `details.reason: 'unmerged'` unless `force` (with
   * `withUpstream`, the upstream deleted next does not count as a merge). A branch another folder has checked out is
   * `BRANCH_IN_WORKTREE` unless `removeWorktree` removes that folder first: `CONFLICT` `details.reason` `open` (a
   * window shows it), `dirty` (uncommitted or untracked files; `forceWorktree` removes them too), `locked`. A folder
   * that is gone is forgotten. `signal` cancels (removing a large folder takes a while).
   */
  deleteBranch(
    name: string,
    o?: {
      readonly force?: boolean;
      readonly withUpstream?: boolean;
      readonly removeWorktree?: boolean;
      readonly forceWorktree?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
  /**
   * FR-GIT-04: deletes a branch on its remote (`origin/docs/api-reference`; network, credentials through the askpass
   * bridge) and the remote-tracking branch here. One someone already deleted there just disappears from the list.
   * `INVALID_ARGUMENT` (the remote's default branch), `PROTECTED_BRANCH`, `REMOTE_REJECTED`, `HOOK_FAILED`, `AUTH_REQUIRED`.
   */
  deleteRemoteBranch(name: string): Task<void>;
  /**
   * Forgets the worktrees whose folders were deleted (`git worktree prune`), so their branches open here again. The
   * branch picker offers it when a branch's worktree folder is gone.
   */
  pruneWorktrees(): Promise<void>;
  /** FR-GIT-08: commits touching the page, following renames; the uncommitted entry first when the page has uncommitted changes. */
  pageHistory(path: RepoPath, o?: { readonly cursor?: string | null; readonly limit?: number }): Promise<PageHistoryView>;
  /** Commit picker data: local + remote branches (and tags) with their first page of commits. */
  revisionBranches(): Promise<readonly PickerBranch[]>;
  listCommits(
    branch: string,
    o?: { readonly cursor?: string | null; readonly limit?: number },
  ): Promise<{ readonly commits: readonly CommitSummary[]; readonly cursor: string | null }>;
  /** Filters branches by name and commits by message or sha prefix (CommitPicker rules); searches history, not only loaded rows. */
  searchRevisions(query: string, o?: { readonly signal?: AbortSignal }): Promise<readonly PickerBranch[]>;
  /**
   * FR-GIT-16: the git graph, one page of commits over every local and remote branch and tag (`limit`, default 300),
   * with the branch list. A commit's changes come from `compare.open({ base: parentOf, compare: commit })`.
   */
  graph(o?: { readonly cursor?: string | null; readonly limit?: number; readonly signal?: AbortSignal }): Promise<GitGraphView>;
  /** Consent-based fixes offered by guided actions (Q-19). */
  applyFix(fix: 'safe-directory' | 'long-paths' | 'lfs-install'): Promise<void>;
}

// =====================================================================================================================
// Files (FR-ASSET-12..14, D-40)
// =====================================================================================================================

/**
 * A version of a repository file: the working tree (`rev: null`), the index (`':'`), `HEAD`, `MERGE_HEAD` or a
 * commit sha (the revisions `pages.assetUrl` takes).
 */
export interface FileVersion {
  readonly path: RepoPath;
  readonly rev: string | null;
}

/**
 * What a version of a file is shown as (FR-ASSET-12): images, video and audio load from `url` in the renderer
 * (`content.kind: 'media'`); PDFs arrive as bytes for pdf.js (`pdf`), Word and PowerPoint files as bytes with their
 * content key for the viewer frame (`office`, D-40); tables (CSV, TSV, Excel), code and text are converted in the
 * markdown worker; other files have `content.kind: 'none'` with the reason.
 */
export interface FilePreviewView {
  readonly path: RepoPath;
  readonly rev: string | null;
  readonly type: FileType;
  /** Bytes; `null` when it is not known without reading the file (media at a revision). */
  readonly size: number | null;
  /** `pages.assetUrl(path, rev)`: what media load from. */
  readonly url: string;
  readonly content: { readonly kind: 'media' } | FileContent;
}

/** Two versions of a file for the Preview view of a diff (FR-ASSET-14). */
export interface FileCompareView {
  /** `null`: the file is not on that side (added, deleted). */
  readonly old: FilePreviewView | null;
  readonly new: FilePreviewView | null;
  /** Both sides are tables (CSV, TSV, Excel): sheets matched, rows aligned, changed cells marked. */
  readonly tables: TableCompare | null;
}

export interface FileService {
  /**
   * The Word and PowerPoint viewer page (D-40: docx-preview and pptx-renderer in a sandboxed frame; desktop
   * `gitedit-render://office/index.html`), `null` where the shell has none: those files then get their simple views.
   */
  readonly viewerUrl: string | null;
  /**
   * One version (the File screen, merge panes). `NOT_FOUND` when the file is not in that version; content that cannot
   * be shown never rejects (`content.kind: 'none'`).
   */
  preview(version: FileVersion, o?: FilePreviewOptions): Promise<FilePreviewView>;
  /** Both versions of a diff (FR-ASSET-14); `null` for the side the file is not on. */
  compare(old: FileVersion | null, next: FileVersion | null, o?: FilePreviewOptions): Promise<FileCompareView>;
}

export interface FilePreviewOptions {
  readonly signal?: AbortSignal;
  /**
   * Word documents and presentations as their simple views (the document as HTML, the slides as text) instead of
   * for the viewer frame: when the frame cannot show them.
   */
  readonly simple?: boolean;
}

// =====================================================================================================================
// Compare (FR-DIFF-01..12)
// =====================================================================================================================

/** A side of a comparison (FR-DIFF-01). */
export type RevisionSpec =
  | { readonly kind: 'commit'; readonly sha: string; readonly branch?: string }
  | { readonly kind: 'branch'; readonly name: string }
  | { readonly kind: 'tag'; readonly name: string }
  | { readonly kind: 'workingTree' }
  | { readonly kind: 'staged' }
  /** The previous commit that touched `path` ("Compare with previous version"). */
  | { readonly kind: 'previous'; readonly path: RepoPath }
  /** The parent of a commit (History "Compare with previous"). */
  | { readonly kind: 'parentOf'; readonly sha: string };

export interface RevisionSummary {
  readonly spec: RevisionSpec;
  /** `main`; `null` for a detached sha; `Working tree` / `Staged` for pseudo revisions. */
  readonly label: string;
  readonly branch: string | null;
  readonly sha: string | null;
  readonly shortSha: string | null;
  readonly subject: string | null;
  readonly authorName: string | null;
  readonly date: IsoDate | null;
}

export interface ChangedFile {
  readonly path: RepoPath;
  /** Relative to the docs root; renames `guides/setup.md → guides/local-development.md`. */
  readonly displayPath: string;
  readonly oldPath?: RepoPath;
  readonly kind: 'page' | 'asset';
  readonly title: string;
  readonly status: 'M' | 'A' | 'D' | 'R';
  readonly additions?: number;
  readonly deletions?: number;
  readonly sizeBytes?: number;
  /** Rename similarity (FR-DIFF-12). */
  readonly similarity?: number;
}

export interface ChangedTreeNode {
  readonly title: string;
  readonly path: RepoPath;
  /** Tooltip; renames show `old → new`. */
  readonly tooltip: string;
  readonly kind: 'home' | 'page' | 'folderpage' | 'folder' | 'assetfolder' | 'asset';
  readonly status?: 'M' | 'A' | 'D' | 'R';
  readonly additions?: number;
  readonly deletions?: number;
  readonly sizeBytes?: number;
  /** Changed itself or through a descendant. */
  readonly changed: boolean;
  readonly children?: readonly ChangedTreeNode[];
}

export interface CompareSessionView {
  readonly id: string;
  readonly base: RevisionSummary;
  readonly compare: RevisionSummary;
  /** "6 files changed across 3 commits". */
  readonly commitCount: number;
  /** Pages first, then assets. */
  readonly files: readonly ChangedFile[];
  /** Docs-root tree annotated with changes (unchanged nodes included; the UI filters with "Show unchanged pages"). */
  readonly tree: readonly ChangedTreeNode[];
  /** Page to preselect (page scope or first changed page). */
  readonly initialPath: RepoPath | null;
  /** Single-page scope ("Compare with previous version"). */
  readonly scope: RepoPath | null;
}

export interface PageDiffView {
  readonly title: string;
  readonly path: RepoPath;
  readonly displayPath: string;
  readonly oldPath?: RepoPath;
  readonly additions: number;
  readonly deletions: number;
  /** Header chip in Changes: `Staged` / `Unstaged`. */
  readonly chip: string | null;
  /** Split column labels: `HEAD 5b20d4e` | `Staged index`, or `main 2e9c0aa Aug 30` | `docs/deploy-guide 5b20d4e Sep 24`. */
  readonly left: { readonly label: string; readonly detail: string; readonly date?: IsoDate };
  readonly right: { readonly label: string; readonly detail: string; readonly date?: IsoDate };
  /** Ids of changed blocks/rows in order: "1 of 6", next/previous. */
  readonly changes: readonly { readonly renderedId: string | null; readonly sourceId: string | null }[];
  readonly rendered: readonly RenderedDiffBlock[];
  readonly source: readonly SourceDiffRow[];
  /** FR-DIFF-10 (not designed yet). */
  readonly frontMatter: readonly PropertyRow[] | null;
  /** Images and draw.io (FR-DIFF-09, not designed): before/after URLs. */
  readonly binary: { readonly oldUrl: string | null; readonly newUrl: string | null; readonly oldSize: number | null; readonly newSize: number | null } | null;
  /**
   * Files that are not pages and have a preview (images, PDFs, media, tables, Office files; FR-ASSET-14, D-40): both
   * versions for `files.compare` (`null` on the side the file is not on, or when that side is not a stored version).
   * `source` then holds the text diff, empty when the file has no text (images, PDFs, media).
   */
  readonly file?: { readonly kind: FileKind; readonly old: FileVersion | null; readonly new: FileVersion | null };
  /**
   * The revision each side's embedded images and diagrams load from in the rendered diff (FR-DIFF-05/08): a commit,
   * `HEAD`, `MERGE_HEAD` or `:` (the index); `null` = the working tree. Absent: both sides show the working tree (an
   * editor buffer against the disk).
   */
  readonly assetRevs?: { readonly old: string | null; readonly new: string | null };
}

export interface CompareService {
  /** `INVALID_REF`. Listing target: 500 changed files < 2 s (NFR-04). */
  open(request: { readonly base: RevisionSpec; readonly compare: RevisionSpec; readonly scope?: RepoPath }): Promise<CompareSessionView>;
  /** Single-page diff < 1 s (NFR-04). */
  pageDiff(sessionId: string, path: RepoPath, o?: { readonly ignoreWhitespace?: boolean; readonly signal?: AbortSignal }): Promise<PageDiffView>;
  close(sessionId: string): Promise<void>;
}

// =====================================================================================================================
// Merge (FR-GIT-06, FR-GIT-07, FR-GIT-14)
// =====================================================================================================================

export interface BranchSummaryView {
  readonly name: string;
  readonly sha: string;
  readonly shortSha: string;
  readonly isCurrent: boolean;
  readonly isProtected: boolean;
}

export interface MergePreviewView {
  readonly from: BranchSummaryView;
  readonly into: BranchSummaryView;
  /** "3 commits you don't have yet". */
  readonly commitsToBring: number;
  /** Pages and assets (images, diagrams, other files) that merge cleanly; assets count even while the tree hides them. */
  readonly clean: readonly { readonly title: string; readonly path: RepoPath; readonly kind: 'page' | 'asset'; readonly status: 'M' | 'A' | 'D' | 'R' }[];
  readonly conflicted: readonly { readonly title: string; readonly path: RepoPath; readonly kind: 'page' | 'asset'; readonly conflictCount: number }[];
  readonly upToDate: boolean;
  /** Into is protected → the primary action is "Open pull request" (FR-GIT-06). */
  readonly intoProtected: boolean;
  /** Merging is not possible right now (operation in progress, same branch, unrelated histories). */
  readonly blocked: { readonly reason: 'operation-in-progress' | 'same-branch' | 'unrelated-histories'; readonly message: string } | null;
  readonly workInProgress: WorkInProgressView;
}

export interface ConflictPageSummary {
  readonly path: RepoPath;
  readonly displayPath: string;
  readonly title: string;
  readonly total: number;
  readonly resolved: number;
}

export interface MergeSessionView {
  /**
   * `rebase`: a pull with the rebase strategy (or another tool's rebase) stopped at one of the user's commits
   * (IMPLEMENTATION 3.7 "In-progress operations"). Finish continues the rebase, which may stop at the next commit; the
   * commits keep their messages. Absent: a merge.
   */
  readonly kind?: 'merge' | 'rebase';
  /** A rebase's commit that stopped: `1 of 2`. */
  readonly step?: { readonly current: number; readonly total: number };
  /** A merge: the incoming branch (`main`). A rebase: the branch the user's commits go onto (`origin/main`). */
  readonly from: string;
  /** A merge: the branch merged into. A rebase: the branch whose commits are replayed (Mine, `main`). */
  readonly into: string;
  readonly conflictsTotal: number;
  readonly conflictsResolved: number;
  readonly conflictedPages: readonly ConflictPageSummary[];
  /** Pages and assets that merged cleanly. Assets show their folder as `displayPath` and their file name as `title`. */
  readonly cleanPages: readonly {
    readonly path: RepoPath;
    readonly displayPath: string;
    readonly title: string;
    readonly kind: 'page' | 'asset';
    /** The page an asset belongs to (opened from the list); for pages the page itself. */
    readonly pagePath: RepoPath | null;
    readonly status: 'M' | 'A' | 'D' | 'R';
    readonly additions: number;
    readonly deletions: number;
  }[];
  /** Default "Merge branch main into docs/deploy-guide". A rebase: the replayed commit's own message (not editable). */
  readonly message: string;
  readonly setAside: WorkInProgressView;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Started by another tool (FR-GIT-14): Cancel = `merge --abort` (`rebase --abort`), no set-aside work to restore. */
  readonly startedElsewhere: boolean;
  /**
   * Conflicts that need a whole-file choice (`merge.resolve(path, 'file', mine | theirs)`): assets, and pages that one
   * side deleted or that are not text.
   */
  readonly binaryConflicts: readonly FileConflictView[];
}

export interface FileConflictView {
  readonly path: RepoPath;
  /** Relative to the docs root (assets: the file, `guides/deploy.assets/pipeline.png`). */
  readonly displayPath: string;
  readonly title: string;
  readonly kind: 'page' | 'asset';
  /** The chosen version, `null` while open. */
  readonly resolution: 'mine' | 'theirs' | null;
  /**
   * Each side's version for a preview (`assetUrl` and the `files.preview` version at the merge's two tips, `HEAD` and
   * `MERGE_HEAD`); `null` when that side deleted the file.
   */
  readonly mine: { readonly url: string; readonly version: FileVersion } | null;
  readonly theirs: { readonly url: string; readonly version: FileVersion } | null;
}

export interface ConflictedPageView {
  readonly path: RepoPath;
  readonly displayPath: string;
  readonly title: string;
  readonly mineLabel: string;
  readonly theirsLabel: string;
  readonly regions: readonly (ConflictRegion & { readonly resolution: Resolution | null })[];
  /** Result document with resolved regions applied; unresolved regions keep markers. */
  readonly resultText: string;
  /** Result origin ranges for tints (mine / theirs / edited). */
  readonly resultOrigins: readonly { readonly regionId: string; readonly from: number; readonly to: number; readonly origin: 'mine' | 'theirs' | 'edited' }[];
  /**
   * Every region's range in `resultText` (unresolved ones cover their markers): `applyResolutions().ranges`. Optional;
   * without it the Merge screen locates regions from `resultOrigins` and the conflict markers.
   */
  readonly resultRanges?: MergeResult['ranges'];
  /**
   * The merge document before any resolution (clean text and region placeholders, `MergeDocument.segments`): the
   * Mine/Theirs panes show the context around a conflict from it, without the result's list renumbering. Optional;
   * without it the panes use the result's text around the region.
   */
  readonly segments?: readonly MergeSegment[];
}

export interface MergeService {
  /** The merge in progress (started here or elsewhere); `null` otherwise. */
  readonly session: Observable<MergeSessionView | null>;
  /** Dry run (`merge-tree`); writes nothing. */
  preview(request: { readonly from: string; readonly into: string }): Promise<MergePreviewView>;
  /** Sets aside uncommitted work, runs the merge (no commit), opens the session. A clean merge still needs Finish. */
  start(request: { readonly from: string; readonly into: string }): Task<{ readonly conflicts: number }>;
  /** MVP: opens the GitHub compare URL in the browser (API PR creation deferred). */
  openPullRequest(request: { readonly head: string; readonly base: string }): Promise<{ readonly url: string }>;
  conflictedPage(path: RepoPath): Promise<ConflictedPageView>;
  /** `null` resets a region (Reset). Each call is one undo step. */
  resolve(path: RepoPath, regionId: string, resolution: Resolution | null): Promise<void>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  setMessage(message: string): Promise<void>;
  /** Enabled when every conflict is resolved: writes results, stages, commits (hooks), restores set-aside work. */
  finish(): Task<CommitOutcomeView>;
  /** Cancel: branch goes back to how it was, decisions discarded, set-aside work put back, nothing committed or pushed. */
  abort(): Task<void>;
}

// =====================================================================================================================
// Checks (FR-CHECK-01..20, FR-LINK-03, FR-LINK-04, FR-EDIT-17, FR-AI-05; D-33)
// =====================================================================================================================

/**
 * What a run checks (FR-CHECK-01): one page ("Check this page", footer "This page"), every page under the docs root
 * ("All pages"), or the pages changed on this branch against the default branch, uncommitted ones
 * included (panel "Pages changed on this branch").
 */
export type CheckScope = { readonly kind: 'page'; readonly path: RepoPath } | { readonly kind: 'all' } | { readonly kind: 'branch' };

/** A run: the last finished one, or the one going on (`finishedAt: null`). */
export interface ChecksRunInfo {
  readonly scope: CheckScope;
  readonly startedAt: IsoDate;
  /** `null` while the run is going. */
  readonly finishedAt: IsoDate | null;
  /** Pages the run checks ("Checked 486 pages"). */
  readonly pageCount: number;
}

/**
 * The checks of the open repository (FR-CHECK-03, FR-CHECK-04). Identity-stable: a new snapshot only when something
 * changed; unchanged problems keep their {@link ProblemView} objects across snapshots.
 */
export interface ChecksState {
  /**
   * `none`: no run yet in this repository session (also after the repository closes); `running`: a run is going
   * (`progress` set); `done`: the last run finished; `cleared`: "Clear all" emptied the list (nothing is ignored).
   * A cancelled or failed run goes back to the status it started from.
   */
  readonly status: 'none' | 'running' | 'done' | 'cleared';
  /** Pages checked so far of the run going on; `null` otherwise. */
  readonly progress: { readonly done: number; readonly total: number } | null;
  /** While running: the run going on (`finishedAt: null`); otherwise the last finished run (kept by `clear`). */
  readonly lastRun: ChecksRunInfo | null;
  /**
   * Problems of every checked page, sorted by page (code unit order), then `from`, `to`, rule, id. A run replaces the
   * problems of the pages it checked and keeps the others. While running, the previous problems stay.
   */
  readonly problems: readonly ProblemView[];
  /**
   * The list may be out of date ("may be out of date" + "Run again"): a checked page changed after it was checked
   * (typing, saves of other tools, structural edits, git), or the file list changed (links). Fixes applied through
   * this service do not make a page stale: its problems are re-anchored through the fix.
   */
  readonly stale: boolean;
  /**
   * What "Run again" checks (`rerun`): the scope of the last run (all pages when there was none), widened to cover the
   * pages that may be out of date (staleness is kept per page, also for pages an earlier run checked): the one such
   * page outside it, or all pages when there are more, or when one of them is gone. So "Run again" always clears
   * "may be out of date" (unless the pages change meanwhile).
   */
  readonly rerunScope: CheckScope;
  /**
   * Catalogue tags (`de-DE`) of the languages whose dictionary is missing on the listed pages (from their
   * `spelling/dictionary-missing` problems): Settings and the problem card offer to install them.
   */
  readonly languagesMissing: readonly string[];
}

/**
 * A {@link Problem} as the app shows it. Its range, line, column, quote and fix edits are re-anchored to the page's
 * current text (the open editor buffer, else the file) after every change; `outdated` when its text was edited away
 * (the range then only approximates where it was, and its fixes no longer apply).
 */
export interface ProblemView extends Problem {
  readonly status: 'open' | 'outdated';
  /** Title of the page (front matter title, first H1, file name): the panel's group header. */
  readonly pageTitle: string;
}

/** A dictionary of the catalogue (Settings → Spelling, "Add language…"; FR-CHECK-13). */
export interface DictionaryView {
  /** Catalogue tag: `en-US`, `de-DE`, `fr`. */
  readonly lang: string;
  /** `English (US)`, `German (Germany)`. */
  readonly name: string;
  readonly installed: boolean;
  /** Ships with the app (English (US)); cannot be removed. */
  readonly bundled: boolean;
  /** Download size (`.aff` + `.dic`). */
  readonly bytes: number;
  /** SPDX expression shown in the list. */
  readonly license: string;
}

/** How "Ignore" applies (FR-CHECK-08): this problem only, the rule on this page, or the rule in the whole repository. */
export type IgnoreScope = 'once' | 'rule-page' | 'rule-repo';

/**
 * A shared checks file of the repository (Settings → Checks): `config` is `.gitedit/checks.json` (rules, terminology,
 * ignored paths; FR-CHECK-19), `dictionary` is `.gitedit/dictionary.txt` (the project dictionary; FR-CHECK-15).
 */
export type ChecksFileKind = 'config' | 'dictionary';

/** Something in a checks file that keeps the checks from using it, or part of it (Settings → Checks). */
export interface ChecksFileProblem {
  /** One sentence in the app's words ("Expected "off", "error", "warning" or "info"; this setting is ignored."). */
  readonly message: string;
  /** 1-based line in the file, when known. */
  readonly line: number | null;
}

/** One checks file as Settings → Checks shows it. */
export interface ChecksFileView {
  readonly kind: ChecksFileKind;
  /** `.gitedit/checks.json` or `.gitedit/dictionary.txt`. */
  readonly path: RepoPath;
  /** The file is in the working tree ("Open file"); otherwise Settings offers "Create file". */
  readonly exists: boolean;
  /**
   * What the checks cannot use, in file order: a file that is not readable text, invalid JSON, and settings with wrong
   * values (`checks.json` diagnostics of severity `error` and `warning`, the ones the checks skip). Notes the checks
   * accept (comments, trailing commas, unknown keys) do not count. Empty for a missing file.
   */
  readonly problems: readonly ChecksFileProblem[];
}

/** The repository's checks files (Settings → Checks; FR-CHECK-15, FR-CHECK-19). */
export interface ChecksFilesView {
  /**
   * `commitBlock`: `commit.block` of `checks.json` (F32, D-55), the rules whose problems stop a commit (empty: the
   * summary before a commit only warns; Settings' "Stop commits with a possible secret" is on while it covers
   * `safety/secret`).
   */
  readonly config: ChecksFileView & { readonly commitBlock: readonly string[] };
  /** `words`: the words of the project dictionary (every language section; a word once per section). */
  readonly dictionary: ChecksFileView & { readonly words: number };
}

/** What the summary before a commit checks (F32, D-55): the files a commit takes. */
export interface CommitCheckRequest {
  /**
   * The changed files the commit takes (Changes rows); only pages are checked (staged: also Markdown files under the
   * docs root deleted since they were staged, whose staged version the commit takes).
   */
  readonly paths: readonly RepoPath[];
  /**
   * `true`: their staged versions (what the commit takes when files are staged); `false`: the pages as they are now,
   * open editors included ("Commit all N files" stages them first).
   */
  readonly staged: boolean;
}

/** The summary before a commit (F32, Q-49, D-55): problems in the pages a commit takes. */
export interface CommitChecksView {
  /** Pages checked. */
  readonly pages: number;
  /**
   * Their errors and warnings (no info problems), sorted by page, then position, without problems ignored once. Ranges
   * refer to the text that was checked (the staged version when `staged`).
   */
  readonly problems: readonly Problem[];
  /**
   * The problems that stop the commit (rules listed in `commit.block` of `.gitedit/checks.json`, any severity); empty
   * while the repository only warns.
   */
  readonly blocking: readonly Problem[];
}

/**
 * Checks (D-33). Runs happen on request only (FR-CHECK-01) and never block typing. Problems come from the
 * `@gitedit/checks` rules over each page's current text (open editor buffers win over files) and follow later edits
 * by their text quotes (FR-CHECK-03). Repository settings live in the repository (`.gitedit/checks.json`, project
 * dictionary `.gitedit/dictionary.txt`, FR-CHECK-15, FR-CHECK-19); user settings in app data (personal words,
 * dictionaries, the per-repository opt-in for external links). Every method rejects with `NO_REPOSITORY` when no
 * repository is open, except the dictionary and personal-word members.
 */
export interface ChecksService {
  readonly state: Observable<ChecksState>;
  /**
   * Checks the pages of `scope` (progress in `state.progress` and the task). Cancellable (`CANCELLED`); a run started
   * while another one runs cancels that one. Replaces the problems of the checked pages. `NOT_FOUND` for a page
   * scope whose page does not exist.
   */
  run(scope: CheckScope): Task<void>;
  /** "Run again": runs `state.rerunScope` (the last run's scope, widened to the pages that may be out of date). */
  rerun(): Task<void>;
  /** Cancels the run going on (no-op otherwise); `state` goes back to the status it started from. */
  cancel(): void;
  /** "Clear all": status `cleared`, no problems, not stale; nothing is ignored, the next run finds them again. */
  clear(): void;
  /**
   * Applies fix `fixIndex` of a problem (FR-CHECK-08). Page open in an editor: one undoable change in the editor
   * (`PageEditSession.incoming`, reason `fix`); otherwise one undoable workspace edit (toast with Undo). The problem
   * leaves the list; the page's other problems are re-anchored. `NOT_FOUND` (no such problem), `INVALID_ARGUMENT`
   * (no such fix), `CONFLICT` (outdated: the text changed since the check; run checks again).
   */
  applyFix(problemId: string, fixIndex: number): Promise<void>;
  /**
   * "Autofix {count}" (FR-CHECK-09): applies the safe fix (`autofix: true`) of each given problem (the panel passes
   * the visible autofixable ids). One undo step per open page; closed pages in one workspace edit. `fixed` counts the
   * fixes applied; `skipped` the problems whose fix could not be applied (outdated, stale quote, or overlapping an
   * earlier fix). Problems without a safe fix and ids no longer listed count as neither.
   */
  autofix(problemIds: readonly string[]): Promise<{ readonly fixed: number; readonly skipped: number }>;
  /**
   * "Change all N on this page": the safe fix of every open problem on the problem's page with the same rule and
   * message (terminology: every avoided spelling of one term), as one change. Counts as in {@link autofix}.
   */
  applyAllOnPage(problemId: string): Promise<{ readonly fixed: number; readonly skipped: number }>;
  /**
   * `once`: hides this problem in later runs too (local, per repository; keyed by the problem id, which stays the same
   * while its text does). `rule-page` / `rule-repo`: writes `.gitedit/checks.json` (a working-tree change of the
   * repository; `CONFIG_INVALID` when the file cannot be edited safely), then `rule-page` checks the page again and
   * `rule-repo` drops the rule's problems wherever it is now off.
   */
  ignore(problemId: string, how: IgnoreScope): Promise<void>;
  /**
   * Adds the word of a spelling problem (FR-CHECK-15): `project` to `.gitedit/dictionary.txt` (for every language),
   * `personal` to {@link personalWords}. Pages with spelling problems for that word are checked for spelling again.
   * `INVALID_ARGUMENT` for a problem without a word.
   */
  addWord(problemId: string, where: 'project' | 'personal'): Promise<void>;
  /**
   * "More suggestions…": the full suggestions for a spelling problem (other problems: their fixes), best first, as
   * fixes of its current range (none when the word is not written as one piece of text). The list starts with the
   * problem's current fixes and becomes its `fixes`, so `applyFix(problemId, i)` applies entry `i`.
   */
  suggestions(problemId: string): Promise<readonly Fix[]>;
  /** Dictionaries of the catalogue (Settings → Spelling). Identity-stable. */
  readonly dictionaries: Observable<readonly DictionaryView[]>;
  /**
   * Downloads a dictionary once (pinned URL and checksum; progress on the task; cancellable). Accepts any tag the
   * catalogue resolves (`de` → `de-DE`); `NOT_FOUND` for a language not in the catalogue, `NETWORK`, `CONFLICT`
   * (checksum). Pages listed with that language missing are checked again afterwards. Resolves at once when installed.
   */
  installDictionary(lang: string): Task<void>;
  /** Removes a downloaded dictionary (no-op when not installed); `INVALID_ARGUMENT` for the built-in one. */
  removeDictionary(lang: string): Promise<void>;
  /** The personal dictionary (app data `spelling/user-words`), sorted. Used for every language and repository. */
  readonly personalWords: Observable<readonly string[]>;
  /** Replaces the personal dictionary ("Edit words…"): trimmed, duplicates and empty lines dropped, sorted. */
  setPersonalWords(words: readonly string[]): Promise<void>;
  /** Per-repository opt-in for checking links to other websites (app data `repo/<id>/checks-network`; FR-CHECK-11). */
  readonly externalLinks: Observable<boolean>;
  setExternalLinks(on: boolean): Promise<void>;
  /**
   * The open repository's checks files (Settings → Checks): whether each exists, the project dictionary's word count
   * and what the checks cannot use. `null` while no repository is open and until the files were first read. Read on
   * demand: while someone subscribes, the files are read again whenever they change (on disk, by git, or through this
   * service). Never writes anything.
   */
  readonly files: Observable<ChecksFilesView | null>;
  /**
   * "Open file" / "Create file" (Settings → Checks): opens the file in the app this computer uses for it. A missing file
   * is created first, with a starter text (`checks.json`: only `"version": 1`; `dictionary.txt`: one comment line),
   * through the workspace's checked save: a working-tree change of the repository, listed in Changes (`created`).
   * Rejects `NO_REPOSITORY`; `UNSUPPORTED` when no app opened it (a created file stays); `NOT_FOUND` /
   * `PERMISSION_DENIED` when the file is gone or is not a plain file in the repository (a link). Absent in shells
   * that cannot open files in another app.
   */
  openFile?(kind: ChecksFileKind): Promise<{ readonly created: boolean }>;
  /**
   * Problems of one page, for the editor underlines and Read mode (sorted by `from`). Identity-stable: the same
   * observable per path, and the same array until the page's problems change.
   */
  forPage(path: RepoPath): Observable<readonly ProblemView[]>;
  /**
   * The summary before a commit (F32, D-55): checks the pages of `request` in the background, like a run but offline
   * (no links to other websites) and without touching {@link state}: the Problems panel keeps its list. Rejects
   * `NO_REPOSITORY`, `CANCELLED` (signal).
   */
  checkCommit(request: CommitCheckRequest, signal?: AbortSignal): Promise<CommitChecksView>;
  /**
   * Settings → Checks "Stop commits with a possible secret" (F32, D-55): `on` adds `safety` (possible secrets and
   * conflict markers) to `commit.block` of `.gitedit/checks.json` unless secrets are covered already; off removes the
   * keys that cover either rule. Other keys of the list stay. A working-tree change of the repository like the other
   * writes to the file; `CONFIG_INVALID` when the file cannot be edited safely.
   */
  setCommitBlock(on: boolean): Promise<void>;
}

// =====================================================================================================================
// AI: the chat, the commit message suggestion, Agent on a selection, and the MCP server (FR-AI-08 to FR-AI-43)
// =====================================================================================================================

/** An AI access level (FR-AI-09): Off, Read or Edit (Edit includes Read). */
export type AiAccess = 'off' | 'read' | 'edit';

/** The chat's mode next to the message box (FR-AI-30): Ask only reads; Edit may change the docs (see {@link AiUserSettings.chatMode}). */
export type AiChatMode = 'ask' | 'edit';

/** An MCP client the user allowed in a repository (FR-AI-36). */
export interface AiMcpApproval {
  /** The name the client gives itself (`Claude Code`): a label for the user, not proof of identity. */
  readonly name: string;
  readonly allowedAt: IsoDate;
}

/**
 * Per-repository AI settings (FR-AI-09, FR-AI-11, FR-AI-36), on this computer only (app data, never in the
 * repository): a cloned repository can never turn AI on. Off for both front ends by default.
 */
export interface AiRepoSettings {
  /** What the chat may do. */
  readonly chat: AiAccess;
  /** What the user's AI tools (MCP clients) may do. */
  readonly mcp: AiAccess;
  /** "Read the whole repository" for the chat and for MCP clients. */
  readonly chatWholeRepository: boolean;
  readonly mcpWholeRepository: boolean;
  /** The user's own "Files AI never reads" patterns (on top of the built-in ones). */
  readonly neverRead: readonly string[];
  /** MCP clients allowed to work in this repository (FR-AI-36). */
  readonly approvals: readonly AiMcpApproval[];
}

/** The API key (FR-AI-29): never its value, only whether there is one and a hint (`sk-ant-…4f2a`). */
export interface AiKeyView {
  /** `stored`: kept in the system keychain; `session`: no keychain on this computer (Linux), kept until GitEdit closes. */
  readonly status: 'none' | 'stored' | 'session';
  readonly hint: string | null;
}

/**
 * A provider's account (GitHub Copilot, Codex; D-42): the user signs in with their own account and plan, through the
 * vendor's runtime, which keeps the login (never GitEdit, never the renderer).
 */
export interface AiAccountView {
  /**
   * `unavailable`: this build or computer can not run the provider (`message` says why); `signing-in`: waiting for the
   * user to finish in the browser (`verification`).
   */
  readonly status: 'unavailable' | 'signed-out' | 'signing-in' | 'signed-in';
  /** The account (`octocat`, `maria@example.com`) once signed in, when the provider tells it. */
  readonly name: string | null;
  /** The plan (`Copilot Pro`, `ChatGPT Plus`), when the provider tells it. */
  readonly plan: string | null;
  /** While signing in: the page to open, and the one-time code to enter there (device sign-in) or `null`. */
  readonly verification: { readonly url: string; readonly code: string | null } | null;
  /** Why it is unavailable, or why the last sign-in failed. */
  readonly message: string | null;
}

/** One provider in Settings > AI (FR-AI-29, D-42). */
export interface AiProviderView {
  readonly kind: ProviderKind;
  /** `Anthropic`, `GitHub Copilot`, `Codex`, or the OpenAI-compatible endpoint's host (`localhost:11434`). */
  readonly name: string;
  /** "Use" is on in Settings > AI. */
  readonly enabled: boolean;
  /**
   * It can send requests: an API key (Anthropic), an endpoint (OpenAI-compatible), a signed-in account (GitHub Copilot,
   * Codex). Its models show in the pickers when it is also {@link enabled}.
   */
  readonly ready: boolean;
  /** The API key (Anthropic, OpenAI-compatible); `null` for the providers with an account. */
  readonly key: AiKeyView | null;
  /** The account (GitHub Copilot, Codex); `null` for the providers with an API key. */
  readonly account: AiAccountView | null;
  /**
   * GitHub Copilot: the fine-grained GitHub token the user entered instead of signing in (D-42); while there is one,
   * the account is the token's and removing it signs out. `null` for the other providers.
   */
  readonly token: AiKeyView | null;
  /**
   * Models of the provider (`null` until listed), each with `outdated` set: the provider marks it, or the list has a
   * newer version of it (`outdatedModels`). Settings turns each one on or off for the chat ({@link AiUserSettings.models}).
   */
  readonly models: readonly ModelInfo[] | null;
  /** Why listing the models failed (`null` when it did not). */
  readonly modelsError: string | null;
  /** The last connection test (`null` before the first, and after its settings or the default model changed). */
  readonly test: ConnectionTest | null;
  readonly testing: boolean;
  /**
   * Asking the provider's runtime who is signed in (GitHub Copilot, Codex): set together with {@link enabled} when the
   * provider is turned on, cleared with the answer. The account line says so instead of offering a sign-in meanwhile.
   */
  readonly checking: boolean;
  /**
   * The provider's runtime is being updated after a GitEdit.md update moved its version (GitHub Copilot, Codex; D-42):
   * the account shows `signing-in` with the update's progress and needs no sign-in, and it can not be cancelled.
   */
  readonly updating: boolean;
}

/**
 * A model the pickers offer (next to the message box, the default model in Settings): the models of every ready provider
 * that are on in Settings (D-42).
 */
export interface AiModelOption {
  readonly ref: ModelRef;
  /** `Claude Sonnet 5.5`, `GPT-5.5`. */
  readonly name: string;
  /** Its provider's {@link AiProviderView.name}. */
  readonly providerName: string;
  /** Another provider that is set up offers the same model ({@link sameModelKey}): the pickers show the provider's mark. */
  readonly shared: boolean;
}

/**
 * Whether a front end can run right now in the open repository: `ready`, or why not. `disabled`: "Use AI features" is
 * off; `off`: the access level is Off; `no-key`: no provider is set up and ready (no API key, no endpoint, not signed
 * in); `no-model`: a provider is set up, or its sign-in is still being checked, but it has no model to use yet (being
 * listed, listing failed, every model off; D-42); `no-repository`.
 */
export type AiReadiness = 'ready' | 'disabled' | 'off' | 'no-key' | 'no-model' | 'no-repository';

export interface AiAvailability {
  /** "Use AI features" on this computer (FR-AI-09). Off: no AI buttons show anywhere. */
  readonly enabled: boolean;
  readonly chat: AiReadiness;
  /** What the chat may do in the open repository (`off` while "Use AI features" is off). */
  readonly chatAccess: AiAccess;
  readonly mcp: AiReadiness;
  readonly mcpAccess: AiAccess;
  /**
   * The provider the chat's requests go to (the chosen model's), in the app's words: `Anthropic`, `GitHub Copilot`,
   * `Codex`, or the endpoint's host (`localhost:11434`).
   */
  readonly providerName: string;
  readonly provider: ProviderKind;
}

/** One tool call as the chat shows it (collapsed under "Used n tools", FR-AI-30). */
export interface AiToolCallView {
  readonly id: string;
  readonly name: string;
  /** "Read guides/deploy.md", "Changed guides/deploy.md · 2 edits". */
  readonly summary: string;
  readonly status: 'running' | 'done' | 'error';
  /** Files it changed. */
  readonly changed: readonly RepoPath[];
}

export type AiNoticeKind =
  /** 25 tool calls (FR-AI-33): Continue. */
  | 'tool-limit'
  /** The token budget of Settings > AI: Continue. */
  | 'token-limit'
  /** The answer reached the model's output limit: Continue. */
  | 'max-tokens'
  | 'refusal'
  /** The provider did not accept the API key: Open Settings. */
  | 'auth'
  /** No connection: Try again. */
  | 'offline'
  /** Too long for the model even after compaction: New conversation, Try again. */
  | 'too-long'
  /** The provider is busy and the request is tried again (while running). */
  | 'busy'
  /** A branch switch cancelled the request (FR-AI-16): Send again. */
  | 'branch'
  /** The repository closed. */
  | 'closed'
  | 'cancelled'
  | 'error';

/** A notice in the conversation: limits, errors, retries (FR-AI-33, FR-AI-16; chat boards). */
export interface AiNoticeView {
  readonly kind: AiNoticeKind;
  readonly title: string;
  readonly message: string;
}

export type AiChatEntry =
  | {
      readonly kind: 'user';
      readonly id: string;
      readonly text: string;
      /** The labels of the context tags sent with the message. */
      readonly context: readonly string[];
      /** The selections added to it with "Add to chat" (their tag labels, `deploy.md:12–14`; FR-AI-44), shown under it. */
      readonly attached?: readonly string[];
    }
  | { readonly kind: 'assistant'; readonly id: string; readonly text: string; readonly streaming: boolean }
  | { readonly kind: 'tools'; readonly id: string; readonly calls: readonly AiToolCallView[]; readonly running: boolean }
  | { readonly kind: 'notice'; readonly id: string; readonly notice: AiNoticeView }
  /** Token usage after an answer: this request and the conversation so far (FR-AI-33). */
  | { readonly kind: 'usage'; readonly id: string; readonly request: number; readonly conversation: number }
  /** Earlier turns were summarized to keep the conversation within the model's limit (FR-AI-33). */
  | { readonly kind: 'summary'; readonly id: string };

export interface AiChatView {
  /** `null` for a new conversation that has no message yet. */
  readonly id: string | null;
  readonly title: string;
  readonly entries: readonly AiChatEntry[];
  /** `running`: a request is going on (Send turns into Stop). */
  readonly status: 'idle' | 'running';
  /** The last request stopped at a limit: "Continue" goes on with it. */
  readonly canContinue: boolean;
  /** The last request failed: "Try again" sends it again. */
  readonly canRetry: boolean;
  readonly usage: { readonly conversation: number };
  /**
   * The model the next request uses, with its provider (Settings > AI, or changed next to the message box for this
   * conversation; a model whose provider is off or not ready gives way to a ready provider's).
   */
  readonly model: ModelRef;
  /** The effort the next request uses; `null` when the model has none. */
  readonly effort: Effort | null;
  /** The efforts the model offers, from the least thinking to the most (empty when it has none; FR-AI-30). */
  readonly efforts: readonly Effort[];
  /** The mode the user chose (Settings keeps the last choice). The next request may change the docs only in `edit` with {@link canEdit}. */
  readonly mode: AiChatMode;
  /** The repository's chat access is Edit, so Edit mode can change the docs (otherwise the chat only reads). */
  readonly canEdit: boolean;
}

/** What a context tag stands for (FR-AI-30, FR-AI-44); `added` is a selection the user added to the chat. */
export type AiContextKind = 'page' | 'diagram' | 'selection' | 'cursor' | 'shapes' | 'branch' | 'added';

/**
 * A context tag ("chip") above the message box (FR-AI-30, AI-E3), removable with the x its hover shows. Most follow the
 * screen (the page, the selection or cursor in Read, Edit and Source, the diagram and its selected shapes, the
 * branch); the ones the user added with "Add to chat" (`added`, FR-AI-44) stay until the message is sent or the tag is
 * removed.
 */
export interface AiContextChip {
  /** `page`, `selection`, … for the tags that follow the screen; `added-<n>` for the ones the user added. */
  readonly id: string;
  readonly kind: AiContextKind;
  readonly label: string;
  /** Mono label (branch, file names). */
  readonly mono: boolean;
  /** The remove button's label: "Don’t send the page". */
  readonly removeLabel: string;
  /** What the tag sends, for its hover hint: the selected text, the page's path. */
  readonly preview?: string | null;
}

/**
 * A file, folder or section of the open page mentioned in a message with `@` or `#` (FR-AI-44): its content goes with
 * the message, as the chat may read it.
 */
export interface AiMention {
  /** The text in the message that names it: `@docs/guides/deploy.md`, `#Install the CLI`. */
  readonly token: string;
  readonly kind: 'file' | 'folder' | 'section';
  readonly path: RepoPath;
  /** A section: its heading's text. */
  readonly heading?: string;
  /** A section: the line its heading is on (1-based), to tell two headings with the same text apart. */
  readonly line?: number;
  /**
   * A section whose heading text is on the page more than once: which of those headings it is (0-based), so it is still
   * found once lines were added or removed above it, while the page has as many of them (`twins`).
   */
  readonly occurrence?: number;
  /** A section with `occurrence`: how many headings with its text the page had when it was chosen. */
  readonly twins?: number;
  /**
   * A section: the headings of the sections it is in (`Changelog`, `1.1.0`) and a hash of its own text, to find it among
   * headings with the same text once another one was added or removed above it. No hash when another of them had the
   * same own text when it was chosen.
   */
  readonly parents?: readonly string[];
  readonly hash?: string;
}

/**
 * A message that was not sent (FR-AI-34): another chat or another repository took the place of the one it was sent in
 * while it gathered its context. It goes back into the message box as it was written, with its mentions (FR-AI-44).
 */
export interface AiUnsentMessage {
  readonly text: string;
  readonly mentions: readonly AiMention[];
}

/** A mention offered after `@` or `#` in the message box (FR-AI-44). */
export interface AiMentionCandidate extends AiMention {
  /** "Install the CLI", "deploy.md". */
  readonly label: string;
  /** "docs/guides/", "H2 · line 20". */
  readonly detail: string | null;
}

/** An earlier conversation (FR-AI-34). */
export interface AiChatSummary {
  readonly id: string;
  readonly title: string;
  /** Where it started: the page title or file. */
  readonly where: string | null;
  readonly updatedAt: IsoDate;
  readonly tokens: number;
}

/** What the screens report for the app context (FR-AI-21) and the context chips. */
export interface AiScreenReport {
  /** `page`, `folder`, `changes`, `compare`, `history`, `graph`, … (the route's screen). */
  readonly screen: string;
  readonly page?: { readonly path: RepoPath; readonly title: string; readonly mode: 'read' | 'edit' | 'source' } | null;
  /**
   * Canonical selection in the page's current text (`anchor === head` = the cursor) in every mode: Edit and Source
   * report the editor's, Read the Markdown range of the rendered selection (FR-AI-21, FR-AI-44).
   */
  readonly selection?: { readonly anchor: number; readonly head: number } | null;
  /** A text selection in Read mode as the user sees it (rendered, without Markdown syntax). */
  readonly readSelection?: string | null;
  readonly compare?: { readonly base: string; readonly compare: string; readonly path: RepoPath | null } | null;
  readonly history?: { readonly path: RepoPath; readonly revision: string | null } | null;
  readonly treeSelection?: readonly RepoPath[];
}

/** One page of the diagram open in the editor (FR-AI-41). */
export interface AiDiagramPage {
  readonly id: string;
  readonly name: string;
  /** The page's `mxGraphModel` XML as the editor shows it (changes of the last second not written yet included). */
  readonly xml: string;
}

/**
 * The diagram editor while it is open (FR-AI-41): what AI reads and how it changes the diagram live. Registered by the
 * diagram editor overlay ({@link AiService.attachDiagramEditor}).
 */
export interface AiDiagramEditorHandle {
  readonly path: RepoPath;
  /** The page shown and how many shapes are selected (the context chips, FR-AI-30). */
  readonly view: Observable<{ readonly pageName: string | null; readonly selected: number }>;
  /** Every page's XML as the editor shows it, the page shown and the selected shapes. */
  read(): Promise<{
    readonly pages: readonly AiDiagramPage[];
    readonly currentPage: string | null;
    readonly selection: readonly { readonly id: string; readonly label: string }[];
  }>;
  /**
   * Applies the difference between `base` (the page as the agent read it) and `xml` to the open page (switching to it
   * first), as one undo step that keeps the user's own edits, then selects what changed (FR-AI-41). The edges it adds
   * or changes move to the nearest common ancestor of their ends, and the containers of its vertices grow around them,
   * on the page as it is then (D-43). The editor writes it like the user's own changes (D-36); `by` (`Chat` or the MCP
   * client's name) labels it "Changed by …" there.
   */
  patch(request: {
    readonly pageId: string;
    readonly base: string;
    readonly xml: string;
    readonly by?: string;
  }): Promise<{ readonly changed: number; readonly removed: number }>;
  /** Mermaid or CSV → `mxGraphModel` XML with the bundled draw.io (FR-AI-43). */
  convert(source: { readonly mermaid: string } | { readonly csv: string }): Promise<string>;
  /**
   * One page's model XML prepared as draw.io's official MCP servers prepare theirs (FR-AI-26, D-43), in the open
   * editor's own draw.io, so a live edit does not start the hidden render instance just for this: on `cells` (the cells
   * an edit adds or changes) a geometry for edges without one, then `labelPerimeter` and the edge label gap and
   * placement; edge parents and containers stay as they are, {@link patch} sets them on the page as it is then. With
   * `cells` null, draw.io's whole clean-up of a new page (`normalizeModel`, which also moves edges and grows
   * containers) and the label passes on every cell. Rejects with `PARSE_ERROR` when
   * draw.io can not read the XML, `INVALID_ARGUMENT` when it is not one page's `mxGraphModel` and `TIMEOUT` after the
   * time a load of the page may take; otherwise best effort: what draw.io cannot prepare comes back as it was, and XML
   * that needs nothing byte for byte.
   */
  prepare(modelXml: string, cells: readonly string[] | null): Promise<string>;
}

/** An MCP client of the open repository (FR-AI-36). */
export interface AiMcpClientView {
  readonly name: string;
  readonly connected: boolean;
  /** `null`: not allowed (yet). */
  readonly allowedAt: IsoDate | null;
  /** When it connected to this repository (`null` while not connected). */
  readonly connectedAt: IsoDate | null;
  /** Files it changed in this repository since it connected. */
  readonly changes: number;
}

/** "Allow <client> to work in <repository>?" (AiMcpApprove board). */
export interface AiMcpApprovalRequest {
  readonly id: string;
  readonly client: string;
  readonly repository: string;
  readonly access: AiAccess;
}

export interface AiMcpView {
  /** Whether this shell can serve MCP clients (desktop). */
  readonly available: boolean;
  readonly clients: readonly AiMcpClientView[];
  readonly pending: AiMcpApprovalRequest | null;
  /** The command clients start (`GitEdit.md.exe --mcp`), for "Connect your tools". */
  readonly command: { readonly path: string; readonly args: readonly string[] } | null;
}

/** One entry of the AI activity log (FR-AI-14): paths, inputs and sizes, never the text that was read. */
export interface AiActivityEntry {
  readonly id: string;
  readonly at: IsoDate;
  /** `Chat` or the MCP client's name. */
  readonly caller: string;
  readonly tool: string;
  /** "Read guides/deploy.md", "Changed guides/deploy.md · 2 edits". */
  readonly summary: string;
  readonly read: readonly RepoPath[];
  readonly changed: readonly RepoPath[];
  /** Bytes of text or data read or written. */
  readonly size: number;
  readonly ok: boolean;
}

/**
 * AI (FR-AI-08 to FR-AI-43). Every feature checks the master switch (`settings.ai.enabled`) and the repository's access
 * level first; nothing is sent to a provider otherwise. The API key never reaches this layer (desktop: main encrypts it,
 * only the host process uses it).
 */
export interface AiService {
  /** Per-repository settings; `null` while no repository is open. */
  readonly settings: Observable<AiRepoSettings | null>;
  setRepoSettings(patch: Partial<AiRepoSettings>): Promise<void>;
  readonly availability: Observable<AiAvailability>;

  // --- providers (Settings > AI; FR-AI-29, D-42) ---------------------------------------------------------------------
  /** Every provider in {@link PROVIDER_KINDS} order, whether it is set up or not. */
  readonly providers: Observable<readonly AiProviderView[]>;
  /** The models of every provider that is on and ready, in provider order; listed again when one changes. */
  readonly models: Observable<readonly AiModelOption[]>;
  /**
   * Stores the provider's key in the system keychain (FR-AI-29). `INVALID_ARGUMENT` for an empty key. The
   * OpenAI-compatible key is for `endpoint` (default: the saved endpoint); the desktop app sends it to no other server.
   */
  setApiKey(provider: KeyProviderKind, key: string, o?: { readonly endpoint?: string }): Promise<void>;
  removeApiKey(provider: KeyProviderKind): Promise<void>;
  /**
   * Signs in to the provider with the user's own account (D-42): the account shows `signing-in` with the page to open
   * (and a code to enter), and the promise settles when the user finished there. `CANCELLED` ({@link cancelSignIn}),
   * `AUTH_FAILED`, `UNSUPPORTED` (the provider can not run here).
   */
  signIn(provider: AccountProviderKind): Promise<void>;
  /**
   * GitHub Copilot with a fine-grained token instead of the sign-in (D-42): stores it in the system keychain, then signs
   * in as {@link signIn} does (installing the runtime) and checks the token, without a browser. `INVALID_ARGUMENT` (not
   * such a token: `githubTokenProblem`), `AUTH_FAILED` (GitHub did not accept it; it is removed again).
   */
  signInWithToken(provider: TokenProviderKind, token: string): Promise<void>;
  /** Removes the token: signed out, or back to the account signed in with GitHub before. */
  removeToken(provider: TokenProviderKind): Promise<void>;
  cancelSignIn(provider: AccountProviderKind): void;
  /**
   * Signs out of the provider's account on this computer. When it fails (the runtime is being updated, it went
   * missing, it does not answer), the account stays as it was with why in its `message`, and the promise rejects.
   */
  signOut(provider: AccountProviderKind): Promise<void>;
  /** Lists the provider's models (Models API, `/models`, the runtime's list). `AUTH_FAILED`, `NETWORK`. */
  refreshModels(provider: ProviderKind): Promise<readonly ModelInfo[]>;
  /** Sends a short test request with the provider's model (the default model when it is that provider's). Never rejects. */
  testConnection(provider: ProviderKind): Promise<ConnectionTest>;

  // --- chat (FR-AI-30, FR-AI-33, FR-AI-34) --------------------------------------------------------------------------
  readonly chat: Observable<AiChatView>;
  /**
   * Sends a message with the context tags; a request already running is stopped first. `mentions` (FR-AI-44): the
   * files, folders and sections chosen after `@` or `#`; those whose token is still in the text go with it, and so do
   * `@path` tokens typed by hand that name a file the chat may read. The tags the user added go with it and are cleared.
   */
  send(text: string, o?: { readonly mentions?: readonly AiMention[] }): void;
  /**
   * Messages that were not sent because New conversation, a chat from Chat history or another repository opened while
   * they gathered their context (FR-AI-34), oldest first; empty while there are none. They never go into the chat that
   * took their place: the message box takes them back ({@link takeUnsent}), as if they had not been sent. Messages sent
   * one right after the other come back together, once the last of them is through.
   */
  readonly unsent: Observable<readonly AiUnsentMessage[]>;
  /** Takes the {@link unsent} messages, once: empty when there are none (or another message box took them). */
  takeUnsent(): readonly AiUnsentMessage[];
  /** Stops the running request (the changes made so far stay, marked). */
  stop(): void;
  /** Goes on with a request that stopped at a limit. */
  continue(): void;
  /** Sends the last message again after an error. */
  retry(): void;
  newChat(): void;
  /** The model of the next requests of this conversation (next to the message box, FR-AI-30). */
  setChatModel(model: ModelRef): void;
  /**
   * The effort of the next requests (FR-AI-30), kept for the conversation's model on this computer: the model starts
   * with it the next time it is chosen.
   */
  setChatEffort(effort: Effort): void;
  /**
   * Ask (only reads) or Edit (may change the docs where the repository allows it) for the next requests (FR-AI-30);
   * kept as the default for new conversations. Switching to Ask also refuses edits of a request that is running.
   */
  setChatMode(mode: AiChatMode): void;
  readonly context: Observable<readonly AiContextChip[]>;
  /**
   * Leaves a tag out of the next message: one that follows the screen comes back when the screen changes; one the user
   * added goes.
   */
  removeContextChip(id: string): void;
  /**
   * "Add to chat" on a selection in Read, Edit or Source (FR-AI-44): a tag with `from..to` of the page's current text
   * (UTF-16 offsets), sent with the next message and then cleared. The same range twice is added once; `shown` is the
   * text as the user selected it in Read mode (rendered, without Markdown syntax). `INVALID_ARGUMENT` for an empty
   * range, `UNSUPPORTED` when the chat can not read the page.
   */
  addContext(request: { readonly path: RepoPath; readonly from: number; readonly to: number; readonly shown?: string | null }): Promise<void>;
  /**
   * What `@` or `#` in the message box offers (FR-AI-44), best matches of `query` first: the sections of the page on
   * screen by their headings, and the pages, folders and files the chat may read (FR-AI-10, FR-AI-11). `#` lists the
   * sections first, `@` the files. Empty while the chat is not ready.
   */
  mentionCandidates(query: string, o: { readonly trigger: '@' | '#'; readonly limit?: number }): Promise<readonly AiMentionCandidate[]>;
  readonly history: Observable<readonly AiChatSummary[]>;
  openChat(id: string): Promise<void>;
  deleteChat(id: string): Promise<void>;
  deleteAllChats(): Promise<void>;

  // --- app context (FR-AI-21) ---------------------------------------------------------------------------------------
  reportScreen(report: AiScreenReport): void;
  /** The diagram editor opened. Returns the function that detaches it again (closed). */
  attachDiagramEditor(handle: AiDiagramEditorHandle): () => void;

  // --- one-shot features ------------------------------------------------------------------------------------------------
  /**
   * Agent on a selection (FR-AI-32): rewrites `from..to` of the page (open in Edit) as one marked AI edit, without the
   * chat. `CANCELLED`; `CONFLICT` when the selected text changed meanwhile; `UNSUPPORTED` when AI may not edit.
   */
  rewrite(
    request: { readonly path: RepoPath; readonly from: number; readonly to: number; readonly action: RewriteAction },
    o?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  /**
   * Suggest (FR-AI-31): streams a commit message for the changes about to be committed (the staged ones, else every
   * change Commit would stage). `onText` gets the whole message so far. `CANCELLED`.
   */
  suggestCommitMessage(o: { readonly signal?: AbortSignal; readonly onText: (text: string) => void }): Promise<string>;
  /**
   * Remote image addresses an AI edit added to pages of the open repository, with who added them (FR-AI-13): they
   * wait behind the click-to-load placeholder whatever "Images from other websites" says, also once written.
   */
  readonly addedImages: Observable<ReadonlyMap<string, string>>;
  /**
   * The workspace edits an AI tool applied (the chat's or an MCP client's: move_page, delete_page, create_page…), each
   * as its plan and result once it is written, with the page tree from before it (FR-AI-24): the app follows a page it
   * moved or renamed, and leaves the index of a folder without README.md it emptied, as after the user's own edit.
   */
  readonly workspaceEdits: EventSource<{ readonly plan: EditPlanView; readonly applied: AppliedEditView; readonly tree: TreeSnapshot | null }>;

  // --- MCP (FR-AI-35 to FR-AI-40) -----------------------------------------------------------------------------------
  readonly mcp: Observable<AiMcpView>;
  answerApproval(id: string, allow: boolean): Promise<void>;
  /** Removes a client's approval (it is asked again next time) and disconnects it. */
  removeApproval(client: string): Promise<void>;
  /** Status bar "Disconnect": ends the client's connection to this repository. */
  disconnect(client: string): Promise<void>;

  // --- activity (FR-AI-14) ----------------------------------------------------------------------------------------------
  /** The activity log of the open repository, newest first (30 days). */
  readonly activity: Observable<readonly AiActivityEntry[]>;
  clearActivity(): Promise<void>;
}

// =====================================================================================================================
// Tasks, system, notifications
// =====================================================================================================================

export interface TaskView {
  readonly id: string;
  readonly title: string;
  readonly state: TaskState;
  readonly progress: TaskProgress;
  readonly startedAt: IsoDate;
  readonly error: AppErrorView | null;
  readonly cancellable: boolean;
}

export interface TaskService {
  /** Running and recently finished tasks (finished ones are kept ~10 s or until dismissed). */
  readonly list: Observable<readonly TaskView[]>;
  cancel(id: string): void;
  dismiss(id: string): void;
}

export interface SystemService {
  /** Allow-listed (`https:`, `mailto:`); `PERMISSION_DENIED` otherwise. */
  openExternal(url: string): Promise<void>;
  /** `UNSUPPORTED` without the capability. */
  revealInFileManager(path: RepoPath): Promise<void>;
  copyText(text: string): Promise<void>;
  /**
   * Images from other websites the user loaded (a placeholder pressed, "Load all images on this page"): the desktop's
   * network-level backstop of "Click to load" lets their hosts serve images from now on (B7, NFR-08). Call it before the
   * image gets its URL (main waits for it). Absent: nothing below the app holds remote images back (web, mocks).
   */
  allowRemoteImages?(urls: readonly string[]): Promise<void>;
  /**
   * The window buttons the app draws at the right end of its page header (desktop on Windows and Linux, where the
   * window has no OS title bar; Window frame board). Absent: the OS or the browser draws the frame.
   */
  readonly windowFrame?: WindowFrameService;
  /**
   * Print and export (FR-MD-13): the page menu's "Print…", "Export as PDF…" and "Export as HTML…", and the tree's export
   * of a folder. Absent: the shell cannot save or print documents, and the menus leave those items out.
   */
  readonly documents?: DocumentOutputService;
}

/** What an export writes: a PDF (rendered from the HTML) or the HTML itself. */
export type ExportFormat = 'pdf' | 'html';

/** A file the user chose in the Save dialog ({@link DocumentOutputService.chooseExportFile}); written once. */
export interface ExportFileTarget {
  /** Opaque: the shell keeps the path; the app never sees it. */
  readonly id: string;
  /** The file name, for the message that it was saved (`deploy-guide.pdf`). */
  readonly name: string;
  readonly format: ExportFormat;
}

/** A self-contained HTML document to save or print (`@gitedit/render/dom` `buildExportDocument`). */
export interface ExportDocumentView {
  readonly html: string;
  readonly title: string;
  /** Some image from another website stays in it (the PDF renderer may load it; nothing else is loaded). */
  readonly remoteImages: boolean;
}

/** {@link SystemService.documents} (desktop `MainApi` v11). */
export interface DocumentOutputService {
  /** The Save dialog, opened at `suggestedName` (`Deploy guide.pdf`). `null`: cancelled. */
  chooseExportFile(o: { readonly format: ExportFormat; readonly suggestedName: string }): Promise<ExportFileTarget | null>;
  /**
   * Writes `doc` as the target's format (a PDF is rendered from it). `NOT_FOUND`: the target was already written or is
   * unknown; `CANCELLED` when `signal` aborts (nothing is written).
   */
  writeExportFile(target: ExportFileTarget, doc: ExportDocumentView, o?: { readonly signal?: AbortSignal }): Promise<void>;
  /** The system's print dialog for `doc`. Resolves when it closes (also when the user cancelled). */
  print(doc: ExportDocumentView, o?: { readonly signal?: AbortSignal }): Promise<void>;
  /**
   * How Export as PDF works. `file` (default, desktop): the Save dialog, then the shell writes the PDF. `print` (the web
   * app, F57: browsers cannot write a PDF themselves): the print dialog, where the user chooses Save as PDF; the app
   * says so first.
   */
  readonly pdf?: 'file' | 'print';
}

export interface WindowFrameState {
  readonly maximized: boolean;
  /** An inactive window shows its window buttons greyed. */
  readonly focused: boolean;
}

/** {@link SystemService.windowFrame}. */
export interface WindowFrameService {
  readonly state: Observable<WindowFrameState>;
  minimize(): Promise<void>;
  /** Maximize, or restore a maximized window. */
  toggleMaximize(): Promise<void>;
  /** Closes the window the way the OS close button does (pending changes are written first, D-36). */
  close(): Promise<void>;
}

export interface AppErrorView {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface AppNotification {
  readonly id: string;
  readonly kind: 'info' | 'success' | 'warning' | 'error';
  readonly message: string;
  /**
   * e.g. Undo for an applied edit, Retry for a failed task, Open page for a page that waits for a choice (`targetId`: its
   * path), Put my changes back for set-aside changes that could not go back (`restore-stash`; `targetId`: the stash
   * entry's commit id, {@link GitService.putBackSetAside}).
   */
  readonly action?: {
    readonly label: string;
    readonly kind: 'undo-edit' | 'retry-task' | 'open-changes' | 'open-merge' | 'open-page' | 'restore-stash';
    readonly targetId: string;
  };
  readonly error?: AppErrorView;
}

export type Invalidation =
  | { readonly scope: 'page'; readonly path: RepoPath }
  | { readonly scope: 'folder'; readonly path: RepoPath }
  | { readonly scope: 'history'; readonly path: RepoPath | null }
  | { readonly scope: 'branches' }
  | { readonly scope: 'compare' }
  | { readonly scope: 'all' };
