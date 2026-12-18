/**
 * `.gitignore` for the web engine, as git reads it (`dir.c`): which untracked files and folders status leaves out and
 * `add` does not take (review round 3, R3-13).
 *
 * isomorphic-git's own `isIgnored` makes a regular expression of every line of a repository's `.gitignore`, and such a
 * line is somebody else's text: `*?*?*?*?*?*?*?*?*?*?*?*?zz` took it half a second for a new file with a name of 27
 * characters, 15 seconds for 35 and over a minute for 43, on every status, which froze the worker that holds the
 * repository as soon as there was one new file. It also read the files again for every path. Here the lines are
 * matched by {@link compileWildmatch}, in a time that only grows with the length of the line times the length of
 * the path, and each file is read once for a reader.
 *
 * What git does and this follows (checked against `git check-ignore` in `test/web-ignore.test.ts`):
 * - The `.gitignore` of the path's folder counts before the ones above it, those before `.git/info/exclude`; in a
 *   file the last line that matches decides, and a line with `!` in front takes a path back in.
 * - A path below an ignored folder is ignored whatever else matches it (git does not look into such a folder).
 * - A line with a slash (other than at its end) is for the path from the file's folder, another one for the name
 *   alone; with a slash at its end, for folders only. Spaces at the end count only after a backslash.
 *
 * Not read: `core.excludesFile` and the user's own ignore file outside the repository, which the browser cannot see
 * (isomorphic-git did not read them either).
 */
import * as iso from 'isomorphic-git';
import type { IsoGitFs } from './fs';
import { compileWildmatch } from './wildmatch';

interface IgnoreRule {
  /** Whether the line matches a path relative to the folder of its file: UTF-8 bytes, and where its last name starts. */
  readonly matches: (relPath: Uint8Array, nameAt: number) => boolean;
  /** A line with `!`: the path is not ignored. */
  readonly negative: boolean;
  /** A line with a slash at its end: folders only. */
  readonly folderOnly: boolean;
}

const utf8 = new TextEncoder();

/** git's `trim_trailing_spaces`: spaces at the end go, unless a backslash stands before them. */
function trimTrailingSpaces(line: string): string {
  let lastSpace = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === ' ') {
      if (lastSpace === -1) lastSpace = i;
    } else {
      if (c === '\\') {
        i++;
        if (i >= line.length) return line;
      }
      lastSpace = -1;
    }
  }
  return lastSpace === -1 ? line : line.slice(0, lastSpace);
}

/** The rules of one ignore file, in the file's order. Lines git skips are left out. */
export function parseIgnore(text: string, o: { readonly ignoreCase?: boolean } = {}): readonly IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split('\n')) {
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '' || line.startsWith('#')) continue;
    line = trimTrailingSpaces(line);
    const negative = line.startsWith('!');
    if (negative) line = line.slice(1);
    const folderOnly = line.endsWith('/');
    if (folderOnly) line = line.slice(0, -1);
    if (line === '') continue;
    const anchored = line.includes('/');
    const isMatch = compileWildmatch(utf8.encode(anchored && line.startsWith('/') ? line.slice(1) : line), {
      pathname: anchored,
      ignoreCase: o.ignoreCase === true,
    });
    rules.push({ matches: anchored ? isMatch : (rel, nameAt) => isMatch(rel.subarray(nameAt)), negative, folderOnly });
  }
  return rules;
}

/**
 * Whether git ignores a path of the repository, read through `read` (the text of a file of the worktree, or of
 * `.git/info/exclude`; `null` where there is none), each file once per reader. Make one for each status or add: the
 * files may change in between. `kind`: whether the path is a folder (a line such as `build/` is for folders only).
 */
export function createIgnoreReader(
  read: (path: string) => Promise<string | null>,
  o: { readonly ignoreCase?: boolean } = {},
): (path: string, kind: 'file' | 'dir') => Promise<boolean> {
  const files = new Map<string, Promise<readonly IgnoreRule[]>>();
  const rulesOf = (file: string) => {
    let p = files.get(file);
    if (!p) {
      p = read(file).then(
        (t) => (t ? parseIgnore(t, o) : []),
        () => [],
      );
      files.set(file, p);
    }
    return p;
  };
  /** The last line that matches `parts[0..count]`, as git looks for it: `true` ignored, `false` taken back in, `null` none. */
  const verdict = async (parts: readonly string[], count: number, isDir: boolean): Promise<boolean | null> => {
    // The file in the path's own folder first, then each folder above it, then `info/exclude`.
    for (let depth = count - 1; depth >= -1; depth--) {
      const base = depth <= 0 ? '' : parts.slice(0, depth).join('/');
      const rules = await rulesOf(depth === -1 ? '.git/info/exclude' : base === '' ? '.gitignore' : `${base}/.gitignore`);
      if (rules.length === 0) continue;
      const rel = utf8.encode(parts.slice(Math.max(depth, 0), count).join('/'));
      const nameAt = rel.lastIndexOf(0x2f) + 1;
      for (let i = rules.length - 1; i >= 0; i--) {
        const rule = rules[i]!;
        if (rule.folderOnly && !isDir) continue;
        if (rule.matches(rel, nameAt)) return !rule.negative;
      }
    }
    return null;
  };
  /** Whether a folder is ignored, by itself or through a folder above it; asked once for each folder. */
  const folders = new Map<string, Promise<boolean>>();
  const folderIgnored = (parts: readonly string[], count: number): Promise<boolean> => {
    if (count === 0) return Promise.resolve(false);
    const key = parts.slice(0, count).join('/');
    let p = folders.get(key);
    if (!p) {
      p = folderIgnored(parts, count - 1).then(async (above) => above || (await verdict(parts, count, true)) === true);
      folders.set(key, p);
    }
    return p;
  };
  return async (path, kind) => {
    const parts = path.split('/');
    if (kind === 'dir') return folderIgnored(parts, parts.length);
    if (await folderIgnored(parts, parts.length - 1)) return true;
    return (await verdict(parts, parts.length, false)) === true;
  };
}

/**
 * The ignore reader of a repository on the engine's file system: the worktree's `.gitignore` files and
 * `info/exclude` of the git folder, with the repository's `core.ignorecase`.
 */
export async function ignoreReaderOf(o: {
  readonly fs: IsoGitFs;
  readonly dir: string;
  readonly gitdir: string;
}): Promise<(path: string, kind: 'file' | 'dir') => Promise<boolean>> {
  const base = o.dir.replace(/\/$/, '');
  const ignoreCase = (await iso.getConfig({ fs: o.fs, dir: o.dir, gitdir: o.gitdir, path: 'core.ignorecase' }).catch(() => undefined)) === true;
  return createIgnoreReader(
    async (path) => {
      const file = path.startsWith('.git/') ? `${o.gitdir}/${path.slice('.git/'.length)}` : `${base}/${path}`;
      const bytes = await o.fs.promises.readFile(file).catch(() => null);
      return bytes === null ? null : typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
    },
    { ignoreCase },
  );
}
