import { basename, type Bytes, type RelPath, type RepoId, type TaskContext } from '@gitedit/platform';
import type {
  BranchInfo,
  CheckoutResult,
  CommitOptions,
  CommitResult,
  ConflictEntry,
  DeleteBranchOptions,
  DeleteRemoteBranchResult,
  FetchResult,
  GitIdentity,
  LocalChangesPolicy,
  MergeStartResult,
  MergeTreeResult,
  Oid,
  OperationState,
  PullResult,
  PushResult,
  RepoChange,
  Rev,
  StashEntry,
  TagInfo,
} from '@gitedit/git';
import { isMarkdownPath, nodeIdForPath, type PageReader, type TreeSnapshot } from '@gitedit/workspace';
import type { AppHostApi } from '../../workers/host';
import type { RealContext } from './context';

/**
 * The host's git write, branch, remote, stash and merge calls the git / compare / merge services use (host contract
 * v2, `HostApi` in `@gitedit/platform-electron`). Like {@link AppHostApi} it is a structural copy, because
 * `@gitedit/app` must not import the Electron package; `apps/desktop/src/renderer/contract.ts` checks at compile time
 * that `HostApi` satisfies it. Long calls take a caller-chosen `taskId` and report `task-progress` events.
 */
export interface AppGitHostApi extends AppHostApi {
  gitIdentity(repoId: RepoId): Promise<GitIdentity>;
  /** The web app's repo worker only: saves the name and email for commits where the git config has none (`GitService.saveIdentity`). */
  gitSaveIdentity?(identity: { readonly name: string; readonly email: string }): Promise<void>;
  /** The web app's repo worker only: commits of the current branch no remote has (`GitStateView.unpushed`). */
  gitUnpushed?(repoId: RepoId): Promise<number>;
  /** The web app's repo worker only: the repository with its `.git` as a zip ("Download a copy"). */
  repoExportZip?(repoId: RepoId, signal?: AbortSignal): Promise<{ readonly fileName: string; readonly bytes: Uint8Array }>;
  /** The web app's repo worker only: {@link repoExportZip} of a repository by its path, open or not (the start page). */
  repoExportZipAt?(absPath: string, signal?: AbortSignal): Promise<{ readonly fileName: string; readonly bytes: Uint8Array }>;
  /** The web app's repo worker only: what exists only in this browser of the repository at `absPath` (S2). */
  repoLocalOnly?(absPath: string): Promise<{ readonly commits: number; readonly branches: number; readonly files: number; readonly stashes: number }>;
  /** The web app's repo worker only: removes the repository at `absPath` from this browser (S1). `LOCKED` while open. */
  repoRemove?(absPath: string): Promise<void>;
  gitOperation(repoId: RepoId): Promise<OperationState | null>;
  gitStage(repoId: RepoId, paths: readonly RelPath[]): Promise<void>;
  gitUnstage(repoId: RepoId, paths: readonly RelPath[]): Promise<void>;
  gitDiscard(repoId: RepoId, paths: readonly RelPath[]): Promise<void>;
  gitMergeBase(repoId: RepoId, a: string, b: string): Promise<Oid | null>;
  gitCountCommits(repoId: RepoId, from: string, to: string): Promise<number>;
  gitCommit(repoId: RepoId, taskId: string, o: Omit<CommitOptions, 'signal' | 'onOutput'> & { signal?: AbortSignal }): Promise<CommitResult>;
  gitBranches(repoId: RepoId, o?: { includeRemote?: boolean }): Promise<BranchInfo[]>;
  gitTags(repoId: RepoId): Promise<TagInfo[]>;
  gitCreateBranch(repoId: RepoId, name: string, start?: string): Promise<void>;
  gitDeleteBranch(repoId: RepoId, name: string, o?: DeleteBranchOptions): Promise<void>;
  gitCheckout(repoId: RepoId, taskId: string, target: string, o: { localChanges: LocalChangesPolicy; signal?: AbortSignal }): Promise<CheckoutResult>;
  gitRemotes(repoId: RepoId): Promise<{ name: string; fetchUrl: string; pushUrl: string }[]>;
  gitFetch(repoId: RepoId, taskId: string, o?: { remote?: string; prune?: boolean; signal?: AbortSignal }): Promise<FetchResult>;
  gitPull(
    repoId: RepoId,
    taskId: string,
    o: { strategy: 'merge' | 'rebase' | 'ff-only'; remote?: string; override?: boolean; signal?: AbortSignal },
  ): Promise<PullResult>;
  gitPush(
    repoId: RepoId,
    taskId: string,
    o?: { remote?: string; setUpstream?: boolean; branch?: string; forceWithLease?: boolean; signal?: AbortSignal },
  ): Promise<PushResult>;
  gitDeleteRemoteBranch(repoId: RepoId, taskId: string, name: string, o?: { signal?: AbortSignal }): Promise<DeleteRemoteBranchResult>;
  gitStashPush(repoId: RepoId, message: string, o?: { includeUntracked?: boolean }): Promise<StashEntry | null>;
  gitMergeTree(repoId: RepoId, ours: string, theirs: string): Promise<MergeTreeResult>;
  gitMerge(repoId: RepoId, taskId: string, theirs: string, o?: { message?: string; signal?: AbortSignal }): Promise<MergeStartResult>;
  gitConflicts(repoId: RepoId): Promise<ConflictEntry[]>;
  gitResolve3(repoId: RepoId, path: RelPath, r: { content: Bytes } | { take: 'base' | 'ours' | 'theirs' } | { delete: true }): Promise<void>;
  gitContinueOperation(repoId: RepoId, taskId: string, o?: { message?: string; signal?: AbortSignal }): Promise<CommitResult | null>;
  gitAbortOperation(repoId: RepoId): Promise<void>;
  gitConfig(repoId: RepoId, key: string): Promise<string | null>;
  gitStashes(repoId: RepoId): Promise<StashEntry[]>;
  gitStashApply(repoId: RepoId, oid: Oid): Promise<void>;
  gitStashDrop(repoId: RepoId, oid: Oid): Promise<void>;
  gitRestore(repoId: RepoId, paths: readonly RelPath[], o: { source: Rev; staged?: boolean }): Promise<void>;
  gitRemoteUrl(repoId: RepoId, remote?: string): Promise<string | null>;
  gitRefresh(repoId: RepoId): Promise<RepoChange | null>;
  gitPruneWorktrees(repoId: RepoId): Promise<void>;
  taskCancel(taskId: string): Promise<void>;
}

/** The host connection with its git calls (see {@link AppGitHostApi}). */
export function gitHostOf(ctx: RealContext): AppGitHostApi {
  return ctx.host.remote as AppGitHostApi;
}

/** git's empty tree (diffs from an unborn branch or a root commit). */
export function emptyTreeOid(format: 'sha1' | 'sha256'): string {
  return format === 'sha256' ? '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321' : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
}

/** A host task id that is unique across windows (the host refuses duplicates). */
export function hostTaskId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Host tasks that only talk to the remote ({@link withHostProgress}): they change no file in the working tree and no
 * index entry, so they are not GitEdit's own operations. A file that changes meanwhile (an agent writing an open page
 * during a slow push) is marked "changed outside GitEdit.md" (D-36).
 */
const REMOTE_ONLY_TASKS: ReadonlySet<string> = new Set(['push', 'fetch']);

/**
 * Runs one host task call under a {@link TaskContext}: its `task-progress` events become the task's progress and log
 * lines, and the task's signal cancels it (the RPC forwards the signal; `taskCancel` covers a lost forward). A task that
 * can change the working tree or the index (pull, merge, checkout, commit with its hooks) is one of GitEdit's own
 * operations ({@link RealContext.ownOperation}): pending edits are written first, and the files it changes reload in
 * open pages without "changed outside GitEdit.md" marks (D-36). Push and fetch are not ({@link REMOTE_ONLY_TASKS}).
 */
export async function withHostProgress<T>(
  ctx: RealContext,
  t: TaskContext,
  prefix: string,
  run: (taskId: string, signal: AbortSignal) => Promise<T>,
  o: { readonly phase?: string } = {},
): Promise<T> {
  const taskId = hostTaskId(prefix);
  const off = ctx.host.on('task-progress', (p) => {
    if (p.taskId !== taskId) return;
    if (p.line) t.log(p.line);
    if (p.phase !== undefined || p.message !== undefined || p.fraction !== undefined) {
      t.report({
        ...(p.phase !== undefined || o.phase !== undefined ? { phase: p.phase ?? o.phase } : {}),
        ...(p.message ? { message: p.message } : {}),
        ...(p.fraction !== undefined ? { fraction: p.fraction } : {}),
      });
    }
  });
  const onAbort = () =>
    void gitHostOf(ctx)
      .taskCancel(taskId)
      .catch(() => {});
  t.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const go = () => run(taskId, t.signal);
    return await (REMOTE_ONLY_TASKS.has(prefix) ? go() : ctx.ownOperation(go));
  } finally {
    off();
    t.signal.removeEventListener('abort', onAbort);
  }
}

// --- paths and titles ---------------------------------------------------------------------------------------------

/** Path relative to the docs root (`guides/deploy.md`); paths outside it stay repository-relative. */
export function docsRel(docsRoot: RelPath, path: string): string {
  if (!docsRoot) return path;
  if (path === docsRoot) return '';
  return path.startsWith(`${docsRoot}/`) ? path.slice(docsRoot.length + 1) : path;
}

export function isUnder(root: RelPath, path: string): boolean {
  return root === '' || path === root || path.startsWith(`${root}/`);
}

/** Title of a path from the page tree (pages, folder pages, assets), else derived from the file name. */
export function treeTitle(tree: TreeSnapshot | null, path: RelPath): string | null {
  if (!tree) return null;
  const id = nodeIdForPath(tree, path);
  const n = id ? tree.nodes.get(id) : undefined;
  if (!n) return null;
  // A folder page's node is found by its README path; its title is the page title.
  return n.title || null;
}

export function fileTitle(path: RelPath): string {
  const name = basename(path);
  return isMarkdownPath(path) ? name.replace(/\.(md|markdown)$/i, '') : name;
}

/**
 * Title of a Markdown text that is not in the tree (deleted pages, other revisions): front matter title, H1, file name.
 * Read by the services' parse guard (`ctx.pages`, R3-15, #186): this runs on the main thread, and a page the parser
 * would take long over, or that is beyond its limits, is named by its file name.
 */
export async function markdownTitle(text: string, path: RelPath, pages: Pick<PageReader, 'read'>): Promise<string> {
  try {
    return (await pages.read(text, path)).name || fileTitle(path);
  } catch {
    return fileTitle(path);
  }
}

/** The page an asset belongs to (`deploy.assets/x.png` → `deploy.md`), from the tree or the asset-folder convention. */
export function ownerPageOf(tree: TreeSnapshot | null, path: RelPath): RelPath | null {
  if (isMarkdownPath(path)) return path;
  if (tree) {
    const id = nodeIdForPath(tree, path);
    const n = id ? tree.nodes.get(id) : undefined;
    if (n?.ownerPage) return n.ownerPage;
  }
  const m = /^(.*)\.assets\/[^]*$/.exec(path);
  return m ? `${m[1]}.md` : null;
}

export function shortSha(sha: string | null | undefined): string | null {
  return sha ? sha.slice(0, 7) : null;
}

/** First name for remote branch rows ("Jonas"). */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
