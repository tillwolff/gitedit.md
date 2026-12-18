/**
 * `.gitignore` for the web engine, as git reads it (`dir.c`): which untracked files and folders status leaves out and
 * `add` does not take (review round 3, R3-13).
 *
 * isomorphic-git's own `isIgnored` makes a regular expression of every line of a repository's `.gitignore`, and such a
 * line is somebody else's text: `*?*?*?*?*?*?*?*?*?*?*?*?zz` took it half a second for a new file with a name of 27
 * characters, 15 seconds for 35 and over a minute for 43, on every status, which froze the worker that holds the
 * repository as soon as there was one new file. It also read the files again for every path. Here the lines are
 * matched as git matches them (`path-pattern.ts`, {@link compileWildmatch}), and each file is read once for a reader.
 *
 * What git does and this follows (checked against `git check-ignore` in `test/web-ignore.test.ts`):
 * - The `.gitignore` of the path's folder counts before the ones above it, those before `.git/info/exclude`; in a
 *   file the last line that matches decides, and a line with `!` in front takes a path back in.
 * - A path below an ignored folder is ignored whatever else matches it (git does not look into such a folder).
 * - A line with a slash (other than at its end) is for the path from the file's folder, another one for the name
 *   alone; with a slash at its end, for folders only. Spaces at the end count only after a backslash.
 * - The file as bytes: a byte order mark at its start is skipped, a carriage return before a line feed is not part of
 *   the line, a NUL ends a line.
 *
 * **What one status can cost is this module's choice, not the repository's** (the review of the round 3 fixes, P5).
 * git itself has no bound here, and pays for it: 60 times `**` and a slash in one line of a `.gitignore` keep
 * `git status` of git 2.43 busy for seconds where 50 new files lie four folders deep, and a megabyte of them ends it
 * with a crash.
 * - A file is read up to {@link MAX_IGNORE_FILE_BYTES} (a megabyte; the engine's file system is asked for no more
 *   than that and one byte). git reads a file of any size. A larger file is not used at all.
 * - A line longer than {@link MAX_IGNORE_LINE_BYTES} is not used. git has no such bound either.
 * - Lines without a wildcard and lines such as `*.log` are compared without the matcher, as git does, so 50,000
 *   ordinary lines cost a comparison of a few bytes each for every new file. A line's matcher is made when a path
 *   first reaches it, in at most five bytes for each of its bytes and 32 for each different set.
 * - For one path, the lines of one file take at most the file's bytes times the path's bytes in steps.
 *
 * **Where a line or a file is not used, nothing is ignored because of it** (the reader fails open): a file listed as
 * new that git would ignore is a nuisance, a file left out of status and of a commit that git would take is not seen.
 * So a line too long is read as matching nothing, or, with `!` in front, as taking every path back in; a file too
 * large as one line that takes every path back in (so nothing below its folder is ignored by a file above it).
 *
 * The pattern shape git versions read differently (`**` right after a plain start, `path-pattern.ts`) is read as git
 * since its fix reads it. git before the fix (2.43 among them) ignores more paths with such a line, never fewer, so
 * this too errs towards listing a file.
 *
 * Not read: `core.excludesFile` and the user's own ignore file outside the repository, which the browser cannot see
 * (isomorphic-git did not read them either).
 */
import * as iso from 'isomorphic-git';
import type { IsoGitFs } from './fs';
import { everyPath, lastMatchingPattern, matchesNothing, parsePathPattern, type PathPattern } from './path-pattern';

/**
 * The largest ignore file the reader uses: a megabyte, the bound the app has for the settings files it reads from a
 * repository without being asked (`.gitedit/checks.json`). The largest `.gitignore` templates in use are a few
 * kilobytes.
 */
export const MAX_IGNORE_FILE_BYTES = 1024 * 1024;

/**
 * The longest line of an ignore file the reader uses, in bytes: 4,096, the longest path Linux takes (`PATH_MAX`; 1,024
 * on macOS, and 260 characters on Windows without long paths). A line that names a path, however deep, is no longer
 * than the path; a longer one could only be a path spelled out in sets or escapes, which nobody writes. It bounds what
 * the matcher of one line keeps (five bytes for each of its bytes, so 20 KB) and the two lists every matcher shares.
 */
export const MAX_IGNORE_LINE_BYTES = 4096;

const utf8 = new TextEncoder();

const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const HASH = 0x23;
const BANG = 0x21;
const BACKSLASH = 0x5c;
const SLASH = 0x2f;

/** git's `trim_trailing_spaces`: where the line `b[start..end]` ends without the spaces at its end, unless a backslash stands before them. */
function trimTrailingSpaces(b: Uint8Array, start: number, end: number): number {
  let lastSpace = -1;
  for (let i = start; i < end; i++) {
    const c = b[i];
    if (c === SPACE) {
      if (lastSpace === -1) lastSpace = i;
    } else {
      if (c === BACKSLASH) {
        i++;
        if (i >= end) return end;
      }
      lastSpace = -1;
    }
  }
  return lastSpace === -1 ? end : lastSpace;
}

/** What a file too large to be used is read as: every path is taken back in. */
const TOO_LARGE: readonly PathPattern[] = [everyPath({ negative: true })];

/**
 * The lines of one ignore file, in the file's order (`add_patterns_from_buffer` of `dir.c`). Lines git skips are left
 * out; a line or a file over the module's bounds is read as the module comment says. The patterns point into the
 * bytes given, which have to stay as they are.
 */
export function parseIgnore(text: string | Uint8Array, o: { readonly ignoreCase?: boolean } = {}): readonly PathPattern[] {
  if (text.length > MAX_IGNORE_FILE_BYTES) return TOO_LARGE;
  const b = typeof text === 'string' ? utf8.encode(text) : text;
  if (b.length > MAX_IGNORE_FILE_BYTES) return TOO_LARGE;
  const ignoreCase = o.ignoreCase === true;
  const rules: PathPattern[] = [];
  let nul = b.indexOf(0);
  let at = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  while (at < b.length) {
    let lf = b.indexOf(LF, at);
    if (lf === -1) lf = b.length;
    const start = at;
    at = lf + 1;
    if (lf === start || b[start] === HASH) continue;
    let end = b[lf - 1] === CR ? lf - 1 : lf;
    // A NUL ends a line in git (a C string).
    if (nul !== -1 && nul < start) nul = b.indexOf(0, start);
    if (nul !== -1 && nul < end) end = nul;
    if (end - start > MAX_IGNORE_LINE_BYTES) {
      if (b[start] === BANG) rules.push(everyPath({ negative: true }));
      continue;
    }
    const pattern = parsePathPattern(b, start, trimTrailingSpaces(b, start, end), { ignoreCase });
    if (!matchesNothing(pattern)) rules.push(pattern);
  }
  return rules;
}

/** The ignore files that hold for the paths of one folder. */
interface Folder {
  /** The folder is ignored, by itself or through a folder above it: so is everything in it. */
  readonly ignored: boolean;
  /** The files, the nearest first (the folder's own, each folder's above it, `info/exclude`), without the empty ones. */
  readonly files: readonly IgnoreFile[];
}

interface IgnoreFile {
  readonly rules: readonly PathPattern[];
  /** Where the part of a path that is relative to the file's folder starts, in the path's bytes. */
  readonly from: number;
}

const IGNORED: Folder = { ignored: true, files: [] };

/** The last line that matches a path, as git looks for it: `true` ignored, `false` taken back in, `null` none. */
function verdict(files: readonly IgnoreFile[], path: Uint8Array, isDir: boolean): boolean | null {
  const nameAt = path.lastIndexOf(SLASH) + 1;
  for (const file of files) {
    const rule = lastMatchingPattern(file.rules, path, file.from, nameAt, isDir);
    if (rule) return !rule.negative;
  }
  return null;
}

/**
 * Whether git ignores a path of the repository, read through `read` (the text or the bytes of a file of the worktree,
 * or of `.git/info/exclude`; `null` where there is none), each file once per reader. Make one for each status or add:
 * the files may change in between. `kind`: whether the path is a folder (a line such as `build/` is for folders only).
 */
export function createIgnoreReader(
  read: (path: string) => Promise<string | Uint8Array | null>,
  o: { readonly ignoreCase?: boolean } = {},
): (path: string, kind: 'file' | 'dir') => Promise<boolean> {
  const rulesOf = (file: string): Promise<readonly PathPattern[]> =>
    read(file).then(
      (t) => (t === null ? [] : parseIgnore(t, o)),
      () => [],
    );
  /** For each folder asked about, by its path (`''`: the repository's). */
  const folders = new Map<string, Promise<Folder>>();
  const top = async (): Promise<Folder> => {
    const [own, exclude] = await Promise.all([rulesOf('.gitignore'), rulesOf('.git/info/exclude')]);
    return { ignored: false, files: [own, exclude].filter((rules) => rules.length > 0).map((rules) => ({ rules, from: 0 })) };
  };
  const below = async (above: Folder, dir: string): Promise<Folder> => {
    if (above.ignored) return above;
    const path = utf8.encode(dir);
    if (verdict(above.files, path, true) === true) return IGNORED;
    // git does not read the ignore file of an ignored folder; of any other one, before the ones above it.
    const own = await rulesOf(`${dir}/.gitignore`);
    return own.length === 0 ? above : { ignored: false, files: [{ rules: own, from: path.length + 1 }, ...above.files] };
  };
  const folderOf = async (dir: string): Promise<Folder> => {
    const known = folders.get(dir);
    if (known) return known;
    let root = folders.get('');
    if (!root) folders.set('', (root = top()));
    let folder = await root;
    if (dir === '') return folder;
    // From the top down, in a loop and not with a call for each folder above: a path may be thousands of folders deep.
    let end = -1;
    do {
      end = dir.indexOf('/', end + 1);
      const key = end === -1 ? dir : dir.slice(0, end);
      let next = folders.get(key);
      if (!next) folders.set(key, (next = below(folder, key)));
      folder = await next;
    } while (end !== -1 && !folder.ignored);
    return folder;
  };
  return async (path, kind) => {
    if (kind === 'dir') return (await folderOf(path)).ignored;
    const slash = path.lastIndexOf('/');
    const folder = await folderOf(slash === -1 ? '' : path.slice(0, slash));
    if (folder.ignored) return true;
    return folder.files.length > 0 && verdict(folder.files, utf8.encode(path), false) === true;
  };
}

/**
 * The ignore reader of a repository on the engine's file system: the worktree's `.gitignore` files and
 * `info/exclude` of the git folder, with the repository's `core.ignorecase`. Each file is asked for with `maxBytes`
 * of one byte more than {@link MAX_IGNORE_FILE_BYTES}, which tells a file of exactly that size from a larger one.
 */
export async function ignoreReaderOf(o: {
  readonly fs: IsoGitFs;
  readonly dir: string;
  readonly gitdir: string;
}): Promise<(path: string, kind: 'file' | 'dir') => Promise<boolean>> {
  const base = o.dir.replace(/\/$/, '');
  const ignoreCase = (await iso.getConfig({ fs: o.fs, dir: o.dir, gitdir: o.gitdir, path: 'core.ignorecase' }).catch(() => undefined)) === true;
  return createIgnoreReader(
    (path) => {
      const file = path.startsWith('.git/') ? `${o.gitdir}/${path.slice('.git/'.length)}` : `${base}/${path}`;
      return o.fs.promises.readFile(file, { maxBytes: MAX_IGNORE_FILE_BYTES + 1 }).catch(() => null);
    },
    { ignoreCase },
  );
}
