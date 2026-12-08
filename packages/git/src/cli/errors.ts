import { GitEditError, type ErrorCode } from '@gitedit/platform';
import { trimText } from './util';

/** A remote whose repository does not exist (a folder renamed, a repository deleted or out of the account's sight). */
const REMOTE_MISSING = /does not appear to be a git repository|Repository not found|repository '[^']*' not found/i;

/**
 * Failure classification (IMPLEMENTATION 2.5, 3.7). Order matters: the first matching rule wins, so specific causes
 * (locks, ownership, long paths) come before generic ones (network, refs).
 */
const RULES: readonly [ErrorCode, RegExp][] = [
  // Only EEXIST means another process holds the lock; "Invalid argument" etc. are not locks (see isLockHeld).
  ['LOCKED', /Unable to create '[^']*\.lock': File exists|Another git process seems to be running/i],
  // A ref the file system cannot store (Windows: `"`, `<`, `|`, ...) or a folder/file clash (branch `a` blocks `a/b`).
  [
    'INVALID_REF',
    /cannot lock ref '[^']*': Unable to create '[^']*\.lock': (?:Invalid argument|No such file or directory)|cannot lock ref '[^']*': '[^']*' exists; cannot create/i,
  ],
  ['DUBIOUS_OWNERSHIP', /detected dubious ownership|unsafe repository \(/i],
  ['PATH_TOO_LONG', /Filename too long|File name too long|path too long/i],
  // A branch checked out in another worktree: `switch` ("is already used by worktree at" since git 2.42, before
  // "is already checked out at"), `branch -d` ("cannot delete branch 'x' used by worktree at" / "checked out at").
  ['BRANCH_IN_WORKTREE', /'[^']+' (?:is already )?(?:used by worktree|checked out) at '[^']+'/i],
  ['NOT_A_REPOSITORY', /not a git repository|this operation must be run in a work tree/i],
  ['LFS_MISSING', /git-lfs[^\n]*(?:command not found|not found|is not recognized)|This repository is configured for Git LFS but 'git-lfs' was not found/i],
  [
    'SIGNING_FAILED',
    /gpg failed to sign|failed to sign the data|error: (?:gpg|ssh-keygen|gpgsm)[^\n]*sign|signing failed|Couldn't (?:load|find) (?:public )?key|error: Load key|user\.signingkey or gpg\.ssh\.defaultKeyCommand needs to be configured|user\.signingKey needs to be set/i,
  ],
  [
    'AUTH_REQUIRED',
    /terminal prompts disabled|could not read (?:Username|Password)|Authentication required|no askpass program|Device not configured|askpass:.*(?:cancel|refused)/i,
  ],
  [
    'AUTH_FAILED',
    /Authentication failed|Invalid username or (?:password|token)|HTTP Basic: Access denied|Permission denied \((?:publickey|password|keyboard-interactive)[^)]*\)|Host key verification failed|The requested URL returned error: 40[13]|Bad credentials/i,
  ],
  [
    'OPERATION_IN_PROGRESS',
    /You have not concluded your (?:merge|cherry-pick|revert)|(?:MERGE_HEAD|CHERRY_PICK_HEAD) exists|already a rebase-(?:merge|apply) directory|is already in progress|you need to resolve your current index first|in the middle of (?:a|an) (?:am|rebase|merge)/i,
  ],
  [
    'NON_FAST_FORWARD',
    /\[rejected\][^\n]*\((?:non-fast-forward|fetch first|stale info)\)|Updates were rejected because|Not possible to fast-forward|non-fast-forward|Diverging branches can't be fast-forwarded/i,
  ],
  ['PROTECTED_BRANCH', /protected branch|GH006|GH013/i],
  // The remote repository itself is gone (moved, renamed, deleted, or not visible to this account): not the network.
  ['NOT_FOUND', REMOTE_MISSING],
  ['REMOTE_REJECTED', /\[remote rejected\]|pre-receive hook declined|remote: error:/i],
  [
    'DIRTY_WORKTREE',
    /Your local changes to the following files would be overwritten|untracked working tree files would be (?:overwritten|removed)|Please commit your changes or stash them|You have unstaged changes|Your index contains uncommitted changes|cannot (?:pull|rebase) with rebase: You have unstaged changes|would be overwritten by (?:checkout|merge)/i,
  ],
  [
    'MERGE_CONFLICT',
    /CONFLICT \(|Automatic merge failed|could not apply [0-9a-f]+|Merge conflict in|Committing is not possible because you have unmerged files|needs merge|unmerged files|fix conflicts and then/i,
  ],
  [
    'NO_UPSTREAM',
    /There is no tracking information for the current branch|has no upstream branch|no upstream configured|does not point to a branch|no such ref was fetched/i,
  ],
  ['BRANCH_EXISTS', /a branch named '[^']*' already exists|already exists\.?$/im],
  ['NOTHING_TO_COMMIT', /nothing to commit|no changes added to commit|nothing added to commit/i],
  [
    'NETWORK',
    /Could not resolve host|Connection (?:timed out|refused|reset)|Failed to connect|Network is unreachable|Operation timed out|RPC failed|early EOF|unable to access '[^']*': (?!The requested URL returned error: 40[13])|Could not read from remote repository|Connection closed by|kex_exchange_identification|SSL certificate problem|schannel:|gnutls_handshake/i,
  ],
  [
    'INVALID_REF',
    /is not a valid (?:branch|ref|tag) name|not a valid object name|unknown revision|invalid reference|bad revision|ambiguous argument|Needed a single revision|did not match any file\(s\) known to git|not a commit|couldn't find remote ref|invalid upstream|Not a valid ref/i,
  ],
  [
    'NOT_FOUND',
    /pathspec '[^']*' did not match|does not exist in '|exists on disk, but not in|No such file or directory|not under version control|bad source/i,
  ],
];

/**
 * Maps a failed git invocation to an {@link ErrorCode} (e.g. `index.lock` → `LOCKED`, "dubious ownership" →
 * `DUBIOUS_OWNERSHIP`, "Filename too long" → `PATH_TOO_LONG`, "Authentication failed" → `AUTH_FAILED`,
 * "non-fast-forward" / "fetch first" → `NON_FAST_FORWARD`, "gpg failed to sign" → `SIGNING_FAILED`). Hook failures
 * are recognized by the caller from trace2 events (`HOOK_FAILED`). Falls back to `GIT_FAILED`. Pass stdout appended
 * to stderr where git prints the reason on stdout (`commit`: "nothing to commit").
 */
export function classifyGitFailure(stderr: string, exitCode: number, args: readonly string[]): ErrorCode {
  void exitCode;
  const sub = subcommand(args);
  for (const [code, re] of RULES) {
    if (!re.test(stderr)) continue;
    // "already exists" is only a branch conflict for branch-creating commands.
    if (code === 'BRANCH_EXISTS' && !/^(branch|switch|checkout|worktree)$/.test(sub) && !/a branch named/.test(stderr)) continue;
    if (code === 'NOT_FOUND' && sub === 'clone') continue;
    return code;
  }
  if (sub === 'commit' && /empty commit message/i.test(stderr)) return 'INVALID_ARGUMENT';
  if (IDENTITY_MISSING.test(stderr)) return 'CONFIG_INVALID';
  return 'GIT_FAILED';
}

/** git does not know the user's name or email (`user.name`, `user.email`): `CONFIG_INVALID` with `details.reason: 'identity'`. */
const IDENTITY_MISSING =
  /Please tell me who you are|Author identity unknown|Committer identity unknown|empty ident name|unable to auto-detect email|auto-detection is disabled/i;

/** The git subcommand in an argument list (skips `-c k=v` and global flags). */
export function subcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-c' || a === '-C') {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return a;
  }
  return '';
}

const MESSAGES: Partial<Record<ErrorCode, string>> = {
  LOCKED: 'Another git program is using this repository right now. Try again in a moment.',
  DUBIOUS_OWNERSHIP: 'git does not trust this folder because it belongs to another user. It can be added to safe.directory.',
  PATH_TOO_LONG: 'A file path is too long for this system. Enabling core.longpaths can fix this.',
  NOT_A_REPOSITORY: 'This folder is not a git repository.',
  LFS_MISSING: 'This repository uses Git LFS, but git-lfs is not installed.',
  SIGNING_FAILED: 'git could not sign the commit. Check your signing key; GPG may need a graphical pinentry.',
  AUTH_REQUIRED: 'The remote needs you to sign in.',
  AUTH_FAILED: 'The remote rejected the credentials.',
  OPERATION_IN_PROGRESS: 'Another git operation (merge, rebase or cherry-pick) is in progress. Finish or abort it first.',
  NON_FAST_FORWARD: 'The remote has changes you do not have yet. Pull first, then try again.',
  PROTECTED_BRANCH: 'The remote does not allow pushing to this branch.',
  REMOTE_REJECTED: 'The remote rejected the update.',
  DIRTY_WORKTREE: 'You have local changes that would be overwritten. Commit or set them aside first.',
  MERGE_CONFLICT: 'There are merge conflicts to resolve.',
  NO_UPSTREAM: 'This branch has no upstream branch on the remote yet.',
  BRANCH_EXISTS: 'A branch with this name already exists.',
  BRANCH_IN_WORKTREE: 'This branch is open in another folder of this repository (a git worktree). Open that folder to work on it.',
  NOTHING_TO_COMMIT: 'There is nothing to commit.',
  NETWORK: 'The remote could not be reached. Check your network connection.',
  INVALID_REF: 'git does not know this branch, tag or commit.',
  NOT_FOUND: 'The file does not exist at this revision.',
  INVALID_ARGUMENT: 'git refused the request.',
  CONFIG_INVALID: 'git needs your name and email (user.name, user.email) before you can commit.',
  GIT_FAILED: 'git reported an error.',
  GIT_NOT_FOUND: 'git was not found on this computer.',
};

/** Builds the typed error for a failed git call: user-readable message, `details.stderr` (4 KB), `details.exitCode`. */
export function gitFailure(
  args: readonly string[],
  exitCode: number,
  stderr: string,
  o: { code?: ErrorCode; stdout?: string; details?: Record<string, unknown> } = {},
): GitEditError {
  const text = o.stdout ? `${stderr}\n${o.stdout}` : stderr;
  const code = o.code ?? classifyGitFailure(text, exitCode, args);
  const lock = /Unable to create '([^']*\.lock)'/.exec(text)?.[1];
  const worktree = code === 'BRANCH_IN_WORKTREE' ? /'([^']+)' (?:is already )?(?:used by worktree|checked out) at '([^']+)'/i.exec(text) : null;
  const safeDirectory = code === 'DUBIOUS_OWNERSHIP' ? safeDirectoryOf(text) : null;
  const firstLine = firstErrorLine(text);
  const reason = reasonOf(code, text);
  const base = (reason ? REASON_MESSAGES[reason] : undefined) ?? MESSAGES[code] ?? 'git reported an error.';
  const message = code === 'GIT_FAILED' && firstLine ? `git ${subcommand(args)} failed: ${firstLine}` : base;
  return new GitEditError(code, message, {
    details: {
      command: subcommand(args),
      exitCode,
      stderr: trimText(text.trim()),
      ...(lock ? { lockPath: lock } : {}),
      ...(worktree ? { branch: worktree[1], worktreePath: worktree[2] } : {}),
      ...(safeDirectory ? { safeDirectory } : {}),
      ...(reason ? { reason } : {}),
      ...o.details,
    },
  });
}

const REASON_MESSAGES: Readonly<Record<string, string>> = {
  gone: 'This branch was deleted on the remote.',
  'ff-only': 'Both this branch and the remote have new commits, and your git settings allow fast-forward pulls only.',
  'remote-missing': 'The remote repository could not be found. It may have been moved, renamed or deleted, or this account cannot see it.',
};

/**
 * `details.reason` of a code whose causes need different help: `CONFIG_INVALID` `identity` (git lacks the user's name
 * or email, not a broken settings file), `NO_UPSTREAM` `gone` (the branch's upstream was deleted on the remote, as
 * after a merged pull request: publishing it would bring it back), `NOT_FOUND` `remote-missing` (the remote repository), `PATH_TOO_LONG` `git-long-paths` (git's
 * limit, which `core.longpaths` lifts).
 */
function reasonOf(code: ErrorCode, text: string): string | null {
  if (code === 'CONFIG_INVALID' && IDENTITY_MISSING.test(text)) return 'identity';
  if (code === 'NO_UPSTREAM' && /no such ref was fetched/i.test(text)) return 'gone';
  if (code === 'NOT_FOUND' && REMOTE_MISSING.test(text)) return 'remote-missing';
  // git's own long-path limit (Windows), which `core.longpaths` lifts: not a file name too long for the file system.
  if (code === 'PATH_TOO_LONG') return 'git-long-paths';
  // pull.ff=only (or --ff-only) and both sides have new commits: pulling again cannot help, a one-off rebase or merge can.
  if (code === 'NON_FAST_FORWARD' && /Not possible to fast-forward|Diverging branches can't be fast-forwarded/i.test(text)) return 'ff-only';
  return null;
}

/**
 * The folder git does not trust (`DUBIOUS_OWNERSHIP`), as git spells it for `safe.directory`: from the command git
 * suggests (`git config --global --add safe.directory <folder>`, shell-quoted by git when needed, with the `%(prefix)/`
 * form for network shares), else from "dubious ownership in repository at '<folder>'". The app offers to copy that
 * command (T23).
 */
function safeDirectoryOf(text: string): string | null {
  // Line by line with indexOf, not one regular expression over the whole text: stderr is not ours (CodeQL js/polynomial-redos).
  const lines = text.split('\n').map((l) => l.trim());
  const command = lines.find((l) => l.startsWith('git config ') && l.includes(' safe.directory '));
  if (command !== undefined) return shellUnquote(command.slice(command.indexOf(' safe.directory ') + ' safe.directory '.length).trim()) || null;
  const marker = "dubious ownership in repository at '";
  const line = lines.find((l) => l.toLowerCase().includes(marker));
  if (line === undefined) return null;
  const folder = line.slice(line.toLowerCase().indexOf(marker) + marker.length);
  return (folder.endsWith("'") ? folder.slice(0, -1) : folder) || null;
}

/** Undoes git's `sq_quote_buf_pretty`: `'…'` is literal, `\X` outside quotes is `X` (git writes `'` as `'\''`, `!` as `'\!'`). */
function shellUnquote(arg: string): string {
  let out = '';
  for (let i = 0; i < arg.length; i++) {
    const c = arg[i]!;
    if (c === "'") {
      const end = arg.indexOf("'", i + 1);
      if (end < 0) return out + arg.slice(i + 1);
      out += arg.slice(i + 1, end);
      i = end;
    } else if (c === '\\' && i + 1 < arg.length) out += arg[++i];
    else out += c;
  }
  return out;
}

function firstErrorLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const fatal = lines.find((l) => /^(fatal|error):/.test(l));
  return (fatal ?? lines.find((l) => l !== '') ?? '').replace(/^(fatal|error):\s*/, '').slice(0, 300);
}
