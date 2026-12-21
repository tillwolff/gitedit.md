/**
 * In-memory AppServices with the design's sample content. Used by dev:web, unit tests, the UI gallery and (until the
 * real services land) the desktop renderer. Data-driven: extend the fixtures in `./data/*`.
 *
 * Every designed state is reachable:
 * - Welcome (4 recent repos), Setup (`repositories.open(MOCK_UNCONFIGURED_FOLDER)`), not-a-repo
 *   (`open(MOCK_NOT_A_REPO)`), clone with progress.
 * - Main/Edit/Source for every page, written to the mock "disk" shortly after every change (D-36); a change made outside
 *   GitEdit.md via `mock.simulateExternalChange(path)`; recovery drafts left by an earlier version with `seedDrafts`.
 * - Tree, folder index, quick open (board matcher), structural edits with preview + undo (snapshot based).
 * - Status bar, branch menu/picker, Changes (unstaged/staged), commit, sync tasks with progress.
 * - Compare (main…docs/deploy-guide), commit picker, History with time travel, MergeStart preview, Merge session.
 * - Checks (D-33): the real `@gitedit/checks` rules over the mock pages (`checks.ts`); `seedProblems` adds the Problems
 *   board's pages and a finished run.
 * - Error states: `mock.failNext('git.push', 'NON_FAST_FORWARD')`.
 */
import { webRepoFolder } from '../../web/repoFolders';
import { basename, Emitter, GitEditError, ValueStore, mapObservable, runTask, toRelPath, type ErrorCode, type Task } from '@gitedit/platform';
import { DEFAULT_ENCODING, applyEdits, describeEncoding, type TextEdit } from '@gitedit/text';
import {
  buildTreeSnapshotFromSpec,
  createLinkIndex,
  diffTextEdits,
  unusedAssets,
  type TreeNode,
  type TreeSnapshot,
  type TreeSpecNode,
  type EditRequest,
} from '@gitedit/workspace';
import { MIN_GIT_VERSION, compareVersions, githubCompareUrl, isGitProgramName, parseGitHubRemote } from '@gitedit/git';
import { UndoStack, applyResolutions, mergeTexts, type MergeDocument, type MergeSegment, type Resolution } from '@gitedit/diff';
import { diagramFormatOf } from '@gitedit/drawio';
import { takeDiskText } from '../../workers/api';
import { createFullTextIndex } from '@gitedit/search';
import { buildSourceMap, markdownRefusalMessage, parse, parseWithinLimits } from '@gitedit/markdown';
import { plainPageRender } from '../plainPage';
import type { PhrasingContent } from 'mdast';
import type {
  AppErrorView,
  AppNotification,
  AppServices,
  AppliedEditView,
  BranchListItem,
  BreadcrumbItem,
  ChangeEntry,
  ChangesView,
  ChangedFile,
  CommitOutcomeView,
  CompareSessionView,
  DiagramFormat,
  ConflictedPageView,
  CurrentRepository,
  EditPlanView,
  EditSessionState,
  FileInfo,
  FolderIndexView,
  GitGraphView,
  AccountsService,
  GitHostId,
  GitHubAccountState,
  HostAccountState,
  GitProgramView,
  UpdateView,
  WebShellService,
  GitStateView,
  Invalidation,
  LastChange,
  MergeSessionView,
  MergePreviewView,
  OpenResult,
  OverlapView,
  PutBackOutcomeView,
  PageDiffView,
  PageDraftCompareView,
  PageDraftView,
  PageEditSession,
  PageView,
  TextDiffRequest,
  PickerBranch,
  QuickOpenResult,
  FullTextResult,
  RecentRepository,
  RevisionSpec,
  RevisionSummary,
  RouteTarget,
  SyncOutcomeView,
  TaskView,
  TreeUiState,
  UserSettings,
  WindowFrameService,
  ExportDocumentView,
  ExportFileTarget,
  ExportFormat,
  WindowFrameState,
  WorkspaceConfigView,
  AccountProviderKind,
  AiAccess,
} from '../types';
import { appAttributions } from '../attributions';
import { toAppErrorView } from '../errors';
import { ChangeMarks, type FileMarks } from '../changeMarks';
import {
  MOCK_ASSETS,
  MOCK_UNUSED_ASSETS,
  MOCK_PAGES,
  INITIALLY_COLLAPSED,
  RECENT_PAGES,
  DEPLOY_MD_AT_7D3A1F2,
  sha,
  type MockAsset,
  type MockPage,
} from './data/pages';
import {
  MOCK_DOCS_ROOT_CANDIDATES,
  MOCK_NOT_A_REPO,
  MOCK_NOW,
  MOCK_RECENT,
  MOCK_WEB_RECENT,
  MOCK_REPO,
  MOCK_UNCONFIGURED_FOLDER,
  mockDocsRootPreview,
} from './data/repositories';
import {
  MOCK_BRANCHES,
  MOCK_CHANGE_SEED,
  MOCK_GONE_WORKTREE,
  MOCK_WORKTREE_BRANCHES,
  MOCK_COMMIT_INDEX,
  MOCK_DEPLOY_HISTORY,
  MOCK_GIT,
  MOCK_PICKER_BRANCHES,
} from './data/git';
import { MOCK_GRAPH_BRANCHES, MOCK_GRAPH_COMMITS, MOCK_GRAPH_INDEX, mockGraphDiff, type MockGraphCommit } from './data/graph';
import { CHANGES_DEPLOY_RENDERED, CHANGES_DEPLOY_SOURCE, COMPARE_BACKEND_RENDERED, COMPARE_BACKEND_SOURCE, COMPARE_FILES, COMPARE_TREE } from './data/diffs';
import { MOCK_MERGE_CLEAN, MOCK_MERGE_CLEAN_ASSETS, MOCK_MERGE_FILE_CONFLICTS, MOCK_MERGE_PAGES } from './data/merge';
import { mockHeadings, mockMermaidSvg, mockTitle, renderMock } from './render';
import { boardMatch } from './quickopen';
import { searchDocument } from '../../workers/searchDocument';
import { generateRenderedBlocks, generateSourceRows } from './diffgen';
import { createMockDiagrams, seedDiagramDraft } from './diagrams';
import { createMockFiles } from './files';
import { previewTypeOf } from '../fileTypes';
import { unusedFilesView } from '../unusedFiles';
import { mockSampleFiles, SAMPLE_MERGE_FILE_CONFLICTS, SAMPLE_PAGE } from './data/files';
import { createMockChecks, type MockChecks } from './checks';
import {
  DEPLOY_MD_WITH_PROBLEMS,
  MOCK_CHECKS_JSON,
  MOCK_CHECKS_JSON_BROKEN,
  MOCK_PROBLEM_PAGES,
  MOCK_PROJECT_DICTIONARY,
  MOCK_TOO_COMPLEX_PAGE,
} from './data/problems';
import type { DiagramRendererLike } from '../diagramRendering';
import type { HunspellData } from '@gitedit/spell';
import { DEFAULT_AI_SETTINGS } from '../aiDefaults';
import { createAiService } from '../ai/service';
import { createMockAiEnvironment, type MockAiControls, type MockAiModel, type MockClaudeState } from './ai';
import { conflictMarkerSizesFromAttributes } from './attributes';

/** The web app's reason (`apps/web` `WEB_READ_ONLY_REASON`) for the mock's read-only repository. */
export const MOCK_READ_ONLY_REASON =
  'The web app shows repositories read-only for now. Editing comes in the next version; until then, use the desktop app to edit.';

export interface MockOptions {
  /**
   * Run as the web app (apps/web; dev:web `?web=1`, `&web-demo=1`, `&web-update=1`): `info.shell` is `web`, the web's
   * capabilities, no git program and no app updates (Settings hides them), and `app.web` is this.
   */
  readonly web?: WebShellService;
  /** With `web`: nothing in this browser yet (WebStart's first visit, dev:web `&web-first=1`). */
  readonly webFirstVisit?: boolean;
  /** With `web`: removing a repository from the browser fails (WebRemoveRepo's error state, dev:web `&web-remove-fails=1`). */
  readonly webRemoveFails?: boolean;
  /** With `web`: acme/platform's work only in this browser includes set-aside changes (WebRemoveRepo work="stash", dev:web `&web-remove-stash=1`). */
  readonly webRemoveStash?: boolean;
  /**
   * git knows no name or email yet (dev:web `&no-identity=1`): Changes asks for them before a commit, and on the web
   * `git.saveIdentity` sets them.
   */
  readonly noGitIdentity?: boolean;
  /**
   * The repository is read-only, as the web app's are until it writes (D-60; dev:web `&web-read-only=1`): `readOnlyReason`
   * is set, so the tree, the page menu and the folder page leave out their write actions and pages open read-only.
   */
  readonly readOnly?: boolean;
  /**
   * What commits go ahead without, as in a local folder of the web app (dev:web `&web-not-run=hooks|signing|both`; the
   * commit form's note, D-61).
   */
  readonly notRun?: { readonly hooks: boolean; readonly signing: boolean };
  /** Files the web app's clone left out as too large for the browser (dev:web `&web-left-out=1`; WebLeftOut). */
  readonly leftOut?: readonly string[];
  /**
   * A page nested deeper than the Markdown parser's limit (R3-15, #186; dev:web `&too-complex=1`; PageTooComplexRead,
   * PageTooComplexEdit): Read shows it as its text and Edit as its Markdown source, as the real services do.
   */
  readonly seedTooComplex?: boolean;
  /** Artificial latency per call in ms (dev:web uses ~60 ms; tests 0). */
  readonly latencyMs?: number;
  /** Start with `acme/platform` open (skips Welcome). */
  readonly startWithRepository?: boolean;
  /** Override the mock clock (ISO). */
  readonly now?: string;
  /**
   * Where the recovery drafts of earlier versions live (NFR-05, D-28, D-36), e.g. `sessionStorage` in dev:web. Default:
   * memory only.
   */
  readonly draftStorage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Idle time after the last change before an open page is written to the mock disk (D-36). Default 300 ms. */
  readonly writeDelayMs?: number;
  /**
   * How long a write of an open page takes (D-36; dev:web `?write-latency=<ms>`, else `?latency=<ms>`): a slow disk.
   * The write takes the text as it is when it starts, one at a time; changes made meanwhile are written next, and
   * `writing` stays on until the last one landed. Default 0: written at once, when the write timer fires.
   */
  readonly writeLatencyMs?: number;
  /**
   * Start with recovery drafts left by an "earlier version" (NFR-05, D-28, D-36; dev:web `?drafts=1`, the gallery's
   * "Recover unsaved changes" state): one for `guides/testing.md` whose file did not change since, one for
   * `guides/local-development.md` whose file changed on disk after the draft was taken.
   */
  readonly seedDrafts?: boolean;
  /** Start with a kept diagram draft of `architecture/diagrams/overview.drawio.svg` (a fourth box; D-28). */
  readonly seedDiagramDrafts?: boolean;
  /** Base URL of the draw.io webapp (dev:web serves it at `/__drawio/<version>/`); absent: no diagram editor. */
  readonly drawioBase?: string | null;
  /**
   * The draw.io frames run in a process of their own (`diagrams.editorIsolated`), as on the desktop; tests set it to
   * play the desktop's idle preload (D-30). Default `false`: dev:web serves draw.io on the app's origin.
   */
  readonly drawioIsolated?: boolean;
  /** Replaces the hidden draw.io render instance of plain `.drawio` previews and conversions (tests, FR-DIO-06). */
  readonly diagramRenderer?: DiagramRendererLike;
  /** Format of new diagrams (repo config `diagrams.defaultFormat`; default `drawio.png`, FR-DIO-03). */
  readonly diagramFormat?: DiagramFormat;
  /** The merge also brings images (not on the boards): one merges cleanly, one needs a whole-file choice. */
  readonly mergeAssets?: boolean;
  /**
   * Sample files of every previewed kind (D-40; dev:web `?files=1`): the Q3 review page (`docs/reports/q3-review.md`)
   * with a PDF, Word, Excel, PowerPoint, CSV, SVG, JSON and ZIP file, most of them changed since the last commit; with
   * `mergeAssets` the workbook also needs a whole-file merge choice.
   */
  readonly sampleFiles?: boolean;
  /**
   * The Word and PowerPoint viewer page (D-40; dev:web serves it at `/__office/index.html`). Absent: those files show
   * their simple views (tests).
   */
  readonly officeViewerUrl?: string | null;
  /**
   * Two more local branches checked out in other worktrees (not on the boards; dev:web `?worktrees=1`):
   * `docs/release-notes` (its folder opens in a new window) and `docs/old-draft` (its folder was deleted).
   */
  readonly worktrees?: boolean;
  /**
   * The app draws the window buttons (`system.windowFrame`, the desktop frame on Windows and Linux): `true` for a
   * stand-in (a browser tab has no window to move), or the desktop shell's real one (`?services=mock`).
   */
  readonly windowFrame?: boolean | WindowFrameService;
  /**
   * Start with the Problems board (FR-CHECK-*; dev:web `?problems=1`): the board's problem pages
   * (`guides/rollback.md`, `guides/einrichtung.md`, `reference/api-keys.md`, `reference/cli.md`, `runbooks/hotfix.md`),
   * the deploy page with its problems, `.gitedit/checks.json` with the GitHub terminology, and a finished all-pages
   * run from two minutes ago (once a repository is open).
   */
  readonly seedProblems?: boolean;
  /**
   * Five more images, diagrams and files that no page links to (FR-ASSET-09; dev:web `?unused=1`), for the Unused files report:
   * with the deploy page's `pipeline.png`, which no page shows either, it lists six.
   */
  readonly seedUnusedFiles?: boolean;
  /**
   * The git program Settings > Git starts with (dev:web `?git=`): `found` (default; the board's "Found automatically ·
   * git 2.47.1"), `chosen` (one chosen in Settings), `chosen-unusable` (the chosen one cannot be used, so the found one
   * is), `too-old`, `missing`.
   */
  readonly gitProgram?: MockGitProgramSeed;
  /**
   * Settings > Updates and the status bar (dev:web `?updates=`, D-35): `up-to-date` (default; checked an hour ago),
   * `downloading` (0.9.0 at 40 %), `ready` (0.9.0 downloaded: the status bar offers it), `error` (the last check found
   * no connection), `not-installed` (a copy that cannot update itself), `password` (`ready` on Linux, where installing
   * asks for the password), `beta` (GitEdit.md Beta 0.11.0-beta.2 with 0.11.0-beta.3 downloaded, D-41), `blocked` (the
   * network changed the download of 0.9.0, so Settings offers its installer on the website), `store` (installed from
   * the Microsoft Store, which updates it, D-53).
   */
  readonly updates?: MockUpdateSeed;
  /** Hunspell data replacing the built-in test dictionaries of the checks, by catalogue tag (`en-US`); tests only. */
  readonly dictionaries?: Readonly<Record<string, HunspellData>>;
  /**
   * Start with the repository's checks files (Settings → Checks; dev:web `?checks-files=1|broken`): `valid` gives
   * `.gitedit/checks.json` with the GitHub terminology and a project dictionary `.gitedit/dictionary.txt`; `broken`
   * the same dictionary and a `checks.json` with two settings the checks cannot use. Default: neither file exists
   * (with `seedProblems`, only `checks.json`).
   */
  readonly seedChecksFiles?: 'valid' | 'broken';
  /**
   * AI (FR-AI-08 to FR-AI-43; dev:web `?ai=1|read|off`, the gallery's AI states): `key` starts with an Anthropic API key,
   * `chat` / `mcp` the access levels of the open repository (default Off, as on a real first start), `signedIn` the
   * providers whose account is signed in and turned on (D-42), `copilotToken` GitHub Copilot on with a GitHub token
   * instead of its sign-in, `claude` Claude Code on this computer for the Claude plan provider, which it turns on (D-58).
   */
  readonly ai?: {
    readonly key?: boolean;
    readonly chat?: AiAccess;
    readonly mcp?: AiAccess;
    readonly wholeRepository?: boolean;
    readonly signedIn?: readonly AccountProviderKind[];
    readonly copilotToken?: boolean;
    readonly claude?: MockClaudeState;
    /** A real provider in place of the scripted model (the live AI checks, T13): {@link MockAiOptions.model}. */
    readonly model?: MockAiModel;
  };
}

export interface MockControls {
  /**
   * Another app changed `path` on disk (FR-REPO-09, D-36). An open page takes the change at once, marked "changed outside
   * GitEdit.md"; edits not written yet are combined with it, and where both changed the same words the page asks which
   * to keep (D-37).
   */
  simulateExternalChange(path: string, newText?: string): void;
  /** Another app wrote (`bytes`) or deleted (`null`) a diagram file while its editor may be open (FR-REPO-09, D-28). */
  writeDiagramExternally(path: string, bytes: Uint8Array | null): Promise<void>;
  /** Makes the next call of `method` (e.g. `'git.push'`) reject with `code`. */
  failNext(method: string, code: ErrorCode, message?: string): void;
  /**
   * The next switch (or new branch switched to) that sets the changes aside fails with `code` (default `LOCKED`) after
   * that, and they could not be put back: they stay in a stash entry the error names (`details.stash`), which Put my
   * changes back applies (FR-GIT-04).
   */
  keepSetAsideOnNextSwitch(code?: ErrorCode): void;
  /** The next Put my changes back goes over what changed since in these pages: they have both versions (Conflicted). */
  overlapNextPutBack(paths: readonly string[]): void;
  /**
   * The next pull or Sync brings commits that overlap the user's edits of these pages: they have both versions
   * (Conflicted) and git's `autostash` entry keeps the edits until every one is marked resolved or committed (FR-GIT-03).
   */
  overlapNextPull(paths: readonly string[]): void;
  /** The stash list, newest last: the entries above while they are kept. */
  stashes(): readonly { readonly oid: string; readonly message: string }[];
  /** Starts the merge session directly (Merge board state). */
  startMergeSession(): void;
  /** Snapshot of the seed pages (not updated by saves; use {@link MockControls.pageText} for the current bytes). */
  readonly pages: ReadonlyMap<string, MockPage>;
  /** The page's text on "disk" right now (after saves, external changes, structural edits). */
  pageText(path: string): string | undefined;
  /** The recovery draft of `path` left by an earlier version, if one is kept (NFR-05, D-36). */
  draftOf(path: string): { readonly text: string; readonly savedAt: string } | undefined;
  /** A repository file outside the docs root right now (`.gitedit/checks.json`, `.gitedit/dictionary.txt`). */
  repoFile(path: string): string | undefined;
  /** Another app wrote (`text`) or deleted (`null`) a repository file outside the docs root. */
  writeRepoFile(path: string, text: string | null): void;
  /** Repository files handed to the app the OS uses for them (Settings → Checks "Open file"), oldest first. */
  openedFiles(): readonly string[];
  /**
   * What print and export did (FR-MD-13), oldest first: each written export file (`saved`) and each print (`printed`).
   * {@link MockControls.nextExportFile} decides what the next Save dialog answers.
   */
  documents(): readonly MockDocumentOutput[];
  /** What the next export's Save dialog picks (once): a file name, or `null` for a cancelled dialog. Default: the suggested name. */
  nextExportFile(name: string | null): void;
  /**
   * What the next Settings > Git "Choose…" picks (once): a file and the version it reports (`version: null`: it does
   * not run as git), or `null` for a cancelled dialog. Default: a newer git than the one found automatically.
   */
  nextGitProgram(pick: { readonly path: string; readonly version: string | null } | null): void;
  /** The scripted AI provider and the stand-in MCP server (AI-A11). */
  readonly ai: MockAiControls;
}

/** {@link MockControls.documents}. */
export type MockDocumentOutput =
  | { readonly kind: 'saved'; readonly name: string; readonly format: ExportFormat; readonly document: ExportDocumentView }
  | { readonly kind: 'printed'; readonly document: ExportDocumentView };

export type MockAppServices = AppServices & { readonly mock: MockControls };

/** See {@link MockOptions.updates}. */
export type MockUpdateSeed = 'up-to-date' | 'downloading' | 'ready' | 'error' | 'not-installed' | 'password' | 'beta' | 'blocked' | 'store';

/** See {@link MockOptions.gitProgram}. */
export type MockGitProgramSeed = 'found' | 'chosen' | 'chosen-unusable' | 'too-old' | 'missing';

interface PageState {
  path: string;
  text: string;
  headText: string;
  lastCommit: MockPage['lastCommit'];
  editedAt: string | null;
}

const DOCS = MOCK_REPO.docsRoot;
const rel = (p: string) => (p.startsWith(`${DOCS}/`) ? p.slice(DOCS.length + 1) : p);
const dirname = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
/** How long "GitHub" takes to confirm the mock's browser sign-in code (F3). */
const MOCK_BROWSER_SIGN_IN_MS = 4000;
/** A 1×1 PNG: the image "Download into repo" stores in the mock (F15). */
const MOCK_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** The text of a heading's content, read as `mockTitle` (./render.ts) reads it. */
const titleText = (nodes: readonly PhrasingContent[]): string => {
  let s = '';
  for (const n of nodes) {
    if ('value' in n && typeof n.value === 'string' && n.type !== 'html') s += n.value;
    else if ('children' in n) s += titleText(n.children as PhrasingContent[]);
  }
  return s;
};

export function createMockServices(options: MockOptions = {}): MockAppServices {
  const latency = options.latencyMs ?? 0;
  const nowIso = options.now ?? MOCK_NOW;
  const now = () => new Date(nowIso);
  const failures = new Map<string, { code: ErrorCode; message: string }>();
  const notifications = new Emitter<AppNotification>();
  const invalidations = new Emitter<Invalidation>();
  let idCounter = 0;
  const nextId = (p: string) => `${p}-${++idCounter}`;

  const call = async <T>(method: string, fn: () => T | Promise<T>): Promise<T> => {
    if (latency > 0) await new Promise((r) => setTimeout(r, latency));
    const f = failures.get(method);
    if (f) {
      failures.delete(method);
      throw new GitEditError(f.code, f.message);
    }
    return fn();
  };
  const requireRepo = () => {
    if (!current.get()) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
  };

  // --- state -------------------------------------------------------------------------------------------------------
  const pageState = (p: MockPage): PageState => ({
    path: p.path,
    text: p.text,
    headText: p.headText ?? p.text,
    lastCommit: p.lastCommit,
    editedAt: p.editedAt ?? null,
  });
  const pages = new Map<string, PageState>(MOCK_PAGES.map((p) => [p.path, pageState(p)]));
  if (options.seedTooComplex) pages.set(MOCK_TOO_COMPLEX_PAGE.path, pageState(MOCK_TOO_COMPLEX_PAGE));
  /** Repository files outside the docs root (`.gitedit/checks.json`, `.gitedit/dictionary.txt`); edited by the checks. */
  const repoFiles = new Map<string, string>();
  if (options.seedProblems) {
    // The Problems board: its problem pages, the deploy page with its problems, and the GitHub terminology.
    for (const p of MOCK_PROBLEM_PAGES) pages.set(p.path, pageState(p));
    const deploy = pages.get('docs/guides/deploy.md');
    if (deploy) pages.set(deploy.path, { ...deploy, text: DEPLOY_MD_WITH_PROBLEMS, headText: DEPLOY_MD_WITH_PROBLEMS });
    repoFiles.set('.gitedit/checks.json', MOCK_CHECKS_JSON);
  }
  if (options.seedChecksFiles) {
    repoFiles.set('.gitedit/checks.json', options.seedChecksFiles === 'broken' ? MOCK_CHECKS_JSON_BROKEN : MOCK_CHECKS_JSON);
    repoFiles.set('.gitedit/dictionary.txt', MOCK_PROJECT_DICTIONARY);
  }
  /** Repository files handed to the OS ("Open file"), for tests and the e2e suites. */
  const openedFiles: string[] = [];
  const documentOutputs: MockDocumentOutput[] = [];
  const exportTargets = new Map<string, ExportFileTarget>();
  let nextExportName: string | null | undefined;
  /** The checks (created below, before the services): told about every change of pages and files. */
  let checks: MockChecks | undefined;
  const assets = new Map<string, MockAsset>([...MOCK_ASSETS, ...(options.seedUnusedFiles ? MOCK_UNUSED_ASSETS : [])].map((a) => [a.path, a]));
  const diagrams = createMockDiagrams({
    editorBase: options.drawioBase ?? null,
    ...(options.drawioIsolated ? { editorIsolated: true } : {}),
    isAsset: (p) => assets.has(p),
    workspace: () => services.workspace,
    imagePage: () => settings.get().diagramImagePage,
    call,
    ...(options.diagramRenderer ? { renderer: options.diagramRenderer } : {}),
    ...(options.diagramFormat ? { defaultFormat: () => options.diagramFormat! } : {}),
    draftStorage: options.draftStorage ?? null,
    // Read lazily: the repository store is created below.
    repoId: () => current.get()?.id ?? null,
    // A write of the diagram editor (D-36), as the real git state and workspace show it (FR-GIT-01): the file is listed in
    // Unstaged (`M`, or `A` when it is new), and its tree row shows the new size and status; the rest of the tree stays.
    written: (path, existed) => {
      const sizeBytes = diagrams.bytes(path)?.length ?? 0;
      const a = assets.get(path);
      assets.set(path, a ? { ...a, sizeBytes } : { path, sizeBytes, status: 'A' });
      const listed = unstaged.get(path);
      if (listed) {
        if (listed.sizeBytes !== undefined) unstaged.set(path, { ...listed, sizeBytes });
      } else if (!staged.has(path))
        unstaged.set(path, {
          path,
          displayPath: `${rel(dirname(path))}/`,
          title: basename(path),
          isAsset: true,
          pagePath: a?.ownerPage ?? null,
          status: existed ? 'M' : 'A',
          sizeBytes,
        });
      if (current.get()) updateTreeRow(path);
      refreshChanges();
    },
  });
  const staged = new Map<string, ChangeEntry>(MOCK_CHANGE_SEED.staged.map((e) => [e.path, e]));
  const unstaged = new Map<string, ChangeEntry>(MOCK_CHANGE_SEED.unstaged.map((e) => [e.path, e]));
  /**
   * Pages that hold both versions after uncommitted edits went back over what changed since (a pull's overlap, Put my
   * changes back; FR-GIT-03, FR-GIT-04): Conflicted in Changes until Mark resolved, which waits for the markers to go.
   */
  const conflicted = new Map<string, ChangeEntry>();
  /**
   * The stash list: the changes a switch set aside and could not put back (`keepSetAsideOnNextSwitch`), and git's
   * autostash of a pull whose edits overlap (`overlapNextPull`). `overlap`: the pages it went back over with both
   * versions; the entry goes once none of them is conflicted any more.
   */
  const stashList = new Map<
    string,
    { readonly message: string; readonly staged: readonly ChangeEntry[]; readonly unstaged: readonly ChangeEntry[]; overlap: readonly string[] }
  >();
  let stashSeq = 0;
  const nextStashOid = () => `5a5e${(++stashSeq).toString(16).padStart(36, '0')}`;
  /** Mock controls for the states above (one-shot). */
  let keepSetAside: ErrorCode | null = null;
  let overlapPutBack: readonly string[] = [];
  let overlapPull: readonly string[] = [];
  // D-40: files that are not pages, with every version (`?files=1`).
  const files = createMockFiles(options.sampleFiles ? mockSampleFiles() : []);
  if (options.sampleFiles) {
    pages.set(SAMPLE_PAGE.path, pageState(SAMPLE_PAGE));
    for (const f of mockSampleFiles()) {
      const changed = f.head === null || f.worktree === null || !sameBytes(f.head, f.worktree);
      const status = f.head === null ? 'A' : f.worktree === null ? 'D' : changed ? 'M' : null;
      const sizeBytes = (f.worktree ?? f.head)?.byteLength ?? 0;
      assets.set(f.path, { path: f.path, sizeBytes, status, ownerPage: f.ownerPage });
      if (status)
        unstaged.set(f.path, {
          path: f.path,
          displayPath: `${rel(dirname(f.path))}/`,
          title: basename(f.path),
          isAsset: true,
          pagePath: f.ownerPage,
          status,
          sizeBytes,
        });
    }
  }

  // The mock's defaults (the real ones are `DEFAULT_SETTINGS` in real/context.ts); "Reset all settings…" goes back to them.
  const defaultSettings: UserSettings = {
    theme: 'system',
    treeLabels: null,
    pageMode: 'read',
    sourceSplit: true,
    diff: { view: 'rendered', layout: 'inline', ignoreWhitespace: false, compareFileView: 'list', changesFileView: 'list', changesLabels: 'title' },
    contentWidth: 680,
    contentWidthCustom: 880,
    treeWidth: 280,
    chatWidth: 380,
    fontScale: 100,
    spellcheck: { enabled: true, languages: ['en-US'] },
    grammar: { enabled: false },
    checksWhileTyping: false,
    remoteImages: 'load',
    diagramImagePage: 'first',
    diagramEditorPreload: true,
    problemsPanel: { open: false, height: 280 },
    ai: DEFAULT_AI_SETTINGS,
  };
  const signedIn = [
    ...(options.ai?.signedIn ?? []),
    ...(options.ai?.copilotToken && !options.ai.signedIn?.includes('copilot') ? (['copilot'] as const) : []),
    ...(options.ai?.claude && !options.ai.signedIn?.includes('claude') ? (['claude'] as const) : []),
  ];
  const settings = new ValueStore<UserSettings>(
    signedIn.length
      ? {
          ...defaultSettings,
          ai: { ...DEFAULT_AI_SETTINGS, providers: { ...DEFAULT_AI_SETTINGS.providers, ...Object.fromEntries(signedIn.map((k) => [k, true])) } },
        }
      : defaultSettings,
  );

  // Settings > Git: the git program (the desktop host's GitProgramState). The board shows the Windows path.
  const mockOs = /Mac/i.test(globalThis.navigator?.platform ?? '') ? 'mac' : 'win';
  const foundGit = mockOs === 'win' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
  const chosenGit = mockOs === 'win' ? 'C:\\Users\\maria\\scoop\\apps\\git\\current\\cmd\\git.exe' : '/opt/homebrew/bin/git';
  const gitSeed = options.gitProgram ?? 'found';
  /** What "Use the git found automatically" (and "Reset all settings…") goes back to. */
  const automaticGit: GitProgramView = {
    inUse:
      gitSeed === 'missing'
        ? null
        : { path: foundGit, version: gitSeed === 'too-old' ? '2.30.2' : '2.47.1', source: 'found', supported: gitSeed !== 'too-old' },
    chosenPath: null,
  };
  const gitProgram = new ValueStore<GitProgramView>(
    gitSeed === 'chosen'
      ? { inUse: { path: chosenGit, version: '2.51.0', source: 'chosen', supported: true }, chosenPath: chosenGit }
      : gitSeed === 'chosen-unusable'
        ? { ...automaticGit, chosenPath: chosenGit }
        : automaticGit,
  );
  let nextGitPick: { readonly path: string; readonly version: string | null } | null | undefined;
  /** The host's checks of a chosen file (`checkChosenGit`): named git, runs as git, new enough. */
  const chooseGit = (): GitProgramView | null => {
    const pick = nextGitPick === undefined ? { path: chosenGit, version: '2.51.0' } : nextGitPick;
    nextGitPick = undefined;
    if (pick === null) return null;
    const name = pick.path.slice(Math.max(pick.path.lastIndexOf('/'), pick.path.lastIndexOf('\\')) + 1);
    if (!isGitProgramName(pick.path, mockOs))
      throw new GitEditError('GIT_NOT_FOUND', `“${name}” is not git. Choose the file named ${mockOs === 'win' ? 'git.exe' : 'git'}.`, {
        details: { path: pick.path, reason: 'name' },
      });
    if (pick.version === null)
      throw new GitEditError('GIT_NOT_FOUND', `“${pick.path}” could not be run as git.`, { details: { path: pick.path, reason: 'not-git' } });
    if (compareVersions(pick.version, MIN_GIT_VERSION) < 0)
      throw new GitEditError('GIT_TOO_OLD', `This is git ${pick.version}. GitEdit needs git 2.39 or newer.`, {
        details: { path: pick.path, version: pick.version },
      });
    const next: GitProgramView = { inUse: { path: pick.path, version: pick.version, source: 'chosen', supported: true }, chosenPath: pick.path };
    gitProgram.set(next);
    return next;
  };
  // Settings > Updates (the desktop updater's UpdateState, D-35).
  const updateSeed = options.updates ?? 'up-to-date';
  const beta = updateSeed === 'beta';
  // A beta has no release notes (D-41).
  const offered = beta
    ? {
        version: '0.11.0-beta.3',
        size: 271_403_008,
        releaseNotesUrl: null,
        downloadUrl: 'https://website-production-1a7d.up.railway.app/download/beta/windows/0.11.0-beta.3',
      }
    : {
        version: '0.9.0',
        size: 274_812_416,
        releaseNotesUrl: 'https://website-production-1a7d.up.railway.app/release-notes#v0.9.0',
        downloadUrl: 'https://website-production-1a7d.up.railway.app/download/windows/0.9.0',
      };
  const ready = updateSeed === 'ready' || updateSeed === 'password' || beta;
  const hourAgo = new Date(now().getTime() - 60 * 60_000).toISOString();
  const updates = new ValueStore<UpdateView | null>({
    supported: updateSeed !== 'not-installed' && updateSeed !== 'store',
    unsupportedReason: updateSeed === 'not-installed' || updateSeed === 'store' ? updateSeed : null,
    currentVersion: beta ? '0.11.0-beta.2' : '0.8.0',
    automatic: true,
    phase: updateSeed === 'downloading' ? 'downloading' : ready ? 'ready' : 'idle',
    available: updateSeed === 'downloading' || updateSeed === 'blocked' || ready ? offered : null,
    progress: updateSeed === 'downloading' ? { received: Math.ceil(offered.size * 0.4), total: offered.size } : null,
    lastCheckedAt: updateSeed === 'not-installed' || updateSeed === 'store' ? null : hourAgo,
    error:
      updateSeed === 'error'
        ? { code: 'NETWORK', message: 'Checking for updates failed. Check the connection and try again.' }
        : updateSeed === 'blocked'
          ? { code: 'NETWORK', message: 'More data arrived than the update has, so the network (a firewall or proxy) probably changes the download.' }
          : null,
    asksForPassword: updateSeed === 'password',
    installerReady: ready,
  });
  const patchUpdates = (patch: Partial<UpdateView>) => updates.update((s) => (s ? { ...s, ...patch } : s));
  const prefersDark = () => typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = mapObservable(settings, (s) => (s.theme === 'system' ? (prefersDark() ? 'dark' : 'light') : s.theme));

  const recent = new ValueStore<readonly RecentRepository[]>(options.web ? (options.webFirstVisit ? [] : MOCK_WEB_RECENT) : MOCK_RECENT);
  const repoView: CurrentRepository = {
    id: MOCK_REPO.id,
    displayName: MOCK_REPO.displayName,
    absPath: MOCK_REPO.absPath,
    displayPath: MOCK_REPO.displayPath,
    docsRoot: DOCS,
    docsRootLabel: `${DOCS}/`,
    docsRootSource: 'shared',
    spaces: [{ name: 'Docs', root: DOCS, label: `${DOCS}/`, active: true }],
    readOnlyReason: options.readOnly ? MOCK_READ_ONLY_REASON : null,
    leftOut: options.leftOut ?? [],
  };
  const current = new ValueStore<CurrentRepository | null>(options.startWithRepository ? repoView : null);
  // Diagram drafts (NFR-05, D-28) follow the open repository; `seedDiagramDrafts` adds one for the overview diagram.
  current.subscribe(() => void diagrams.refreshDrafts());
  if (options.seedDiagramDrafts) seedDiagramDraft(diagrams);
  void diagrams.refreshDrafts();
  const github = new ValueStore<GitHubAccountState>({ status: 'signed-out' });

  const treeUi = new ValueStore<{ labelsOverride: 'title' | 'filename' | null; showAssets: boolean; collapsed: Record<string, boolean> }>({
    labelsOverride: null,
    showAssets: false,
    collapsed: Object.fromEntries(INITIALLY_COLLAPSED.map((id) => [id, true])),
  });
  const treeState = mapObservable(treeUi, (s): TreeUiState => ({
    labels: s.labelsOverride ?? settings.get().treeLabels ?? 'title',
    showAssets: s.showAssets,
    collapsed: s.collapsed,
  }));

  const statusOf = (path: string) => staged.get(path)?.status ?? unstaged.get(path)?.status ?? null;
  /** The front matter line that shows a page as a draft in the tree. */
  const isDraftText = (text: string) => /\nstatus: draft\n/.test(text);
  /**
   * Everything the tree shows of one page (`buildTree`): title (also its place among its siblings), description,
   * draft and status letter; `null` when there is no such page. Equal before and after a write: the tree stays as it is.
   */
  const treeRowOf = (path: string): string | null => {
    const p = pages.get(path);
    if (!p) return null;
    const meta = metaOf(path, p.text);
    return JSON.stringify([meta.title, meta.description, isDraftText(p.text), statusOf(path)]);
  };
  /**
   * Title and description of a page's text, as `mockTitle` and `mockDescription` give them (FR-TREE-03), for the tree,
   * Changes, kept drafts, recent pages and the page header. A parse of a large page blocks the main thread for a second
   * or more, so it is remembered per page with `stableTo`: the front matter and the first H1 lie in `text[0, stableTo)`
   * (whole lines; `Infinity` when a change anywhere may change them). Another text with the same first `stableTo`
   * characters has the same title and description: a write after typing in the body parses nothing (D-36).
   */
  const metas = new Map<string, { readonly text: string; readonly title: string; readonly description: string | null; readonly stableTo: number }>();
  const metaOf = (path: string, text: string): { readonly title: string; readonly description: string | null } => {
    const known = metas.get(path);
    if (known && (known.text === text || (text.length >= known.stableTo && text.startsWith(known.text.slice(0, known.stableTo))))) {
      if (known.text !== text) metas.set(path, { ...known, text });
      return known;
    }
    const doc = parse(text);
    const lineEndAfter = (offset: number) => {
      const nl = text.indexOf('\n', offset);
      return nl < 0 ? Number.POSITIVE_INFINITY : nl + 1;
    };
    const fm = doc.frontMatter;
    const fmTitle = fm?.data?.['title'];
    const fmDescription = fm?.data?.['description'];
    const h1 = doc.blocks.find((b) => b.node.type === 'heading' && b.node.depth === 1);
    // A text starting with `---` but no front matter gets one when a later line closes it.
    let stableTo = fm ? lineEndAfter(fm.range.to) : text.startsWith('---') ? Number.POSITIVE_INFINITY : 0;
    let title: string;
    if (typeof fmTitle === 'string') title = fmTitle;
    else if (h1?.node.type === 'heading') {
      title = titleText(h1.node.children);
      // A later link reference definition may change a title with brackets.
      stableTo = Math.max(stableTo, text.slice(h1.range.from, h1.range.to).includes('[') ? Number.POSITIVE_INFINITY : lineEndAfter(h1.range.to));
    } else {
      // The file name, until a change adds an H1 anywhere.
      title = basename(path).replace(/\.md$/i, '');
      stableTo = Number.POSITIVE_INFINITY;
    }
    const meta = { text, title, description: typeof fmDescription === 'string' ? fmDescription : null, stableTo };
    metas.set(path, meta);
    return meta;
  };

  let treeVersion = 0;
  const buildTree = (): TreeSnapshot => {
    interface Folder {
      folders: Map<string, Folder>;
      files: string[];
    }
    const root: Folder = { folders: new Map(), files: [] };
    const all = [...pages.keys(), ...assets.keys()].filter((p) => p.startsWith(`${DOCS}/`));
    for (const p of all) {
      const segs = rel(p).split('/');
      let f = root;
      for (const s of segs.slice(0, -1)) {
        let next = f.folders.get(s);
        if (!next) f.folders.set(s, (next = { folders: new Map(), files: [] }));
        f = next;
      }
      f.files.push(segs[segs.length - 1]!);
    }
    const hasMarkdown = (f: Folder): boolean => f.files.some((n) => n.toLowerCase().endsWith('.md')) || [...f.folders.values()].some(hasMarkdown);
    const convert = (f: Folder, prefix: string): TreeSpecNode[] => {
      const out: TreeSpecNode[] = [];
      for (const [name, sub] of f.folders) {
        const path = `${prefix}/${name}`;
        const readme = sub.files.find((n) => /^(readme|index)\.md$/i.test(n));
        const children = convert({ folders: sub.folders, files: sub.files.filter((n) => n !== readme) }, path);
        if (readme) {
          const page = pages.get(`${path}/${readme}`)!;
          const meta = metaOf(page.path, page.text);
          out.push({
            kind: 'folderPage',
            name,
            title: meta.title,
            pageFile: readme,
            status: statusOf(page.path),
            children,
            ...(meta.description ? { description: meta.description } : {}),
          });
        } else if (hasMarkdown(sub)) out.push({ kind: 'plainFolder', name, children });
        else {
          const owner = name.endsWith('.assets') ? `${prefix}/${name.slice(0, -'.assets'.length)}.md` : undefined;
          out.push({ kind: 'assetFolder', name, children, ...(owner ? { ownerPage: owner } : {}) });
        }
      }
      for (const name of f.files) {
        const path = `${prefix}/${name}`;
        const page = pages.get(path);
        if (page) {
          const { title, description } = metaOf(path, page.text);
          out.push({
            kind: 'page',
            name,
            title,
            status: statusOf(path),
            ...(description ? { description } : {}),
            draft: isDraftText(page.text),
          });
        } else {
          const a = assets.get(path)!;
          out.push({ kind: 'asset', name, sizeBytes: a.sizeBytes, status: statusOf(path) });
        }
      }
      return out;
    };
    const rootFiles = root.files.filter((n) => !/^readme\.md$/i.test(n));
    const home = pages.get(`${DOCS}/README.md`);
    return buildTreeSnapshotFromSpec(
      {
        docsRoot: DOCS,
        title: home ? metaOf(home.path, home.text).title : null,
        status: home ? statusOf(home.path) : null,
        children: convert({ folders: root.folders, files: rootFiles }, DOCS),
      },
      ++treeVersion,
    );
  };
  const tree = new ValueStore<TreeSnapshot | null>(options.startWithRepository ? buildTree() : null);

  const git = new ValueStore<GitStateView | null>(null);
  let branch: string = MOCK_GIT.currentBranch;
  /** Branches deleted here or on the remote (`git.deleteBranch`, `git.deleteRemoteBranch`); the lists leave them out. */
  const deletedBranches = new Set<string>();
  // `worktrees`: branches checked out in other folders (branch → folder); `git worktree prune` forgets the ones whose
  // folder is gone. Opening one switches this window's folder, so the branch it showed moves to the folder it leaves.
  const worktreeBranches: readonly BranchListItem[] = options.worktrees ? MOCK_WORKTREE_BRANCHES.map(({ worktree: _folder, ...b }) => b) : [];
  const worktreeFolders = new Map<string, NonNullable<BranchListItem['worktree']>>(
    options.worktrees ? MOCK_WORKTREE_BRANCHES.flatMap((b) => (b.worktree ? [[b.name, b.worktree] as const] : [])) : [],
  );
  let folder: NonNullable<BranchListItem['worktree']> = { absPath: MOCK_REPO.absPath, displayPath: '~/src/platform' };
  const worktreeOf = (name: string) => worktreeFolders.get(name);
  let ahead: number = MOCK_GIT.ahead;
  let behind: number = MOCK_GIT.behind;
  let lastFetchedAt: string | null = MOCK_GIT.lastFetchedAt;
  let syncing = false;
  let identity: { name: string | null; email: string | null } = options.noGitIdentity ? { name: null, email: null } : { ...MOCK_GIT.identity };
  const mergeSession = new ValueStore<MergeSessionView | null>(null);
  const refreshGit = () => {
    if (!current.get()) return git.set(null);
    const m = mergeSession.get();
    git.set({
      branch,
      headSha: MOCK_GIT.headSha,
      headShortSha: MOCK_GIT.headSha.slice(0, 7),
      upstream: { name: `origin/${branch}`, ahead, behind, gone: false },
      lastFetchedAt,
      operation: m ? { kind: 'merge', id: `merge ${m.from}`, oursLabel: m.into, theirsLabel: m.from, startedByGitEdit: !m.startedElsewhere } : null,
      locked: false,
      defaultBranch: MOCK_GIT.defaultBranch,
      protectedBranches: [...MOCK_GIT.protectedBranches],
      currentIsProtected: (MOCK_GIT.protectedBranches as readonly string[]).includes(branch),
      identity: { ...identity },
      // The web app counts the commits only in this browser (its "only in this browser" banner); the demo has no remote.
      ...(options.web && !options.web.demo ? { unpushed: ahead } : {}),
      caps: { hooks: true, signing: { gpg: true, ssh: true, x509: false, providerVerified: false }, version: 'git 2.52.0 (system)' },
      syncing,
    });
  };

  // --- edit sessions (D-36: written to the mock disk shortly after every change) -----------------------------------------
  interface MockSession {
    session: PageEditSession;
    state: ValueStore<EditSessionState>;
    text: string;
    incoming: Emitter<{
      edits: readonly { from: number; to: number; insert: string }[];
      text: string;
      reason: 'external-reload' | 'link-rewrite' | 'restore' | 'fix' | 'ai';
      addToHistory: boolean;
    }>;
    /** The text on the mock disk as this session last wrote or read it (the base of the merge with a change on disk). */
    base: string;
    /** Holders: every `openEditor` adds one, `close` lets go of one. */
    holders: number;
    marks: FileMarks;
    /** Writes what is pending now. */
    flush(): void;
    /**
     * The text on disk changed: merge with what is not written, reload the editor, and mark the change as made outside
     * GitEdit.md (not for `own`: GitEdit's own git operation, e.g. a discard).
     */
    diskChanged(text: string, own?: boolean): void;
    /** The editor's next `update` with this text is the echo of our own change. */
    expectEcho: string | null;
  }
  const sessions = new Map<string, MockSession>();
  /** Change marks of the open repository (FR-AI-27, D-36). */
  const changeMarks = new ChangeMarks();
  /** Writes every open page's pending change (before git operations, D-36). */
  const flushSessions = () => {
    for (const s of sessions.values()) s.flush();
  };
  /**
   * Like the real services' `flushWrites` (D-36): the diagram editor's writer first (a new diagram's first write inserts
   * its image into the page), then the open pages. A diagram that could not be written does not stop git operations.
   */
  const flushWrites = async () => {
    await diagrams.service.flushWrites().catch(() => {});
    flushSessions();
  };

  // Recovery drafts left by earlier versions (NFR-05, D-28, D-36): `{ path, base text, text }`; nothing writes new ones.
  interface MockDraft {
    text: string;
    baseText: string;
    savedAt: string;
  }
  const DRAFT_KEY = 'gitedit.mock.drafts';
  const draftStorage = options.draftStorage ?? null;
  const drafts = new Map<string, MockDraft>(
    (() => {
      try {
        const raw = draftStorage?.getItem(DRAFT_KEY);
        return raw ? (Object.entries(JSON.parse(raw) as Record<string, MockDraft>) as [string, MockDraft][]) : [];
      } catch {
        return [];
      }
    })(),
  );
  if (options.seedDrafts) {
    const testing = pages.get('docs/guides/testing.md');
    if (testing && !drafts.has(testing.path))
      drafts.set(testing.path, {
        baseText: testing.text,
        text: `${testing.text.trimEnd()}\n\nRun the contract tests before every release. They catch API changes the unit tests miss.\n`,
        savedAt: '2026-09-28T09:41:00Z',
      });
    const local = pages.get('docs/guides/local-development.md');
    if (local && !drafts.has(local.path)) {
      const baseText = `${local.text.trimEnd()}\n\nAsk in #dev-setup when the seed script fails.\n`;
      drafts.set(local.path, { baseText, text: `${baseText}\nUse \`make reset\` to start over with a clean database.\n`, savedAt: '2026-09-28T09:12:00Z' });
    }
  }
  /** Drafts of earlier versions (D-28, D-36), newest first; identity-stable while unchanged. */
  const draftViews = new ValueStore<readonly PageDraftView[]>(
    [],
    (a, b) => a.length === b.length && a.every((d, i) => d.path === b[i]!.path && d.savedAt === b[i]!.savedAt && d.title === b[i]!.title),
  );
  const refreshDraftViews = () =>
    draftViews.set(
      [...drafts]
        .map(([path, d]) => ({ path, title: metaOf(path, pages.get(path)?.text ?? d.text).title, savedAt: d.savedAt }))
        .sort((a, b) => b.savedAt.localeCompare(a.savedAt)),
    );
  const persistDrafts = () => {
    refreshDraftViews();
    try {
      draftStorage?.setItem(DRAFT_KEY, JSON.stringify(Object.fromEntries(drafts)));
    } catch {
      // Storage full or blocked: drafts stay in memory.
    }
  };
  refreshDraftViews();
  /** Two texts of a page as a {@link PageDiffView} (generated rows, like the other mock diffs). */
  const textDiff = (req: TextDiffRequest): PageDiffView => {
    const oldText = req.oldText ?? '';
    const newText = req.newText ?? '';
    const g = generateSourceRows(oldText, newText);
    const rendered = generateRenderedBlocks(oldText, newText);
    return {
      title: pages.has(req.path) ? mockTitle(req.path, pages.get(req.path)!.text) : mockTitle(req.path, newText || oldText),
      path: req.path,
      displayPath: rel(req.path),
      additions: g.additions,
      deletions: g.deletions,
      chip: req.chip ?? null,
      left: req.left,
      right: req.right,
      changes: rendered.filter((b) => b.change !== 'same').map((b) => ({ renderedId: b.id, sourceId: null })),
      rendered,
      source: g.rows,
      frontMatter: null,
      binary: null,
    };
  };

  const changes = new ValueStore<ChangesView | null>(null);
  /** git's conflicted files changed: the open editors read their conflict facts again (FR-GIT-03). */
  const conflictsChanged = new Emitter<void>();
  let conflictedKey = '';
  const refreshChanges = () => {
    const key = [...conflicted.keys()].sort().join('\n');
    if (key !== conflictedKey) {
      conflictedKey = key;
      conflictsChanged.emit();
    }
    if (!current.get()) return changes.set(null);
    refreshDraftViews();
    const groups = {
      unstaged: [...unstaged.values()],
      staged: [...staged.values()],
      conflicted: [...conflicted.values()],
    };
    const committed = [...groups.unstaged, ...groups.staged, ...groups.conflicted];
    changes.set({
      groups,
      summary: { changeCount: committed.length, pageCount: new Set(committed.map((e) => e.pagePath ?? e.path)).size },
    });
    pruneMarks();
  };
  /**
   * Like the real git state (D-36): change marks go when their page has no uncommitted change any more (committed,
   * discarded, deleted), but not while its open session still has a write pending or shows the page deleted on disk
   * (its text, marks included, may be put back).
   */
  const pruneMarks = () => {
    const writing = (path: string) => {
      const s = sessions.get(path);
      const p = pages.get(path);
      return s !== undefined && (s.state.get().deleted || (p !== undefined && s.text !== p.text));
    };
    const changed = (path: string) => pages.has(path) && (staged.has(path) || unstaged.has(path) || conflicted.has(path));
    changeMarks.clearPaths([...changeMarks.summary.get().keys()].filter((path) => !changed(path) && !writing(path)));
  };
  /** Everything `refreshAll` refreshes but the tree: git state, Changes and the checks. */
  const refreshStatus = () => {
    refreshGit();
    refreshChanges();
    checks?.sync();
  };
  const refreshAll = () => {
    if (current.get()) tree.set(buildTree());
    refreshStatus();
  };
  /**
   * The tree after a write that changed what it shows of `path` (D-36). The same title keeps the page's place: its row
   * changes in place (status, description, draft) with the change dots of its folders, and every other node keeps its
   * identity. An asset keeps its place (its name): its row shows the new size and status. A new title (a new place among
   * its siblings), or a file the tree does not show where expected: the whole tree is built again.
   */
  const updateTreeRow = (path: string) => {
    // Not in the tree (`buildTree`): nothing to show.
    if (!path.startsWith(`${DOCS}/`)) return;
    const snapshot = tree.get();
    const a = assets.get(path);
    const asset = snapshot?.nodes.get(path);
    if (snapshot && a && asset?.kind === 'asset') {
      const row = { status: statusOf(path), sizeBytes: a.sizeBytes };
      if (asset.status !== row.status || asset.sizeBytes !== row.sizeBytes) patchTreeRow(snapshot, asset, row);
      return;
    }
    const p = pages.get(path);
    const node = snapshot && p ? snapshot.nodes.get(nodeIdFor(path)) : undefined;
    if (!snapshot || !p || !node || node.pagePath !== path || node.title !== metaOf(path, p.text).title) return tree.set(buildTree());
    // As `buildTree` gives them: the docs root's page has no description, only pages show a draft.
    const row = {
      status: statusOf(path),
      description: node.id === snapshot.rootId ? null : metaOf(path, p.text).description || null,
      draft: node.kind === 'page' && isDraftText(p.text),
    };
    if (node.status === row.status && node.description === row.description && node.draft === row.draft) return;
    patchTreeRow(snapshot, node, row);
  };
  /** The tree with `row` in `node`'s row and the change dots of the folders above it; every other node keeps its identity. */
  const patchTreeRow = (snapshot: TreeSnapshot, node: TreeNode, row: Partial<TreeNode>) => {
    const nodes = new Map(snapshot.nodes);
    nodes.set(node.id, { ...node, ...row });
    // The folders above aggregate their children's changes, as `buildTreeSnapshotFromSpec` does.
    for (let id = node.parentId; id !== null;) {
      const above = nodes.get(id)!;
      let changedPages = false;
      let changedAssets = false;
      for (const childId of above.children.title) {
        const child = nodes.get(childId)!;
        const own = child.status !== null;
        if (child.kind === 'asset' || child.kind === 'assetFolder') changedAssets ||= own || child.descendantChanges.assets || child.descendantChanges.pages;
        else changedPages ||= own || child.descendantChanges.pages;
        changedAssets ||= child.descendantChanges.assets;
      }
      if (above.descendantChanges.pages === changedPages && above.descendantChanges.assets === changedAssets) break;
      nodes.set(id, { ...above, descendantChanges: { pages: changedPages, assets: changedAssets } });
      id = above.parentId;
    }
    tree.set({ ...snapshot, version: ++treeVersion, nodes });
  };
  /**
   * After an open page's own write (D-36: one after every typing pause). Like the real workspace's `saveFile`, it
   * updates only what the write changed of the page: its tree row when the write changed what the tree shows of it
   * (`treeRowOf` before the write: `rowBefore`; e.g. a new title or the page's first change), Changes (with the title of
   * its kept draft) and its checks; the git state stays. Typing in the body keeps the tree snapshot and parses nothing,
   * so neither the tree nor the main thread is held up. Changes gets a new view after every write, also when the page
   * is listed already: Changes fetches the selected file's diff again when the view changes (FR-GIT-01), and the view
   * is cheap (no tree, no parse).
   */
  const refreshAfterWrite = (path: string, rowBefore: string | null) => {
    if (current.get() && treeRowOf(path) !== rowBefore) updateTreeRow(path);
    refreshChanges();
    checks?.sync([path]);
  };
  refreshAll();

  // --- tasks ---------------------------------------------------------------------------------------------------------
  const taskList = new ValueStore<readonly TaskView[]>([]);
  const track = <T>(task: Task<T>): Task<T> => {
    const startedAt = new Date().toISOString();
    const upsert = (error: AppErrorView | null = null) => {
      const view: TaskView = {
        id: task.id,
        title: task.title,
        state: task.state.get(),
        progress: task.progress.get(),
        startedAt,
        error,
        cancellable: task.cancellable,
      };
      taskList.update((l) => [...l.filter((t) => t.id !== task.id), view]);
    };
    upsert();
    task.progress.subscribe(() => upsert());
    task.result.then(
      () => upsert(),
      (e: unknown) => {
        const err = toAppErrorView(e);
        upsert(err);
        // Like the real services: a cancelled task is no failure worth a toast.
        if (err.code === 'CANCELLED') return;
        notifications.emit({
          id: nextId('n'),
          kind: 'error',
          message: `${task.title} failed: ${(e as Error).message}`,
          error: err,
          action: { label: 'Retry', kind: 'retry-task', targetId: task.id },
        });
      },
    );
    return task;
  };
  const fakeTask = <T>(method: string, title: string, phases: readonly string[], finish: () => T): Task<T> =>
    track(
      runTask(title, async (ctx) => {
        // Git sees what the editors show (D-36).
        await flushWrites();
        for (let i = 0; i < phases.length; i++) {
          if (latency > 0) await new Promise((r) => setTimeout(r, latency * 2));
          ctx.report({ phase: phases[i]!, message: phases[i]!, fraction: (i + 1) / phases.length });
        }
        return call(method, finish);
      }),
    );

  // --- helpers ------------------------------------------------------------------------------------------------------
  const page = (path: string) => {
    const p = pages.get(path);
    if (!p) throw new GitEditError('NOT_FOUND', `No page at ${path}.`, { details: { path } });
    return p;
  };

  // Set-aside changes kept in the stash list and pages with both versions (FR-GIT-03, FR-GIT-04), as the real services.
  const fileList = (names: readonly string[]) => (names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} other files`);
  const hasMarkers = (path: string) => /^(?:<{7}|>{7})(?: |$)/m.test(pages.get(path)?.text ?? '');
  /** A conflicted page that still has both versions: neither marked resolved nor committed (the real `overlapError`). */
  const overlapError = (paths: readonly string[]) =>
    new GitEditError(
      'MERGE_CONFLICT',
      `${fileList(paths.map((p) => (pages.get(p) ? metaOf(p, pages.get(p)!.text).title : basename(p))))} still ${paths.length === 1 ? 'has' : 'have'} both versions, or a line of <<<<<<< or >>>>>>> left from them. Keep what you want and delete the rest, those lines included.`,
      { details: { reason: 'overlap', paths } },
    );
  /**
   * The user's edit of `path` goes back over what changed since: the page has both versions between git's markers
   * (`Updated upstream`: the version there now; `Stashed changes`: the user's) and is Conflicted until Mark resolved.
   */
  const writeOverlap = (path: string): OverlapView | null => {
    const pg = pages.get(path);
    if (!pg) return null;
    const line = (s: string) => (s === '' || s.endsWith('\n') ? s : `${s}\n`);
    const text = `<<<<<<< Updated upstream\n${line(pg.headText)}=======\n${line(pg.text)}>>>>>>> Stashed changes\n`;
    pages.set(path, { ...pg, text, editedAt: new Date().toISOString() });
    staged.delete(path);
    unstaged.delete(path);
    const title = metaOf(path, pg.text).title;
    conflicted.set(path, { path, displayPath: rel(path), title, isAsset: false, pagePath: path, status: 'U' });
    sessions.get(path)?.diskChanged(text, true);
    invalidations.emit({ scope: 'page', path });
    return { path, title, kind: 'markers' };
  };
  /** Drops the stash entries whose overlapping pages are all sorted out (marked resolved or committed). */
  const settleStashes = () => {
    for (const [oid, s] of stashList) if (s.overlap.length > 0 && s.overlap.every((p) => !conflicted.has(p))) stashList.delete(oid);
  };
  /**
   * A pull (or Sync's): not while a page of an earlier overlap still has both versions (the sorted-out ones are marked
   * resolved, their edits staying uncommitted). `overlapNextPull`: the commits it brings overlap the user's edits of
   * those pages, which then have both versions; git's `autostash` entry keeps the edits until they are sorted out.
   */
  const pullOverlaps = (): OverlapView[] | null => {
    const left = [...conflicted.keys()].filter(hasMarkers);
    if (left.length > 0) throw overlapError(left);
    for (const [p, c] of conflicted) unstaged.set(p, { ...c, status: 'M' });
    conflicted.clear();
    settleStashes();
    const paths = overlapPull.filter((p) => pages.has(p));
    overlapPull = [];
    const overlaps = paths.flatMap((p) => writeOverlap(p) ?? []);
    if (overlaps.length > 0) stashList.set(nextStashOid(), { message: 'autostash', staged: [], unstaged: [], overlap: paths });
    refreshAll();
    return overlaps.length > 0 ? overlaps : null;
  };
  /** `keepSetAsideOnNextSwitch`: the switch set the changes aside, then failed, and they could not be put back. */
  const failAfterSetAside = (target: string) => {
    const code = keepSetAside;
    if (code === null) return;
    keepSetAside = null;
    const message = `Changes set aside on ${branch} before switching to ${target}`;
    const oid = nextStashOid();
    stashList.set(oid, { message, staged: [...staged.values()], unstaged: [...unstaged.values()], overlap: [] });
    staged.clear();
    unstaged.clear();
    refreshAll();
    invalidations.emit({ scope: 'all' });
    throw new GitEditError(code, `Mock failure: ${code}. Your local changes were set aside as "${message}" and are kept there.`, {
      details: { stash: { oid, message } },
    });
  };
  const fileInfo = (): FileInfo => {
    const d = describeEncoding(DEFAULT_ENCODING);
    return { eolLabel: d.eolLabel, encodingLabel: d.encodingLabel, language: 'Markdown' };
  };
  /**
   * `renderMock` of a page's text, remembered for the last few texts. The mock renders on the main thread (the desktop
   * app in the markdown worker), a second or more for a large page: Edit's outline, Source's preview, Read and the page
   * view render the same text after a typing pause once, not once each.
   */
  /** The page's `conflict-marker-size` from the mock repository's `.gitattributes` (what the host asks git for). */
  const markerSizeOf = (path: string) => conflictMarkerSizesFromAttributes([path], (p) => repoFiles.get(p) ?? null).get(path);
  /**
   * git's conflict markers in the working-tree page for the editor (FR-GIT-03, FR-GIT-07): the marker length and whether
   * git reports the file as conflicted (as the real service reads them when an editor opens the page).
   */
  const conflictMarkersOf = (path: string): NonNullable<PageEditSession['conflictMarkers']> => {
    const size = markerSizeOf(path);
    return { ...(size !== undefined ? { size } : {}), conflicted: conflicted.has(path) };
  };
  const renders: { readonly path: string; readonly text: string; readonly conflicted: boolean; readonly result: ReturnType<typeof renderMock> }[] = [];
  /** `live`: the working-tree page (not a revision), so a file git reports as conflicted renders as one. */
  const renderOf = (path: string, text: string, live = true) => {
    const isConflicted = live && conflicted.has(path);
    const i = renders.findIndex((r) => r.path === path && r.text === text && r.conflicted === isConflicted);
    const entry =
      i >= 0 ? renders.splice(i, 1)[0]! : { path, text, conflicted: isConflicted, result: renderMock(path, text, 'page', markerSizeOf(path), isConflicted) };
    renders.push(entry);
    if (renders.length > 6) renders.shift();
    return entry.result;
  };
  const breadcrumbsFor = (path: string): BreadcrumbItem[] => {
    const crumbs: BreadcrumbItem[] = [];
    const home = pages.get(`${DOCS}/README.md`);
    if (home) crumbs.push({ label: metaOf(home.path, home.text).title, path: home.path, kind: 'home', current: path === home.path });
    if (path === home?.path) return crumbs;
    const segs = rel(path).split('/');
    const isReadme = /^(readme|index)\.md$/i.test(segs[segs.length - 1] ?? '');
    const folders = isReadme ? segs.slice(0, -2) : segs.slice(0, -1);
    let prefix: string = DOCS;
    for (const s of folders) {
      prefix = `${prefix}/${s}`;
      const readme = pages.get(`${prefix}/README.md`);
      crumbs.push(
        readme
          ? { label: metaOf(readme.path, readme.text).title, path: readme.path, kind: 'folderpage', current: false }
          : { label: s, path: prefix, kind: 'folder', current: false },
      );
    }
    if (pages.has(path)) {
      const p = pages.get(path)!;
      crumbs.push({ label: metaOf(path, p.text).title, path, kind: isReadme ? 'folderpage' : 'page', current: true });
    } else crumbs.push({ label: basename(path), path, kind: 'folder', current: true });
    return crumbs;
  };
  const lastCommitView = (p: PageState): Extract<LastChange, { kind: 'commit' }> | null =>
    p.lastCommit
      ? {
          kind: 'commit',
          date: p.lastCommit.date,
          sha: p.lastCommit.sha,
          shortSha: p.lastCommit.sha.slice(0, 7),
          subject: p.lastCommit.subject,
          authorName: p.lastCommit.authorName,
        }
      : null;
  const nodeIdFor = (path: string) => (/(^|\/)(readme|index)\.md$/i.test(path) ? (dirname(path) === DOCS ? '/' : `${dirname(path)}/`) : path);

  // --- structural edits (snapshot undo) -------------------------------------------------------------------------------
  interface PlanEntry {
    view: EditPlanView;
    apply(): string | null;
  }
  const plans = new Map<string, PlanEntry>();
  /** Applied edits: what Undo puts back (the moves take the change marks back too, D-36). */
  const applied = new Map<
    string,
    { snapshot: Map<string, PageState>; assets: Map<string, MockAsset>; moves: readonly { from: string; to: string }[]; view: AppliedEditView }
  >();
  const lastApplied = new ValueStore<AppliedEditView | null>(null);
  const slugify = (title: string) =>
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'untitled';
  const newPageText = (title: string) => `# ${title}\n`;

  /**
   * An asset renamed in its folder (`convertDiagram` also rewrites it with `bytes`); links to it in pages follow: every
   * relative destination ending in its name (the mock has no link index). `confirm`: previewed when pages change too,
   * as the real planner does for a rename.
   */
  const assetMovePlan = (
    base: Pick<EditPlanView, 'id' | 'request' | 'warnings'>,
    source: string,
    newFileName: string,
    label: (oldName: string) => string,
    o: { readonly bytes?: Uint8Array; readonly confirm?: boolean } = {},
  ): PlanEntry => {
    const { bytes } = o;
    if (!assets.has(source)) throw new GitEditError('NOT_FOUND', `"${source}" does not exist.`, { details: { path: source } });
    const target = `${dirname(source)}/${newFileName}`;
    if (assets.has(target) || pages.has(target)) throw new GitEditError('ALREADY_EXISTS', `"${target}" already exists.`, { details: { path: target } });
    const oldName = basename(source);
    const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const linkRe = new RegExp('(\\]\\(<?|src=["\'])([^)"\'>\\s]*?)' + escaped + '(?=[)"\'>\\s#?])', 'g');
    const countLinks = (text: string) => text.match(linkRe)?.length ?? 0;
    const linking = [...pages.values()].filter((p) => countLinks(p.text) > 0);
    const links = linking.reduce((n, p) => n + countLinks(p.text), 0);
    return {
      view: {
        ...base,
        label: label(oldName),
        files: [
          { path: target, from: source, change: 'move', isAsset: true },
          ...linking.map((p) => ({ path: p.path, change: 'edit' as const, isAsset: false, linksRewritten: 1 })),
        ],
        summary: { files: 1 + linking.length, linksRewritten: links, assetsMoved: 1 },
        needsConfirmation: o.confirm === true && linking.length > 0,
        resultPath: target,
      },
      apply: () => {
        const a = assets.get(source)!;
        assets.delete(source);
        assets.set(target, { ...a, path: target, ...(bytes ? { sizeBytes: bytes.byteLength } : {}), status: 'R' });
        diagrams.move(source, target);
        if (bytes) diagrams.put(target, bytes);
        for (const p of linking)
          pages.set(p.path, { ...p, text: p.text.replace(linkRe, (_m, pre: string, dir: string) => `${pre}${dir}${newFileName}`), editedAt: nowIso });
        return target;
      },
    };
  };

  const planFor = (req: EditRequest): PlanEntry => {
    const id = nextId('plan');
    const base = { id, request: req, warnings: [], summary: { files: 1, linksRewritten: 0, assetsMoved: 0 } };
    switch (req.kind) {
      case 'createPage': {
        const path = `${req.folder}/${req.fileName ?? `${slugify(req.title)}.md`}`;
        if (pages.has(path)) throw new GitEditError('ALREADY_EXISTS', `${rel(path)} already exists.`);
        return {
          view: { ...base, label: `Create "${req.title}"`, files: [{ path, change: 'create', isAsset: false }], needsConfirmation: false, resultPath: path },
          apply: () => (
            pages.set(path, { path, text: newPageText(req.title), headText: '', lastCommit: null, editedAt: nowIso }),
            unstaged.set(path, { path, displayPath: rel(path), title: req.title, isAsset: false, pagePath: path, status: 'A', added: 1 }),
            path
          ),
        };
      }
      case 'createChildPage': {
        const parent = page(req.parentPage);
        const isLeaf = !/(^|\/)(readme|index)\.md$/i.test(parent.path);
        const folder = isLeaf ? parent.path.replace(/\.md$/i, '') : dirname(parent.path);
        const readmePath = isLeaf ? `${folder}/README.md` : parent.path;
        const child = `${folder}/${req.fileName ?? `${slugify(req.title)}.md`}`;
        const files = [
          ...(isLeaf ? [{ path: readmePath, from: parent.path, change: 'move' as const, isAsset: false }] : []),
          { path: child, change: 'create' as const, isAsset: false },
        ];
        return {
          view: {
            ...base,
            label: isLeaf ? `Make "${mockTitle(parent.path, parent.text)}" a folder page and add "${req.title}"` : `Add "${req.title}"`,
            files,
            summary: { files: files.length, linksRewritten: isLeaf ? 2 : 0, assetsMoved: 0 },
            needsConfirmation: isLeaf,
            resultPath: child,
          },
          apply: () => {
            if (isLeaf) {
              pages.delete(parent.path);
              pages.set(readmePath, { ...parent, path: readmePath });
              changeMarks.move(parent.path, readmePath);
              // The page moved: a change of its own, like a move (its marks stay until the commit, D-36).
              unstaged.set(readmePath, {
                path: readmePath,
                displayPath: rel(readmePath),
                oldPath: parent.path,
                title: mockTitle(readmePath, parent.text),
                isAsset: false,
                pagePath: readmePath,
                status: 'R',
                added: 0,
                removed: 0,
              });
            }
            pages.set(child, { path: child, text: newPageText(req.title), headText: '', lastCommit: null, editedAt: nowIso });
            unstaged.set(child, { path: child, displayPath: rel(child), title: req.title, isAsset: false, pagePath: child, status: 'A', added: 1 });
            return child;
          },
        };
      }
      case 'rename': {
        // A diagram or other asset (the diagram editor's "Rename…"): the file moves and the links to it follow.
        if (assets.has(req.target) && req.newFileName)
          return assetMovePlan(base, req.target, req.newFileName, (from) => `Rename "${from}" to "${req.newFileName}"`, { confirm: true });
        const p = page(req.target);
        const newPath = req.renameFile && req.newFileName ? `${dirname(p.path)}/${req.newFileName}` : p.path;
        return {
          view: {
            ...base,
            label: `Rename "${mockTitle(p.path, p.text)}"`,
            files: [{ path: newPath, ...(newPath !== p.path ? { from: p.path } : {}), change: newPath !== p.path ? 'move' : 'edit', isAsset: false }],
            needsConfirmation: false,
            resultPath: newPath,
          },
          apply: () => {
            let text = p.text;
            if (req.newTitle)
              text = /^title: .*$/m.test(text) ? text.replace(/^title: .*$/m, `title: ${req.newTitle}`) : text.replace(/^# .*$/m, `# ${req.newTitle}`);
            pages.delete(p.path);
            pages.set(newPath, { ...p, path: newPath, text });
            changeMarks.move(p.path, newPath);
            if (!staged.has(newPath))
              unstaged.set(newPath, {
                path: newPath,
                displayPath: rel(newPath),
                title: req.newTitle ?? mockTitle(newPath, text),
                isAsset: false,
                pagePath: newPath,
                status: newPath !== p.path ? 'R' : 'M',
                added: 1,
                removed: 1,
                ...(newPath !== p.path ? { oldPath: p.path } : {}),
              });
            return newPath;
          },
        };
      }
      case 'move': {
        const p = page(req.source);
        const to = `${req.targetFolder}/${basename(p.path)}`;
        return {
          view: {
            ...base,
            label: `Move "${mockTitle(p.path, p.text)}" to ${rel(req.targetFolder)}/`,
            files: [{ path: to, from: p.path, change: 'move', isAsset: false }],
            summary: { files: 1, linksRewritten: 3, assetsMoved: 0 },
            needsConfirmation: true,
            resultPath: to,
          },
          apply: () => (
            pages.delete(p.path),
            pages.set(to, { ...p, path: to }),
            changeMarks.move(p.path, to),
            unstaged.set(to, {
              path: to,
              displayPath: rel(to),
              oldPath: p.path,
              title: mockTitle(to, p.text),
              isAsset: false,
              pagePath: to,
              status: 'R',
              added: 0,
              removed: 0,
            }),
            to
          ),
        };
      }
      case 'duplicate': {
        const p = page(req.page);
        const to = p.path.replace(/\.md$/i, '-copy.md');
        return {
          view: {
            ...base,
            label: `Duplicate "${mockTitle(p.path, p.text)}"`,
            files: [{ path: to, change: 'create', isAsset: false }],
            needsConfirmation: false,
            resultPath: to,
          },
          apply: () => (
            pages.set(to, { ...p, path: to, lastCommit: null }),
            unstaged.set(to, { path: to, displayPath: rel(to), title: mockTitle(to, p.text), isAsset: false, pagePath: to, status: 'A', added: 1 }),
            to
          ),
        };
      }
      case 'delete': {
        const under = (keys: readonly string[]) => req.targets.flatMap((t) => keys.filter((k) => k === t || k.startsWith(`${t}/`)));
        const targets = under([...pages.keys()]);
        // Images and files (the Unused files report, FR-ASSET-09): no page links to them, so no link breaks.
        const assetTargets = [...new Set(under([...assets.keys()]))];
        const label =
          targets.length === 0
            ? assetTargets.length === 1
              ? `Delete "${basename(assetTargets[0]!)}"`
              : `Delete ${assetTargets.length} files`
            : targets.length === 1
              ? `Delete "${mockTitle(targets[0]!, pages.get(targets[0]!)!.text)}"`
              : `Delete ${targets.length} pages`;
        return {
          view: {
            ...base,
            label,
            files: [
              ...targets.map((path) => ({ path, change: 'delete' as const, isAsset: false })),
              ...assetTargets.map((path) => ({ path, change: 'delete' as const, isAsset: true })),
            ],
            summary: { files: targets.length + assetTargets.length, linksRewritten: 0, assetsMoved: 0 },
            warnings: targets.length ? [{ code: 'links-outside-scope', message: '2 pages link here; those links will break.' }] : [],
            needsConfirmation: true,
            resultPath: null,
          },
          apply: () => {
            for (const t of targets) {
              pages.delete(t);
              unstaged.set(t, { path: t, displayPath: rel(t), title: basename(t), isAsset: false, pagePath: t, status: 'D', removed: 1 });
            }
            for (const t of assetTargets) {
              const a = assets.get(t);
              assets.delete(t);
              // A file never committed leaves no change behind; a committed one shows as deleted.
              if (a?.status === 'A') {
                unstaged.delete(t);
                staged.delete(t);
              } else
                unstaged.set(t, {
                  path: t,
                  displayPath: `${rel(dirname(t))}/`,
                  title: basename(t),
                  isAsset: true,
                  pagePath: a?.ownerPage ?? null,
                  status: 'D',
                  ...(a ? { sizeBytes: a.sizeBytes } : {}),
                });
            }
            return null;
          },
        };
      }
      case 'createFolderReadme': {
        const path = `${req.folder}/README.md`;
        const title = req.title ?? basename(req.folder);
        return {
          view: {
            ...base,
            label: `Create README for ${basename(req.folder)}`,
            files: [{ path, change: 'create', isAsset: false }],
            needsConfirmation: false,
            resultPath: path,
          },
          apply: () => (
            pages.set(path, { path, text: newPageText(title), headText: '', lastCommit: null, editedAt: nowIso }),
            unstaged.set(path, { path, displayPath: rel(path), title, isAsset: false, pagePath: path, status: 'A', added: 1 }),
            path
          ),
        };
      }
      case 'insertAsset': {
        const folder = `${req.page.replace(/\.md$/i, '')}.assets`;
        const path = `${folder}/${req.fileName}`;
        const link = `${basename(folder)}/${req.fileName}`;
        const markdown = /\.(png|jpe?g|gif|webp|svg)$/i.test(req.fileName) ? `![](${link})` : `[${req.fileName}](${link})`;
        const oversize = req.bytes.byteLength > 1024 * 1024;
        return {
          view: {
            ...base,
            label: `Add ${req.fileName}`,
            files: [{ path, change: 'create', isAsset: true }],
            needsConfirmation: false,
            resultPath: null,
            asset: { path, markdown, link, oversize },
            warnings: oversize ? [{ code: 'large-file', message: 'This file is larger than 1 MB. Consider Git LFS.' }] : [],
          },
          apply: () => (
            assets.set(path, { path, sizeBytes: req.bytes.byteLength, status: 'A', ownerPage: req.page }),
            unstaged.set(path, {
              path,
              displayPath: `${rel(folder)}/`,
              title: req.fileName,
              isAsset: true,
              pagePath: req.page,
              status: 'A',
              sizeBytes: req.bytes.byteLength,
            }),
            null
          ),
        };
      }
      case 'createFile': {
        const path = `${req.folder}/${req.fileName}`;
        if (pages.has(path) || [...assets.keys()].some((a) => a.toLowerCase() === path.toLowerCase()))
          throw new GitEditError('ALREADY_EXISTS', `"${path}" already exists.`, { details: { path } });
        return {
          view: {
            ...base,
            label: `Create "${req.fileName}" in ${rel(req.folder)}/`,
            files: [{ path, change: 'create', isAsset: true }],
            needsConfirmation: false,
            resultPath: path,
          },
          apply: () => (
            assets.set(path, { path, sizeBytes: req.bytes.byteLength, status: 'A' }),
            diagrams.put(path, req.bytes),
            unstaged.set(path, {
              path,
              displayPath: rel(path),
              title: req.fileName,
              isAsset: true,
              pagePath: null,
              status: 'A',
              sizeBytes: req.bytes.byteLength,
            }),
            path
          ),
        };
      }
      case 'convertDiagram':
        return assetMovePlan(base, req.source, req.newFileName, (from) => `Convert "${from}" to "${req.newFileName}"`, { bytes: req.bytes });
      case 'restoreRevision': {
        const p = page(req.path);
        const old = req.path === 'docs/guides/deploy.md' && req.rev.startsWith('7d3a1f2') ? DEPLOY_MD_AT_7D3A1F2 : p.headText;
        return {
          view: {
            ...base,
            label: `Restore ${rel(req.path)} from ${req.rev.slice(0, 7)}`,
            files: [{ path: req.path, change: 'edit', isAsset: false }],
            needsConfirmation: true,
            resultPath: req.path,
          },
          apply: () => (
            pages.set(req.path, { ...p, text: old }),
            unstaged.set(req.path, {
              path: req.path,
              displayPath: rel(req.path),
              title: mockTitle(req.path, old),
              isAsset: false,
              pagePath: req.path,
              status: 'M',
              added: 5,
              removed: 9,
            }),
            req.path
          ),
        };
      }
      case 'replaceFile': {
        // AI replace_asset (FR-AI-25): new bytes for an existing asset.
        if (!assets.has(req.path) && !repoFiles.has(req.path)) throw new GitEditError('NOT_FOUND', `"${req.path}" does not exist.`);
        return {
          view: {
            ...base,
            label: `Replace ${basename(req.path)}`,
            files: [{ path: req.path, change: 'edit', isAsset: true }],
            needsConfirmation: false,
            resultPath: null,
          },
          apply: () => {
            if (/\.drawio(\.(svg|png))?$/i.test(req.path)) diagrams.put(req.path, req.bytes);
            const a = assets.get(req.path);
            if (a) assets.set(req.path, { ...a, sizeBytes: req.bytes.length });
            return null;
          },
        };
      }
      case 'textEdits': {
        // Fixes of the checks in pages without an open editor (FR-CHECK-08/09): the edits as one undoable change.
        const files = req.files.map((f) => ({ path: f.path, text: applyEdits(page(f.path).text, f.edits) }));
        return {
          view: {
            ...base,
            label: req.label,
            files: files.map((f) => ({ path: f.path, change: 'edit' as const, isAsset: false })),
            summary: { files: files.length, linksRewritten: 0, assetsMoved: 0 },
            needsConfirmation: false,
            resultPath: files.length === 1 ? files[0]!.path : null,
          },
          apply: () => {
            for (const f of files) pages.set(f.path, { ...page(f.path), text: f.text, editedAt: nowIso });
            return files.length === 1 ? files[0]!.path : null;
          },
        };
      }
      case 'toFolderPage':
      case 'toLeafPage':
      case 'reorder':
      case 'setOrderMode':
      case 'writeSpaces':
        return {
          view: {
            ...base,
            label: `Apply ${req.kind}`,
            files: [],
            summary: { files: 0, linksRewritten: 0, assetsMoved: 0 },
            needsConfirmation: false,
            resultPath: null,
          },
          apply: () => null,
        };
    }
  };

  // --- merge ---------------------------------------------------------------------------------------------------------
  type MergeRes = Record<string, Resolution | null>;
  let mergeHistory: UndoStack<MergeRes> | null = null;
  let mergeMessage = 'Merge branch main into docs/deploy-guide';
  const mergeInitial = (): MergeRes => Object.assign({}, ...MOCK_MERGE_PAGES.map((p) => p.initial));
  const mergeClean = options.mergeAssets ? [...MOCK_MERGE_CLEAN, ...MOCK_MERGE_CLEAN_ASSETS] : MOCK_MERGE_CLEAN;
  const mergeFileConflicts = options.mergeAssets ? [...MOCK_MERGE_FILE_CONFLICTS, ...(options.sampleFiles ? SAMPLE_MERGE_FILE_CONFLICTS : [])] : [];
  // Whole-file choices are keyed by path (page regions by their unique id).
  const fileKey = (path: string) => `file:${path}`;
  const refreshMerge = () => {
    if (!mergeHistory) return mergeSession.set(null);
    const res = mergeHistory.present;
    const pagesView = MOCK_MERGE_PAGES.map((p) => ({
      path: p.path,
      displayPath: p.displayPath,
      title: p.title,
      total: p.regions.length,
      resolved: p.regions.filter((r) => res[r.id]).length,
    }));
    const files = mergeFileConflicts.map((f) => {
      const choice = res[fileKey(f.path)]?.kind;
      return {
        ...f,
        kind: 'asset' as const,
        resolution: choice === 'mine' || choice === 'theirs' ? choice : null,
        mine: { url: services.pages.assetUrl(f.path, 'HEAD'), version: { path: f.path, rev: 'HEAD' } },
        theirs: { url: services.pages.assetUrl(f.path, 'MERGE_HEAD'), version: { path: f.path, rev: 'MERGE_HEAD' } },
      };
    });
    mergeSession.set({
      from: 'main',
      into: branch,
      conflictsTotal: pagesView.reduce((a, p) => a + p.total, 0) + files.length,
      conflictsResolved: pagesView.reduce((a, p) => a + p.resolved, 0) + files.filter((f) => f.resolution).length,
      conflictedPages: pagesView,
      cleanPages: mergeClean,
      message: mergeMessage,
      setAside: { uncommittedChanges: 4 },
      canUndo: mergeHistory.canUndo,
      canRedo: mergeHistory.canRedo,
      startedElsewhere: false,
      binaryConflicts: files,
    });
    refreshGit();
  };

  // --- compare -------------------------------------------------------------------------------------------------------
  const compareSessions = new Map<string, CompareSessionView>();
  const summarize = (spec: RevisionSpec): RevisionSummary => {
    const commitFor = (shaValue: string) =>
      MOCK_COMMIT_INDEX.get(shaValue) ?? [...MOCK_COMMIT_INDEX.values()].find((c) => c.sha.startsWith(shaValue.slice(0, 7)));
    switch (spec.kind) {
      case 'branch': {
        const b = MOCK_PICKER_BRANCHES.find((x) => x.name === spec.name);
        const c = b?.commits[0];
        return {
          spec,
          label: spec.name,
          branch: spec.name,
          sha: c?.sha ?? null,
          shortSha: c?.shortSha ?? null,
          subject: c?.subject ?? null,
          authorName: c?.authorName ?? null,
          date: c?.date ?? null,
        };
      }
      case 'commit': {
        const c = commitFor(spec.sha);
        return {
          spec,
          label: spec.branch ?? spec.sha.slice(0, 7),
          branch: spec.branch ?? null,
          sha: spec.sha,
          shortSha: spec.sha.slice(0, 7),
          subject: c?.subject ?? null,
          authorName: c?.authorName ?? null,
          date: c?.date ?? null,
        };
      }
      case 'workingTree':
        return { spec, label: 'Working tree', branch: null, sha: null, shortSha: null, subject: null, authorName: null, date: null };
      case 'staged':
        return { spec, label: 'Staged', branch: null, sha: null, shortSha: null, subject: null, authorName: null, date: null };
      case 'previous':
      case 'parentOf': {
        const c = commitFor(sha('5b20d4e'));
        return {
          spec,
          label: 'Previous version',
          branch: null,
          sha: c?.sha ?? null,
          shortSha: c?.shortSha ?? null,
          subject: c?.subject ?? null,
          authorName: c?.authorName ?? null,
          date: c?.date ?? null,
        };
      }
      case 'tag':
        return { spec, label: spec.name, branch: null, sha: null, shortSha: null, subject: null, authorName: null, date: null };
    }
  };
  const diffFor = (path: string, left: PageDiffView['left'], right: PageDiffView['right'], chip: string | null, which: 'changes' | 'compare'): PageDiffView => {
    const title = pages.has(path) ? mockTitle(path, pages.get(path)!.text) : basename(path);
    let rendered;
    let source;
    let additions;
    let deletions;
    if (path === 'docs/guides/deploy.md' && which === 'changes') {
      rendered = CHANGES_DEPLOY_RENDERED;
      source = CHANGES_DEPLOY_SOURCE;
      additions = 18;
      deletions = 3;
    } else if (path === 'docs/architecture/backend.md' && which === 'compare') {
      rendered = COMPARE_BACKEND_RENDERED;
      source = COMPARE_BACKEND_SOURCE;
      additions = 10;
      deletions = 8;
    } else {
      const p = pages.get(path);
      const oldText = p?.headText ?? '';
      const newText = p?.text ?? '';
      const g = generateSourceRows(oldText, newText);
      rendered = generateRenderedBlocks(oldText, newText);
      source = g.rows;
      additions = g.additions;
      deletions = g.deletions;
    }
    const changesList = rendered.filter((b) => b.change !== 'same').map((b) => ({ renderedId: b.id, sourceId: null }));
    return {
      title,
      path,
      displayPath: rel(path),
      additions,
      deletions,
      chip,
      left,
      right,
      changes: changesList,
      rendered,
      source,
      frontMatter: null,
      binary: assets.has(path) ? { oldUrl: null, newUrl: `mock-asset:${path}`, oldSize: null, newSize: assets.get(path)!.sizeBytes } : null,
      // The boards' images are new files the mock knows by name and size: only the new version, as a placeholder (D-40).
      ...(assets.has(path) && !pages.has(path) ? { file: { kind: previewTypeOf(path).kind, old: null, new: { path, rev: null } } } : {}),
    };
  };

  // --- git graph commits (Git graph board): parent against commit, from the fixture's diffs ------------------------------
  const graphCommitOf = (base: RevisionSpec, compare: RevisionSpec): MockGraphCommit | null =>
    base.kind === 'parentOf' && compare.kind === 'commit' && base.sha === compare.sha ? (MOCK_GRAPH_INDEX.get(compare.sha) ?? null) : null;
  const graphSummary = (spec: RevisionSpec, c: MockGraphCommit | null, label: string): RevisionSummary => ({
    spec,
    label,
    branch: null,
    sha: c?.sha ?? null,
    shortSha: c ? c.sha.slice(0, 7) : null,
    subject: c?.subject ?? null,
    authorName: c?.authorName ?? null,
    date: c?.date ?? null,
  });
  const openGraphCommit = (c: MockGraphCommit, base: RevisionSpec, compare: RevisionSpec): CompareSessionView => {
    const parent = c.parents[0] ? (MOCK_GRAPH_INDEX.get(c.parents[0]) ?? null) : null;
    const files: ChangedFile[] = c.files.map((f) => {
      const d = mockGraphDiff(f);
      return {
        path: f.path,
        displayPath: f.oldPath ? `${rel(f.oldPath)} → ${rel(f.path)}` : rel(f.path),
        ...(f.oldPath ? { oldPath: f.oldPath, similarity: 96 } : {}),
        kind: 'page',
        title: f.title,
        status: f.status,
        ...(d.additions ? { additions: d.additions } : {}),
        ...(d.deletions ? { deletions: d.deletions } : {}),
      };
    });
    const view: CompareSessionView = {
      id: nextId('compare'),
      base: graphSummary(base, parent, parent ? parent.sha.slice(0, 7) : 'Before the first commit'),
      compare: graphSummary(compare, c, c.sha.slice(0, 7)),
      commitCount: 1,
      files,
      tree: [],
      initialPath: files[0]?.path ?? null,
      scope: null,
    };
    compareSessions.set(view.id, view);
    return view;
  };
  const graphFileDiff = (c: MockGraphCommit, path: string, left: PageDiffView['left'], right: PageDiffView['right']): PageDiffView => {
    const f = c.files.find((x) => x.path === path);
    if (!f) throw new GitEditError('NOT_FOUND', `${basename(path)} did not change in this commit.`);
    const d = mockGraphDiff(f);
    const rendered = generateRenderedBlocks(d.oldText, d.newText);
    return {
      title: f.title,
      path: f.path,
      displayPath: rel(f.path),
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
      additions: d.additions,
      deletions: d.deletions,
      chip: null,
      left,
      right,
      changes: rendered.filter((b) => b.change !== 'same').map((b) => ({ renderedId: b.id, sourceId: null })),
      rendered,
      source: d.rows,
      frontMatter: null,
      binary: null,
    };
  };

  // --- checks (D-33) ---------------------------------------------------------------------------------------------------
  /** FR-CHECK-08: fixes in open pages are one undoable editor change each; closed pages one undoable workspace edit. */
  const applyFixEdits = (fixes: readonly { readonly path: string; readonly edits: readonly TextEdit[] }[], message: string) => {
    const closed: { path: string; edits: readonly TextEdit[] }[] = [];
    for (const c of fixes) {
      const s = sessions.get(c.path);
      if (!s) {
        closed.push(c);
        continue;
      }
      const text = applyEdits(s.text, c.edits);
      // The editor applies `incoming` and mirrors it back through `update` (a no-op then).
      s.session.update({ edits: c.edits, text });
      s.incoming.emit({ edits: c.edits, text, reason: 'fix', addToHistory: true });
    }
    if (closed.length === 0) return;
    const snapshot = new Map([...pages].map(([k, v]) => [k, { ...v }]));
    const assetSnapshot = new Map(assets);
    for (const c of closed) {
      const cur = pages.get(c.path);
      if (!cur) continue;
      const text = applyEdits(cur.text, c.edits);
      pages.set(c.path, { ...cur, text, editedAt: new Date().toISOString() });
      if (!staged.has(c.path) && !unstaged.has(c.path))
        unstaged.set(c.path, {
          path: c.path,
          displayPath: rel(c.path),
          title: mockTitle(c.path, text),
          isAsset: false,
          pagePath: c.path,
          status: cur.lastCommit ? 'M' : 'A',
          added: 1,
          removed: 1,
        });
    }
    const view: AppliedEditView = {
      id: nextId('applied'),
      planId: nextId('plan'),
      label: message,
      message,
      resultPath: null,
      undoable: true,
      appliedAt: new Date().toISOString(),
    };
    applied.set(view.id, { snapshot, assets: assetSnapshot, moves: [], view });
    lastApplied.set(view);
    notifications.emit({ id: nextId('n'), kind: 'success', message, action: { label: 'Undo', kind: 'undo-edit', targetId: view.id } });
    refreshAll();
    for (const c of closed) invalidations.emit({ scope: 'page', path: c.path });
  };
  const mockChecks = createMockChecks({
    call,
    track,
    latencyMs: latency,
    now,
    repoId: () => current.get()?.id ?? null,
    pagePaths: () => [...pages.keys()].filter((p) => p.startsWith(`${DOCS}/`) && /\.md$/i.test(p)),
    files: () => [...pages.keys(), ...assets.keys(), ...repoFiles.keys()],
    pageText: (path) => sessions.get(path)?.text ?? pages.get(path)?.text,
    branchPages: () => [...COMPARE_FILES.filter((f) => f.kind === 'page').map((f) => f.path), ...staged.keys(), ...unstaged.keys()],
    readRepoFile: (path) => repoFiles.get(path) ?? null,
    writeRepoFile: (path, text) => {
      const existed = repoFiles.has(path);
      repoFiles.set(path, text);
      if (!staged.has(path) && !unstaged.has(path))
        unstaged.set(path, { path, displayPath: path, title: basename(path), isAsset: true, pagePath: null, status: existed ? 'M' : 'A', added: 1 });
      refreshChanges();
    },
    openFile: (path) => void openedFiles.push(path),
    applyFixEdits,
    spellcheck: () => settings.get().spellcheck,
    grammar: () => settings.get().grammar.enabled,
    checksWhileTyping: () => settings.get().checksWhileTyping,
    openPages: () => [...sessions.keys()],
    ...(options.dictionaries ? { dictionaries: options.dictionaries } : {}),
  });
  checks = mockChecks;
  // "Check while typing" (F31, D-57) turned on or off.
  let checksWhileTyping = settings.get().checksWhileTyping;
  settings.subscribe((st) => {
    if (st.checksWhileTyping === checksWhileTyping) return;
    checksWhileTyping = st.checksWhileTyping;
    mockChecks.sync();
  });

  // --- AI (FR-AI-08 to FR-AI-43): the shared service over the scripted mock environment -------------------------------
  const encodeText = (t: string) => new TextEncoder().encode(t);
  const mockAi = createMockAiEnvironment(
    {
      latencyMs: latency,
      now,
      pages: () => new Map([...pages].filter(([p]) => /\.(md|markdown)$/i.test(p)).map(([p, st]) => [p, st.text])),
      files: () => [...pages.keys(), ...assets.keys(), ...repoFiles.keys()],
      readFile: (p) => {
        const pg = pages.get(p);
        if (pg) return encodeText(pg.text);
        const rf = repoFiles.get(p);
        if (rf !== undefined) return encodeText(rf);
        if (!assets.has(p)) return null;
        if (/\.drawio(\.(svg|png))?$/i.test(p)) return diagrams.bytes(p);
        return /\.png$/i.test(p) ? Uint8Array.from(atob(MOCK_PNG_BASE64), (c) => c.charCodeAt(0)) : encodeText('');
      },
      headText: (p) => pages.get(p)?.headText ?? null,
      checkText: (p, t) => mockChecks.checkText(p, t),
      replaceFile: (p, bytes) => {
        if (/\.drawio(\.(svg|png))?$/i.test(p)) diagrams.put(p, bytes);
        else if (repoFiles.has(p)) repoFiles.set(p, new TextDecoder().decode(bytes));
        const a = assets.get(p);
        if (a) assets.set(p, { ...a, sizeBytes: bytes.length });
        if (!staged.has(p) && !unstaged.has(p))
          unstaged.set(p, { path: p, displayPath: rel(p), title: basename(p), isAsset: true, pagePath: null, status: 'M' });
        // The tree shows an asset's size and status: built again, as the real workspace patches it after the write.
        if (a && current.get()) tree.set(buildTree());
        refreshChanges();
      },
    },
    {
      key: options.ai?.key === true,
      signedIn: options.ai?.signedIn ?? [],
      copilotToken: options.ai?.copilotToken === true,
      ...(options.ai?.claude ? { claude: options.ai.claude } : {}),
      ...(options.ai?.model ? { model: options.ai.model } : {}),
    },
  );
  if (options.ai?.chat || options.ai?.mcp)
    void mockAi.env.store.set(`repo/${MOCK_REPO.id}/ai`, {
      chat: options.ai.chat ?? 'off',
      mcp: options.ai.mcp ?? 'off',
      chatWholeRepository: options.ai.wholeRepository ?? false,
      mcpWholeRepository: options.ai.wholeRepository ?? false,
      neverRead: [],
      approvals: options.ai.mcp && options.ai.mcp !== 'off' ? [{ name: 'Claude Code', allowedAt: '2026-09-27T10:00:00Z' }] : [],
    });
  const ai = createAiService(mockAi.env);

  // --- services ------------------------------------------------------------------------------------------------------
  const openRepo = (): OpenResult => {
    current.set(repoView);
    recent.update((list) => [{ ...list.find((r) => r.id === MOCK_REPO.id)!, lastOpenedAt: nowIso }, ...list.filter((r) => r.id !== MOCK_REPO.id)]);
    refreshAll();
    return { kind: 'opened', repository: repoView, landing: { path: `${DOCS}/guides/deploy.md` } };
  };

  const services: MockAppServices = {
    app: {
      info: {
        name: 'GitEdit.md',
        version: '0.1.0-mock',
        os: mockOs,
        shell: options.web ? 'web' : 'mock',
        capabilities: options.web
          ? { nativeFolderDialog: false, clone: true, revealInFileManager: false, multipleWindows: false, gitHooks: false, hostPaths: false, trash: false }
          : {
              nativeFolderDialog: true,
              clone: true,
              revealInFileManager: true,
              multipleWindows: false,
              gitHooks: true,
              hostPaths: true,
              trash: true,
            },
        now,
      },
      theme,
      attributions: () => call('app.attributions', () => appAttributions()),
      about: () =>
        call('app.about', () => {
          const inUse = gitProgram.get().inUse;
          return {
            versions: [
              { name: 'Electron', version: '44.5.1' },
              { name: 'Chromium', version: '146.0.7680.65' },
              { name: 'Node', version: '24.11.1' },
            ],
            git: inUse ? { version: `git ${inUse.version} (system)`, path: inUse.path, source: inUse.source, supported: inUse.supported } : null,
          };
        }),
      gitProgram: {
        state: gitProgram,
        refresh: () => call('app.gitProgram.refresh', () => gitProgram.get()),
        choose: () => call('app.gitProgram.choose', chooseGit),
        resetToAutomatic: () =>
          call('app.gitProgram.resetToAutomatic', () => {
            gitProgram.set(automaticGit);
            return automaticGit;
          }),
      },
      updates: {
        state: updates,
        check: () =>
          call('app.updates.check', () => {
            if (!updates.get()?.supported)
              throw new GitEditError('UNSUPPORTED', 'This copy of GitEdit cannot update itself. Download new versions from the website.');
            // The mock's website has nothing newer than what it already offers.
            patchUpdates({ lastCheckedAt: now().toISOString(), error: null });
          }),
        setAutomatic: (on) => call('app.updates.setAutomatic', () => patchUpdates({ automatic: on })),
        install: () =>
          call('app.updates.install', () => {
            if (updates.get()?.phase !== 'ready') throw new GitEditError('CONFLICT', 'No update is ready to install.');
            patchUpdates({ phase: 'installing', error: null });
          }),
        openInstaller: () =>
          call('app.updates.openInstaller', () => {
            if (!updates.get()?.installerReady) throw new GitEditError('NOT_FOUND', 'No downloaded update to open.');
          }),
      },
    },

    repositories: {
      current,
      recent,
      pickFolder: () => call('repositories.pickFolder', () => MOCK_REPO.absPath),
      pathForDroppedFile: () => null,
      inspect: (absPath) =>
        call('repositories.inspect', () => ({
          absPath,
          displayPath: absPath.replace('/home/maria', '~'),
          exists: true,
          isRepository: absPath !== MOCK_NOT_A_REPO,
          displayName: absPath === MOCK_REPO.absPath ? MOCK_REPO.displayName : basename(absPath),
          hasDocsRoot: absPath === MOCK_REPO.absPath,
        })),
      open: (absPath, o) =>
        call('repositories.open', (): OpenResult => {
          if (absPath === MOCK_NOT_A_REPO) return { kind: 'not-a-repository', absPath, displayPath: absPath.replace('/home/maria', '~') };
          // `worktrees`: another worktree of acme/platform is a repository of its own (one window per repository).
          if (absPath === MOCK_GONE_WORKTREE) throw new GitEditError('NOT_FOUND', 'This folder does not exist any more.', { details: { path: absPath } });
          const there = [...worktreeFolders].find(([, wt]) => wt.absPath === absPath);
          if (there) {
            if (!o?.replace) return { kind: 'opened-elsewhere', where: 'new-window' };
            const [name, wt] = there;
            worktreeFolders.delete(name);
            worktreeFolders.set(branch, folder);
            folder = wt;
            const item = worktreeBranches.find((b) => b.name === name);
            branch = name;
            ahead = item?.ahead ?? 0;
            behind = item?.behind ?? 0;
            invalidations.emit({ scope: 'all' });
          }
          if (absPath === MOCK_UNCONFIGURED_FOLDER)
            return { kind: 'needs-docs-root', context: { absPath, displayName: 'acme/platform', displayPath: '~/src/platform-fresh' } };
          return openRepo();
        }),
      openRecent: (id) =>
        call('repositories.openRecent', () => {
          if (!recent.get().some((r) => r.id === id)) throw new GitEditError('NOT_FOUND', 'This repository is no longer there.');
          return openRepo();
        }),
      removeRecent: (id) => call('repositories.removeRecent', () => recent.update((l) => l.filter((r) => r.id !== id))),
      ...(options.web && !options.web.demo
        ? {
            // acme/platform has work only in this browser (WebRemoveRepo's warning); the others have none.
            localOnlyWork: (id: string) =>
              call('repositories.localOnlyWork', () =>
                MOCK_WEB_RECENT[0]?.id === id
                  ? { commits: 3, branches: 2, files: 1, stashes: options.webRemoveStash ? 1 : 0 }
                  : { commits: 0, branches: 0, files: 0, stashes: 0 },
              ),
            removeFromBrowser: (id: string) =>
              call('repositories.removeFromBrowser', () => {
                if (options.webRemoveFails) throw new GitEditError('IO_ERROR', 'The browser’s storage did not answer.', { retryable: true });
                recent.update((l) => l.filter((r) => r.id !== id));
              }),
            exportCopyOf: (id: string) =>
              call('repositories.exportCopyOf', () => ({
                fileName: `${
                  recent
                    .get()
                    .find((r) => r.id === id)
                    ?.displayName.split('/')
                    .pop() ?? 'repository'
                }.zip`,
                bytes: Uint8Array.from([0x50, 0x4b, 5, 6, ...Array.from({ length: 18 }, () => 0)]),
              })),
          }
        : {}),
      init: (absPath) =>
        call('repositories.init', (): OpenResult => ({
          kind: 'needs-docs-root',
          context: { absPath, displayName: basename(absPath), displayPath: absPath.replace('/home/maria', '~') },
        })),
      checkCloneUrl: (url) =>
        call('repositories.checkCloneUrl', () => {
          const ref = parseGitHubRemote(url, ['github.com', 'gitlab.com']);
          const transport = /^(https):/.test(url) ? 'https' : /^(ssh:|git@)/.test(url) ? 'ssh' : null;
          return transport
            ? { ok: true, transport, displayName: ref ? `${ref.owner}/${ref.name}` : null }
            : { ok: false, transport: null, displayName: null, message: 'Use an HTTPS or SSH URL.' };
        }),
      suggestCloneDestination: (url) =>
        call('repositories.suggestCloneDestination', () =>
          // The web app keeps one folder per address in the browser's storage (apps/web).
          options.web ? (webRepoFolder(url) ?? '') : `/home/maria/src/${(url.split('/').pop() ?? 'repo').replace(/\.git$/, '')}`,
        ),
      pickCloneDestination: () => call('repositories.pickCloneDestination', () => '/home/maria/src'),
      clone: (request) =>
        fakeTask(
          'repositories.clone',
          `Cloning ${request.url
            .split('/')
            .slice(-2)
            .join('/')
            .replace(/\.git$/, '')}`,
          ['Counting objects', 'Receiving objects', 'Resolving deltas', 'Checking out files'],
          (): OpenResult => ({
            kind: 'needs-docs-root',
            context: { absPath: request.destination, displayName: 'acme/platform', displayPath: request.destination.replace('/home/maria', '~') },
          }),
        ),
      docsRootCandidates: () => call('repositories.docsRootCandidates', () => MOCK_DOCS_ROOT_CANDIDATES),
      previewDocsRoot: (_absPath, root) => call('repositories.previewDocsRoot', () => mockDocsRootPreview(root)),
      confirmDocsRoot: (_absPath, choice) =>
        call('repositories.confirmDocsRoot', () => {
          const r = openRepo();
          if (choice.scope === 'shared') {
            unstaged.set('.gitedit/config.yml', {
              path: '.gitedit/config.yml',
              displayPath: '.gitedit/config.yml',
              title: 'config.yml',
              isAsset: true,
              pagePath: null,
              status: 'A',
              added: 4,
            });
            refreshChanges();
          }
          return r;
        }),
      switchSpace: (name) => call('repositories.switchSpace', () => void name),
      close: () =>
        call('repositories.close', () => {
          current.set(null);
          tree.set(null);
          refreshGit();
          refreshChanges();
        }),
    },

    accounts: {
      github,
      // Browser sign-in (F3): shows a code, and "GitHub" confirms it after a few seconds (dev:web); cancelling ends it.
      signIn: () =>
        track(
          runTask('Sign in to GitHub', async ({ signal }) => {
            await call('accounts.signIn', () => {});
            if (signal.aborted) throw new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.');
            github.set({
              status: 'signing-in',
              userCode: 'WDJB-MJHT',
              verificationUri: 'https://github.com/login/device',
              ...(options.web ? { staySignedIn: false } : {}),
            });
            try {
              await new Promise<void>((resolve, reject) => {
                const t = setTimeout(resolve, MOCK_BROWSER_SIGN_IN_MS);
                signal.addEventListener('abort', () => (clearTimeout(t), reject(new GitEditError('CANCELLED', 'Signing in to GitHub was cancelled.'))), {
                  once: true,
                });
              });
            } catch (err) {
              github.set({ status: 'signed-out' });
              throw err;
            }
            const was = github.get();
            const stay = was.status === 'signing-in' ? was.staySignedIn : undefined;
            const s: GitHubAccountState = {
              status: 'signed-in',
              login: 'maria-keller',
              method: 'browser',
              accessUrl: 'https://github.com/apps/gitedit-md/installations/new',
              // The web's sign-in by code ends after 8 hours unless it stays signed in.
              ...(stay !== undefined ? { staySignedIn: stay, ...(stay ? {} : { expiresAt: Date.now() + 8 * 3_600_000 }) } : {}),
            };
            github.set(s);
            return s;
          }),
        ),
      signInWithToken: (token) =>
        call('accounts.signInWithToken', (): GitHubAccountState => {
          if (!token.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Enter a token.');
          const s: GitHubAccountState = { status: 'signed-in', login: 'maria-keller', method: 'token' };
          github.set(s);
          return s;
        }),
      signOut: () => call('accounts.signOut', () => github.set({ status: 'signed-out' })),
    },

    settings: {
      value: settings,
      update: (patch) => call('settings.update', () => settings.update((s) => ({ ...s, ...patch }))),
      reset: () =>
        call('settings.reset', () => {
          settings.set(defaultSettings);
          // The chosen git program is a setting of this computer too (kept by the desktop host), and so is "Check for
          // updates automatically" (kept by main's updater, default on).
          gitProgram.set(automaticGit);
          patchUpdates({ automatic: true });
        }),
    },

    workspace: {
      tree,
      treeState,
      config: mapObservable(current, (c): WorkspaceConfigView | null =>
        c
          ? {
              docsRoot: c.docsRoot,
              markdown: { bullet: '-', emphasis: '_', strong: '**', headingStyle: 'atx', lineWrap: 'preserve' },
              assets: { strategy: 'page-assets-folder', warnSizeKB: 1024 },
              git: { protectedBranches: ['main'], branchPrefix: 'docs/', commitTemplate: 'docs: {summary}', pullStrategy: 'rebase' },
              pages: { order: 'alphabetical', folderPageFiles: ['README.md', 'index.md'] },
              configFileExists: true,
              diagnostics: [],
            }
          : null,
      ),
      setTreeLabels: (mode) => call('workspace.setTreeLabels', () => treeUi.update((s) => ({ ...s, labelsOverride: mode }))),
      setShowAssets: (show) => call('workspace.setShowAssets', () => treeUi.update((s) => ({ ...s, showAssets: show }))),
      setCollapsed: (id, collapsed) => call('workspace.setCollapsed', () => treeUi.update((s) => ({ ...s, collapsed: { ...s.collapsed, [id]: collapsed } }))),
      reveal: (path) =>
        call('workspace.reveal', () =>
          treeUi.update((s) => {
            const collapsed = { ...s.collapsed };
            let p = dirname(path);
            while (p.length > DOCS.length) {
              collapsed[`${p}/`] = false;
              p = dirname(p);
            }
            return { ...s, collapsed };
          }),
        ),
      resolveRoute: (path) =>
        call('workspace.resolveRoute', (): RouteTarget => {
          requireRepo();
          if (pages.has(path)) return { kind: 'page', path, nodeId: nodeIdFor(path) };
          if (pages.has(`${path}/README.md`)) return { kind: 'page', path: `${path}/README.md`, nodeId: `${path}/` };
          if (assets.has(path)) return { kind: 'asset', path, nodeId: path };
          if ([...pages.keys()].some((k) => k.startsWith(`${path}/`))) return { kind: 'folder-index', folder: path, nodeId: `${path}/` };
          return { kind: 'missing', path };
        }),
      breadcrumbs: (path) => call('workspace.breadcrumbs', () => breadcrumbsFor(path)),
      folderIndex: (folder) =>
        call('workspace.folderIndex', (): FolderIndexView => {
          requireRepo();
          const entries = [...pages.values()].filter((p) => dirname(p.path) === folder && !/^(readme|index)\.md$/i.test(basename(p.path)));
          // Folders without README.md that hold pages (FR-TREE-02): each opens its own folder index.
          const below = [...pages.keys()].filter((k) => k.startsWith(`${folder}/`) && k.slice(folder.length + 1).includes('/'));
          const subfolders = [...new Set(below.map((k) => k.slice(folder.length + 1).split('/')[0]!))].filter(
            (name) => !below.some((k) => dirname(k) === `${folder}/${name}` && /^(readme|index)\.md$/i.test(basename(k))),
          );
          const hidden = treeUi.get().showAssets
            ? []
            : [...new Set([...assets.keys()].filter((a) => dirname(dirname(a)) === folder).map((a) => basename(dirname(a))))];
          return {
            folder: { name: basename(folder), path: folder, displayPath: `${folder}/`, readmePath: `${rel(folder)}/README.md` },
            breadcrumbs: breadcrumbsFor(folder),
            sort: 'alphabetical',
            pages: [
              ...entries.map((p) => ({
                kind: 'page' as const,
                id: p.path,
                title: metaOf(p.path, p.text).title,
                description: metaOf(p.path, p.text).description,
                fileName: basename(p.path),
                path: p.path,
                status: statusOf(p.path),
                lastChange: statusOf(p.path) ? ({ kind: 'working-tree', editedAt: p.editedAt ?? nowIso } as const) : lastCommitView(p),
              })),
              ...subfolders.map((name) => ({
                kind: 'folder' as const,
                id: `${folder}/${name}/`,
                title: name,
                description: null,
                fileName: `${name}/`,
                path: `${folder}/${name}`,
                status: null,
                lastChange: null,
                pageCount: below.filter((k) => k.startsWith(`${folder}/${name}/`)).length,
              })),
            ].sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' })),
            hiddenAssetFolders: hidden,
          };
        }),
      plan: (request) =>
        call('workspace.plan', () => {
          requireRepo();
          const entry = planFor(request);
          plans.set(entry.view.id, entry);
          return entry.view;
        }),
      apply: (planId) =>
        call('workspace.apply', (): AppliedEditView => {
          const entry = plans.get(planId);
          if (!entry) throw new GitEditError('STALE_PLAN', 'This change was already applied or discarded.');
          plans.delete(planId);
          const snapshot = new Map([...pages].map(([k, v]) => [k, { ...v }]));
          const assetSnapshot = new Map(assets);
          const resultPath = entry.apply();
          const s = entry.view.summary;
          const view: AppliedEditView = {
            id: nextId('applied'),
            planId,
            label: entry.view.label,
            message: s.linksRewritten > 0 ? `${entry.view.label} · ${s.linksRewritten} links in ${s.files} files` : entry.view.label,
            resultPath,
            undoable: true,
            appliedAt: new Date().toISOString(),
          };
          const moves = entry.view.files.flatMap((f) => (f.from ? [{ from: f.from, to: f.path }] : []));
          applied.set(view.id, { snapshot, assets: assetSnapshot, moves, view });
          lastApplied.set(view);
          notifications.emit({ id: nextId('n'), kind: 'success', message: view.message, action: { label: 'Undo', kind: 'undo-edit', targetId: view.id } });
          refreshAll();
          invalidations.emit({ scope: 'all' });
          return view;
        }),
      discardPlan: (planId) => call('workspace.discardPlan', () => void plans.delete(planId)),
      undo: (appliedId) =>
        call('workspace.undo', (): AppliedEditView => {
          const a = applied.get(appliedId);
          if (!a) throw new GitEditError('NOT_FOUND', 'Nothing to undo.');
          pages.clear();
          for (const [k, v] of a.snapshot) pages.set(k, v);
          assets.clear();
          for (const [k, v] of a.assets) assets.set(k, v);
          // The moved pages' marks go back with them (D-36); a renamed diagram's bytes too (a converted one changed format).
          for (const m of a.moves.toReversed()) {
            changeMarks.move(m.to, m.from);
            const format = diagramFormatOf(m.to);
            if (format !== null && format === diagramFormatOf(m.from)) diagrams.move(m.to, m.from);
          }
          applied.delete(appliedId);
          refreshAll();
          invalidations.emit({ scope: 'all' });
          return { ...a.view, id: nextId('applied'), label: `Undo ${a.view.label}`, message: `Undid: ${a.view.label}`, undoable: false };
        }),
      lastApplied,
      relativeLink: (fromPage, target) =>
        call('workspace.relativeLink', () => {
          if (!fromPage) return target;
          const from = dirname(fromPage).split('/');
          const to = target.split('/');
          let i = 0;
          while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
          return '../'.repeat(from.length - i) + to.slice(i).join('/');
        }),
      absolutePath: (path) => call('workspace.absolutePath', () => `${MOCK_REPO.absPath}/${path}`),
      unusedFiles: (within) =>
        call('workspace.unusedFiles', () => {
          requireRepo();
          const t = tree.get() ?? buildTree();
          // The real link index over the mock pages, as the workspace worker builds it.
          const ix = createLinkIndex();
          for (const p of pages.values()) ix.update(p.path, buildSourceMap(parse(p.text, { rawSyntax: 'none' })));
          ix.setFiles([...pages.keys(), ...assets.keys()]);
          ix.setComplete(true);
          const scope = within ?? t.docsRoot;
          const found = unusedAssets(t, ix, scope).map((path) => ({ path, sizeBytes: assets.get(path)?.sizeBytes ?? null }));
          return unusedFilesView(t.docsRoot, scope, found, true);
        }),
    },

    search: {
      quickOpen: (query, o) =>
        call('search.quickOpen', (): QuickOpenResult => {
          requireRepo();
          const headingsOnly = query.startsWith('#');
          const q = (headingsOnly ? query.slice(1) : query).trim().toLowerCase();
          const cur = o?.currentPage ?? `${DOCS}/guides/deploy.md`;
          const createTarget = { folder: dirname(cur), label: `${rel(dirname(cur))}/` };
          const all = [...pages.values()];
          if (!q && !headingsOnly) {
            const recentPages = RECENT_PAGES.filter((p) => pages.has(p)).map((p) => ({ title: metaOf(p, pages.get(p)!.text).title, path: p, highlight: [] }));
            return { query, mode: 'recent', pages: recentPages, headings: [], total: recentPages.length, createTarget, indexing: false };
          }
          const pageHits = headingsOnly
            ? []
            : all
                .map((p) => {
                  const title = mockTitle(p.path, p.text);
                  const t = boardMatch(title, q);
                  if (t) return { title, path: p.path, highlight: t.idx, score: t.score };
                  const pm = boardMatch(rel(p.path), q);
                  return pm ? { title, path: p.path, highlight: [] as number[], score: pm.score } : null;
                })
                .filter((x): x is NonNullable<typeof x> => x !== null)
                .sort((a, b) => b.score - a.score)
                .slice(0, 5)
                .map(({ title, path, highlight }) => ({ title, path, highlight }));
          const headingHits = all
            .flatMap((p) =>
              mockHeadings(p.text)
                .filter((h) => h.level === 2)
                .map((h) => ({ ...h, pagePath: p.path, pageTitle: mockTitle(p.path, p.text) })),
            )
            .map((h) => {
              const m = boardMatch(h.text, q);
              return m ? { ...h, highlight: m.idx, score: m.score } : null;
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
            .sort((a, b) => b.score - a.score)
            .slice(0, 4)
            .map(({ text, anchor, level, pagePath, pageTitle, highlight }) => ({ text, anchor, level, pagePath, pageTitle, highlight }));
          return {
            query,
            mode: headingsOnly ? 'headings' : 'search',
            pages: pageHits,
            headings: headingHits,
            total: pageHits.length + headingHits.length,
            createTarget,
            indexing: false,
          };
        }),
      recentPages: mapObservable(tree, () => RECENT_PAGES.filter((p) => pages.has(p)).map((p) => ({ title: metaOf(p, pages.get(p)!.text).title, path: p }))),
      recordVisit: (path) => call('search.recordVisit', () => void path),
      fullText: (query, o) =>
        call('search.fullText', (): FullTextResult => {
          requireRepo();
          // The real index, rebuilt per call over the mock pages (15 pages: cheap, and always current).
          const index = createFullTextIndex();
          for (const p of pages.values())
            if (p.path.startsWith(`${DOCS}/`)) index.upsert({ ...searchDocument(p.path, p.text), title: mockTitle(p.path, p.text) });
          const f = o?.filters;
          const r = index.query(
            query,
            { ...(f?.folder ? { pathPrefix: f.folder } : {}), ...(f?.tags ? { tags: f.tags } : {}), ...(f?.statuses ? { status: f.statuses } : {}) },
            {
              languages: settings.get().spellcheck.languages,
              ...(o?.limit !== undefined ? { limit: o.limit } : {}),
              ...(o?.signal ? { signal: o.signal } : {}),
            },
          );
          return {
            query: r.query,
            hits: r.hits.map(({ score: _score, ...hit }) => hit),
            total: r.total,
            searched: r.searched,
            indexing: false,
            facets: index.facets(),
          };
        }),
    },

    pages: {
      view: (path) =>
        call('pages.view', (): PageView => {
          requireRepo();
          const p = page(path);
          // Like the real services (D-36): an open page shows its text, also before its write landed.
          const s = sessions.get(path);
          const text = s && !s.state.get().deleted ? s.text : p.text;
          return {
            path,
            nodeId: nodeIdFor(path),
            kind: /(^|\/)(readme|index)\.md$/i.test(path) ? 'folderPage' : 'page',
            title: metaOf(path, text).title,
            breadcrumbs: breadcrumbsFor(path),
            gitStatus: statusOf(path),
            lastCommit: lastCommitView(p),
            hasPreviousVersion: p.lastCommit !== null,
            fileInfo: fileInfo(),
            rendered: tooComplexOf(text) === null ? renderOf(path, text) : plainPageRender(path, text),
            oid: sha('0000000'),
            readOnlyReason: options.readOnly ? MOCK_READ_ONLY_REASON : null,
            tooComplex: tooComplexOf(text),
          };
        }),
      render: (request) =>
        call('pages.render', () => {
          // Given up while the latency ran (typing went on, the view closed): no render on the main thread.
          if (request.signal?.aborted) throw new GitEditError('CANCELLED', 'The render was cancelled.');
          return renderOf(request.path, request.text, !request.rev);
        }),
      renderMermaid: (request) => call('pages.renderMermaid', () => mockMermaidSvg(request.source)),
      assetVersions: diagrams.assetVersions.value,
      assetUrl: (path, rev) =>
        diagrams.assetUrl(path) ??
        files.assetUrl(path, rev ?? null) ??
        `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#FAFAFA" stroke="#E8E8E8"/><text x="160" y="64" text-anchor="middle" font-family="Geist, sans-serif" font-size="13" fill="#6B6B6B">${basename(path)}</text></svg>`)}`,
      assetBytes: (path) =>
        call('pages.assetBytes', async () => {
          // The mock's pictures are URLs (mostly `data:`); their bytes are what they load.
          const res = await fetch(services.pages.assetUrl(path)).catch(() => null);
          return res?.ok ? new Uint8Array(await res.arrayBuffer()) : null;
        }),
      downloadImage: (page, url, o = {}) =>
        call('pages.downloadImage', async () => {
          // F15: no network in the mock; an address with "missing" in it answers 404, any other one a small PNG.
          if (o.signal?.aborted) throw new GitEditError('CANCELLED', 'The download was cancelled.');
          let parsed: URL;
          try {
            parsed = new URL(url);
          } catch {
            throw new GitEditError('INVALID_ARGUMENT', 'Only images on http or https addresses can be downloaded.');
          }
          if (url.includes('missing')) throw new GitEditError('NETWORK', `${parsed.host} answered with status 404.`);
          const stem = decodeURIComponent(parsed.pathname.split('/').pop() ?? '').replace(/\.[a-z0-9]{1,5}$/i, '') || 'image';
          const plan = await services.workspace.plan({
            kind: 'insertAsset',
            page,
            fileName: `${stem}.png`,
            bytes: MOCK_PNG.slice(),
            mime: 'image/png',
            pasted: false,
            ...(o.alt !== undefined ? { alt: o.alt } : {}),
          });
          if (!plan.asset) throw new GitEditError('INTERNAL', 'Could not add the image to the page.');
          const asset = plan.asset;
          await services.workspace.apply(plan.id);
          return { path: asset.path, link: asset.link };
        }),
      resolveLink: (fromPage, href) =>
        call('pages.resolveLink', () => {
          if (/^(https?|mailto):/.test(href)) return { kind: 'external', url: href } as const;
          if (href.startsWith('#')) return { kind: 'anchor', anchor: href.slice(1) } as const;
          const [file, anchor] = href.split('#');
          const segs = [...dirname(fromPage).split('/'), ...file!.split('/')];
          const out: string[] = [];
          for (const s of segs) {
            if (s === '..') out.pop();
            else if (s !== '.' && s !== '') out.push(s);
          }
          const target = out.join('/');
          if (pages.has(target)) return { kind: 'page', path: target, anchor: anchor ?? null } as const;
          if (assets.has(target)) return { kind: 'asset', path: target } as const;
          return { kind: 'broken', href, reason: 'No page at this path.' } as const;
        }),
      markdown: (path) => call('pages.markdown', () => sessions.get(path)?.text ?? page(path).text),
      openEditor: (path) =>
        call('pages.openEditor', (): PageEditSession => {
          requireRepo();
          const existing = sessions.get(path);
          if (existing) {
            existing.holders++;
            return existing.session;
          }
          const p = page(path);
          const state = new ValueStore<EditSessionState>({
            writing: false,
            lastWrittenAt: null,
            deleted: false,
            conflict: null,
            readOnlyReason: options.readOnly ? MOCK_READ_ONLY_REASON : null,
            error: null,
            movedTo: null,
            tooComplex: tooComplexOf(sessions.get(path)?.text ?? p.text),
          });
          const incoming = new Emitter<{
            edits: readonly { from: number; to: number; insert: string }[];
            text: string;
            reason: 'external-reload' | 'link-rewrite' | 'restore' | 'fix' | 'ai';
            addToHistory: boolean;
          }>();
          let timer: ReturnType<typeof setTimeout> | null = null;
          const open = () => sessions.get(path) === ms;
          const writeLatency = options.writeLatencyMs ?? 0;
          const writeDelay = options.writeDelayMs ?? 300;
          /** Like the real sessions: written at the latest 2 s after the first change not written (or the write delay). */
          const maxWait = Math.max(2000, writeDelay);
          let pendingSince: number | null = null;
          /** Slow writes (`writeLatencyMs`): the one in flight, and whether another one waits behind it. */
          let inFlight = false;
          let queued = false;
          let chain: Promise<void> = Promise.resolve();
          /**
           * Like the real sessions (D-37): the user's version and the file's changed the same words; nothing is written
           * until the user chose. `againOwn`: every change on disk since was GitEdit's own (`null`: none came).
           */
          let conflict: { readonly doc: MergeDocument; readonly ours: string; readonly own: boolean; againOwn: boolean | null } | null = null;
          let resolved: { readonly text: string; readonly round: number } | null = null;
          const choosing = () => {
            if (conflict)
              throw new GitEditError('CONFLICT', `${basename(path)} changed outside GitEdit.md while it was edited. Choose which version to keep first.`, {
                details: { path },
              });
          };
          const pending = () => open() && !state.get().deleted && !conflict && pages.has(path) && ms.text !== pages.get(path)?.text;
          const busy = () => timer !== null || inFlight || queued || pending();
          /** `writing` is on while a change waits or a write runs (D-36). */
          const settle = () => {
            if (state.get().writing && !busy()) state.update((st) => ({ ...st, writing: false }));
          };
          /** Writes `text` to the mock disk (D-36): the page joins Unstaged like any changed file. */
          const commit = (text: string) => {
            if (!open() || state.get().deleted || conflict) return;
            const cur = pages.get(path);
            if (cur && cur.text !== text) {
              const rowBefore = treeRowOf(path);
              pages.set(path, { ...cur, text, editedAt: new Date().toISOString() });
              // A page with both versions stays Conflicted while the user sorts it out (until Mark resolved).
              if (!staged.has(path) && !unstaged.has(path) && !conflicted.has(path))
                unstaged.set(path, {
                  path,
                  displayPath: rel(path),
                  title: metaOf(path, text).title,
                  isAsset: false,
                  pagePath: path,
                  status: cur.lastCommit ? 'M' : 'A',
                  added: 1,
                  removed: 1,
                });
              ms.base = text;
              state.update((st) => ({ ...st, writing: busy(), error: null, lastWrittenAt: new Date().toISOString() }));
              refreshAfterWrite(path, rowBefore);
              invalidations.emit({ scope: 'page', path });
            } else {
              if (cur) ms.base = cur.text;
              settle();
            }
          };
          /** Writes the session's text now (git operations, closing the repository). */
          const write = () => {
            if (timer) clearTimeout(timer);
            timer = null;
            pendingSince = null;
            commit(ms.text);
          };
          /**
           * A slow write (`writeLatencyMs`) after the one in flight: the text as it is when it starts lands after the
           * latency, unless a write of a later text (a git operation's) or a change on disk came first. At most one waits.
           */
          const enqueueWrite = (): Promise<void> => {
            if (queued) return chain;
            queued = true;
            chain = chain.then(async () => {
              queued = false;
              if (!pending()) return settle();
              const text = ms.text;
              const base = ms.base;
              pendingSince = null;
              inFlight = true;
              try {
                await new Promise((r) => setTimeout(r, writeLatency));
                if (ms.base === base) commit(text);
              } finally {
                inFlight = false;
                settle();
              }
            });
            return chain;
          };
          /** Writes what is pending now: at once, or after the write in flight and the latency of a slow disk. */
          const writeNow = (): Promise<void> => {
            if (writeLatency <= 0) {
              write();
              return Promise.resolve();
            }
            if (timer) clearTimeout(timer);
            timer = null;
            return enqueueWrite();
          };
          const schedule = () => {
            if (timer) clearTimeout(timer);
            timer = null;
            if (!open() || state.get().deleted) return;
            if (!pending()) {
              pendingSince = null;
              return settle();
            }
            if (!state.get().writing) state.update((st) => ({ ...st, writing: true }));
            const at = Date.now();
            pendingSince ??= at;
            timer = setTimeout(
              () => {
                timer = null;
                void writeNow();
              },
              Math.max(0, Math.min(writeDelay, pendingSince + maxWait - at)),
            );
          };
          /** A change by the session itself (AI edit, fix, restore): one undoable change in the editor. */
          const applyOwn = (edits: readonly TextEdit[], reason: 'ai' | 'fix' | 'restore', mark: { by: string } | null) => {
            const prev = ms.text;
            const next = applyEdits(prev, edits);
            if (next === prev) return;
            if (mark) ms.marks.add(edits, next, 'ai', mark.by, new Date().toISOString());
            else ms.marks.map(edits, next);
            ms.text = next;
            ms.expectEcho = next;
            incoming.emit({ edits, text: next, reason, addToHistory: true });
            checks?.sync([path]);
            schedule();
          };
          const ms: MockSession = {
            text: p.text,
            base: p.text,
            state,
            incoming,
            holders: 1,
            marks: changeMarks.for(path, p.text),
            expectEcho: null,
            flush: write,
            diskChanged(disk, own = false) {
              if (conflict) {
                // The user chooses: the newer change is combined in after their choice.
                if (disk === ms.base) return;
                conflict.againOwn = own && (conflict.againOwn ?? true);
                state.update((st) => (st.conflict && !st.conflict.changedAgain ? { ...st, conflict: { ...st.conflict, changedAgain: true } } : st));
                return;
              }
              const ours = ms.text;
              const t = takeDiskText(path, ms.base, ours, disk);
              ms.base = disk;
              if (t.conflict) {
                if (timer) clearTimeout(timer);
                timer = null;
                pendingSince = null;
                conflict = { doc: t.conflict, ours, own, againOwn: null };
                const round = resolved?.text === ours ? resolved.round + 1 : 1;
                state.update((st) => ({
                  ...st,
                  deleted: false,
                  writing: false,
                  conflict: { at: new Date().toISOString(), doc: t.conflict!, round, changedAgain: false },
                }));
                return;
              }
              const next = t.next;
              const edits = t.edits;
              if (edits.length) {
                if (own) ms.marks.map(edits, next);
                else ms.marks.add(edits, next, 'external', 'outside GitEdit.md', new Date().toISOString());
                ms.text = next;
                ms.expectEcho = next;
                incoming.emit({ edits, text: next, reason: 'external-reload', addToHistory: false });
              }
              if (state.get().deleted) state.update((st) => ({ ...st, deleted: false }));
              schedule();
            },
            session: {
              id: nextId('session'),
              path,
              initial: { text: p.text, encoding: DEFAULT_ENCODING, baseOid: sha('0000000') },
              fileInfo: fileInfo(),
              get conflictMarkers() {
                return conflictMarkersOf(path);
              },
              conflictMarkersChanged: conflictsChanged,
              state,
              update(change) {
                const echo = ms.expectEcho !== null && change.text === ms.expectEcho;
                if (echo) ms.expectEcho = null;
                if (change.text === ms.text) return;
                ms.marks.map(change.edits.length ? change.edits : diffTextEdits(ms.text, change.text), change.text);
                ms.text = change.text;
                checks?.sync([path]);
                schedule();
              },
              // FR-AI-22: one undoable change in the editor (reason `ai`); the session takes it at once (also without an
              // editor), and the editor's mirror of it through `update` is recognized as its echo.
              applyAiEdit(edits, o) {
                if (!open()) throw new GitEditError('CONFLICT', `${basename(path)} is no longer open.`);
                choosing();
                if (o.expect !== undefined && o.expect !== ms.text)
                  throw new GitEditError('CONFLICT', `${basename(path)} changed meanwhile. Read it again.`, { details: { path } });
                // A page the AI just created is its change, also with the text the new page has already (a title only).
                if (o.created && applyEdits(ms.text, edits) === ms.text) return ms.marks.add(edits, ms.text, 'ai', o.by, new Date().toISOString());
                applyOwn(edits, 'ai', { by: o.by });
              },
              flush: () =>
                call('pages.flush', () => {
                  if (conflict)
                    throw new GitEditError(
                      'CONFLICT',
                      `${basename(path)} changed outside GitEdit.md while it was edited. Nothing is written until you choose which version to keep.`,
                      {
                        details: { path },
                      },
                    );
                  return writeNow();
                }),
              // D-37: as the real session's `resolveConflict`.
              resolveConflict(resolutions) {
                const c = conflict;
                if (!c || !open()) return;
                const chosen: Record<string, Resolution> = {};
                const fromDisk: Record<string, Resolution> = {};
                for (const r of c.doc.regions) {
                  const res = resolutions[r.id] ?? { kind: 'mine' };
                  chosen[r.id] = res;
                  fromDisk[r.id] = res.kind === 'edited' ? { kind: 'mine' } : res;
                }
                const prev = ms.text;
                let result = applyResolutions(c.doc, chosen).text;
                let steps = [applyResolutions(c.doc, fromDisk).text, result];
                if (prev !== c.ours) {
                  result = mergeTexts(c.ours, prev, result) ?? result;
                  steps = [result];
                }
                const round = state.get().conflict?.round ?? 1;
                conflict = null;
                resolved = { text: result, round };
                state.update((st) => ({ ...st, conflict: null }));
                if (result !== prev) {
                  let from = prev;
                  steps.forEach((step, i) => {
                    if (step === from) return;
                    const e = diffTextEdits(from, step);
                    if (i === 0 && !c.own) ms.marks.add(e, step, 'external', 'outside GitEdit.md', new Date().toISOString());
                    else ms.marks.map(e, step);
                    from = step;
                  });
                  ms.text = result;
                  ms.expectEcho = result;
                  incoming.emit({ edits: diffTextEdits(prev, result), text: result, reason: 'external-reload', addToHistory: true });
                  checks?.sync([path]);
                }
                const disk = pages.get(path)?.text;
                if (c.againOwn !== null && disk !== undefined) ms.diskChanged(disk, c.againOwn);
                if (!conflict) void writeNow();
              },
              putBack: () =>
                call('pages.putBack', () => {
                  if (!state.get().deleted) return;
                  pages.set(path, { path, text: ms.text, headText: '', lastCommit: null, editedAt: new Date().toISOString() });
                  ms.base = ms.text;
                  state.update((st) => ({ ...st, deleted: false }));
                  refreshAll();
                  invalidations.emit({ scope: 'page', path });
                }),
              incoming,
              close: () =>
                call('pages.closeEditor', async () => {
                  if (!open() || ms.holders === 0) return;
                  if (--ms.holders > 0) return;
                  await writeNow();
                  // Opened again while the last write ran (D-36): the session stays.
                  if (ms.holders > 0 || !open()) return;
                  // D-37: the user's version waits for their choice; the page opened again gets it back.
                  if (conflict) {
                    notifications.emit({
                      id: nextId('n'),
                      kind: 'warning',
                      message: `${basename(path)} changed outside GitEdit.md while you were editing it. Your last edits are not saved until you choose which version to keep.`,
                      action: { label: 'Open page', kind: 'open-page', targetId: path },
                    });
                    return;
                  }
                  sessions.delete(path);
                  checks?.sync([path]);
                }),
            },
          };
          Object.defineProperty(ms.session, 'changeMarks', { get: () => ms.marks.value, enumerable: true });
          Object.assign(ms.session, {
            applyFix: (edits: readonly TextEdit[]) => {
              choosing();
              applyOwn(edits, 'fix', null);
            },
            replaceText: (t: string) => {
              choosing();
              applyOwn(diffTextEdits(ms.text, t), 'restore', null);
            },
          });
          // An editor that opens after an AI edit without one (FR-AI-22) starts from the current text.
          const initial = ms.session.initial;
          const startText = p.text;
          Object.defineProperty(ms.session, 'initial', {
            get: () => (ms.text === startText ? initial : { text: ms.text, encoding: DEFAULT_ENCODING, baseOid: initial.baseOid }),
            enumerable: true,
          });
          sessions.set(path, ms);
          // Checks while typing (F31, D-57) start with the page.
          checks?.sync([path]);
          return ms.session;
        }),
      flushAll: () => call('pages.flushAll', () => flushSessions()),
      changeMarks: changeMarks.summary,
      drafts: draftViews,
      listDrafts: () =>
        call('pages.listDrafts', () => {
          refreshDraftViews();
          return draftViews.get();
        }),
      draftDiff: (path, o) =>
        call('pages.draftDiff', (): PageDraftCompareView => {
          requireRepo();
          const d = drafts.get(path);
          if (!d) throw new GitEditError('NOT_FOUND', `${basename(path)} has no kept draft any more.`, { details: { path } });
          const disk = sessions.get(path)?.text ?? pages.get(path)?.text ?? null;
          const state: PageDraftCompareView['disk'] = disk === null ? 'deleted' : d.baseText === disk ? 'unchanged' : 'conflict';
          const diff = textDiff({
            path,
            oldText: disk,
            newText: d.text,
            left: { label: 'On disk', detail: disk === null ? 'deleted' : 'the file now' },
            right: { label: 'Your draft', detail: 'kept by an earlier version' },
            chip: 'Draft',
            ...(o?.ignoreWhitespace !== undefined ? { ignoreWhitespace: o.ignoreWhitespace } : {}),
          });
          return { path, title: diff.title, savedAt: d.savedAt, disk: state, diff };
        }),
      restoreDraft: (path) =>
        call('pages.restoreDraft', () => {
          requireRepo();
          const d = drafts.get(path);
          if (!d) throw new GitEditError('NOT_FOUND', `${basename(path)} has no kept draft any more.`, { details: { path } });
          const recreated = !pages.has(path);
          const s = sessions.get(path);
          if (s && !recreated) {
            // The page is open: the draft replaces its text as one undoable change, written at once (D-36).
            (s.session as unknown as { replaceText(t: string): void }).replaceText(d.text);
            s.flush();
          } else if (recreated) pages.set(path, { path, text: d.text, headText: '', lastCommit: null, editedAt: new Date().toISOString() });
          else {
            const cur = pages.get(path)!;
            pages.set(path, { ...cur, text: d.text, editedAt: new Date().toISOString() });
            if (!staged.has(path) && !unstaged.has(path))
              unstaged.set(path, {
                path,
                displayPath: rel(path),
                title: mockTitle(path, d.text),
                isAsset: false,
                pagePath: path,
                status: cur.lastCommit ? 'M' : 'A',
                added: 1,
                removed: 1,
              });
          }
          drafts.delete(path);
          persistDrafts();
          refreshAll();
          invalidations.emit({ scope: 'page', path });
          return { recreated };
        }),
      discardDraft: (path) =>
        call('pages.discardKeptDraft', () => {
          requireRepo();
          if (!drafts.delete(path)) return;
          persistDrafts();
          refreshChanges();
          invalidations.emit({ scope: 'page', path });
        }),
      diffTexts: (request) => call('pages.diffTexts', () => textDiff(request)),
      atRevision: (path, revSha) =>
        call('pages.atRevision', () => {
          const p = page(path);
          const entry = MOCK_DEPLOY_HISTORY.find((e) => e.sha === revSha);
          const c = MOCK_COMMIT_INDEX.get(revSha);
          const text = path === 'docs/guides/deploy.md' && revSha.startsWith('7d3a1f2') ? DEPLOY_MD_AT_7D3A1F2 : p.headText;
          return {
            path,
            pathAtRevision: entry?.pathAtCommit ?? path,
            sha: revSha,
            shortSha: revSha.slice(0, 7),
            date: c?.date ?? entry?.date ?? nowIso,
            subject: c?.subject ?? entry?.subject ?? '',
            authorName: c?.authorName ?? entry?.authorName ?? '',
            title: mockTitle(path, text),
            breadcrumbs: breadcrumbsFor(path),
            rendered: renderMock(path, text, 'old', markerSizeOf(path)),
            fileInfo: fileInfo(),
          };
        }),
      restoreRevision: async (path, revSha) => {
        const plan = await services.workspace.plan({ kind: 'restoreRevision', path, rev: revSha });
        return services.workspace.apply(plan.id);
      },
    },

    diagrams: diagrams.service,
    files: (() => {
      const svc = files.service({
        assetUrl: (p, r) => services.pages.assetUrl(p, r),
        isAsset: (p) => assets.has(p),
        viewerUrl: options.officeViewerUrl ?? null,
      });
      return {
        viewerUrl: svc.viewerUrl,
        preview: (version, o) => call('files.preview', () => svc.preview(version, o)),
        compare: (old, next, o) => call('files.compare', () => svc.compare(old, next, o)),
      };
    })(),
    checks: mockChecks.service,
    git: {
      state: git,
      changes,
      refresh: () => call('git.refresh', () => refreshAll()),
      stage: (paths) =>
        call('git.stage', () => {
          // Mark resolved: not while a page still has both versions; the entry of the overlap goes with its last page.
          const left = paths.filter((p) => conflicted.has(p) && hasMarkers(p));
          if (left.length > 0) throw overlapError(left);
          for (const p of paths) {
            const c = conflicted.get(p);
            if (c) {
              conflicted.delete(p);
              staged.set(p, { ...c, status: 'M' });
            }
          }
          settleStashes();
          for (const p of paths) {
            const e = unstaged.get(p);
            if (e) {
              unstaged.delete(p);
              staged.set(p, e);
            }
          }
          refreshAll();
        }),
      unstage: (paths) =>
        call('git.unstage', () => {
          for (const p of paths) {
            const e = staged.get(p);
            if (e) {
              staged.delete(p);
              unstaged.set(p, e);
            }
          }
          refreshAll();
        }),
      stageAll: async () => {
        // The pages of an overlap that are sorted out are marked resolved too; with nothing else, those left are named.
        const sorted = [...conflicted.keys()].filter((p) => !hasMarkers(p));
        const paths = [...unstaged.keys(), ...sorted];
        await services.git.stage(paths);
        const left = paths.length === 0 ? [...conflicted.keys()] : [];
        if (left.length > 0) throw overlapError(left);
      },
      unstageAll: () => services.git.unstage([...staged.keys()]),
      discard: (paths, o) =>
        call('git.discard', async () => {
          await flushWrites();
          for (const p of paths) {
            unstaged.delete(p);
            if (o?.includeStaged) staged.delete(p);
            const pg = pages.get(p);
            if (pg) {
              if (pg.lastCommit) pages.set(p, { ...pg, text: pg.headText });
              else pages.delete(p);
              // An open page takes the discarded file as GitEdit's own change (no marks; D-36).
              if (pg.lastCommit) sessions.get(p)?.diskChanged(pg.headText, true);
            }
          }
          refreshAll();
          invalidations.emit({ scope: 'all' });
        }),
      fileDiff: (request) =>
        call('git.fileDiff', () => {
          const left = request.group === 'staged' ? { label: 'HEAD', detail: MOCK_GIT.headSha.slice(0, 7) } : { label: 'Index', detail: 'staged' };
          const right = request.group === 'staged' ? { label: 'Staged', detail: 'index' } : { label: 'Working tree', detail: 'on disk' };
          const chip = request.group === 'staged' ? 'Staged' : 'Unstaged';
          if (files.has(request.path))
            return files.diff(request.path, { title: basename(request.path), path: request.path, displayPath: rel(request.path), chip, left, right });
          return diffFor(request.path, left, right, chip, 'changes');
        }),
      commitContext: () =>
        call('git.commitContext', () => ({
          authorName: identity.name,
          authorEmail: identity.email,
          hooks: [...MOCK_GIT.hooks],
          suggestedMessage: MOCK_GIT.commitMessage,
          signoffDefault: true,
          // The repository asks for signed commits where the browser cannot sign them (the board's "signed" line, dropped).
          signing: options.notRun?.signing ? { enabled: true, format: 'ssh' } : { enabled: false, format: null },
          stagedCount: staged.size,
          hasUpstream: true,
          upstreamDeleted: false,
          protectedBranch: (MOCK_GIT.protectedBranches as readonly string[]).includes(branch),
          notRun: options.notRun && (options.notRun.hooks || options.notRun.signing) ? options.notRun : null,
        })),
      ...(options.web
        ? {
            saveIdentity: (who: { readonly name: string; readonly email: string }) =>
              call('git.saveIdentity', () => {
                identity = { name: who.name.trim(), email: who.email.trim() };
                refreshGit();
              }),
            // An empty zip (the end-of-central-directory record only): the download, not its content, is what the mock shows.
            exportCopy: () =>
              call('git.exportCopy', () => ({ fileName: 'platform.zip', bytes: Uint8Array.from([0x50, 0x4b, 5, 6, ...Array.from({ length: 18 }, () => 0)]) })),
          }
        : {}),
      commit: (request) =>
        fakeTask(
          'git.commit',
          request.push ? 'Commit and push' : 'Commit',
          [...(options.notRun?.hooks ? [] : ['hook:pre-commit']), 'Writing commit', ...(request.push ? ['Pushing'] : [])],
          (): CommitOutcomeView => {
            if (!identity.name || !identity.email)
              throw new GitEditError('CONFIG_INVALID', 'Tell GitEdit your name and email before you commit.', {
                details: { reason: options.web ? 'web-identity' : 'identity' },
              });
            // Pages of an overlap: one with both versions stops the commit; the sorted-out ones are marked resolved.
            const left = [...conflicted.keys()].filter(hasMarkers);
            if (left.length > 0) throw overlapError(left);
            for (const [p, c] of conflicted) (request.all ? staged : unstaged).set(p, { ...c, status: 'M' });
            conflicted.clear();
            settleStashes();
            if (request.all)
              for (const [p, e] of unstaged) {
                unstaged.delete(p);
                staged.set(p, e);
              }
            if (staged.size === 0) throw new GitEditError('NOTHING_TO_COMMIT', 'Nothing is staged.');
            if (!request.message.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Write a commit message.');
            const files = staged.size;
            // The commit is the review (D-36): `refreshAll` drops the change marks of the pages that have no uncommitted
            // change any more.
            for (const p of staged.keys()) {
              const pg = pages.get(p);
              if (pg)
                pages.set(p, {
                  ...pg,
                  headText: pg.text,
                  lastCommit: { sha: sha('c0ffee1'), subject: request.message, authorName: MOCK_GIT.identity.name, date: new Date().toISOString() },
                });
            }
            staged.clear();
            ahead = request.push ? 0 : ahead + 1;
            refreshAll();
            invalidations.emit({ scope: 'all' });
            return {
              sha: sha('c0ffee1'),
              shortSha: 'c0ffee1',
              branch,
              files,
              pushed: !!request.push,
              // A local folder in the web app runs no hooks (D-61).
              hookOutput: options.notRun?.hooks ? [] : [{ name: 'pre-commit', output: 'markdownlint ... passed' }],
            };
          },
        ),
      sync: () => {
        syncing = true;
        refreshGit();
        const t = fakeTask('git.sync', 'Sync', ['Pulling', 'Pushing'], (): SyncOutcomeView => {
          const overlaps = pullOverlaps();
          if (overlaps) return { pulled: 'overlaps', pushed: 'skipped', ahead, behind: 0, overlaps };
          const out: SyncOutcomeView = { pulled: behind > 0 ? 'rebased' : 'up-to-date', pushed: ahead > 0 ? 'pushed' : 'up-to-date', ahead: 0, behind: 0 };
          ahead = 0;
          behind = 0;
          lastFetchedAt = new Date().toISOString();
          return out;
        });
        t.result
          .finally(() => {
            syncing = false;
            refreshGit();
          })
          .catch(() => {});
        return t;
      },
      fetch: () => fakeTask('git.fetch', 'Fetch', ['Fetching'], () => void ((lastFetchedAt = new Date().toISOString()), refreshGit())),
      pull: () =>
        fakeTask('git.pull', 'Pull', ['Fetching', 'Rebasing'], (): SyncOutcomeView => {
          const overlaps = pullOverlaps();
          behind = 0;
          refreshGit();
          return overlaps
            ? { pulled: 'overlaps', pushed: 'skipped', ahead, behind: 0, overlaps }
            : { pulled: 'up-to-date', pushed: 'skipped', ahead, behind: 0 };
        }),
      push: () =>
        fakeTask(
          'git.push',
          `Push ${ahead} commit${ahead === 1 ? '' : 's'}`,
          ['Pushing'],
          (): SyncOutcomeView => ((ahead = 0), refreshGit(), { pulled: 'skipped', pushed: 'pushed', ahead: 0, behind }),
        ),
      branches: () =>
        call('git.branches', () => ({
          current: branch,
          defaultBranch: 'main',
          recent: MOCK_BRANCHES.recent.filter((b) => b.name !== branch && !deletedBranches.has(b.name)),
          local: [...MOCK_BRANCHES.local, ...worktreeBranches]
            .filter((b) => !deletedBranches.has(b.name))
            .map((b) => {
              const wt = b.name === branch ? undefined : worktreeOf(b.name);
              return { ...b, isCurrent: b.name === branch, ...(wt ? { worktree: wt } : {}) };
            }),
          remote: MOCK_BRANCHES.remote.filter((b) => !deletedBranches.has(b.name)),
        })),
      workInProgress: () =>
        call('git.workInProgress', () => {
          // The open pages' last edits count too (D-36), without waiting for their writes (the switch writes them first).
          let pendingPages = 0;
          for (const [path, s] of sessions)
            if (!s.state.get().deleted && !staged.has(path) && !unstaged.has(path) && pages.has(path) && pages.get(path)?.text !== s.text) pendingPages++;
          return { uncommittedChanges: staged.size + unstaged.size + pendingPages };
        }),
      branchNameProblem: (name) =>
        call('git.branchNameProblem', () =>
          !name.trim()
            ? 'Enter a name.'
            : /\s|\.\.|[~^:?*[\\]|\/$|^\/|\.lock$/.test(name)
              ? 'Branch names cannot contain spaces or ~ ^ : ? * [ \\, or end with / or .lock.'
              : null,
        ),
      createBranch: (request) =>
        fakeTask('git.createBranch', `Create ${request.name}`, ['branch', ...(request.checkout ? ['checkout', 'refresh'] : [])], () => {
          if (MOCK_BRANCHES.local.some((b) => b.name === request.name))
            throw new GitEditError('BRANCH_EXISTS', `A branch named ${request.name} already exists.`);
          if (!request.checkout) return null;
          if (request.localChanges === 'stash') failAfterSetAside(request.name);
          branch = request.name;
          ahead = 0;
          refreshAll();
          invalidations.emit({ scope: 'all' });
          return { branch: request.name, stashed: request.localChanges === 'stash', createdFrom: null };
        }),
      checkout: (request) =>
        fakeTask('git.checkout', `Switch to ${request.name.replace(/^origin\//, '')}`, ['checkout', 'refresh'], () => {
          if (mergeSession.get()) throw new GitEditError('OPERATION_IN_PROGRESS', 'Finish or cancel the merge first.');
          const name = request.name.replace(/^origin\//, '');
          const wt = worktreeOf(name);
          if (wt)
            throw new GitEditError('BRANCH_IN_WORKTREE', 'This branch is open in another folder of this repository (a git worktree).', {
              details: { branch: name, worktreePath: wt.absPath },
            });
          if (request.localChanges === 'stash') failAfterSetAside(name);
          const item = MOCK_BRANCHES.local.find((b) => b.name === name);
          branch = name;
          ahead = item?.ahead ?? 0;
          behind = item?.behind ?? 0;
          if (request.localChanges === 'stash') {
            staged.clear();
            unstaged.clear();
          }
          refreshAll();
          invalidations.emit({ scope: 'all' });
          return { branch: name, stashed: request.localChanges === 'stash', createdFrom: request.name.startsWith('origin/') ? request.name : null };
        }),
      putBackSetAside: (stash) =>
        fakeTask('git.putBackSetAside', 'Put changes back', ['put-back'], (): PutBackOutcomeView => {
          if (mergeSession.get())
            throw new GitEditError('OPERATION_IN_PROGRESS', 'A merge is in progress. Finish or cancel it before you put your changes back.');
          const entry = stashList.get(stash.oid);
          if (!entry)
            throw new GitEditError('NOT_FOUND', 'These set-aside changes are no longer in the stash list: they were put back or removed in another tool.', {
              details: { oid: stash.oid },
            });
          const left = [...conflicted.keys()].filter(hasMarkers);
          if (left.length > 0) throw overlapError(left);
          for (const [p, c] of conflicted) unstaged.set(p, { ...c, status: 'M' });
          conflicted.clear();
          settleStashes();
          const all = [...entry.staged, ...entry.unstaged];
          const dirty = all.map((e) => e.path).filter((p) => staged.has(p) || unstaged.has(p));
          if (dirty.length > 0)
            throw new GitEditError(
              'DIRTY_WORKTREE',
              `${fileList(dirty)} ${dirty.length === 1 ? 'has' : 'have'} changes that are not committed, which putting the set-aside changes back would overwrite. Commit or discard them first; the set-aside changes are kept.`,
              { details: { oid: stash.oid, paths: dirty } },
            );
          // `overlapNextPutBack`: these pages changed since they were set aside; the others go back as they were.
          const over = new Set(overlapPutBack);
          overlapPutBack = [];
          for (const e of entry.staged) if (!over.has(e.path)) staged.set(e.path, e);
          for (const e of entry.unstaged) if (!over.has(e.path)) unstaged.set(e.path, e);
          const overlaps = all.filter((e) => over.has(e.path)).flatMap((e) => writeOverlap(e.path) ?? []);
          // A clean put back drops the entry; one that overlaps keeps it until those pages are sorted out.
          if (overlaps.length > 0) entry.overlap = overlaps.map((o) => o.path);
          else stashList.delete(stash.oid);
          refreshAll();
          invalidations.emit({ scope: 'all' });
          return { overlaps };
        }),
      deleteBranch: (name, o) =>
        call('git.deleteBranch', () => {
          const wt = worktreeOf(name);
          // Like git: a branch in another folder goes only with that folder, unless the folder is gone already.
          if (wt && !wt.missing && (wt.main || !o?.removeWorktree))
            throw new GitEditError('BRANCH_IN_WORKTREE', 'This branch is open in another folder of this repository (a git worktree).', {
              details: { branch: name, worktreePath: wt.absPath, ...(wt.main ? { main: true } : {}) },
            });
          worktreeFolders.delete(name);
          deletedBranches.add(name);
        }),
      deleteRemoteBranch: (name) =>
        fakeTask('git.deleteRemoteBranch', `Delete ${name}`, [`Deleting ${name}`], () => {
          deletedBranches.add(name);
          invalidations.emit({ scope: 'branches' });
        }),
      pruneWorktrees: () =>
        call('git.pruneWorktrees', () => {
          for (const [name, wt] of worktreeFolders) if (wt.absPath === MOCK_GONE_WORKTREE) worktreeFolders.delete(name);
          invalidations.emit({ scope: 'branches' });
        }),
      pageHistory: (path) =>
        call('git.pageHistory', async () => {
          // The page's last edits count (D-36): History opened right after typing shows them as uncommitted changes.
          await flushWrites();
          const p = page(path);
          const entries =
            path === 'docs/guides/deploy.md'
              ? MOCK_DEPLOY_HISTORY
              : [
                  ...(statusOf(path)
                    ? [
                        {
                          kind: 'uncommitted' as const,
                          subject: 'Uncommitted changes',
                          pathAtCommit: path,
                          pendingSummary: staged.has(path) ? 'Staged in the working tree' : 'Changed in the working tree',
                        },
                      ]
                    : []),
                  ...(p.lastCommit
                    ? [
                        {
                          kind: 'commit' as const,
                          sha: p.lastCommit.sha,
                          shortSha: p.lastCommit.sha.slice(0, 7),
                          subject: p.lastCommit.subject,
                          authorName: p.lastCommit.authorName,
                          date: p.lastCommit.date,
                          pathAtCommit: path,
                        },
                      ]
                    : []),
                ];
          return { path, title: mockTitle(path, p.text), entries, cursor: null };
        }),
      revisionBranches: () => call('git.revisionBranches', () => MOCK_PICKER_BRANCHES.map((b) => ({ ...b, isCurrent: b.name === branch }))),
      listCommits: (name) => call('git.listCommits', () => ({ commits: MOCK_PICKER_BRANCHES.find((b) => b.name === name)?.commits ?? [], cursor: null })),
      searchRevisions: (query) =>
        call('git.searchRevisions', (): PickerBranch[] => {
          const q = query.trim().toLowerCase();
          if (!q) return [...MOCK_PICKER_BRANCHES];
          const hit = (c: { sha: string; subject: string }) => c.sha.startsWith(q) || c.subject.toLowerCase().includes(q);
          return MOCK_PICKER_BRANCHES.filter((b) => b.name.toLowerCase().includes(q) || b.commits.some(hit)).map((b) =>
            b.name.toLowerCase().includes(q) ? b : { ...b, commits: b.commits.filter(hit) },
          );
        }),
      applyFix: (fix) => call('git.applyFix', () => void fix),
      graph: () =>
        call('git.graph', (): GitGraphView => {
          requireRepo();
          return {
            commits: MOCK_GRAPH_COMMITS.map((c) => ({
              sha: c.sha,
              shortSha: c.sha.slice(0, 7),
              parents: c.parents,
              subject: c.subject,
              body: c.body,
              authorName: c.authorName,
              date: c.date,
              refs: c.refs.map((r) => ({ ...r, current: r.kind === 'branch' && r.local && r.name === branch })),
            })),
            branches: MOCK_GRAPH_BRANCHES.map((b) => ({
              ...b,
              isCurrent: b.kind === 'local' && b.name === branch,
              ...(b.kind === 'local' && b.name === branch ? { ahead, behind } : {}),
            })),
            headSha: MOCK_GRAPH_BRANCHES.find((b) => b.kind === 'local' && b.name === branch)?.tipSha ?? MOCK_GIT.headSha,
            branch,
            defaultBranch: MOCK_GIT.defaultBranch,
            cursor: null,
          };
        }),
    },

    compare: {
      open: (request) =>
        call('compare.open', async (): Promise<CompareSessionView> => {
          requireRepo();
          // The working tree side is what the editors show (D-36).
          await flushWrites();
          const graphCommit = graphCommitOf(request.base, request.compare);
          if (graphCommit) return openGraphCommit(graphCommit, request.base, request.compare);
          const base = summarize(request.base);
          const cmp = summarize(request.compare);
          const scoped = request.scope;
          let files: readonly ChangedFile[] = COMPARE_FILES;
          if (scoped) {
            const fixture = COMPARE_FILES.find((f) => f.path === scoped);
            const p = pages.get(scoped);
            const g = p ? generateSourceRows(p.headText, p.text) : null;
            files = fixture
              ? [fixture]
              : p && g
                ? [
                    {
                      path: scoped,
                      displayPath: rel(scoped),
                      kind: 'page',
                      title: mockTitle(scoped, p.text),
                      status: 'M',
                      additions: g.additions,
                      deletions: g.deletions,
                    },
                  ]
                : [];
          }
          const view: CompareSessionView = {
            id: nextId('compare'),
            base,
            compare: cmp,
            commitCount: scoped ? 1 : 3,
            files,
            tree: COMPARE_TREE,
            initialPath: scoped ?? 'docs/architecture/backend.md',
            scope: scoped ?? null,
          };
          compareSessions.set(view.id, view);
          return view;
        }),
      pageDiff: (sessionId, path) =>
        call('compare.pageDiff', () => {
          const s = compareSessions.get(sessionId);
          if (!s) throw new GitEditError('NOT_FOUND', 'The comparison was closed.');
          const side = (r: RevisionSummary) => ({ label: r.branch ?? r.label, detail: r.shortSha ?? '', ...(r.date ? { date: r.date } : {}) });
          const graphCommit = graphCommitOf(s.base.spec, s.compare.spec);
          if (graphCommit) return graphFileDiff(graphCommit, path, side(s.base), side(s.compare));
          if (files.has(path))
            return files.diff(path, { title: basename(path), path, displayPath: rel(path), chip: null, left: side(s.base), right: side(s.compare) });
          return diffFor(path, side(s.base), side(s.compare), null, path === 'docs/guides/deploy.md' && s.scope ? 'changes' : 'compare');
        }),
      close: (sessionId) => call('compare.close', () => void compareSessions.delete(sessionId)),
    },

    merge: {
      session: mergeSession,
      preview: (request) =>
        call('merge.preview', (): MergePreviewView => {
          const mk = (name: string) => {
            const b = MOCK_PICKER_BRANCHES.find((x) => x.name === name);
            return {
              name,
              sha: b?.tipSha ?? sha('0000000'),
              shortSha: (b?.tipSha ?? '0000000').slice(0, 7),
              isCurrent: name === branch,
              isProtected: (MOCK_GIT.protectedBranches as readonly string[]).includes(name),
            };
          };
          const from = mk(request.from);
          const into = mk(request.into);
          return {
            from,
            into,
            commitsToBring: 3,
            clean: mergeClean.map((c) => ({ title: c.title, path: c.path, kind: c.kind, status: c.status })),
            conflicted: [
              ...MOCK_MERGE_PAGES.map((p) => ({ title: p.title, path: p.path, kind: 'page' as const, conflictCount: p.regions.length })),
              ...mergeFileConflicts.map((f) => ({ title: f.title, path: f.path, kind: 'asset' as const, conflictCount: 1 })),
            ],
            upToDate: false,
            intoProtected: into.isProtected,
            blocked:
              request.from === request.into
                ? { reason: 'same-branch', message: 'Choose two different branches.' }
                : mergeSession.get()
                  ? { reason: 'operation-in-progress', message: 'A merge is already in progress.' }
                  : null,
            workInProgress: { uncommittedChanges: staged.size + unstaged.size },
          };
        }),
      start: () =>
        fakeTask('merge.start', 'Merge main into docs/deploy-guide', ['Setting work aside', 'Merging'], () => {
          mergeHistory = new UndoStack<MergeRes>(mergeInitial());
          refreshMerge();
          return { conflicts: 3 + mergeFileConflicts.length };
        }),
      openPullRequest: (request) =>
        call('merge.openPullRequest', () => {
          const ref = parseGitHubRemote('git@github.com:acme/platform.git')!;
          return { url: githubCompareUrl(ref, request.base, request.head) };
        }),
      conflictedPage: (path) =>
        call('merge.conflictedPage', (): ConflictedPageView => {
          if (!mergeHistory) throw new GitEditError('NOT_FOUND', 'No merge in progress.');
          const p = MOCK_MERGE_PAGES.find((x) => x.path === path);
          if (!p) throw new GitEditError('NOT_FOUND', `${path} has no conflicts.`);
          const res = mergeHistory.present;
          // The skeleton is the merge document: clean chunks and `{{region:<id>}}` placeholders (each region owns its
          // final line break, so the chunk after a placeholder drops its leading one). @gitedit/diff applies the
          // resolutions like the real service: markers for open regions, list renumbering, origins and ranges.
          const segments: MergeSegment[] = [];
          p.skeleton.split(/\{\{region:([^}]+)\}\}/).forEach((part, i) => {
            if (i % 2 === 1) segments.push({ kind: 'conflict', regionId: part });
            else segments.push({ kind: 'clean', text: i > 0 && part.startsWith('\n') ? part.slice(1) : part });
          });
          const doc: MergeDocument = { path: toRelPath(p.path), mineLabel: branch, theirsLabel: 'main', segments, regions: p.regions };
          const result = applyResolutions(doc, res);
          return {
            path: p.path,
            displayPath: p.displayPath,
            title: p.title,
            mineLabel: branch,
            theirsLabel: 'main',
            regions: p.regions.map((r) => ({ ...r, resolution: res[r.id] ?? null })),
            resultText: result.text,
            resultOrigins: result.origins,
            resultRanges: result.ranges,
            segments,
          };
        }),
      resolve: (path, regionId, resolution) =>
        call('merge.resolve', () => {
          if (!mergeHistory) throw new GitEditError('NOT_FOUND', 'No merge in progress.');
          const key = regionId === 'file' && mergeFileConflicts.some((f) => f.path === path) ? fileKey(path) : regionId;
          mergeHistory.push({ ...mergeHistory.present, [key]: resolution });
          refreshMerge();
        }),
      undo: () => call('merge.undo', () => void (mergeHistory?.undo(), refreshMerge())),
      redo: () => call('merge.redo', () => void (mergeHistory?.redo(), refreshMerge())),
      setMessage: (message) => call('merge.setMessage', () => void ((mergeMessage = message), refreshMerge())),
      finish: () =>
        fakeTask('merge.finish', 'Finish merge', ['Writing results', 'hook:pre-commit', 'Committing', 'Putting work back'], (): CommitOutcomeView => {
          const m = mergeSession.get();
          if (!m) throw new GitEditError('NOT_FOUND', 'No merge in progress.');
          if (m.conflictsResolved < m.conflictsTotal)
            throw new GitEditError(
              'MERGE_CONFLICT',
              `Resolve ${m.conflictsTotal - m.conflictsResolved} more conflict${m.conflictsTotal - m.conflictsResolved === 1 ? '' : 's'} to finish.`,
            );
          mergeHistory = null;
          ahead += 4;
          refreshMerge();
          invalidations.emit({ scope: 'all' });
          return { sha: sha('feedbee'), shortSha: 'feedbee', branch, files: 5, pushed: false, hookOutput: [] };
        }),
      abort: () =>
        fakeTask('merge.abort', 'Cancel merge', ['Restoring branch', 'Putting work back'], () => {
          mergeHistory = null;
          refreshMerge();
        }),
    },

    tasks: {
      list: taskList,
      cancel: (id) => void id,
      dismiss: (id) => taskList.update((l) => l.filter((t) => t.id !== id)),
    },

    system: {
      openExternal: (url) => call('system.openExternal', () => void globalThis.open?.(url, '_blank', 'noopener')),
      revealInFileManager: (path) => call('system.revealInFileManager', () => void path),
      copyText: (text) => call('system.copyText', async () => void (await globalThis.navigator?.clipboard?.writeText(text).catch(() => {}))),
      ...(options.windowFrame ? { windowFrame: options.windowFrame === true ? createMockWindowFrame() : options.windowFrame } : {}),
      documents: {
        chooseExportFile: (o) =>
          call('system.documents.chooseExportFile', () => {
            const picked = nextExportName === undefined ? o.suggestedName : nextExportName;
            nextExportName = undefined;
            if (picked === null) return null;
            const target: ExportFileTarget = { id: nextId('export'), name: picked, format: o.format };
            exportTargets.set(target.id, target);
            return target;
          }),
        writeExportFile: (target, document, o) =>
          call('system.documents.writeExportFile', () => {
            if (o?.signal?.aborted) throw new GitEditError('CANCELLED', 'The export was cancelled.');
            if (!exportTargets.delete(target.id)) throw new GitEditError('NOT_FOUND', 'Choose where to save the file again.');
            documentOutputs.push({ kind: 'saved', name: target.name, format: target.format, document });
          }),
        print: (document, o) =>
          call('system.documents.print', () => {
            if (o?.signal?.aborted) throw new GitEditError('CANCELLED', 'Printing was cancelled.');
            documentOutputs.push({ kind: 'printed', document });
          }),
      },
    },

    ai,
    notifications,
    invalidations,
    dispose: () => {
      ai.dispose();
      notifications.dispose();
      invalidations.dispose();
    },

    mock: {
      ai: mockAi.controls,
      pages: new Map([...pages].map(([k, v]) => [k, { path: k, text: v.text, lastCommit: v.lastCommit }])) as ReadonlyMap<string, MockPage>,
      simulateExternalChange(path, newText) {
        const p = pages.get(path);
        if (!p) return;
        const text = newText ?? `${p.text}\nEdited in another app.\n`;
        pages.set(path, { ...p, text });
        if (!staged.has(path) && !unstaged.has(path) && !conflicted.has(path))
          unstaged.set(path, {
            path,
            displayPath: rel(path),
            title: mockTitle(path, text),
            isAsset: false,
            pagePath: path,
            status: p.lastCommit ? 'M' : 'A',
            added: 1,
          });
        sessions.get(path)?.diskChanged(text);
        refreshAll();
        invalidations.emit({ scope: 'page', path });
      },
      writeDiagramExternally: (path, bytes) => diagrams.writeExternally(path, bytes),
      pageText: (path) => pages.get(path)?.text,
      draftOf: (path) => {
        const d = drafts.get(path);
        return d ? { text: d.text, savedAt: d.savedAt } : undefined;
      },
      repoFile: (path) => repoFiles.get(path),
      writeRepoFile(path, text) {
        if (text === null) repoFiles.delete(path);
        else repoFiles.set(path, text);
        refreshAll();
      },
      openedFiles: () => [...openedFiles],
      documents: () => [...documentOutputs],
      nextExportFile: (name) => void (nextExportName = name),
      failNext(method, code, message) {
        failures.set(method, { code, message: message ?? `Mock failure: ${code}` });
      },
      keepSetAsideOnNextSwitch(code = 'LOCKED') {
        keepSetAside = code;
      },
      overlapNextPutBack(paths) {
        overlapPutBack = [...paths];
      },
      overlapNextPull(paths) {
        overlapPull = [...paths];
      },
      stashes: () => [...stashList].map(([oid, s]) => ({ oid, message: s.message })),
      nextGitProgram(pick) {
        nextGitPick = pick;
      },
      startMergeSession() {
        mergeHistory = new UndoStack<MergeRes>(mergeInitial());
        refreshMerge();
      },
    },
  };

  // keep derived git state in sync with the current repository
  current.subscribe(() => refreshGit());
  current.subscribe(() => changeMarks.clearAll());
  current.subscribe(() => mockChecks.repositoryChanged());
  if (options.seedProblems) mockChecks.seed();
  ai.attach(services);
  if (options.web) {
    // The web app has no git program to choose and no installed copy to update; it has the demo and its own updates.
    const { gitProgram: _git, updates: _updates, ...app } = services.app;
    return { ...services, app: { ...app, web: options.web }, accounts: webMockAccounts(services.accounts, github, call) };
  }
  return services;
}

/**
 * The web app's sign-ins (WebSignIn board, D-60): GitHub as on the desktop plus "Stay signed in on this browser", and
 * personal access tokens for GitLab.com, Bitbucket, Azure DevOps and Codeberg (`maria-keller` where the host names
 * the account; `bad-token` is refused, as a host would).
 */
function webMockAccounts(
  base: AccountsService,
  github: ValueStore<GitHubAccountState>,
  call: <T>(name: string, fn: () => T | Promise<T>) => Promise<T>,
): AccountsService {
  const signedOut: HostAccountState = { status: 'signed-out' };
  const hosts = new ValueStore<Readonly<Record<GitHostId, HostAccountState>>>({
    gitlab: signedOut,
    bitbucket: signedOut,
    azure: signedOut,
    codeberg: signedOut,
  });
  return {
    ...base,
    setStaySignedIn: (on) =>
      call('accounts.setStaySignedIn', () => {
        const s = github.get();
        if (s.status === 'signing-in') github.set({ ...s, staySignedIn: on });
      }),
    hosts,
    signInToHost: (host, token) =>
      call('accounts.signInToHost', (): HostAccountState => {
        if (!token.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Enter a token.');
        if (token.trim() === 'bad-token')
          throw new GitEditError('AUTH_FAILED', 'The host did not accept this token. It may have expired or been revoked; create a new one.');
        const s: HostAccountState = host === 'bitbucket' || host === 'azure' ? { status: 'signed-in' } : { status: 'signed-in', login: 'maria-keller' };
        hosts.set({ ...hosts.get(), [host]: s });
        return s;
      }),
    signOutOfHost: (host) => call('accounts.signOutOfHost', () => hosts.set({ ...hosts.get(), [host]: signedOut })),
  };
}

/** A small PNG for mock image assets without bytes (read_asset). */
const MOCK_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP8z4AATEhsBmQOAD8CAQ5lqhYJAAAAAElFTkSuQmCC';

/** A browser tab has no window to move: maximize toggles a flag, focus follows the tab, close is a no-op. */
function createMockWindowFrame(): WindowFrameService {
  const state = new ValueStore<WindowFrameState>({ maximized: false, focused: globalThis.document?.hasFocus() ?? true });
  globalThis.addEventListener?.('focus', () => state.set({ ...state.get(), focused: true }));
  globalThis.addEventListener?.('blur', () => state.set({ ...state.get(), focused: false }));
  return {
    state,
    async minimize() {},
    async toggleMaximize() {
      state.set({ ...state.get(), maximized: !state.get().maximized });
    },
    async close() {},
  };
}

/**
 * Why the Markdown parser is not given `text`, as the real services' parse guard says it (R3-15, #186), without its
 * time limit: the mock's pages are its own, and the seeded one is past the nesting limit. `null`: it is rendered.
 */
function tooComplexOf(text: string): string | null {
  const r = parseWithinLimits(text);
  return 'refusal' in r ? markdownRefusalMessage(r.refusal) : null;
}
