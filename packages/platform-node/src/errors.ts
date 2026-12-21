import { GitEditError, isGitEditError, type ErrorDetails } from '@gitedit/platform';

/** Node errno codes that a short wait usually fixes on Windows (antivirus scanners, indexers, editors holding handles). */
export const TRANSIENT_WINDOWS_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function errnoCode(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Maps a Node file system error to a {@link GitEditError} with a user-readable message. `rel` is the RelPath the
 * caller asked for (never an absolute host path, so messages and details stay free of user names).
 */
export function fsError(e: unknown, rel: string, action: string): GitEditError {
  if (isGitEditError(e)) return e as GitEditError;
  const code = errnoCode(e);
  const shown = rel === '' ? 'the workspace folder' : `"${rel}"`;
  const details: ErrorDetails = { path: rel, action, ...(code ? { errno: code } : {}) };
  const opts = (retryable?: boolean) => ({ details, cause: e, ...(retryable === undefined ? {} : { retryable }) });
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return new GitEditError('NOT_FOUND', `Could not ${action} ${shown}: it does not exist.`, opts());
    case 'EEXIST':
      return new GitEditError('ALREADY_EXISTS', `Could not ${action} ${shown}: it already exists.`, opts());
    case 'EACCES':
    case 'EPERM':
      return new GitEditError('PERMISSION_DENIED', `Could not ${action} ${shown}: permission denied.`, opts());
    case 'EROFS':
      return new GitEditError('READ_ONLY', `Could not ${action} ${shown}: the drive is read-only.`, opts());
    case 'ENAMETOOLONG':
      return new GitEditError('PATH_TOO_LONG', `Could not ${action} ${shown}: the path is too long.`, opts());
    case 'EISDIR':
      return new GitEditError('INVALID_ARGUMENT', `Could not ${action} ${shown}: it is a folder.`, opts());
    case 'ENOTEMPTY':
      return new GitEditError('INVALID_ARGUMENT', `Could not ${action} ${shown}: the folder is not empty.`, opts());
    case 'EINVAL':
    case 'ELOOP':
      return new GitEditError('INVALID_PATH', `Could not ${action} ${shown}: the path is not valid here.`, opts());
    case 'ENOSPC':
      return new GitEditError('IO_ERROR', `Could not ${action} ${shown}: the disk is full.`, opts(false));
    case 'EBUSY':
    case 'EMFILE':
    case 'ENFILE':
    case 'EAGAIN':
    case 'ETXTBSY':
      return new GitEditError('IO_ERROR', `Could not ${action} ${shown}: it is in use by another program. Try again.`, opts(true));
    case 'ABORT_ERR':
      return new GitEditError('CANCELLED', 'The operation was cancelled.', opts());
    default:
      return new GitEditError('IO_ERROR', `Could not ${action} ${shown}: ${e instanceof Error ? e.message : String(e)}`, opts(false));
  }
}

/** The error after retrying a Windows sharing violation: retryable `IO_ERROR` (FR-GIT-12 style "Retry" action). */
export function lockedError(e: unknown, rel: string, action: string): GitEditError {
  return new GitEditError('IO_ERROR', `Could not ${action} "${rel}": another program (for example a virus scanner or an editor) is using it. Try again.`, {
    retryable: true,
    details: { path: rel, action, errno: errnoCode(e) ?? 'unknown' },
    cause: e,
  });
}

/** The error for an aborted operation (`signal.reason` as its cause). */
export function cancelled(signal: AbortSignal | undefined): GitEditError {
  return new GitEditError('CANCELLED', 'The operation was cancelled.', { cause: signal?.reason });
}
