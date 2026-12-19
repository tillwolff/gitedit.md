import type {
  AccountStatus,
  Bytes,
  DirEntry,
  Draft,
  DraftSummary,
  FileKind,
  FileStat,
  FsCaps,
  PickedFile,
  RelPath,
  RepoId,
  WatchEvent,
  WriteOptions,
} from '@gitedit/platform';
import type { PingApi } from '@gitedit/rpc';
import type {
  BlameRange,
  BranchInfo,
  CheckoutResult,
  CommitInfo,
  CommitOptions,
  CommitResult,
  ConflictEntry,
  DeleteBranchOptions,
  DeleteRemoteBranchResult,
  FetchResult,
  FileChange,
  GitCapabilities,
  GitIdentity,
  GitInstallation,
  LocalChangesPolicy,
  LogOptions,
  MergeStartResult,
  MergeTreeResult,
  Oid,
  OperationState,
  Page,
  PullResult,
  PushResult,
  RepoChange,
  RepoLocation,
  RepoSnapshot,
  Rev,
  StashEntry,
  StatusEntry,
  TagInfo,
} from '@gitedit/git';

/**
 * The host utilityProcess API (IMPLEMENTATION 2.3: "host utilityProcess: fs, @parcel/watcher, git child processes +
 * askpass bridge, GitHub API client"). The renderer main thread and the workspace/markdown workers call it over
 * `@gitedit/rpc` on ports from main. The host does thin I/O only; domain logic lives in the workers.
 *
 * Security (IMPLEMENTATION 3.1): every call is validated (rpc `validate` hook): `repoId` must be open, RelPaths are
 * canonical and contained, absolute paths only where noted (folder inspection, init, clone, reveal). Open, init and
 * clone accept only repository folders main granted (NFR-07: a compromised renderer cannot reach other folders).
 * Tokens never cross this API.
 *
 * Streams: `AsyncIterable`s cannot cross RPC, so the host exposes paged/batched variants. Long operations take a
 * `taskId` chosen by the caller and report progress as `task-progress` events; cancel with the AbortSignal.
 */
export interface HostApi extends PingApi {
  // --- repositories ---------------------------------------------------------------------------------------------
  probeGit(): Promise<GitInstallation>;
  /**
   * (v4) The git program in use and the one chosen in Settings (IMPLEMENTATION 3.7 "Finding git"). Choosing goes
   * through main ({@link HostMainApi.setGitProgram} after `MainApi.chooseGitProgram`'s native dialog); the host never
   * runs a path a renderer names.
   */
  gitProgram(): Promise<GitProgramState>;
  /**
   * (v4) Forgets the chosen git program: the one found automatically is used from the next git call on, without a
   * restart (open repositories switch at their next call once their running calls have finished). Every renderer
   * connection gets the new state as a `git-program` event.
   */
  useAutomaticGit(): Promise<GitProgramState>;
  /** Everything Welcome/Setup need to know about a folder before opening it (FR-REPO-01). */
  inspectFolder(absPath: string): Promise<FolderInspection>;
  /** Only in a folder main granted ({@link HostMainApi.allowRepositoryFolders}); otherwise `PERMISSION_DENIED`. */
  initRepository(absPath: string, o?: { initialBranch?: string }): Promise<RepoLocation>;
  /** Only into a folder main granted ({@link HostMainApi.allowRepositoryFolders}); otherwise `PERMISSION_DENIED`. */
  cloneRepository(taskId: string, url: string, absDest: string, o?: { signal?: AbortSignal }): Promise<RepoLocation>;
  /**
   * Opens (or reuses) the repository and returns its id; starts the git-dir watcher. Only folders main granted
   * ({@link HostMainApi.allowRepositoryFolders}); otherwise `PERMISSION_DENIED`.
   */
  openRepository(absRoot: string): Promise<{ repoId: RepoId; location: RepoLocation; caps: GitCapabilities; fsCaps: FsCaps }>;
  closeRepository(repoId: RepoId): Promise<void>;

  // --- file system (scoped to an open repository) -----------------------------------------------------------------
  fsStat(repoId: RepoId, path: RelPath): Promise<FileStat | null>;
  fsStatMany(repoId: RepoId, paths: readonly RelPath[]): Promise<(FileStat | null)[]>;
  /** Result bytes are transferred, not copied. */
  fsReadFile(repoId: RepoId, path: RelPath, o?: { signal?: AbortSignal }): Promise<Bytes>;
  fsReadMany(repoId: RepoId, paths: readonly RelPath[], o?: { maxBytes?: number; signal?: AbortSignal }): Promise<[RelPath, Bytes][]>;
  fsWriteFile(repoId: RepoId, path: RelPath, bytes: Bytes, o?: Omit<WriteOptions, 'signal'>): Promise<FileStat>;
  fsReadDir(repoId: RepoId, path: RelPath): Promise<DirEntry[]>;
  /**
   * Paged depth-first walk (files only unless `includeDirs`; `.git` is never entered). Pass the returned cursor
   * until `null`. `ignore`: globs as for {@link HostApi.watchStart}. With `includeDirs` (v2), `kinds[i]` tells
   * whether `paths[i]` is a `'file'` or a `'dir'`.
   */
  fsWalk(
    repoId: RepoId,
    path: RelPath,
    o: { cursor: string | null; limit?: number; ignore?: readonly string[]; includeDirs?: boolean },
  ): Promise<{ paths: RelPath[]; cursor: string | null; kinds?: FileKind[] }>;
  fsMkdir(repoId: RepoId, path: RelPath, o?: { recursive?: boolean }): Promise<void>;
  fsRename(repoId: RepoId, from: RelPath, to: RelPath, o?: { overwrite?: boolean }): Promise<void>;
  fsRemove(repoId: RepoId, path: RelPath, o?: { recursive?: boolean; toTrash?: boolean }): Promise<void>;
  fsTrueCase(repoId: RepoId, path: RelPath): Promise<RelPath | null>;

  /**
   * Starts a working-tree watcher; batches arrive as `fs-events` events (to the connection that started it).
   * `ignore`: picomatch-style globs relative to the root (`**`, `*`, `?`). `gitDir: true` (v2) also reports git-dir
   * events as `.git/...` paths (PAL `WatchOptions.gitDir`). Independently, the host runs its own git-dir watcher per
   * open repository that feeds `repo-change` events.
   */
  watchStart(repoId: RepoId, o: { ignore: readonly string[]; gitDir?: boolean }): Promise<{ watchId: string }>;
  watchStop(watchId: string): Promise<void>;

  // --- git (thin wrappers over Repo; see @gitedit/git for semantics and error codes) --------------------------------
  gitSnapshot(repoId: RepoId): Promise<RepoSnapshot>;
  gitIdentity(repoId: RepoId): Promise<GitIdentity>;
  gitOperation(repoId: RepoId): Promise<OperationState | null>;
  gitStatus(repoId: RepoId, o?: { pathspec?: readonly RelPath[]; signal?: AbortSignal }): Promise<StatusEntry[]>;
  gitStage(repoId: RepoId, paths: readonly RelPath[]): Promise<void>;
  gitUnstage(repoId: RepoId, paths: readonly RelPath[]): Promise<void>;
  gitDiscard(repoId: RepoId, paths: readonly RelPath[]): Promise<void>;
  gitMove(repoId: RepoId, from: RelPath, to: RelPath): Promise<void>;
  gitRecordMoves(repoId: RepoId, moves: readonly { from: RelPath; to: RelPath }[]): Promise<void>;
  /** `ls-files -s` below a prefix, paged. */
  gitIndexEntries(
    repoId: RepoId,
    o: { prefix?: RelPath; cursor: string | null; limit?: number },
  ): Promise<{ entries: { path: RelPath; oid: Oid; mode: string; stage: 0 | 1 | 2 | 3 }[]; cursor: string | null }>;
  gitResolve(repoId: RepoId, rev: string): Promise<Oid>;
  /** `filters: true`: the bytes as a checkout writes them (`cat-file --filters`: line endings, smudge filters). */
  gitReadBlob(repoId: RepoId, rev: string, path: RelPath, o?: { filters?: boolean }): Promise<{ oid: Oid; bytes: Bytes }>;
  /** Batch read (one long-lived `cat-file --batch-command`). Missing oids are omitted. */
  gitReadBlobs(repoId: RepoId, oids: readonly Oid[], o?: { signal?: AbortSignal }): Promise<[Oid, Bytes][]>;
  gitLog(repoId: RepoId, o: Omit<LogOptions, 'signal'> & { signal?: AbortSignal }): Promise<Page<CommitInfo>>;
  gitDiffTrees(
    repoId: RepoId,
    a: string,
    b: string,
    o?: { pathspec?: readonly RelPath[]; renames?: boolean; numstat?: boolean; signal?: AbortSignal },
  ): Promise<FileChange[]>;
  gitMergeBase(repoId: RepoId, a: string, b: string): Promise<Oid | null>;
  gitCountCommits(repoId: RepoId, from: string, to: string): Promise<number>;
  gitCommit(repoId: RepoId, taskId: string, o: Omit<CommitOptions, 'signal' | 'onOutput'> & { signal?: AbortSignal }): Promise<CommitResult>;
  gitBranches(repoId: RepoId, o?: { includeRemote?: boolean }): Promise<BranchInfo[]>;
  gitTags(repoId: RepoId): Promise<TagInfo[]>;
  gitCreateBranch(repoId: RepoId, name: string, start?: string): Promise<void>;
  /**
   * (v7 options) `withUpstream`, `removeWorktree`, `forceWorktree`, `signal` ({@link DeleteBranchOptions}). The folder
   * `removeWorktree` removes is the worktree that has the branch checked out; `CONFLICT` `details.reason: 'open'` when a
   * window shows it or is opening it.
   */
  gitDeleteBranch(repoId: RepoId, name: string, o?: DeleteBranchOptions): Promise<void>;
  gitCheckout(repoId: RepoId, taskId: string, target: string, o: { localChanges: LocalChangesPolicy; signal?: AbortSignal }): Promise<CheckoutResult>;
  gitRemotes(repoId: RepoId): Promise<{ name: string; fetchUrl: string; pushUrl: string }[]>;
  gitFetch(repoId: RepoId, taskId: string, o?: { remote?: string; prune?: boolean; signal?: AbortSignal }): Promise<FetchResult>;
  gitPull(repoId: RepoId, taskId: string, o: { strategy: 'merge' | 'rebase' | 'ff-only'; remote?: string; signal?: AbortSignal }): Promise<PullResult>;
  gitPush(
    repoId: RepoId,
    taskId: string,
    o?: { remote?: string; setUpstream?: boolean; branch?: string; /** (v2) */ forceWithLease?: boolean; signal?: AbortSignal },
  ): Promise<PushResult>;
  /** (v7) Deletes `origin/x` on its remote and the remote-tracking ref (FR-GIT-04); a network task like push. */
  gitDeleteRemoteBranch(repoId: RepoId, taskId: string, name: string, o?: { signal?: AbortSignal }): Promise<DeleteRemoteBranchResult>;
  gitStashPush(repoId: RepoId, message: string, o?: { includeUntracked?: boolean }): Promise<StashEntry | null>;
  gitStashPop(repoId: RepoId, oid: Oid): Promise<void>;
  gitMergeTree(repoId: RepoId, ours: string, theirs: string): Promise<MergeTreeResult>;
  gitMerge(repoId: RepoId, taskId: string, theirs: string, o?: { message?: string; signal?: AbortSignal }): Promise<MergeStartResult>;
  gitConflicts(repoId: RepoId): Promise<ConflictEntry[]>;
  /**
   * (v10) The length of the conflict markers git writes into each of `paths` (`Repo.conflictMarkerSizes`: their
   * `conflict-marker-size` attribute), for the paths that have the attribute; one `git check-attr` for the paths the
   * host does not know yet (FR-GIT-07, FR-CHECK-18).
   */
  gitConflictMarkerSizes(repoId: RepoId, paths: readonly RelPath[], o?: { signal?: AbortSignal }): Promise<[RelPath, number][]>;
  gitResolve3(repoId: RepoId, path: RelPath, r: { content: Bytes } | { take: 'base' | 'ours' | 'theirs' } | { delete: true }): Promise<void>;
  gitContinueOperation(repoId: RepoId, taskId: string, o?: { message?: string; signal?: AbortSignal }): Promise<CommitResult | null>;
  gitAbortOperation(repoId: RepoId): Promise<void>;
  /** (v2) `ls-tree -r` below a prefix at `rev`, paged like {@link HostApi.gitIndexEntries}. */
  gitListTree(
    repoId: RepoId,
    rev: Rev,
    o: { prefix?: RelPath; cursor: string | null; limit?: number },
  ): Promise<{ entries: { path: RelPath; oid: Oid; mode: string }[]; cursor: string | null }>;
  /** (v2) `git config --get` with the full cascade. */
  gitConfig(repoId: RepoId, key: string): Promise<string | null>;
  /** (v2) GitEdit's own stashes and others, newest first. */
  gitStashes(repoId: RepoId): Promise<StashEntry[]>;
  /** (v2) Optional Repo extras of the CLI engine (`restore`, `stashApply`, `stashDrop`, `remoteUrl`, `blame`). */
  gitStashApply(repoId: RepoId, oid: Oid): Promise<void>;
  gitStashDrop(repoId: RepoId, oid: Oid): Promise<void>;
  gitRestore(repoId: RepoId, paths: readonly RelPath[], o: { source: Rev; staged?: boolean }): Promise<void>;
  gitRemoteUrl(repoId: RepoId, remote?: string): Promise<string | null>;
  gitBlame(repoId: RepoId, rev: Rev, path: RelPath): Promise<BlameRange[]>;
  /** (v2) Re-checks the git-dir fingerprint now (window focus); a change is also emitted as `repo-change`. */
  gitRefresh(repoId: RepoId): Promise<RepoChange | null>;
  /** `git worktree prune`: releases the branches of worktrees whose folders were deleted. */
  gitPruneWorktrees(repoId: RepoId): Promise<void>;

  // --- tasks and credentials (v2) ---------------------------------------------------------------------------------
  /** Cancels a running host task by the `taskId` the caller chose (same effect as aborting the call's signal). */
  taskCancel(taskId: string): Promise<void>;
  /**
   * Answers a `credential-request` event (askpass bridge). `value` for username/password/passphrase prompts,
   * `accept` for host keys, `cancel` refuses (git then fails with `AUTH_REQUIRED` / `AUTH_FAILED`). The first answer
   * wins; later answers and unknown ids are ignored. Unanswered requests are refused after 5 minutes.
   */
  answerCredentialRequest(requestId: string, answer: CredentialAnswer): Promise<void>;

  // --- app data (userData; never inside a repository) --------------------------------------------------------------
  appDataGet(key: string): Promise<unknown>;
  appDataSet(key: string, value: unknown): Promise<void>;
  appDataDelete(key: string): Promise<void>;
  appDataKeys(prefix?: string): Promise<string[]>;
  draftGet(repoId: RepoId, path: RelPath): Promise<Draft | undefined>;
  draftPut(draft: Draft): Promise<void>;
  draftDelete(repoId: RepoId, path: RelPath): Promise<void>;
  draftList(repoId?: RepoId): Promise<DraftSummary[]>;

  /** Reads a picked file by absolute path (asset insert from the native file dialog). */
  readPickedFile(file: PickedFile): Promise<Bytes>;

  // --- checks (v3; D-33, FR-CHECK-11, FR-CHECK-13) ------------------------------------------------------------------
  /**
   * Every language of the pinned dictionary catalogue (`@gitedit/spell/catalogue`) with its state. Downloaded
   * dictionaries live in `<userData>/dictionaries/<lang>/{index.aff,index.dic,meta.json}`; `bundled` (English (US))
   * ships with the app and counts as installed. `bytes`: the catalogue size of both files.
   */
  dictionaryList(): Promise<DictionaryState[]>;
  /**
   * Downloads a catalogue language from its pinned URLs only, verifies size and SHA-256 of both files before they are
   * moved into place (atomic), then writes `meta.json`. Progress as `task-progress` (`phase: 'download'`, bytes in
   * `completed`/`total`). Errors: `NETWORK` (offline, HTTP error, timeout), `CONFLICT` (size or checksum mismatch:
   * nothing is written), `IO_ERROR` (the files could not be saved), `CANCELLED`. Already installed or built in:
   * resolves at once. Concurrent installs of one language share the download.
   */
  dictionaryInstall(lang: string, taskId: string, signal?: AbortSignal): Promise<void>;
  /** Deletes a downloaded dictionary (no-op when it is not installed; the built-in English (US) stays). */
  dictionaryRemove(lang: string): Promise<void>;
  /**
   * The two files of a downloaded dictionary, verified against the catalogue (size and SHA-256) on every read.
   * `NOT_FOUND` when it is not installed, damaged or from an older catalogue version (install it again).
   */
  dictionaryRead(lang: string): Promise<{ aff: Bytes; dic: Bytes }>;
  /**
   * Opt-in external link check (FR-CHECK-11, FR-LINK-04): http(s) only, at most 2000 URLs per call. Two requests per
   * host at a time, at least 250 ms apart; `HEAD`, then `GET` when the server refuses `HEAD` (405, 403, 501); no
   * cookies or credentials; redirects are followed by hand (at most 5) so permanent ones (301, 308) are reported with
   * their target; `timeoutSeconds` per request. `broken` = 404, 410 or an unknown host. Server answers (`ok`,
   * `redirect`, 404/410) are cached in app data (`checks/external-links`) for `cacheHours`; unknown hosts, `timeout`
   * and `error` are never cached. URLs on `ignoreDomains` (and their subdomains) are skipped, so the result can be
   * shorter than `urls`; it keeps their order. Progress as `task-progress` (`phase: 'links'`, `completed`/`total`).
   * Public internet addresses only: the link and every redirect target are checked before they are requested; one
   * that is (or resolves to) this computer or a private network, or a redirect into an `ignoreDomains` domain, is not
   * requested and comes back as `error` with `notChecked` (see {@link ExternalLinkCheck}).
   */
  checkExternalLinks(
    urls: readonly string[],
    o: { ignoreDomains: readonly string[]; timeoutSeconds: number; cacheHours: number },
    taskId: string,
    signal?: AbortSignal,
  ): Promise<ExternalLinkCheck[]>;

  // --- assets (v12) -----------------------------------------------------------------------------------------------
  /**
   * (v12) "Download into repo" for an image a page shows by web address (F15, FR-ASSET-01): one `GET` of an `http(s)`
   * URL (no user info, at most 8192 characters) without cookies or credentials, following at most 10 redirects. Public
   * internet addresses only, like {@link HostApi.checkExternalLinks}: the address and every redirect target are checked
   * before they are requested (`PERMISSION_DENIED` for this computer or a private network). The bytes must be an image
   * (PNG, JPEG, GIF, WebP, AVIF, SVG, BMP or ICO; `INVALID_ARGUMENT` otherwise or beyond 25 MB); `mime` comes from
   * the bytes, `fileName` from the address (`logo.png`). `NETWORK` (offline, no answer, an HTTP error), `TIMEOUT`
   * (one minute in all), `CANCELLED`. The renderer stores the bytes as an asset itself (`insertAsset`).
   */
  downloadImage(url: string, signal?: AbortSignal): Promise<DownloadedImageWire>;

  // --- AI (v5; FR-AI-08 to FR-AI-43, D-34) -----------------------------------------------------------------------
  /**
   * One streamed model request with the API key main handed over ({@link HostMainApi.aiUseKey}); the key never
   * leaves the host. The events go to this connection as `ai-stream` (`streamId` chosen by the caller), the call
   * resolves after the `done` event. `AUTH_REQUIRED`, `AUTH_FAILED`, `NETWORK`, `TOO_LARGE`, `RATE_LIMITED`,
   * `NOT_FOUND`, `INVALID_ARGUMENT`, `CANCELLED` (the signal).
   */
  aiStream(streamId: string, config: AiProviderConfigWire, request: AiModelRequestWire, signal?: AbortSignal): Promise<void>;
  /** The provider's models (Models API, or the endpoint's `/models`). */
  aiModels(config: AiProviderConfigWire): Promise<AiModelInfoWire[]>;
  /** "Test connection": a tiny request with one tool. Never rejects. */
  aiTest(config: AiProviderConfigWire): Promise<AiConnectionTestWire>;
  /** Whether a key is stored for a key provider (and its hint), for Settings > AI. */
  aiKeyState(provider: AiKeyProviderWire): Promise<AiKeyStateWire>;
  /**
   * (v6) The account of GitHub Copilot or Codex (D-42), as their runtime reports it; `signed-out` while the runtime is
   * not downloaded yet (nothing is downloaded for this).
   */
  aiAccount(provider: AiAccountProviderWire): Promise<AiAccountWire>;
  /**
   * (v6) Signs in with the user's own account (D-42): downloads the pinned runtime when needed, starts its browser
   * sign-in, and resolves with the signed-in account. Progress (the download, then the page to open and a code) goes to
   * this connection as `ai-account` events with `signInId`. `CANCELLED` (the signal), `AUTH_FAILED`, `NETWORK`,
   * `IO_ERROR` (the download did not match), `UNSUPPORTED`.
   */
  aiSignIn(signInId: string, provider: AiAccountProviderWire, signal?: AbortSignal): Promise<AiAccountWire>;
  /** (v6) Signs out of the runtime's account on this computer. */
  aiSignOut(provider: AiAccountProviderWire): Promise<AiAccountWire>;
  /** (v6) A chat was deleted: the runtime sessions kept for it go too (D-42). */
  aiForgetSession(session: string): Promise<void>;
  /**
   * Whole-repository reading for AI (FR-AI-11, FR-AI-20): files git tracks or that are new and not ignored, never
   * `.git`, never through a link leaving the repository.
   */
  aiListFiles(repoId: RepoId, folder: RelPath): Promise<{ path: RelPath; size: number }[]>;
  /**
   * `PERMISSION_DENIED` (ignored by git, inside a submodule, a link leaving the repository), `NOT_FOUND`, `TOO_LARGE`
   * (over 20 MB).
   */
  aiReadFile(repoId: RepoId, path: RelPath): Promise<Bytes>;
  /**
   * The checks of `aiReadFile` for a page or diagram AI reads or changes through the workspace (FR-AI-11): its own path
   * (no link, junction or other name of another file), not ignored by git, not inside a submodule. `PERMISSION_DENIED`;
   * a missing file passes.
   */
  aiCheckPath(repoId: RepoId, path: RelPath): Promise<void>;
  /** `git grep` (fixed string, any case) over tracked and new, not ignored files. */
  aiSearchFiles(repoId: RepoId, query: string, o: { folder: RelPath | null; limit: number }): Promise<{ path: RelPath; line: number; text: string }[]>;
  /**
   * MCP (FR-AI-35 to FR-AI-37): what this window offers AI tools (`null`: nothing). The host routes the requests of
   * AI tools for that repository to this connection as `mcp-request` events, answered with {@link HostApi.mcpRespond}.
   */
  mcpPublish(state: McpWindowStateWire | null): Promise<void>;
  /** The user's answer to an `mcp-event` `approval-request`. */
  mcpAnswer(id: string, allow: boolean): Promise<void>;
  /** Ends a client's access to this window's repository (status bar "Disconnect"). */
  mcpDisconnect(client: string): Promise<void>;
  mcpRespond(requestId: string, outcome: { ok: McpResponseWire } | { error: string }): Promise<void>;
}

/** (v5) Structural copies of `@gitedit/ai`'s provider types (this package does not depend on it); (v6) four providers (D-42). */
export interface AiProviderConfigWire {
  readonly kind: 'anthropic' | 'openai' | 'copilot' | 'codex' | 'claude';
  readonly endpoint: string | null;
  readonly model: string;
}
/** (v6) Providers with an API key, and GitHub Copilot's token, which the user can enter instead of signing in (D-42). */
export type AiKeyProviderWire = 'anthropic' | 'openai' | 'copilot';
/** (v6) Providers with the user's account (D-42). */
export type AiAccountProviderWire = 'copilot' | 'codex' | 'claude';
/** (v6) The app's `AiAccountView`. */
export interface AiAccountWire {
  readonly status: 'unavailable' | 'signed-out' | 'signing-in' | 'signed-in';
  readonly name: string | null;
  readonly plan: string | null;
  readonly verification: { readonly url: string; readonly code: string | null } | null;
  readonly message: string | null;
}
/** A `@gitedit/ai` `ModelRequest` (plain JSON; checked for size, not shape, by the host). */
export type AiModelRequestWire = Readonly<Record<string, unknown>>;
export interface AiModelInfoWire {
  readonly id: string;
  readonly name: string;
  /** (v6) Every level the model offers, `none` to `ultra` (a `@gitedit/ai` `Effort`). */
  readonly efforts: readonly ('none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra')[];
  readonly images: boolean | null;
  readonly contextWindow: number | null;
  readonly maxOutput: number | null;
  /** (v6) GitHub Copilot's premium request multiplier. */
  readonly multiplier?: number | null;
  /** (v6) The provider marks the model as replaced (Codex: its upgrade is another model). */
  readonly outdated?: boolean;
}
export interface AiConnectionTestWire {
  readonly ok: boolean;
  readonly tools: boolean | null;
  readonly images: boolean | null;
  readonly message: string;
}
export interface AiKeyStateWire {
  readonly status: 'none' | 'stored' | 'session';
  readonly hint: string | null;
}
/** (v5) The app's `McpWindowState`. */
export interface McpWindowStateWire {
  readonly repository: { readonly name: string; readonly absPath: string; readonly docsRoots: readonly string[] };
  readonly access: 'off' | 'read' | 'edit';
  readonly wholeRepository: boolean;
  readonly approvals: readonly string[];
}
/** (v5) The app's `McpRequest`. */
export type McpRequestWire =
  | { readonly kind: 'tool'; readonly client: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  | { readonly kind: 'resources'; readonly client: string }
  | { readonly kind: 'resource'; readonly client: string; readonly path: string };
/** (v5) The app's `McpResponse`. */
export type McpResponseWire =
  | {
      readonly kind: 'tool';
      readonly content: readonly (
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'image'; readonly mediaType: string; readonly data: string }
      )[];
      readonly isError: boolean;
    }
  | { readonly kind: 'resources'; readonly resources: readonly { readonly path: string; readonly title: string; readonly description: string | null }[] }
  | { readonly kind: 'resource'; readonly path: string; readonly text: string };
/** (v5) The app's `McpBackendEvent`. */
export type McpEventWire =
  | { readonly type: 'clients'; readonly clients: readonly { readonly name: string; readonly since: string }[] }
  | { readonly type: 'approval-request'; readonly id: string; readonly client: string }
  | { readonly type: 'approval-cancelled'; readonly id: string };

/** (v4) The git program the host runs ({@link HostApi.gitProgram}). */
export interface GitProgramState {
  /** The git in use; `null` when none was found (`GIT_NOT_FOUND`). */
  readonly inUse: {
    /** Absolute path of the executable. */
    readonly path: string;
    /** `git --version`, e.g. `2.47.1`. */
    readonly version: string;
    /** `chosen`: the program chosen in Settings; `found`: found automatically (PATH, install places); `bundled`: shipped with the app (Q-02). */
    readonly source: 'found' | 'chosen' | 'bundled';
    /** At least `MIN_GIT_VERSION`; older ones fail with `GIT_TOO_OLD`. */
    readonly supported: boolean;
  } | null;
  /** The program chosen in Settings, also while it cannot be used (then `inUse` is the one found automatically); `null` = none. */
  readonly chosenPath: string | null;
}

/** State of one catalogue dictionary ({@link HostApi.dictionaryList}). */
export interface DictionaryState {
  readonly lang: string;
  readonly installed: boolean;
  readonly bundled: boolean;
  /** Download size (both files) from the catalogue. */
  readonly bytes: number;
}

/** An image fetched by {@link HostApi.downloadImage} (v12). */
export interface DownloadedImageWire {
  readonly bytes: Bytes;
  readonly mime: string;
  readonly fileName: string;
  /** Where the image came from in the end (after redirects). */
  readonly url: string;
}

/** Result of checking one external URL ({@link HostApi.checkExternalLinks}); the shape of `@gitedit/checks`' `ExternalLinkResult`. */
export interface ExternalLinkCheck {
  readonly url: string;
  /** `broken`: 404, 410 or an unknown host; `redirect`: a permanent redirect (`location`); `error`: anything else (403, 5xx, TLS, loops). */
  readonly status: 'ok' | 'broken' | 'redirect' | 'timeout' | 'error';
  /** HTTP status of the answer that decided the result (the first permanent redirect for `redirect`). */
  readonly code?: number;
  /** Absolute target of a permanent redirect (the end of the chain of permanent redirects). */
  readonly location?: string;
  /**
   * Set when the link was not checked to the end (always with `status: 'error'`; never cached, never with a
   * `location`): `private-address` = the link, or a redirect it led to (`code`), points to this computer or a private
   * network (loopback, LAN, link-local, unique local, `localhost`, or a name resolving there), which the host never
   * requests; `ignored-domain` = a redirect (`code`) led to a domain on `ignoreDomains`.
   */
  readonly notChecked?: 'private-address' | 'ignored-domain';
  /** ISO time of the check (older when the result came from the cache). */
  readonly checkedAt: string;
}

export interface FolderInspection {
  readonly absPath: string;
  readonly exists: boolean;
  readonly isDirectory: boolean;
  /** `null` if the folder is not inside a git repository (→ offer `git init`). */
  readonly repository: RepoLocation | null;
  /** `owner/name` from the origin remote, else the folder name (Welcome "acme/platform"). */
  readonly displayName: string;
  /**
   * The origin remote's URL without a password, and for http(s) without the user name (NFR-07;
   * `withoutUrlCredentials` of `@gitedit/git/hosts`).
   */
  readonly originUrl: string | null;
  /** Whether `.gitedit/config.yml` exists (with spaces) → skip Setup. */
  readonly hasRepoConfig: boolean;
}

/** Answer to a `credential-request` ({@link HostApi.answerCredentialRequest}). */
export type CredentialAnswer = { readonly value: string } | { readonly accept: boolean } | { readonly cancel: true };

/**
 * Events the host emits to a connected peer. Routing: `fs-events` go to the connection that started the watch,
 * `task-progress` to the connection that started the task, `repo-change` to every connection that opened or used the
 * repository, `credential-request` to the renderer main-thread (`'host'`) connections of the windows that use the
 * repository (every renderer connection when it cannot be attributed, e.g. a clone).
 */
export interface HostEvents extends Record<string, unknown> {
  'fs-events': { readonly watchId: string; readonly repoId: RepoId; readonly events: readonly WatchEvent[] };
  'repo-change': { readonly repoId: RepoId; readonly change: RepoChange };
  'task-progress': {
    readonly taskId: string;
    readonly phase?: string;
    readonly message?: string;
    readonly fraction?: number;
    /** (v2) Units done / total within the phase (objects, files). */
    readonly completed?: number;
    readonly total?: number;
    /** One output line (hook output, git stderr). */
    readonly line?: string;
  };
  /**
   * askpass bridge (IMPLEMENTATION 3.7): git needs a credential or a host-key/passphrase decision. Show an in-app
   * dialog and answer with {@link HostApi.answerCredentialRequest}. Never store the answer in the renderer.
   */
  'credential-request': {
    readonly requestId: string;
    /** `other` (v2): an unrecognized prompt, shown verbatim. */
    readonly kind: 'username' | 'password' | 'passphrase' | 'host-key' | 'other';
    readonly prompt: string;
    readonly host?: string;
    /** (v2) Repository the prompt belongs to; absent for clones. */
    readonly repoId?: RepoId;
    /** (v2) Remote URL of username/password prompts; the known user name of password prompts. */
    readonly url?: string;
    readonly username?: string;
    /** (v2) SSH key file of passphrase prompts; key type and fingerprint of host-key prompts. */
    readonly keyPath?: string;
    readonly keyType?: string;
    readonly fingerprint?: string;
  };
  /** (v2) A `credential-request` was answered on another connection or timed out: close its dialog. */
  'credential-request-closed': { readonly requestId: string };
  /** (v4) The git program changed (chosen in Settings or back to automatic); sent to every renderer main-thread connection. */
  'git-program': GitProgramState;
  /**
   * (v9) Another window wrote or deleted this app data key (`appDataSet`, `appDataDelete`); sent to the renderer
   * main-thread connections of the other windows, so they read it again instead of writing their older copy over it.
   */
  'app-data-changed': { readonly key: string };
  /** (v5) One event of an {@link HostApi.aiStream} request (a `@gitedit/ai` `ModelStreamEvent`). */
  'ai-stream': { readonly streamId: string; readonly event: Readonly<Record<string, unknown>> };
  /** (v6) Progress of an {@link HostApi.aiSignIn} (the download, then the page to open). */
  'ai-account': { readonly signInId: string; readonly account: AiAccountWire };
  /** (v5) MCP clients of this window's repository, and approval requests (FR-AI-36). */
  'mcp-event': McpEventWire;
  /** (v5) A request of an AI tool for this window's repository; answer with {@link HostApi.mcpRespond}. */
  'mcp-request': { readonly requestId: string; readonly request: McpRequestWire };
  /** (v5) The AI tool cancelled the request (or disconnected). */
  'mcp-cancel': { readonly requestId: string };
}

/** What the host may call back on a renderer/worker peer (none besides events). */
export type HostPeerApi = Record<string, never>;

/**
 * (v2) The host connection of the Electron main process (not reachable from renderers): main serves the
 * `gitedit-asset://` protocol from it and registers files the user picked in a native dialog.
 */
export interface HostMainApi extends HostApi {
  /** Reads an asset: `rev` `'worktree'` reads the file system, anything else the blob at that revision. `null` = missing. */
  readAsset(repoId: RepoId, rev: string, path: RelPath): Promise<{ readonly bytes: Bytes; readonly oid: Oid | null } | null>;
  /** Absolute paths the user picked in a native file dialog; only these can be read with {@link HostApi.readPickedFile}. */
  allowPickedFiles(absPaths: readonly string[]): Promise<void>;
  /**
   * Repository folders the user chose in a native dialog or confirmed in main (NFR-07, SEC-02). Host-wide grants: only
   * these can be opened ({@link HostApi.openRepository}), initialized or cloned into; anything else rejects
   * `PERMISSION_DENIED`. A granted folder inside a repository also grants that repository's root (opening the folder
   * opens the root anyway). Resolves with those discovered roots.
   */
  allowRepositoryFolders(absPaths: readonly string[]): Promise<string[]>;
  /**
   * (v4) The git program the user picked in main's native file dialog (`MainApi.chooseGitProgram`). The host checks
   * it before keeping anything: named `git.exe` (Windows) or `git`, runs as git, at least `MIN_GIT_VERSION`; otherwise
   * `GIT_NOT_FOUND` / `GIT_TOO_OLD` and nothing changes. A good one is stored in the host's private store (never in the
   * renderer's app data, so no renderer can make the host run a program) and used from the next git call on, like
   * {@link HostApi.useAutomaticGit}.
   */
  setGitProgram(absPath: string): Promise<GitProgramState>;
  /**
   * (v5) An AI provider's API key, decrypted by main from its keychain-protected store (FR-AI-29), or `null` when
   * none is stored; (v6) one per key provider (D-42). Kept in memory only; renderers never read it (they get
   * {@link HostApi.aiKeyState}). (v11) `origin`: the user saved the OpenAI-compatible key for the endpoint at this
   * origin (`null`: none was entered yet); the host then sends it to no other server. Keys main reads at start come
   * without it and keep the server they were bound to.
   */
  aiUseKey(provider: AiKeyProviderWire, key: string | null, status: 'stored' | 'session', origin?: string | null): Promise<void>;
  /**
   * (v8) The GitHub account the user signed in to with a personal access token (FR-REPO-03), decrypted by main, or
   * `null` when signed out. Kept in memory only: git's HTTPS prompts for github.com are answered with it (git's own
   * credential helpers run first, IMPLEMENTATION 3.7). git hands what the prompt answered to its helpers to keep; the
   * host erases the token from them again (`git credential reject`) once that git command has ended, and erases the
   * previous token when this is called with `null` or another account (it resolves after that), so a sign-out or
   * another account applies to git's next call. Only a token git was handed, and only where the helpers still give it
   * for that login (`git credential fill`): the user's own sign-in in Git Credential Manager stays.
   */
  githubUseAccount(account: { readonly token: string; readonly login: string } | null): Promise<void>;
}

/** (v2) What main serves to the host on the main connection. */
export interface MainForHostApi {
  /** `shell.trashItem` (a utilityProcess has no shell API); backs `fsRemove(…, { toTrash: true })`. */
  trashItem(absPath: string): Promise<void>;
}

/** (v2) Message main sends to the host with the port of its own connection (`parentPort` event `ports[0]`). */
export interface HostMainPortMessage {
  readonly type: 'gitedit:connect-main';
}

/** Version of this contract; bumped on additive changes (see the README, "HostApi changes"). */
export const HOST_API_VERSION = 12;

export type { AccountStatus };
