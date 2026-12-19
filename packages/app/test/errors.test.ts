import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, type ErrorCode } from '@gitedit/platform';
import { createMockServices } from '../src/services/mock/index';
import { describeError, IDENTITY_COMMANDS, LFS_INSTALL_COMMAND, LONG_PATHS_COMMAND, type GuidedActionId } from '../src/services/errors';
import { noticeFromError } from '../src/dialogs/repo/RepoNotice';
import { gitErrorToast } from '../src/dialogs/branch/flow';

/**
 * T23: every error code has a plain-language guide with a guided action. The list is a full `Record<ErrorCode, true>`,
 * so a new code does not compile here until it is added (and `GUIDES` in services/errors.ts does not compile without
 * its guide either).
 */
const EVERY_CODE: Record<ErrorCode, true> = {
  NOT_IMPLEMENTED: true,
  UNSUPPORTED: true,
  CANCELLED: true,
  TIMEOUT: true,
  INTERNAL: true,
  INVALID_ARGUMENT: true,
  NOT_FOUND: true,
  ALREADY_EXISTS: true,
  PERMISSION_DENIED: true,
  READ_ONLY: true,
  CONFLICT: true,
  IO_ERROR: true,
  PARSE_ERROR: true,
  CONFIG_INVALID: true,
  INVALID_PATH: true,
  OUTSIDE_WORKSPACE: true,
  PATH_TOO_LONG: true,
  CASE_CLASH: true,
  ENCODING_UNSUPPORTED: true,
  ENCODING_LOSSY: true,
  NO_REPOSITORY: true,
  NOT_A_REPOSITORY: true,
  GIT_NOT_FOUND: true,
  GIT_TOO_OLD: true,
  GIT_FAILED: true,
  LOCKED: true,
  OPERATION_IN_PROGRESS: true,
  DUBIOUS_OWNERSHIP: true,
  AUTH_REQUIRED: true,
  AUTH_FAILED: true,
  SIGNING_FAILED: true,
  HOOK_FAILED: true,
  NOTHING_TO_COMMIT: true,
  DIRTY_WORKTREE: true,
  MERGE_CONFLICT: true,
  NON_FAST_FORWARD: true,
  NO_UPSTREAM: true,
  BRANCH_EXISTS: true,
  INVALID_REF: true,
  PROTECTED_BRANCH: true,
  REMOTE_REJECTED: true,
  LFS_MISSING: true,
  NETWORK: true,
  RATE_LIMITED: true,
  TOO_LARGE: true,
  BRANCH_IN_WORKTREE: true,
  STALE_PLAN: true,
  RPC_CLOSED: true,
  RPC_TIMEOUT: true,
};
const CODES = Object.keys(EVERY_CODE) as ErrorCode[];

/** Words a user should not have to know: error codes, process and transport internals, git plumbing settings. */
const JARGON = /\b[A-Z]{2,}_[A-Z_]+\b|\bRPC\b|\bstderr\b|\bpinentry\b|\bIPC\b|\bundefined\b|\bnull\b/;

const THROWN = 'The thrower says what happened.';

describe('describeError (T23)', () => {
  it.each(CODES)('%s has a guide of its own in plain words, with a guided action', (code) => {
    const g = describeError(new GitEditError(code, THROWN));
    expect(g.code).toBe(code);
    expect(g.title.trim()).not.toBe('');
    expect(g.message.trim()).not.toBe('');
    expect(g.title).not.toMatch(JARGON);
    expect(g.message === THROWN ? '' : g.message).not.toMatch(JARGON);
    expect(g.title === 'Something went wrong').toBe(code === 'INTERNAL');
    // A cancelled operation needs nothing from the user.
    expect(g.actions.length > 0).toBe(code !== 'CANCELLED');
    for (const a of g.actions) expect(a.label.trim()).not.toBe('');
  });

  it('copies the command that trusts the folder git named, and leaves it out when git named none', () => {
    const named = describeError(new GitEditError('DUBIOUS_OWNERSHIP', 'x', { details: { safeDirectory: 'C:/docs/my repo' } }));
    expect(named.actions.find((a) => a.id === 'copy-commands')?.commands).toBe('git config --global --add safe.directory "C:/docs/my repo"');
    const unnamed = describeError(new GitEditError('DUBIOUS_OWNERSHIP', 'x'));
    expect(unnamed.actions.map((a) => a.id)).toEqual(['copy-details']);
    const commandFor = (safeDirectory: string) =>
      describeError(new GitEditError('DUBIOUS_OWNERSHIP', 'x', { details: { safeDirectory } })).actions.find((a) => a.id === 'copy-commands')?.commands;
    expect(commandFor("/home/bob/it's")).toBe(`git config --global --add safe.directory "/home/bob/it's"`);
    expect(commandFor('%(prefix)///server/share/docs')).toBe('git config --global --add safe.directory "%(prefix)///server/share/docs"');
    // A name a terminal would expand inside double quotes is never copied: pasting it could run or trust something else.
    for (const name of ['/srv/$(touch pwned)', 'C:/x/$work', '/srv/`id`', '/srv/a!b', '/srv/a"b', 'C:/a%PATH%b', '/srv/a\nb'])
      expect(commandFor(name)).toBeUndefined();
  });

  it('copies the commands for long paths, Git LFS and the git identity', () => {
    const commandsOf = (code: ErrorCode, details?: Record<string, unknown>) =>
      describeError(new GitEditError(code, 'x', details ? { details } : {})).actions.find((a) => a.id === 'copy-commands')?.commands;
    expect(commandsOf('PATH_TOO_LONG', { reason: 'git-long-paths' })).toBe(LONG_PATHS_COMMAND);
    // A name too long for the file system: core.longpaths would not help, the thrower's sentence names the file.
    const fs = describeError(new GitEditError('PATH_TOO_LONG', 'Could not create docs/x.md: the path is too long.'));
    expect(fs.message).toBe('Could not create docs/x.md: the path is too long.');
    expect(fs.actions.map((a) => a.id)).not.toContain('copy-commands');
    expect(commandsOf('LFS_MISSING')).toBe(LFS_INSTALL_COMMAND);
    expect(commandsOf('CONFIG_INVALID', { reason: 'identity' })).toBe(IDENTITY_COMMANDS);
  });

  it('offers Retry on "Something went wrong" only when the thrower calls it retryable', () => {
    const ids = (err: unknown) => describeError(err).actions.map((a) => a.id);
    expect(ids(new GitEditError('INTERNAL', 'The provider reported an error.', { retryable: true }))).toEqual(['retry', 'copy-details']);
    expect(ids(new GitEditError('INTERNAL', 'The diagram editor returned no image.'))).toEqual(['copy-details']);
    expect(ids(new Error('boom'))).toEqual(['copy-details']);
  });

  it('gives a code it does not know (from a newer process) the "Something went wrong" guide with the thrower\'s sentence', () => {
    const g = describeError(new GitEditError('SOMETHING_NEW' as ErrorCode, THROWN));
    expect(g).toMatchObject({ code: 'SOMETHING_NEW', title: 'Something went wrong', message: THROWN, severity: 'error' });
    expect(g.actions.map((a) => a.id)).toEqual(['copy-details']);
  });

  it('a local folder whose git stays read-only: the guide keeps the sentence that names the cause (D-61)', () => {
    // The guide is one for every cause; the thrower's sentence names it (P4 of the review of the follow-up commits:
    // a file marked assume-unchanged, beside skip-worktree, an index of version 4 and a sparse checkout).
    const sentence = 'Some files of this repository are marked for git to take as unchanged (assume-unchanged), which the browser cannot do yet.';
    const g = describeError(new GitEditError('READ_ONLY', sentence, { details: { reason: 'local-git-read-only', problem: 'assume-unchanged' } }));
    expect(g).toMatchObject({ title: 'Commit this folder with your git tool', message: sentence, severity: 'warning' });
    expect(g.actions.map((a) => a.id)).toEqual(['dismiss']);
  });

  it('no guide offers an action no screen runs', () => {
    // The ids the screens run or answer (services/errors.ts lists the hints the surrounding screen answers).
    const known = new Set<GuidedActionId>([
      'retry',
      'dismiss',
      'open-settings',
      'open-changes',
      'open-merge',
      'pull-then-push',
      'start-branch',
      'set-upstream',
      'sign-in',
      'replan',
      'reload-page',
      'copy-details',
      'init-repository',
      'open-repository',
      'choose-another-name',
      'open-config',
      'open-worktree',
      'copy-commands',
      'switch-default-branch',
      'publish-again',
      'pull-rebase-once',
      'pull-merge-once',
      'restore-stash',
    ]);
    // The causes with guides of their own (`details.reason`), besides each code's guide.
    const reasons: readonly [ErrorCode, string][] = [
      ['TOO_LARGE', 'export'],
      ['TOO_LARGE', 'pack-too-large'],
      ['TOO_LARGE', 'push-too-large'],
      ['TOO_LARGE', 'answer-too-large'],
      ['LOCKED', 'staging-not-recorded'],
      ['GIT_FAILED', 'staging-not-recorded'],
      ['CONFIG_INVALID', 'identity'],
      ['CONFIG_INVALID', 'web-identity'],
      ['NO_UPSTREAM', 'no-remote'],
      ['NO_UPSTREAM', 'gone'],
      ['NON_FAST_FORWARD', 'ff-only'],
      ['MERGE_CONFLICT', 'overlap'],
      ['MERGE_CONFLICT', 'web-conflict'],
      ['NOT_FOUND', 'not-downloaded'],
      ['NOT_FOUND', 'remote-missing'],
      ['PATH_TOO_LONG', 'git-long-paths'],
      ['UNSUPPORTED', 'linked-repository'],
      ['UNSUPPORTED', 'local-folder-export'],
      ['UNSUPPORTED', 'no-storage'],
      ['UNSUPPORTED', 'demo'],
      ['RATE_LIMITED', 'relay'],
      ['GIT_FAILED', 'empty-tree-name'],
      ['READ_ONLY', 'local-git-read-only'],
    ];
    const errors = [
      ...CODES.map((code) => new GitEditError(code, 'x')),
      ...reasons.map(([code, reason]) => new GitEditError(code, 'x', { details: { reason } })),
    ];
    for (const err of errors) for (const a of describeError(err).actions) expect(known).toContain(a.id);
    // Each reason really has a guide of its own.
    for (const [code, reason] of reasons)
      expect(describeError(new GitEditError(code, 'x', { details: { reason } }))).not.toEqual(describeError(new GitEditError(code, 'x')));
  });
});

describe('guided "Copy the command" on the surfaces', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a repository notice copies the command through its copy handler', () => {
    const copied: string[] = [];
    const notice = noticeFromError(new GitEditError('DUBIOUS_OWNERSHIP', 'x', { details: { safeDirectory: '/srv/docs' } }), {
      copyDetails: (t) => copied.push(t),
    });
    expect(notice.actions?.map((a) => a.label)).toEqual(['Copy the command', 'Copy details']);
    notice.actions?.[0]?.run();
    expect(copied).toEqual(['git config --global --add safe.directory "/srv/docs"']);
    // Without a copy handler the notice offers neither.
    expect(noticeFromError(new GitEditError('LFS_MISSING', 'x'), {}).actions).toEqual([]);
  });

  it('a git error toast copies the command and offers Retry next to it', async () => {
    const services = createMockServices({ latencyMs: 0 });
    const copy = vi.spyOn(services.system, 'copyText').mockResolvedValue(undefined);
    const toast = gitErrorToast(services, new GitEditError('LFS_MISSING', 'x'), 'pull');
    expect(toast.title).toBe('Git LFS is not installed');
    expect(toast.action?.label).toBe('Copy the command');
    expect(toast.secondaryAction?.label).toBe('Retry');
    toast.action?.onAction();
    expect(copy).toHaveBeenCalledWith(LFS_INSTALL_COMMAND);
  });
});
