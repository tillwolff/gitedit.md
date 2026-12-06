import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { hasGitSegment } from './validate';

/**
 * Whole-repository file access for AI (FR-AI-11, FR-AI-20), with the host's own checks on top of the AI policy the
 * renderer applies (docs roots, never-read patterns): only files git tracks or that are new and not ignored, never
 * `.git`, and never through a symbolic link that leaves the repository. Listing and search use git itself
 * (`git ls-files`, `git grep`), so ignore rules are git's.
 */
export interface AiFilesOptions {
  /** Runs git in `root`; resolves with stdout, stderr and the exit code (never rejects on a non-zero exit). */
  readonly git: (
    root: string,
    args: readonly string[],
    signal?: AbortSignal,
  ) => Promise<{ readonly stdout: Uint8Array; readonly stderr: string; readonly exitCode: number }>;
}

/** Biggest file AI may read (images are scaled down by the renderer afterwards). */
export const MAX_AI_FILE_BYTES = 20 * 1024 * 1024;
/** Most files one listing returns (the tool pages them further). */
export const MAX_AI_LIST = 20_000;

/**
 * Git for Windows opens no file beyond MAX_PATH (260 characters) unless `core.longpaths` is on, which is not the
 * default; a `.gitignore` that deep would go unread. The setting only lifts that limit, so every AI git call has it.
 */
const LONG_PATHS: readonly string[] = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];

/**
 * Whether git said it could not read a file it needed, such as an ignore file (`warning: unable to access '<file>':
 * Permission denied`, or `Filename too long`): git goes on without its rules and exits as if they were not there, so
 * its answer would let ignored files through. Two such warnings do not count:
 * - a `.gitignore` git refuses because it is a symbolic link (`Too many levels of symbolic links`, ELOOP; Git for
 *   Windows `too many symbolic link levels`, musl `Symbolic link loop`): since git 2.32 it never follows an in-tree `.gitignore` that is
 *   one, and warns about it on every call. Its rules apply nowhere, so git's answer is already final (Changes and the
 *   page tree show those files too). git opens only an in-tree `.gitignore` that way, and prints it relative to the
 *   work tree: the same reason for another file (`info/exclude`, the user's excludes file, also one named `.gitignore`
 *   such as `~/.gitignore`, which git prints by its full path) is a link that loops, whose rules the user meant to
 *   apply, so it counts;
 * - a `.gitattributes`: attributes do not decide what git ignores (`git grep -I` reads them for its binary check).
 * Any other warning counts, also one worded otherwise. The host runs git with `LC_ALL=C`, so the warning is in English.
 */
const unreadFile = (r: { readonly stderr: string }) =>
  r.stderr.split('\n').some((line) => {
    if (!/unable to access/i.test(line)) return false;
    const m = /unable to access '(.*)': (.*)$/.exec(line.trimEnd());
    if (!m) return true;
    const [, file = '', reason = ''] = m;
    // git prints an in-tree `.gitignore` relative to the work tree, the excludes file (`~/.gitignore`) by its full path.
    const inTree = !/^([\\/]|[A-Za-z]:)/.test(file);
    const refusedLink =
      /^(too many levels of symbolic links|too many symbolic link levels|symbolic link loop)$/i.test(reason) && /(^|[\\/])\.gitignore$/.test(file) && inTree;
    return !refusedLink && !/(^|[\\/])\.gitattributes$/.test(file);
  });

/**
 * The entry the workspace file system opens for `path` when no entry has exactly that name: each segment by its own
 * name, else, for a segment with non-ASCII letters, by another name that equals it after NFC normalization (an NFD
 * name on a normalization-sensitive volume, as `@gitedit/platform-node` resolves it). A folder keeps its own name only
 * when it resolves, so a link to nothing with the NFC name is passed by for the NFD folder next to it, as the workspace
 * does; the last entry keeps it whenever it exists, a dangling link too. `null` when there is none (FR-AI-11).
 */
async function normalizationVariant(root: string, path: RelPath): Promise<string | null> {
  let cur = root;
  const segs = path.split('/');
  for (const [i, seg] of segs.entries()) {
    const exact = join(cur, seg);
    if (await (i < segs.length - 1 ? stat : lstat)(exact).catch(() => null)) {
      cur = exact;
      continue;
    }
    if (![...seg].some((c) => c.charCodeAt(0) > 0x7f)) return null; // an ASCII name has no other normalization
    const names = await readdir(cur).catch(() => [] as string[]);
    const alt = names.find((n) => n !== seg && n.normalize('NFC') === seg);
    if (alt === undefined) return null;
    cur = join(cur, alt);
  }
  return cur;
}

export function createAiFiles(o: AiFilesOptions) {
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  const git = (root: string, args: readonly string[], signal?: AbortSignal) => o.git(root, [...LONG_PATHS, ...args], signal);

  /** The real path of `path`'s entry and its path relative to the repository as stored on disk (maybe NFD). */
  async function inside(root: string, path: RelPath): Promise<{ real: string; stored: string }> {
    if (!path || hasGitSegment(path)) throw new GitEditError('PERMISSION_DENIED', `${path || 'The repository root'} cannot be read.`, { details: { path } });
    const abs = join(root, ...path.split('/'));
    const [realRoot, realFile] = await Promise.all([
      realpath(root),
      realpath(abs).catch(async () => {
        const variant = await normalizationVariant(root, path);
        return variant === null ? null : realpath(variant).catch(() => null);
      }),
    ]);
    if (realFile === null) throw new GitEditError('NOT_FOUND', `${path} does not exist.`, { details: { path } });
    const rel = relative(realRoot, realFile);
    if (!rel || rel.startsWith('..') || rel.split(sep).some((s) => /^\.git$/i.test(s)))
      throw new GitEditError('PERMISSION_DENIED', `${path} leads outside the repository.`, { details: { path } });
    // Only the file's own path: the scope and never-read checks ran on `path`, so a symbolic link or junction, an NTFS
    // stream (`x.pem::$DATA`), a trailing dot, a short 8.3 name or another letter case must not reach another file. A
    // name stored in NFD is the same name (RelPaths are NFC; macOS realpath returns the stored form).
    const stored = rel.split(sep).join('/');
    const own = stored.normalize('NFC');
    if (own !== path)
      throw new GitEditError('PERMISSION_DENIED', `${path} is another name for ${own}. Read it by its own path, ${own}.`, { details: { path, own } });
    return { real: realFile, stored };
  }

  /**
   * Refuses `path` when git ignores it, by its RelPath or by its name as stored (git matches ignore rules by bytes).
   * Each spelling gets its own `git check-ignore`: git checks every path it is given before it answers for any, and
   * dies with exit 128 for all of them when it refuses one (a path beyond a symbolic link or inside a gitlink), which
   * hid that it ignores the other. The stored name comes from realpath, so no link leads into it. A file is refused
   * unless git said "not ignored" for every spelling: git cannot check a file inside a submodule (whose own
   * `.gitignore` the superproject does not read), and listing, search and the page tree never show one (FR-AI-11,
   * FR-REPO-13).
   *
   * `git check-ignore` takes a path that matches a tracked file as a glob for a tracked one (`docs/[ab].secret` when
   * `docs/a.secret` is tracked) and so says "not ignored" for it. The ignore rules are therefore also asked alone
   * (`--no-index`), and a file they ignore passes only when git tracks it by exactly its name (`git ls-files` with a
   * literal pathspec). The check with the index stays: `--no-index` does not know the gitlinks, so only that one refuses
   * a path inside a submodule. A file is refused, too, when git could not read an ignore file on the way (see
   * {@link unreadFile}).
   */
  async function notIgnored(root: string, path: RelPath, stored: string, signal?: AbortSignal): Promise<void> {
    const verdict = async (p: string): Promise<'ignored' | 'not ignored' | 'unchecked'> => {
      // Exit 0: ignored, 1: not ignored, anything else: git could not check the path. `./` (which git drops) keeps a
      // name that starts with `:` from being read as pathspec magic, also after `--` (`:memory:` would be checked as
      // `memory:`); check-ignore takes no other magic, such as `literal`.
      const [indexed, rules] = await Promise.all([
        git(root, ['check-ignore', '-q', '--', `./${p}`], signal),
        git(root, ['check-ignore', '-q', '--no-index', '--', `./${p}`], signal),
      ]);
      if (indexed.exitCode === 0) return 'ignored';
      if (indexed.exitCode !== 1 || (rules.exitCode !== 0 && rules.exitCode !== 1)) return 'unchecked';
      if (unreadFile(indexed) || unreadFile(rules)) return 'unchecked';
      if (rules.exitCode === 1) return 'not ignored';
      const tracked = await git(root, ['ls-files', '-z', '--', `:(literal)${p}`], signal);
      if (tracked.exitCode !== 0) return 'unchecked';
      // macOS git lists the name precomposed (NFC); a literal pathspec otherwise lists only this name and what is below it.
      const own = p.normalize('NFC');
      return text(tracked.stdout)
        .split('\0')
        .some((t) => t.normalize('NFC') === own)
        ? 'not ignored'
        : 'ignored';
    };
    const [byPath, byStored] = await Promise.all([verdict(path), stored === path ? null : verdict(stored)]);
    if (byPath === 'ignored' || byStored === 'ignored')
      throw new GitEditError('PERMISSION_DENIED', `${path} is ignored by git, so AI does not read it.`, { details: { path } });
    if (byPath !== 'not ignored' || (byStored !== null && byStored !== 'not ignored'))
      throw new GitEditError('PERMISSION_DENIED', `git could not tell whether it ignores ${path}, so AI does not read it.`, { details: { path, stored } });
  }

  /**
   * The pathspec for a folder (`''` = the whole repository): its name as it is, never pathspec magic (`:docs`, `:!docs`)
   * or a glob (`d*` would take in `docs/`). git still lists the paths relative to the repository root.
   */
  const inFolder = (folder: RelPath | null) => (folder ? `:(literal)${folder}` : '.');

  return {
    async listFiles(root: string, folder: RelPath, signal?: AbortSignal): Promise<{ path: RelPath; size: number }[]> {
      const r = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', inFolder(folder)], signal);
      // An ignore file git could not read would let the files it ignores into the list.
      if (r.exitCode !== 0 || unreadFile(r)) throw new GitEditError('GIT_FAILED', 'git could not list the files.');
      const paths = [
        ...new Set(
          text(r.stdout)
            .split('\0')
            .filter((p) => p && !hasGitSegment(p)),
        ),
      ].slice(0, MAX_AI_LIST);
      const out: { path: RelPath; size: number }[] = [];
      for (const p of paths) {
        const st = await lstat(join(root, ...p.split('/'))).catch(() => null);
        if (!st || st.isDirectory()) continue;
        out.push({ path: p, size: st.isSymbolicLink() ? 0 : st.size });
      }
      return out;
    },

    /**
     * The checks of {@link readFile} for a file AI reads or changes through the workspace (pages, diagrams): its own
     * path inside the repository, not ignored by git. They run on the entry the workspace opens, also when its name is
     * stored in NFD; a file that does not exist under any normalization passes unless git ignores its path or cannot
     * check it, as inside a submodule (the read says NOT_FOUND).
     */
    async checkPath(root: string, path: RelPath, signal?: AbortSignal): Promise<void> {
      let stored: string;
      try {
        ({ stored } = await inside(root, path));
      } catch (err) {
        if (!(err instanceof GitEditError && err.code === 'NOT_FOUND')) throw err;
        // Also for a path the check found no entry for: should the workspace still open one, an ignored name stays shut.
        stored = path;
      }
      await notIgnored(root, path, stored, signal);
    },

    async readFile(root: string, path: RelPath, signal?: AbortSignal): Promise<Uint8Array> {
      const { real, stored } = await inside(root, path);
      await notIgnored(root, path, stored, signal);
      const st = await stat(real);
      if (!st.isFile()) throw new GitEditError('NOT_FOUND', `${path} is not a file.`, { details: { path } });
      if (st.size > MAX_AI_FILE_BYTES)
        throw new GitEditError('TOO_LARGE', `${path} is too large for AI (${Math.round(st.size / 1048576)} MB).`, { details: { path } });
      const buf = await readFile(real);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },

    async searchFiles(
      root: string,
      query: string,
      opts: { folder: RelPath | null; limit: number },
      signal?: AbortSignal,
    ): Promise<{ path: RelPath; line: number; text: string }[]> {
      if (!query.trim()) return [];
      const args = ['grep', '-n', '-I', '-i', '-F', '-z', '--untracked', '--exclude-standard', '-e', query, '--', inFolder(opts.folder)];
      const r = await git(root, args, signal);
      // An ignore file git could not read would let the files it ignores into the search.
      if (unreadFile(r)) throw new GitEditError('GIT_FAILED', 'git could not search the files.');
      if (r.exitCode === 1) return [];
      if (r.exitCode !== 0) throw new GitEditError('GIT_FAILED', 'git could not search the files.');
      const out: { path: RelPath; line: number; text: string }[] = [];
      // `-z`: path NUL line NUL text NEWLINE
      for (const row of text(r.stdout).split('\n')) {
        if (out.length >= opts.limit) break;
        const parts = row.split('\0');
        if (parts.length < 3) continue;
        const [path, line, ...rest] = parts;
        if (!path || hasGitSegment(path)) continue;
        out.push({ path, line: Number(line), text: rest.join('\0').slice(0, 400) });
      }
      return out;
    },
  };
}
