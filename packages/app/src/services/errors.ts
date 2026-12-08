import { isGitEditError, type ErrorCode } from '@gitedit/platform';
import type { Route, SettingsSection } from '../router';
import type { AppErrorView, KeptStashView } from './types';

/**
 * Error codes → guided actions (IMPLEMENTATION 2.5: "The UI maps each code to a guided action"). Copy is English,
 * kept simple for Lingui extraction later. Colour rule: error text uses `--ge-danger`, warnings `--ge-warning`.
 */
export type GuidedActionId =
  | 'retry'
  | 'dismiss'
  | 'open-settings'
  | 'open-changes'
  | 'open-merge'
  | 'abort-operation'
  | 'pull-then-push'
  | 'start-branch'
  | 'set-upstream'
  | 'sign-in'
  | 'fix-safe-directory'
  | 'fix-long-paths'
  | 'install-lfs'
  | 'replan'
  | 'reload-page'
  | 'copy-details'
  | 'init-repository'
  | 'open-repository'
  | 'choose-another-name'
  | 'open-config'
  | 'open-worktree'
  | 'copy-identity-commands'
  | 'switch-default-branch'
  | 'publish-again'
  | 'pull-rebase-once'
  | 'pull-merge-once'
  | 'restore-stash';

export interface GuidedAction {
  readonly id: GuidedActionId;
  readonly label: string;
  /** `open-settings`: the Settings section that fixes the problem (the Git section for `GIT_NOT_FOUND`, `GIT_TOO_OLD`). */
  readonly section?: SettingsSection;
}

export interface ErrorGuide {
  readonly code: ErrorCode;
  readonly title: string;
  readonly message: string;
  readonly severity: 'warning' | 'error';
  readonly actions: readonly GuidedAction[];
}

const A = {
  retry: { id: 'retry', label: 'Retry' },
  dismiss: { id: 'dismiss', label: 'Dismiss' },
  settings: { id: 'open-settings', label: 'Open settings' },
  gitSettings: { id: 'open-settings', label: 'Open settings', section: 'git' },
  changes: { id: 'open-changes', label: 'Review changes' },
  merge: { id: 'open-merge', label: 'Open merge' },
  abort: { id: 'abort-operation', label: 'Abort it' },
  pullPush: { id: 'pull-then-push', label: 'Pull, then push' },
  branch: { id: 'start-branch', label: 'Start a change' },
  upstream: { id: 'set-upstream', label: 'Publish branch' },
  signIn: { id: 'sign-in', label: 'Sign in' },
  safeDir: { id: 'fix-safe-directory', label: 'Trust this folder' },
  longPaths: { id: 'fix-long-paths', label: 'Enable long paths' },
  lfs: { id: 'install-lfs', label: 'Set up Git LFS' },
  replan: { id: 'replan', label: 'Try again' },
  reload: { id: 'reload-page', label: 'Reload page' },
  copy: { id: 'copy-details', label: 'Copy details' },
  init: { id: 'init-repository', label: 'Initialize git here' },
  openRepo: { id: 'open-repository', label: 'Open a repository' },
  rename: { id: 'choose-another-name', label: 'Choose another name' },
  config: { id: 'open-config', label: 'Open config file' },
  worktree: { id: 'open-worktree', label: 'Open that folder' },
  identity: { id: 'copy-identity-commands', label: 'Copy the commands' },
  defaultBranch: { id: 'switch-default-branch', label: 'Switch to the main branch' },
  publishAgain: { id: 'publish-again', label: 'Publish again' },
  rebaseOnce: { id: 'pull-rebase-once', label: 'Put my commits on top' },
  mergeOnce: { id: 'pull-merge-once', label: 'Merge them' },
  restoreStash: { id: 'restore-stash', label: 'Put my changes back' },
} satisfies Record<string, GuidedAction>;

type GuideSpec = Omit<ErrorGuide, 'code' | 'message'> & { message?: string };

/** The commands that give git the user's name and email (GitEdit.md does not change git settings by itself, Q-19). */
export const IDENTITY_COMMANDS = 'git config --global user.name "Your Name"\ngit config --global user.email "you@example.com"';

/**
 * Guides for one cause of a code, chosen by the error's `details.reason`: the same code can have causes that need
 * different help (git without the user's name and email is `CONFIG_INVALID`, like a broken settings file).
 */
const STAGING_NOT_RECORDED: GuideSpec = {
  title: 'Your changes are back',
  message:
    'Another app kept git busy, so git may not show which of your set-aside changes were staged or in conflict. Your files have all of them, and they are also kept in the stash.',
  severity: 'warning',
  actions: [A.changes, A.dismiss],
};

const REASON_GUIDES: Partial<Record<ErrorCode, Readonly<Record<string, GuideSpec>>>> = {
  // Print and export (FR-MD-13): the thrower's sentence says what is too large.
  TOO_LARGE: { export: { title: 'Too large to export', severity: 'warning', actions: [A.dismiss] } },
  // Set-aside changes back in the files, the index not updated (B13): never "put them back" again, which would fail.
  LOCKED: { 'staging-not-recorded': STAGING_NOT_RECORDED },
  GIT_FAILED: { 'staging-not-recorded': STAGING_NOT_RECORDED },
  CONFIG_INVALID: {
    identity: {
      title: 'Tell git your name and email',
      message:
        'git writes them into every commit. Set them once in a terminal with git config --global user.name "Your Name" and git config --global user.email "you@example.com", then commit again.',
      severity: 'warning',
      actions: [A.identity, A.dismiss],
    },
  },
  NO_UPSTREAM: {
    // A folder made a repository with `git init`: publishing cannot work either.
    'no-remote': {
      title: 'This repository is not connected to a remote',
      message:
        'Its commits stay on this computer. To share them, connect it to a remote in a terminal (git remote add origin followed by the address), then publish the branch.',
      severity: 'warning',
      actions: [A.dismiss],
    },
    // The upstream was deleted on the remote, as GitHub does after merging a pull request: publishing it would bring
    // it back, so that comes second.
    gone: {
      title: 'This branch was deleted on the remote',
      message:
        'Probably because its pull request was merged. Switch to the main branch, then delete this branch in the branch menu. To keep working on it, publish it again.',
      severity: 'warning',
      actions: [A.defaultBranch, A.publishAgain, A.dismiss],
    },
  },
  NON_FAST_FORWARD: {
    // The user's pull.ff=only on a branch that diverged: pulling again fails the same way (Q-18).
    'ff-only': {
      title: 'Both sides have new commits',
      message:
        "Your git settings only allow fast-forward pulls, and both this branch and the remote have new commits. Put your commits on top of the remote's this once, or merge the two.",
      severity: 'warning',
      actions: [A.rebaseOnce, A.mergeOnce, A.dismiss],
    },
  },
  MERGE_CONFLICT: {
    // Edits a pull or a stash could not put back cleanly, with no merge in progress: the message names the files that
    // still have both versions; they are sorted out in the page, not in the merge screen.
    overlap: { title: 'Sort out the overlapping changes first', severity: 'warning', actions: [A.changes, A.dismiss] },
  },
  NOT_FOUND: {
    'remote-missing': {
      title: 'The remote repository was not found',
      message:
        'It may have been moved, renamed or deleted, or your account cannot see it. Your work is safe on this computer. Check the address of the remote (git remote -v in a terminal).',
      severity: 'error',
      actions: [A.copy],
    },
  },
  UNSUPPORTED: {
    // A submodule in Discard: the message names it and says whether the other changes were discarded.
    'linked-repository': { title: 'Discard leaves linked repositories alone', severity: 'warning', actions: [A.dismiss] },
  },
};

const GUIDES: Partial<Record<ErrorCode, GuideSpec>> = {
  LOCKED: {
    title: 'Another tool is using git',
    message: 'Another app holds a git lock. Wait for it to finish, then retry.',
    severity: 'warning',
    actions: [A.retry, A.dismiss],
  },
  OPERATION_IN_PROGRESS: {
    title: 'An operation is in progress',
    message: 'Finish or abort the merge, rebase or cherry-pick first.',
    severity: 'warning',
    actions: [A.merge, A.abort],
  },
  NON_FAST_FORWARD: { title: 'The remote has new commits', message: 'Pull the new commits, then push again.', severity: 'warning', actions: [A.pullPush] },
  NO_UPSTREAM: { title: 'This branch is not on the remote yet', severity: 'warning', actions: [A.upstream] },
  PROTECTED_BRANCH: {
    title: 'This branch is protected',
    message: 'Start a change on a new branch and open a pull request.',
    severity: 'warning',
    actions: [A.branch],
  },
  AUTH_REQUIRED: { title: 'Sign-in needed', message: 'git needs credentials for this remote.', severity: 'error', actions: [A.signIn, A.retry] },
  AUTH_FAILED: { title: 'Sign-in failed', severity: 'error', actions: [A.signIn, A.retry] },
  SIGNING_FAILED: {
    title: 'Commit signing failed',
    message: 'git could not sign the commit. A GUI pinentry may be required.',
    severity: 'error',
    actions: [A.retry, A.copy],
  },
  HOOK_FAILED: { title: 'A git hook stopped the commit', severity: 'error', actions: [A.copy, A.retry] },
  DUBIOUS_OWNERSHIP: {
    title: 'git does not trust this folder',
    message: 'The folder belongs to another user. You can mark it as safe.',
    severity: 'error',
    actions: [A.safeDir],
  },
  PATH_TOO_LONG: { title: 'Path too long for Windows', message: 'Enable long paths for this repository.', severity: 'error', actions: [A.longPaths] },
  LFS_MISSING: { title: 'Git LFS is not set up', severity: 'warning', actions: [A.lfs] },
  GIT_NOT_FOUND: { title: 'git is not installed', message: 'Install git or set its path in settings.', severity: 'error', actions: [A.gitSettings] },
  GIT_TOO_OLD: { title: 'git is too old', message: 'GitEdit.md needs git 2.39 or newer.', severity: 'error', actions: [A.gitSettings] },
  NETWORK: { title: 'No connection', message: 'The remote could not be reached. Your work is safe locally.', severity: 'warning', actions: [A.retry] },
  // AI providers (FR-AI-33): the thrower's sentence names the provider.
  RATE_LIMITED: { title: 'The AI provider is busy', severity: 'warning', actions: [A.retry] },
  TOO_LARGE: { title: 'Too long for the model', severity: 'warning', actions: [A.dismiss] },
  CONFLICT: { title: 'The file changed on disk', severity: 'warning', actions: [A.reload] },
  STALE_PLAN: { title: 'Files changed in the meantime', message: 'The change was planned against older files.', severity: 'warning', actions: [A.replan] },
  MERGE_CONFLICT: { title: 'There are conflicts', severity: 'warning', actions: [A.merge] },
  // The thrower's sentence says what to do: it differs (commit or set aside before a switch; stage or revert the
  // pages edited while a pull is stopped, which cannot be committed or set aside then; move restored new files).
  DIRTY_WORKTREE: { title: 'You have local changes', severity: 'warning', actions: [A.changes] },
  NOTHING_TO_COMMIT: { title: 'Nothing to commit', message: 'Stage a change first.', severity: 'warning', actions: [A.changes] },
  CANCELLED: { title: 'Cancelled', severity: 'warning', actions: [] },
  // Codes the git, workspace and platform packages throw that had no guide yet (wfB reports). Without `message`,
  // the thrower's sentence is shown (it names the branch, path or setting).
  NOT_A_REPOSITORY: {
    title: 'This folder is not a git repository',
    message: 'GitEdit.md works on git repositories. You can turn this folder into one.',
    severity: 'warning',
    actions: [A.init, A.dismiss],
  },
  NO_REPOSITORY: { title: 'No repository is open', severity: 'warning', actions: [A.openRepo] },
  BRANCH_EXISTS: { title: 'That branch already exists', severity: 'warning', actions: [A.rename] },
  // `details.worktreePath`: the folder (git worktree) that has the branch checked out.
  BRANCH_IN_WORKTREE: { title: 'This branch is open in another folder', severity: 'warning', actions: [A.worktree] },
  INVALID_REF: { title: 'That branch or commit does not exist', severity: 'warning', actions: [A.dismiss] },
  CONFIG_INVALID: {
    title: 'The repository settings have a problem',
    message: '.gitedit/config.yml could not be read. GitEdit.md uses the defaults until it is fixed.',
    severity: 'warning',
    actions: [A.config, A.dismiss],
  },
  REMOTE_REJECTED: { title: 'The remote refused the push', severity: 'error', actions: [A.branch, A.copy] },
  GIT_FAILED: { title: 'git reported an error', severity: 'error', actions: [A.retry, A.copy] },
  NOT_FOUND: { title: 'Not found', severity: 'warning', actions: [A.dismiss] },
  ALREADY_EXISTS: { title: 'That name is taken', severity: 'warning', actions: [A.rename] },
  CASE_CLASH: {
    title: 'Two names differ only in case',
    message: 'Windows and macOS treat them as the same file. Choose a name that differs in more than case.',
    severity: 'warning',
    actions: [A.rename],
  },
  INVALID_PATH: { title: 'That name cannot be used', severity: 'warning', actions: [A.rename] },
  OUTSIDE_WORKSPACE: {
    title: 'Outside the repository',
    message: 'GitEdit.md only changes files inside the open repository.',
    severity: 'error',
    actions: [A.dismiss],
  },
  PERMISSION_DENIED: { title: 'Not allowed', severity: 'error', actions: [A.copy] },
  READ_ONLY: { title: 'This page is read-only', severity: 'warning', actions: [A.dismiss] },
  ENCODING_UNSUPPORTED: {
    title: 'This file cannot be edited',
    message: 'It is not UTF-8 or UTF-16 text, so GitEdit.md shows it read-only.',
    severity: 'warning',
    actions: [A.dismiss],
  },
  IO_ERROR: {
    title: 'The file could not be written',
    message: 'Another program may be using it. Try again in a moment.',
    severity: 'warning',
    actions: [A.retry],
  },
  UNSUPPORTED: { title: 'Not available yet', severity: 'warning', actions: [A.dismiss] },
  NOT_IMPLEMENTED: { title: 'Not available yet', severity: 'warning', actions: [A.dismiss] },
  TIMEOUT: { title: 'This took too long', severity: 'warning', actions: [A.retry] },
  RPC_TIMEOUT: { title: 'The app did not answer in time', severity: 'warning', actions: [A.retry, A.copy] },
  RPC_CLOSED: {
    title: 'A background process stopped',
    // B3: the desktop app starts its host process again and the window reconnects; what ran at that moment failed.
    message: 'GitEdit.md starts it again on its own. Try again in a moment; if it keeps failing, reload the window.',
    severity: 'error',
    actions: [A.retry, A.reload, A.copy],
  },
};

export function toAppErrorView(err: unknown): AppErrorView {
  if (isGitEditError(err)) {
    const view: { -readonly [K in keyof AppErrorView]: AppErrorView[K] } = { code: err.code, message: err.message, retryable: err.retryable };
    if (err.details) view.details = err.details;
    return view;
  }
  return { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err), retryable: false };
}

export function describeError(err: unknown): ErrorGuide {
  const e = toAppErrorView(err);
  const reason = e.details?.['reason'];
  const g = (typeof reason === 'string' ? REASON_GUIDES[e.code]?.[reason] : undefined) ?? GUIDES[e.code];
  // Changes set aside and kept in a stash entry: putting them back comes first (FR-GIT-04).
  const restore = keptStashOf(e) ? [A.restoreStash] : [];
  if (!g)
    return {
      code: e.code,
      title: 'Something went wrong',
      message: e.message,
      severity: 'error',
      actions: [...restore, ...(e.retryable ? [A.retry, A.copy] : [A.copy])],
    };
  return {
    code: e.code,
    title: g.title,
    message: g.message !== undefined ? g.message + keptStash(e) : e.message,
    severity: g.severity,
    actions: [...restore, ...g.actions],
  };
}

/**
 * The stash entry that keeps the changes a switch or merge set aside and could not put back (`details.stash`, FR-GIT-04),
 * or `null`. The guided action `restore-stash` puts them back with `git.putBackSetAside`.
 */
export function keptStashOf(err: unknown): KeptStashView | null {
  const details = isGitEditError(err) ? err.details : typeof err === 'object' && err !== null ? (err as Partial<AppErrorView>).details : undefined;
  const stash = details?.['stash'];
  if (typeof stash !== 'object' || stash === null) return null;
  const { oid, message } = stash as { readonly oid?: unknown; readonly message?: unknown };
  if (typeof oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return null;
  return typeof message === 'string' ? { oid, message } : { oid };
}

/**
 * Where the changes are when a switch or merge set them aside and could not put them back (`details.stash`, FR-GIT-04):
 * the thrower's message says it too, but a guide's own text replaces that message.
 */
function keptStash(e: AppErrorView): string {
  const message = keptStashOf(e)?.message;
  return message !== undefined ? ` Your local changes were set aside as "${message}" and are kept there.` : '';
}

/**
 * Where an `open-settings` guided action goes: Settings at the action's section (the Git section for a missing or too
 * old git), else Settings as it opens. Use it for the action's handler: `navigate(settingsRouteFor(describeError(err)))`.
 */
export function settingsRouteFor(guide: Pick<ErrorGuide, 'actions'>): Route {
  const section = guide.actions.find((a) => a.id === 'open-settings')?.section;
  return section ? { screen: 'settings', section } : { screen: 'settings' };
}
