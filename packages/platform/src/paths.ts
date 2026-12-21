import { GitEditError } from './errors';

/**
 * Repository-relative paths.
 *
 * A {@link RelPath} is:
 * - relative to the repository root (never to the docs root, never absolute),
 * - POSIX-separated (`/`), with no leading `./`, no `..` segments, no trailing `/` for files,
 * - NFC-normalized,
 * - in the on-disk case (comparisons follow {@link FsCaps.caseSensitive}).
 *
 * The empty string `''` denotes the repository root. Folders are written **without** a trailing slash in
 * RelPath values; UI-facing keys that need to distinguish folders (tree node ids) add one explicitly.
 */
export type RelPath = string;

/** Byte-exact file content. Decoding lives in `@gitedit/text`. */
export type Bytes = Uint8Array;

/** Normalizes user or OS input into a {@link RelPath}. Throws `INVALID_PATH` for absolute paths or `..` escapes. */
export function toRelPath(input: string): RelPath {
  let p = input.normalize('NFC').replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(p) || p.startsWith('/') || p.startsWith('//')) {
    throw new GitEditError('INVALID_PATH', `Expected a repository-relative path, got "${input}".`, { details: { path: input } });
  }
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) throw new GitEditError('OUTSIDE_WORKSPACE', `Path "${input}" escapes the repository.`, { details: { path: input } });
      out.pop();
      continue;
    }
    out.push(seg);
  }
  p = out.join('/');
  return p;
}

/** Characters HFS+ ignores in names (zero-width joiners, direction marks, BOM): `.g\u200Cit` is `.git` there. */
const HFS_IGNORABLE = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;

/**
 * A segment's name as Windows and macOS resolve it: HFS+ ignorables dropped, an NTFS stream (`name:stream`) cut,
 * trailing dots and spaces dropped (Win32), lowercased.
 */
function resolvedSegment(segment: string): string {
  const name = segment.replace(HFS_IGNORABLE, '').split(':')[0]!;
  // A backward scan, not `/[. ]+$/`: that regex takes quadratic time on a long run of dots followed by another
  // character (a link target in a page is enough to reach this).
  let end = name.length;
  while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end--;
  return name.slice(0, end).toLowerCase();
}

/**
 * `.git` as a path segment, also in the spellings that reach the git folder on Windows or macOS (`.git.`, `.git `,
 * `.git::$INDEX_ALLOCATION`, `GIT~1`, `.g\u200Cit`): only git may change it (FR-GIT-11; git's own
 * `verify_path` with `core.protectNTFS` and `core.protectHFS`).
 */
export function hasGitSegment(path: string): boolean {
  return path.split('/').some((s) => {
    const name = resolvedSegment(s);
    return name === '.git' || /^\.?git~\d+$/.test(name);
  });
}

/**
 * A segment that Windows reads as `.` or `..`: only dots and spaces (`...`, `.. `). `toRelPath` removes `.` and `..`
 * themselves; these stay, and on Windows they name the folder itself or its parent (git refuses them too).
 */
export function hasDotSegment(path: string): boolean {
  return path.split('/').some((s) => s !== '' && /^[. ]+$/.test(s.replace(HFS_IGNORABLE, '').split(':')[0]!));
}

/** `true` if `p` is already in canonical {@link RelPath} form. */
export function isRelPath(p: string): boolean {
  try {
    return toRelPath(p) === p;
  } catch {
    return false;
  }
}

export function joinPath(...parts: string[]): RelPath {
  return toRelPath(parts.filter((x) => x !== '').join('/'));
}

/** Parent folder (`'docs/guides/deploy.md'` → `'docs/guides'`, `'README.md'` → `''`). */
export function dirname(p: RelPath): RelPath {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/** Last segment (`'docs/guides/deploy.md'` → `'deploy.md'`). */
export function basename(p: RelPath): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}

/**
 * Extension including the dot, lower-cased. Compound diagram extensions are recognized:
 * `'a.drawio.svg'` → `'.drawio.svg'`, `'a.drawio.png'` → `'.drawio.png'`, `'x.md'` → `'.md'`, `'Makefile'` → `''`.
 */
export function extname(p: RelPath): string {
  const name = basename(p).toLowerCase();
  for (const compound of ['.drawio.svg', '.drawio.png']) if (name.endsWith(compound) && name.length > compound.length) return compound;
  const i = name.lastIndexOf('.');
  return i <= 0 ? '' : name.slice(i);
}

/** File name without {@link extname}. */
export function stem(p: RelPath): string {
  const name = basename(p);
  const ext = extname(p);
  return ext ? name.slice(0, name.length - ext.length) : name;
}

/** `true` if `child` equals `parent` or is inside it. Case-sensitive; use {@link comparePathKey} for other modes. */
export function isInside(child: RelPath, parent: RelPath): boolean {
  if (parent === '') return true;
  return child === parent || child.startsWith(parent + '/');
}

/**
 * Relative link from the folder of `fromFile` to `toPath`, POSIX, without a leading `./` unless `dotSlash`.
 * `relativeLink('docs/guides/deploy.md', 'docs/runbooks/incident-response.md')` → `'../runbooks/incident-response.md'`.
 */
export function relativeLink(fromFile: RelPath, toPath: RelPath, options: { dotSlash?: boolean } = {}): string {
  const from = dirname(fromFile).split('/').filter(Boolean);
  const to = toPath.split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i++;
  const up = from.length - i;
  const rest = to.slice(i).join('/');
  const prefix = up === 0 ? (options.dotSlash ? './' : '') : '../'.repeat(up);
  return prefix + rest;
}

/** Resolves a relative href against the folder of `fromFile`. Returns `null` if it escapes the repository. */
export function resolveRelative(fromFile: RelPath, href: string): RelPath | null {
  try {
    return toRelPath(href.startsWith('/') ? href.slice(1) : joinPath(dirname(fromFile), href));
  } catch {
    return null;
  }
}

/** Key for comparing paths under a file system's case rules. */
export function comparePathKey(p: RelPath, caseSensitive: boolean | 'unknown'): string {
  return caseSensitive === true ? p : p.toLowerCase();
}

/** Problems a file or folder name can have on some OS (NFR-10, FR-TREE-15). */
export type NameProblem =
  | 'empty'
  | 'reserved-windows-name'
  | 'invalid-character'
  | 'trailing-dot-or-space'
  | 'leading-or-trailing-whitespace'
  | 'too-long'
  | 'not-nfc';

/** Windows device names (`con`, `nul.tar`, `com1`, …), with or without further extensions. */
export const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// eslint-disable-next-line no-control-regex
const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;

/**
 * Checks one path segment for names that break on Windows, macOS or Linux, or that git and GitHub handle badly.
 * Returns an empty array for a good name. `maxLength` defaults to 255 (per segment).
 */
export function validateFileName(name: string, maxLength = 255): NameProblem[] {
  const problems: NameProblem[] = [];
  if (name.length === 0) return ['empty'];
  if (WINDOWS_DEVICE_NAME.test(name)) problems.push('reserved-windows-name');
  if (INVALID_CHARS.test(name)) problems.push('invalid-character');
  if (/[. ]$/.test(name)) problems.push('trailing-dot-or-space');
  if (/^\s|\s$/.test(name) && !problems.includes('trailing-dot-or-space')) problems.push('leading-or-trailing-whitespace');
  if (name.length > maxLength) problems.push('too-long');
  if (name.normalize('NFC') !== name) problems.push('not-nfc');
  return problems;
}

/** Windows MAX_PATH without the `\\?\` prefix. Paths close to it get a warning (NFR-10). */
export const WINDOWS_MAX_PATH = 260;
