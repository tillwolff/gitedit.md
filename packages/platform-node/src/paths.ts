import { realpathSync } from 'node:fs';
import * as nodePath from 'node:path';
import { GitEditError, type RelPath } from '@gitedit/platform';

export const isWindows = process.platform === 'win32';
export const isMac = process.platform === 'darwin';

/**
 * Host paths at least this long get the Windows `\\?\` prefix (MAX_PATH is 260 including the NUL, and
 * `CreateDirectory` stops at 248). Node 22 also namespaces long paths internally; doing it explicitly keeps the rule
 * visible and covers every call we make (NFR-10).
 */
export const LONG_PATH_THRESHOLD = 240;

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// oxlint-disable-next-line no-control-regex
const WINDOWS_INVALID = /[<>:"|?*\u0000-\u001f]/;

/**
 * Validates a RelPath for use against the host file system (IMPLEMENTATION 2.5 "Paths"): absolute paths and `..`
 * segments are `OUTSIDE_WORKSPACE`; empty or `.` segments, backslashes and NUL are `INVALID_PATH`; on Windows also
 * reserved device names, `:` (alternate data streams), `<>"|?*`, control characters and trailing dots or spaces
 * (Win32 would silently strip them). The result is NFC-normalized.
 */
export function checkRelPath(p: unknown): RelPath {
  if (typeof p !== 'string') throw new GitEditError('INVALID_PATH', 'Expected a repository-relative path.', { details: { path: String(p) } });
  if (p === '') return '';
  const bad = (code: 'INVALID_PATH' | 'OUTSIDE_WORKSPACE', why: string): never => {
    throw new GitEditError(code, `"${p}" is not a valid repository path: ${why}.`, { details: { path: p } });
  };
  if (p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p)) bad('OUTSIDE_WORKSPACE', 'it is absolute');
  if (p.includes('\0')) bad('INVALID_PATH', 'it contains a NUL character');
  if (isWindows && p.includes('\\')) bad('INVALID_PATH', 'use "/" as the separator');
  for (const seg of p.split('/')) {
    if (seg === '..') bad('OUTSIDE_WORKSPACE', 'it leaves the workspace');
    if (seg === '' || seg === '.') bad('INVALID_PATH', 'it has an empty or "." segment');
    if (isWindows) {
      if (WINDOWS_INVALID.test(seg)) bad('INVALID_PATH', `"${seg}" contains a character Windows does not allow`);
      if (/[. ]$/.test(seg)) bad('INVALID_PATH', `"${seg}" ends with a dot or a space`);
      if (WINDOWS_RESERVED.test(seg)) bad('INVALID_PATH', `"${seg}" is a reserved name on Windows`);
    }
  }
  return p.normalize('NFC');
}

/** `\\?\C:\…` / `\\?\UNC\server\share\…` → plain Win32 path. */
export function stripLongPrefix(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

/** Adds the `\\?\` prefix to long absolute Windows paths (no-op elsewhere). */
export function longPath(abs: string): string {
  if (!isWindows || abs.length < LONG_PATH_THRESHOLD || abs.startsWith('\\\\?\\')) return abs;
  return nodePath.win32.toNamespacedPath(abs);
}

/** Joins a RelPath onto an absolute host directory. */
export function joinHost(dir: string, rel: RelPath): string {
  return rel === '' ? dir : nodePath.join(dir, ...rel.split('/'));
}

/** Comparison key for host paths (separators, long-path prefix, NFC, case on case-insensitive volumes). */
export function hostKey(p: string, caseInsensitive: boolean): string {
  let k = stripLongPrefix(p).normalize('NFC');
  if (isWindows) k = k.replace(/\//g, '\\');
  if (k.length > 1 && (k.endsWith('\\') || k.endsWith('/')) && !/^[a-zA-Z]:[\\/]$/.test(k)) k = k.slice(0, -1);
  return caseInsensitive ? k.toLowerCase() : k;
}

/**
 * {@link hostKey} of the path as it is on disk, so one folder has one key however it is spelled: Windows 8.3 short
 * names (`C:\Users\JOHNDO~1`, common in `%TEMP%` and launch paths, while git reports long names), another case,
 * symlinks or junctions. A path that does not exist yet (a clone destination) is keyed by its nearest existing ancestor
 * plus the remaining segments. Used for the folders and files main grants and the host checks (NFR-07, SEC-02).
 */
export function canonicalHostKey(p: string): string {
  const abs = nodePath.resolve(stripLongPrefix(p));
  const rest: string[] = [];
  for (let dir = abs; ;) {
    let real: string | null = null;
    try {
      // `.native`: the JS implementation keeps 8.3 short names as they are.
      real = realpathSync.native(dir);
    } catch {
      // missing or unreadable: try the parent
    }
    if (real !== null) return hostKey(rest.length ? nodePath.join(real, ...rest) : real, HOST_CASE_INSENSITIVE);
    const parent = nodePath.dirname(dir);
    if (parent === dir) return hostKey(abs, HOST_CASE_INSENSITIVE);
    rest.unshift(nodePath.basename(dir));
    dir = parent;
  }
}

/** `true` if `child` equals `parent` or lies below it (both absolute host paths). */
export function isInsideHost(child: string, parent: string, caseInsensitive: boolean): boolean {
  const c = hostKey(child, caseInsensitive);
  const p = hostKey(parent, caseInsensitive);
  if (c === p) return true;
  const sep = p.endsWith(nodePath.sep) ? '' : nodePath.sep;
  return c.startsWith(p + sep);
}

/** Host volumes are assumed case-insensitive on Windows and macOS for host-path comparisons. */
export const HOST_CASE_INSENSITIVE = isWindows || isMac;

/**
 * Converts an absolute host path inside `root` to a RelPath (NFC, POSIX separators). Throws `OUTSIDE_WORKSPACE`
 * for paths outside `root` (FR-REPO-09 watcher events, reveal and drop targets).
 */
export function toWorkspaceRelPath(root: string, absPath: string): RelPath {
  const r = nodePath.resolve(stripLongPrefix(root));
  const a = nodePath.resolve(stripLongPrefix(absPath));
  let rel: string;
  const rk = hostKey(r, HOST_CASE_INSENSITIVE);
  const ak = hostKey(a, HOST_CASE_INSENSITIVE);
  if (ak === rk) rel = '';
  else if (ak.startsWith(rk.endsWith(nodePath.sep) ? rk : rk + nodePath.sep))
    rel = hostKey(a, false)
      .slice(hostKey(r, false).length)
      .replace(/^[\\/]+/, '');
  else rel = nodePath.relative(r, a);
  if (rel === '..' || rel.startsWith(`..${nodePath.sep}`) || rel.startsWith('../') || nodePath.isAbsolute(rel)) {
    throw new GitEditError('OUTSIDE_WORKSPACE', 'The path is outside the workspace folder.', { details: { rel } });
  }
  return rel
    .split(/[\\/]+/)
    .filter((s) => s !== '' && s !== '.')
    .join('/')
    .normalize('NFC');
}

/** `true` if the string has non-ASCII characters (only those can differ between NFC and NFD). */
export function hasNonAscii(s: string): boolean {
  return /[\u0080-\uffff]/.test(s);
}
