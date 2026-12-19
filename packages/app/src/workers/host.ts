import type {
  Bytes,
  DirEntry,
  Draft,
  DraftSummary,
  FileStat,
  FsCaps,
  PickedFile,
  RelPath,
  RepoId,
  Unsubscribe,
  WatchEvent,
  WriteOptions,
} from '@gitedit/platform';
import type {
  CommitInfo,
  FileChange,
  GitCapabilities,
  GitInstallation,
  LogOptions,
  Oid,
  Page,
  RepoChange,
  RepoLocation,
  RepoSnapshot,
  StatusEntry,
} from '@gitedit/git';
import type { PingApi } from '@gitedit/rpc';
import type { ExternalLinkResult } from '@gitedit/checks';

/**
 * The part of the desktop host API (`HostApi` in `@gitedit/platform-electron/host-api`) the shared app uses: the
 * workspace worker (file system, watcher, git reads, app data, drafts) and the real AppServices on the main thread
 * (folder inspection, init, clone, open/close). `@gitedit/app` must not import `@gitedit/platform-electron`
 * (CONTRIBUTING layering), so the signatures are repeated here structurally; the desktop renderer entry checks at
 * compile time that `HostApi` satisfies {@link AppHostApi} (apps/desktop/src/renderer/contract.ts), so drift fails
 * `pnpm typecheck`. A web shell's repo worker implements the same subset.
 *
 * Every method is async; `Bytes` results are transferred by the host.
 */
export interface AppHostApi extends PingApi {
  // --- repositories ---------------------------------------------------------------------------------------------
  probeGit(): Promise<GitInstallation>;
  /** (host contract v4) The git program in use and the one chosen in Settings (choosing goes through main's dialog). */
  gitProgram(): Promise<HostGitProgram>;
  /** (host contract v4) Forgets the chosen git program; every window gets the new state as `git-program`. */
  useAutomaticGit(): Promise<HostGitProgram>;
  inspectFolder(absPath: string): Promise<HostFolderInspection>;
  initRepository(absPath: string, o?: { initialBranch?: string }): Promise<RepoLocation>;
  cloneRepository(taskId: string, url: string, absDest: string, o?: { signal?: AbortSignal }): Promise<RepoLocation>;
  /**
   * `leftOut` (the web host only): files of the checked-out commit the clone left out because each alone was too large
   * for the browser (D-60). Absent: none.
   */
  openRepository(absRoot: string): Promise<{ repoId: RepoId; location: RepoLocation; caps: GitCapabilities; fsCaps: FsCaps; leftOut?: readonly RelPath[] }>;
  closeRepository(repoId: RepoId): Promise<void>;

  // --- file system ------------------------------------------------------------------------------------------------
  fsStat(repoId: RepoId, path: RelPath): Promise<FileStat | null>;
  fsStatMany(repoId: RepoId, paths: readonly RelPath[]): Promise<(FileStat | null)[]>;
  fsReadFile(repoId: RepoId, path: RelPath, o?: { signal?: AbortSignal }): Promise<Bytes>;
  fsReadMany(repoId: RepoId, paths: readonly RelPath[], o?: { maxBytes?: number; signal?: AbortSignal }): Promise<[RelPath, Bytes][]>;
  fsWriteFile(repoId: RepoId, path: RelPath, bytes: Bytes, o?: Omit<WriteOptions, 'signal'>): Promise<FileStat>;
  fsReadDir(repoId: RepoId, path: RelPath): Promise<DirEntry[]>;
  fsWalk(
    repoId: RepoId,
    path: RelPath,
    o: { cursor: string | null; limit?: number; ignore?: readonly string[] },
  ): Promise<{ paths: RelPath[]; cursor: string | null }>;
  fsMkdir(repoId: RepoId, path: RelPath, o?: { recursive?: boolean }): Promise<void>;
  fsRename(repoId: RepoId, from: RelPath, to: RelPath, o?: { overwrite?: boolean }): Promise<void>;
  fsRemove(repoId: RepoId, path: RelPath, o?: { recursive?: boolean; toTrash?: boolean }): Promise<void>;
  fsTrueCase(repoId: RepoId, path: RelPath): Promise<RelPath | null>;
  /** `gitDir` (host contract v2): also report git-dir events as `.git/...` paths. */
  watchStart(repoId: RepoId, o: { ignore: readonly string[]; gitDir?: boolean }): Promise<{ watchId: string }>;
  watchStop(watchId: string): Promise<void>;

  // --- git reads and index moves (the workspace GitPort) ------------------------------------------------------------
  gitSnapshot(repoId: RepoId): Promise<RepoSnapshot>;
  gitStatus(repoId: RepoId, o?: { pathspec?: readonly RelPath[]; signal?: AbortSignal }): Promise<StatusEntry[]>;
  gitMove(repoId: RepoId, from: RelPath, to: RelPath): Promise<void>;
  gitRecordMoves(repoId: RepoId, moves: readonly { from: RelPath; to: RelPath }[]): Promise<void>;
  gitIndexEntries(
    repoId: RepoId,
    o: { prefix?: RelPath; cursor: string | null; limit?: number },
  ): Promise<{ entries: { path: RelPath; oid: Oid; mode: string; stage: 0 | 1 | 2 | 3 }[]; cursor: string | null }>;
  gitResolve(repoId: RepoId, rev: string): Promise<Oid>;
  gitReadBlob(repoId: RepoId, rev: string, path: RelPath, o?: { filters?: boolean }): Promise<{ oid: Oid; bytes: Bytes }>;
  gitReadBlobs(repoId: RepoId, oids: readonly Oid[], o?: { signal?: AbortSignal }): Promise<[Oid, Bytes][]>;
  gitLog(repoId: RepoId, o: Omit<LogOptions, 'signal'> & { signal?: AbortSignal }): Promise<Page<CommitInfo>>;
  gitDiffTrees(
    repoId: RepoId,
    a: string,
    b: string,
    o?: { pathspec?: readonly RelPath[]; renames?: boolean; numstat?: boolean; signal?: AbortSignal },
  ): Promise<FileChange[]>;
  /**
   * (host contract v10) The length of the conflict markers git writes into each of `paths`, for the paths with a
   * `conflict-marker-size` attribute (`Repo.conflictMarkerSizes`: one `git check-attr` per batch, cached by the host);
   * a path without the attribute is left out, so the caller infers the length from the text (FR-GIT-07, FR-CHECK-18).
   */
  gitConflictMarkerSizes(repoId: RepoId, paths: readonly RelPath[], o?: { signal?: AbortSignal }): Promise<[RelPath, number][]>;

  // --- app data (never inside a repository) ---------------------------------------------------------------------------
  appDataGet(key: string): Promise<unknown>;
  appDataSet(key: string, value: unknown): Promise<void>;
  appDataDelete(key: string): Promise<void>;
  appDataKeys(prefix?: string): Promise<string[]>;
  draftGet(repoId: RepoId, path: RelPath): Promise<Draft | undefined>;
  draftPut(draft: Draft): Promise<void>;
  draftDelete(repoId: RepoId, path: RelPath): Promise<void>;
  draftList(repoId?: RepoId): Promise<DraftSummary[]>;
  readPickedFile(file: PickedFile): Promise<Bytes>;

  // --- checks (host contract v3; D-33, FR-CHECK-11, FR-CHECK-13) -------------------------------------------------------
  /** Every catalogue dictionary with its state (`bundled`: English (US), built in and always installed). */
  dictionaryList(): Promise<HostDictionaryState[]>;
  /** Pinned download + SHA-256 check; `NETWORK`, `CONFLICT` (checksum), `CANCELLED`; progress as `task-progress`. */
  dictionaryInstall(lang: string, taskId: string, signal?: AbortSignal): Promise<void>;
  dictionaryRemove(lang: string): Promise<void>;
  /** The files of a downloaded dictionary (verified); `NOT_FOUND` when missing or damaged. */
  dictionaryRead(lang: string): Promise<{ aff: Bytes; dic: Bytes }>;
  /** Opt-in external link check (≤ 2000 http(s) URLs; ignored domains are skipped); progress as `task-progress`. */
  checkExternalLinks(
    urls: readonly string[],
    o: { ignoreDomains: readonly string[]; timeoutSeconds: number; cacheHours: number },
    taskId: string,
    signal?: AbortSignal,
  ): Promise<ExternalLinkResult[]>;

  // --- assets (host contract v12; F15, FR-ASSET-01) -------------------------------------------------------------------
  /**
   * "Download into repo": the image at an `http(s)` address (public websites only, at most 25 MB; `mime` and the
   * file name's extension come from the bytes). `PERMISSION_DENIED`, `INVALID_ARGUMENT`, `NETWORK`, `TIMEOUT`,
   * `CANCELLED`.
   */
  downloadImage(url: string, signal?: AbortSignal): Promise<HostDownloadedImage>;
}

/** `DownloadedImageWire` of the host contract. */
export interface HostDownloadedImage {
  readonly bytes: Bytes;
  readonly mime: string;
  readonly fileName: string;
  readonly url: string;
}

/** `DictionaryState` of the host contract. */
export interface HostDictionaryState {
  readonly lang: string;
  readonly installed: boolean;
  readonly bundled: boolean;
  readonly bytes: number;
}

/** `GitProgramState` of the host contract (the app's `GitProgramView`). */
export interface HostGitProgram {
  readonly inUse: {
    readonly path: string;
    readonly version: string;
    readonly source: 'found' | 'chosen' | 'bundled';
    readonly supported: boolean;
  } | null;
  readonly chosenPath: string | null;
}

/** `FolderInspection` of the host contract. */
export interface HostFolderInspection {
  readonly absPath: string;
  readonly exists: boolean;
  readonly isDirectory: boolean;
  readonly repository: RepoLocation | null;
  readonly displayName: string;
  readonly originUrl: string | null;
  readonly hasRepoConfig: boolean;
}

/** Events the host pushes to a connected peer (`HostEvents` of the host contract). */
export interface AppHostEvents extends Record<string, unknown> {
  'fs-events': { readonly watchId: string; readonly repoId: RepoId; readonly events: readonly WatchEvent[] };
  'repo-change': { readonly repoId: RepoId; readonly change: RepoChange };
  'task-progress': {
    readonly taskId: string;
    readonly phase?: string;
    readonly message?: string;
    readonly fraction?: number;
    /** Units done / total within the phase (bytes of a dictionary download, URLs of a link check). */
    readonly completed?: number;
    readonly total?: number;
    readonly line?: string;
  };
  /** (host contract v4) The git program changed (to every renderer main-thread connection). */
  'git-program': HostGitProgram;
  /** (host contract v9) Another window wrote or deleted this app data key: read it again. */
  'app-data-changed': { readonly key: string };
}

/**
 * A connection to the host as the app uses it: the RPC proxy (`Rpc.remote`) plus host events. Structurally an
 * `Rpc<HostApi, HostEvents>` from `@gitedit/rpc`.
 */
export interface AppHostClient {
  readonly remote: AppHostApi;
  on<K extends keyof AppHostEvents & string>(event: K, listener: (payload: AppHostEvents[K]) => void): Unsubscribe;
  /**
   * After the connection reached a restarted host (desktop, B3: `@gitedit/rpc`'s `SwitchableRpc`), which has none of the
   * watches of the one before. Absent where the host is never restarted.
   */
  onReconnect?(listener: () => void): Unsubscribe;
}
