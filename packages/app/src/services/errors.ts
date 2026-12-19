import { isGitEditError, type ErrorCode } from '@gitedit/platform';
import type { Route, SettingsSection } from '../router';
import type { AppErrorView, KeptStashView } from './types';

/**
 * Error codes → guided actions (IMPLEMENTATION 2.5: "The UI maps each code to a guided action"). Copy is English,
 * kept simple for Lingui extraction later. Colour rule: error text uses `--ge-danger`, warnings `--ge-warning`.
 *
 * Every {@link ErrorCode} has a guide (T23): `GUIDES` is a full `Record<ErrorCode, …>`, so a new code does not compile
 * until it has one, and `test/errors.test.ts` checks each guide's wording and actions. Each surface offers the actions
 * it can run and drops the rest (`noticeFromError`, `gitErrorToast`, the dialogs); `choose-another-name`,
 * `open-config`, `open-repository`, `init-repository` and `reload-page` are hints the surrounding screen already
 * answers (the name field, Welcome, the page's own reload).
 */
export type GuidedActionId =
  | 'retry'
  | 'dismiss'
  | 'open-settings'
  | 'open-changes'
  | 'open-merge'
  | 'pull-then-push'
  | 'start-branch'
  | 'set-upstream'
  | 'sign-in'
  | 'replan'
  | 'reload-page'
  | 'copy-details'
  | 'init-repository'
  | 'open-repository'
  | 'choose-another-name'
  | 'open-config'
  | 'open-worktree'
  | 'copy-commands'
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
  /**
   * `copy-commands`: the terminal commands the action copies. GitEdit.md does not change the user's git settings by
   * itself (Q-19's consent flow is not built), so a guide that needs a setting changed explains it and copies the commands.
   */
  readonly commands?: string;
}

export interface ErrorGuide {
  readonly code: ErrorCode;
  readonly title: string;
  readonly message: string;
  readonly severity: 'warning' | 'error';
  readonly actions: readonly GuidedAction[];
}

/** The commands that give git the user's name and email (GitEdit.md does not change git settings by itself, Q-19). */
export const IDENTITY_COMMANDS = 'git config --global user.name "Your Name"\ngit config --global user.email "you@example.com"';

/** Turns on long paths for git on Windows (`core.longpaths`, Q-19). */
export const LONG_PATHS_COMMAND = 'git config --global core.longpaths true';

/** Sets up Git LFS's filters for the user once Git LFS is installed (Q-19). */
export const LFS_INSTALL_COMMAND = 'git lfs install';

const A = {
  retry: { id: 'retry', label: 'Retry' },
  dismiss: { id: 'dismiss', label: 'Dismiss' },
  settings: { id: 'open-settings', label: 'Open settings' },
  gitSettings: { id: 'open-settings', label: 'Open settings', section: 'git' },
  changes: { id: 'open-changes', label: 'Review changes' },
  merge: { id: 'open-merge', label: 'Open merge' },
  pullPush: { id: 'pull-then-push', label: 'Pull, then push' },
  branch: { id: 'start-branch', label: 'Start a change' },
  upstream: { id: 'set-upstream', label: 'Publish branch' },
  signIn: { id: 'sign-in', label: 'Sign in' },
  // The folder comes from the error (`details.safeDirectory`, see `guidedCommands`): without it the action is left out.
  safeDir: { id: 'copy-commands', label: 'Copy the command' },
  longPaths: { id: 'copy-commands', label: 'Copy the command', commands: LONG_PATHS_COMMAND },
  lfs: { id: 'copy-commands', label: 'Copy the command', commands: LFS_INSTALL_COMMAND },
  replan: { id: 'replan', label: 'Try again' },
  reload: { id: 'reload-page', label: 'Reload page' },
  copy: { id: 'copy-details', label: 'Copy details' },
  init: { id: 'init-repository', label: 'Initialize git here' },
  openRepo: { id: 'open-repository', label: 'Open a repository' },
  rename: { id: 'choose-another-name', label: 'Choose another name' },
  config: { id: 'open-config', label: 'Open config file' },
  worktree: { id: 'open-worktree', label: 'Open that folder' },
  identity: { id: 'copy-commands', label: 'Copy the commands', commands: IDENTITY_COMMANDS },
  defaultBranch: { id: 'switch-default-branch', label: 'Switch to the main branch' },
  publishAgain: { id: 'publish-again', label: 'Publish again' },
  rebaseOnce: { id: 'pull-rebase-once', label: 'Put my commits on top' },
  mergeOnce: { id: 'pull-merge-once', label: 'Merge them' },
  restoreStash: { id: 'restore-stash', label: 'Put my changes back' },
} satisfies Record<string, GuidedAction>;

type GuideSpec = Omit<ErrorGuide, 'code' | 'message'> & { message?: string };

/** Set-aside changes back in the files, the index not updated (B13): the error's own text says where the copy is. */
const STAGING_NOT_RECORDED: GuideSpec = { title: 'Your changes are back', severity: 'warning', actions: [A.changes, A.dismiss] };

/** The web app's git over its size limits (D-60; F58 review part 2): the thrower's sentence says what is too large. */
const WEB_TOO_LARGE: GuideSpec = { title: 'Too large for the browser', severity: 'warning', actions: [A.dismiss] };

/**
 * Guides for one cause of a code, chosen by the error's `details.reason`: the same code can have causes that need
 * different help (git without the user's name and email is `CONFIG_INVALID`, like a broken settings file).
 */
const REASON_GUIDES: Partial<Record<ErrorCode, Readonly<Record<string, GuideSpec>>>> = {
  // Print and export (FR-MD-13): the thrower's sentence says what is too large.
  TOO_LARGE: {
    export: { title: 'Too large to export', severity: 'warning', actions: [A.dismiss] },
    'pack-too-large': WEB_TOO_LARGE,
    'push-too-large': WEB_TOO_LARGE,
    'answer-too-large': WEB_TOO_LARGE,
    // `.gitedit/checks.json` or the project dictionary over a megabyte: the checks do not use such a file, so a change
    // to it from the app is refused (the thrower's sentence says which file and what to do).
    'checks-file-too-large': { title: 'Too large for the checks', severity: 'warning', actions: [A.dismiss] },
  },
  // Set-aside changes back in the files, the index not updated (B13): never "put them back" again, which would fail.
  LOCKED: {
    'staging-not-recorded': STAGING_NOT_RECORDED,
    // The web app's local folder mode (D-61): desktop git holds .git/index.lock, or took it at the same moment.
    'local-git-lock': { title: 'Another program is using git in this folder', severity: 'warning', actions: [A.retry, A.dismiss] },
  },
  // The web app's local folder mode (D-61): git in the browser reads this repository but does not change it yet (the
  // message says why: an index of version 4, a sparse checkout, files marked skip-worktree or assume-unchanged, each
  // named in the thrower's sentence and in `details.problem`); the folder's files can still be edited.
  READ_ONLY: { 'local-git-read-only': { title: 'Commit this folder with your git tool', severity: 'warning', actions: [A.dismiss] } },
  // A merge, rebase or cherry-pick another git program left unfinished in a local folder: the web app has no Merge
  // screen to finish it, so the message says to finish it there.
  OPERATION_IN_PROGRESS: { 'local-operation': { title: 'Another git program has not finished', severity: 'warning', actions: [A.dismiss] } },
  GIT_FAILED: {
    'staging-not-recorded': STAGING_NOT_RECORDED,
    // The web app's git: a tree entry with an empty name, which git refuses too (the thrower's sentence says so).
    // Trying again does not help.
    'empty-tree-name': { title: 'This version has a file with an empty name', severity: 'error', actions: [A.dismiss] },
  },
  // The web app's relay limits connections and data per network (apps/relay): the thrower's sentence says to wait.
  // Without this, the guide of the code is the AI provider's.
  RATE_LIMITED: { relay: { title: 'The connection is limited for now', severity: 'warning', actions: [A.retry, A.dismiss] } },
  CONFIG_INVALID: {
    identity: {
      title: 'Tell git your name and email',
      message:
        'git writes them into every commit. Set them once in a terminal with git config --global user.name "Your Name" and git config --global user.email "you@example.com", then commit again.',
      severity: 'warning',
      actions: [A.identity, A.dismiss],
    },
    // The web app: no terminal and no git config file; the commit form asks for them (GitService.saveIdentity).
    'web-identity': {
      title: 'Tell git your name and email',
      message: 'git writes them into every commit. Enter them above the Commit button, then commit again.',
      severity: 'warning',
      actions: [A.dismiss],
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
    // The web app refused a pull that rebases before changing anything (it cannot stop a rebase halfway): the message
    // names the files; merging instead stops at the conflicts for the merge screen.
    'web-conflict': { title: "Your commits and the remote's overlap", severity: 'warning', actions: [A.mergeOnce, A.changes, A.dismiss] },
  },
  NOT_FOUND: {
    // The web app, offline: a file this switch or pull needs was never downloaded (the message says to connect).
    'not-downloaded': { title: 'Connect to the internet first', severity: 'warning', actions: [A.retry, A.dismiss] },
    'remote-missing': {
      title: 'The remote repository was not found',
      message:
        'It may have been moved, renamed or deleted, or your account cannot see it. Your work is safe on this computer. Check the address of the remote (git remote -v in a terminal).',
      severity: 'error',
      actions: [A.copy],
    },
  },
  PATH_TOO_LONG: {
    'git-long-paths': {
      title: 'A file path is too long',
      message: `Windows limits how long a path can be. Choose a shorter name, or move the repository to a folder with a shorter path. For git, long paths can also be turned on: run ${LONG_PATHS_COMMAND} in a terminal.`,
      severity: 'error',
      actions: [A.longPaths, A.dismiss],
    },
  },
  UNSUPPORTED: {
    // A submodule in Discard: the message names it and says whether the other changes were discarded.
    'linked-repository': { title: 'Discard leaves linked repositories alone', severity: 'warning', actions: [A.dismiss] },
    // The web app's local folder mode (F59): a folder that is no repository, or one the browser cannot read (the
    // message says why: SHA-256, reftable, a split index, a linked worktree, a pack too large).
    'local-folder': { title: 'This folder cannot open in the browser', severity: 'warning', actions: [A.dismiss] },
    // The web app's demo: its repository lives only in the browser, and fetch, pull and push say so.
    demo: { title: 'The demo has nowhere to sync', severity: 'warning', actions: [A.dismiss] },
    // A local folder's fetch, pull and push stay with the user's own git tools (D-61).
    'local-folder-remote': { title: 'Sync this folder with your git tool', severity: 'warning', actions: [A.dismiss] },
    // Git LFS files in a local folder: the browser cannot write or stage them (D-61).
    'local-lfs': { title: 'Git LFS files stay with your git tool', severity: 'warning', actions: [A.dismiss] },
    // Files a .gitattributes filter (git-crypt, working-tree-encoding, ident) changes: git's own tool stages and writes them (D-61).
    'local-filter': { title: 'Your git tool changes these files', severity: 'warning', actions: [A.dismiss] },
    // Symlinks and executable files in a local folder on macOS or Linux: the browser cannot set a file's mode (D-61).
    // Merges, conflicts and stashes in a local folder: not in the browser yet (D-61).
    'local-folder-merge': { title: 'Merge in your git tool for now', severity: 'warning', actions: [A.dismiss] },
    'local-file-mode': { title: 'Symlinks and executable files stay with your git tool', severity: 'warning', actions: [A.dismiss] },
    // "Download a copy" of a local folder: it is on the computer already.
    'local-folder-export': { title: 'This folder is on your computer already', severity: 'warning', actions: [A.dismiss] },
    // The web app in a browser that does not keep the files a site saves (a private window; F58).
    'no-storage': { title: 'This browser cannot keep repositories', severity: 'warning', actions: [A.dismiss] },
    // The web app's merge: a file on one branch where the other has a folder of that name (the message names it).
    'web-file-folder': { title: 'This merge needs the desktop app', severity: 'warning', actions: [A.dismiss] },
  },
  PERMISSION_DENIED: {
    // The web app's local folder mode: the browser asks again after a reload, and the user said no (or was not asked).
    'local-folder-permission': { title: 'The browser may not use this folder', severity: 'warning', actions: [A.retry, A.dismiss] },
  },
};

const GUIDES: Record<ErrorCode, GuideSpec> = {
  LOCKED: {
    title: 'Another tool is using git',
    message: 'Another app holds a git lock. Wait for it to finish, then retry.',
    severity: 'warning',
    actions: [A.retry, A.dismiss],
  },
  OPERATION_IN_PROGRESS: {
    title: 'A merge or rebase is not finished',
    message: 'Finish or cancel the merge, rebase or cherry-pick in the Merge screen first.',
    severity: 'warning',
    actions: [A.merge],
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
    message: 'git could not sign the commit with your key. Check your signing key and its passphrase in your git setup, then try again.',
    severity: 'error',
    actions: [A.retry, A.copy],
  },
  HOOK_FAILED: { title: 'A git hook stopped the commit', severity: 'error', actions: [A.copy, A.retry] },
  DUBIOUS_OWNERSHIP: {
    title: 'git does not trust this folder',
    message:
      "Another user account on this computer owns the folder, so git will not work in it. If you trust it, add it to git's safe folders: run the command in a terminal, then open the folder again.",
    severity: 'error',
    actions: [A.safeDir, A.copy],
  },
  // A name the file system cannot store (the thrower's sentence names it); git's own limit is the `git-long-paths` reason.
  PATH_TOO_LONG: { title: 'A file name or path is too long', severity: 'error', actions: [A.rename, A.copy] },
  LFS_MISSING: {
    title: 'Git LFS is not installed',
    message: `This repository keeps large files with Git LFS. Install Git LFS from git-lfs.com, run ${LFS_INSTALL_COMMAND} once in a terminal, then try again.`,
    severity: 'warning',
    actions: [A.lfs, A.retry],
  },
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
  // The thrower's sentence says what went wrong; a retryable one (an AI provider's hiccup) also gets Retry.
  INTERNAL: { title: 'Something went wrong', severity: 'error', actions: [A.copy] },
  // The thrower's sentence names what is missing or not allowed (an empty commit message, a wrong file kind).
  INVALID_ARGUMENT: { title: 'This cannot be done like that', severity: 'error', actions: [A.dismiss, A.copy] },
  // The thrower's sentence says which file and where (a diagram's XML, a settings file).
  PARSE_ERROR: { title: 'The file content is not valid', severity: 'error', actions: [A.copy] },
  ENCODING_LOSSY: {
    title: 'Some characters cannot be written',
    message: "The file's text encoding cannot hold some of its characters, so it was not written. Remove those characters, then try again.",
    severity: 'warning',
    actions: [A.dismiss, A.copy],
  },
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
  // `GUIDES` has every code, but a code from a newer process (another window, a host of another version) may not.
  const g: GuideSpec =
    (typeof reason === 'string' ? REASON_GUIDES[e.code]?.[reason] : undefined) ?? (GUIDES as Partial<Record<ErrorCode, GuideSpec>>)[e.code] ?? GUIDES.INTERNAL;
  // Changes set aside and kept in a stash entry: putting them back comes first (FR-GIT-04).
  const restore = keptStashOf(e) ? [A.restoreStash] : [];
  // "Something went wrong" that the thrower calls retryable (an AI provider's hiccup) can be tried again.
  const retry = g === GUIDES.INTERNAL && e.retryable ? [A.retry] : [];
  return {
    code: e.code,
    title: g.title,
    message: g.message !== undefined ? g.message + keptStash(e) : e.message,
    severity: g.severity,
    actions: [...restore, ...retry, ...guidedCommands(g.actions, e)],
  };
}

/**
 * Fills in the commands a `copy-commands` action copies when they depend on the error: the folder git does not trust
 * (`details.safeDirectory`, from git's own message). An action whose commands are still unknown is left out, and so is
 * one for a folder whose name a terminal would read as more than text: in double quotes, bash, zsh and PowerShell still
 * expand `$` and backticks, bash `!` and cmd `%` (git's own `%(prefix)/` for network shares aside; such a name may
 * come from another user, which is the dubious-ownership case).
 */
function guidedCommands(actions: readonly GuidedAction[], e: AppErrorView): GuidedAction[] {
  const folder = e.details?.['safeDirectory'];
  return actions.flatMap((a) => {
    if (a.id !== 'copy-commands' || a.commands !== undefined) return [a];
    return e.code === 'DUBIOUS_OWNERSHIP' && typeof folder === 'string' && folder !== '' && !/["$`!%\r\n]/.test(folder.replace(/^%\(prefix\)/, ''))
      ? [{ ...a, commands: `git config --global --add safe.directory "${folder}"` }]
      : [];
  });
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
