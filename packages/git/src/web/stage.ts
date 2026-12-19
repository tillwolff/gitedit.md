/**
 * Staging for the web engine (D-12, FR-GIT-03): isomorphic-git's `add` and `remove`, plus what they get wrong on a
 * file system without executable bits or symlinks (OPFS, and the platform `FileSystem` port): `add` records
 * every file as `100644`, so re-staging an edited script would drop its executable bit, and a checkout records a
 * symlink as a plain file. Here the index keeps the modes git recorded, as desktop git does with `core.fileMode=false`
 * and `core.symlinks=false`.
 */
import * as iso from 'isomorphic-git';
import { GitEditError, hasGitSegment, type RelPath } from '@gitedit/platform';
import type { IsoGitFs } from './fs';
import { ignoreReaderOf } from './ignore';
import { readIndexEntries, type IndexEntry } from './index-file';

export interface WebStageOptions {
  readonly fs: IsoGitFs;
  readonly dir: string;
  readonly gitdir?: string;
  readonly cache?: object;
  /** Files to stage: changed and new files are added, missing ones removed from the index. Not folders. */
  readonly paths: readonly RelPath[];
  /**
   * A file as git puts it into the repository (line endings by `.gitattributes`; a folder desktop git checked out, D-61),
   * given the blob the index holds for it now (`null` for a new file). Absent: isomorphic-git's `add`, which converts
   * by `core.autocrlf` only.
   */
  readonly clean?: (path: RelPath, file: Uint8Array, indexOid: string | null) => Promise<Uint8Array>;
}

type RepoOptions = Pick<WebStageOptions, 'fs' | 'dir' | 'gitdir' | 'cache'>;

const KEPT_MODES = new Set(['100755', '120000']);

async function readIndex(fs: IsoGitFs, gitdir: string): Promise<IndexEntry[]> {
  const bytes = await fs.promises.readFile(`${gitdir}/index`).catch((e: { code?: string }) => {
    if (e.code === 'ENOENT') return new Uint8Array();
    throw e;
  });
  return readIndexEntries(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
}

/**
 * Sets the wanted mode on staged entries isomorphic-git recorded as `100644`, keeping the blob it stored. With `oid`,
 * only an entry that still holds that blob changes (a file staged since is left alone). Entries changed here have no
 * file times; isomorphic-git's own walks with an index refresh (`checkout`, `stash`) would record them as `100644`
 * again, so call {@link restoreIndexModes} after those too.
 */
async function setModes(o: RepoOptions, gitdir: string, wanted: ReadonlyMap<string, { mode: string; oid?: string }>): Promise<void> {
  if (wanted.size === 0) return;
  for (const e of await readIndex(o.fs, gitdir)) {
    const w = wanted.get(e.path);
    if (e.stage !== 0 || !w || e.mode !== '100644' || (w.oid !== undefined && w.oid !== e.oid)) continue;
    await iso.updateIndex({ fs: o.fs, dir: o.dir, gitdir, ...(o.cache ? { cache: o.cache } : {}), filepath: e.path, oid: e.oid, mode: parseInt(w.mode, 8) });
  }
}

/**
 * Stages `paths` like `git add -A -- <paths>`: new and changed files are added, missing ones removed. A file the
 * index records as executable or as a symlink keeps that mode (the file system cannot say).
 *
 * **The ignore rules** are asked here, with the engine's own reader (`ignore.ts`), for a path the index does not hold:
 * a new file they match is left out without an error, as `git add -A` leaves it out. A path the index holds is staged
 * whatever the rules say, as in git. isomorphic-git's `add` is therefore called with `force: true`, which there does
 * one thing: for a path that is not in its index it no longer asks its own ignore reader. (For a path in the index it
 * never asked; that is not new with `force`.) Its own reader is the one this engine must not run: one regular
 * expression for each line of `.gitignore` (review R3-13), and letters matched whatever their case and whatever
 * `core.ignorecase` says. It is also what kept isomorphic-git from adding a path whose last part is `.git`.
 *
 * **A path in a git folder** (`.git` as any part of it, in the spellings that reach it on Windows and macOS:
 * `hasGitSegment`) is therefore refused here, with `INVALID_PATH` and before anything is staged, and not left to the
 * caller: git refuses such a path too.
 */
export async function webStage(o: WebStageOptions): Promise<void> {
  const { fs, dir } = o;
  const base = dir.replace(/\/$/, '');
  const gitdir = o.gitdir ?? `${base}/.git`;
  const cache = o.cache ?? {};
  const inGitFolder = o.paths.find((p) => hasGitSegment(p));
  if (inGitFolder !== undefined) {
    throw new GitEditError('INVALID_PATH', `${inGitFolder} is in a git folder, which only git changes; it cannot be staged.`, {
      details: { path: inGitFolder },
    });
  }
  // The mode to keep: the staged entry's, or for a conflict the one git keeps when it is resolved (ours, stage 2).
  const byStage = new Map<string, Map<number, string>>();
  for (const e of await readIndex(fs, gitdir)) {
    const m = byStage.get(e.path) ?? new Map<number, string>();
    m.set(e.stage, e.mode);
    byStage.set(e.path, m);
  }
  const keptMode = (path: string) => {
    const m = byStage.get(path);
    const mode = m?.get(0) ?? m?.get(2) ?? m?.get(1) ?? m?.get(3);
    return mode !== undefined && KEPT_MODES.has(mode) ? mode : undefined;
  };
  // Check every path first, so that a bad one stages nothing.
  const kinds = await Promise.all(
    o.paths.map((filepath) =>
      fs.promises.stat(`${base}/${filepath}`).then(
        (s) => (s.isDirectory() ? ('dir' as const) : ('file' as const)),
        (e: { code?: string }) => {
          if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return 'missing' as const;
          throw e;
        },
      ),
    ),
  );
  const folder = o.paths.find((_, i) => kinds[i] === 'dir');
  if (folder !== undefined) throw new GitEditError('INVALID_PATH', `${folder} is a folder; stage its files instead.`, { details: { path: folder } });
  const wanted = new Map<string, { mode: string }>();
  const staged = new Map<string, string>();
  if (o.clean) for (const e of await readIndex(fs, gitdir)) if (e.stage === 0) staged.set(e.path, e.oid);
  // As `add` does: a new file the ignore rules match is not added. The rules are read here and not by isomorphic-git,
  // which a line of `.gitignore` could hold up for minutes (R3-13, `ignore.ts`).
  const isIgnored = await ignoreReaderOf({ fs, dir, gitdir });
  for (const [i, filepath] of o.paths.entries()) {
    if (kinds[i] === 'missing') {
      await iso.remove({ fs, dir, gitdir, filepath, cache });
      continue;
    }
    if (o.clean && !(await fs.promises.lstat(`${base}/${filepath}`)).isSymbolicLink()) {
      const indexOid = staged.get(filepath) ?? null;
      if (indexOid === null && !byStage.has(filepath) && (await isIgnored(filepath, 'file'))) continue;
      const raw = await fs.promises.readFile(`${base}/${filepath}`);
      const blob = await o.clean(filepath, typeof raw === 'string' ? new TextEncoder().encode(raw) : raw, indexOid);
      const oid = await iso.writeBlob({ fs, dir, gitdir, blob });
      const mode = keptMode(filepath);
      // No file times: status compares the content (the file's bytes are not the blob's where line endings convert).
      await iso.updateIndex({ fs, dir, gitdir, cache, filepath, oid, add: true, mode: parseInt(mode ?? '100644', 8) });
      continue;
    }
    if (!byStage.has(filepath) && (await isIgnored(filepath, 'file'))) continue;
    // `force`: isomorphic-git does not ask its own ignore reader for a path that is new to the index; the rules were
    // asked above (see the function's comment).
    await iso.add({ fs, dir, gitdir, filepath, cache, force: true });
    const mode = keptMode(filepath);
    if (mode) wanted.set(filepath, { mode });
  }
  await setModes({ fs, dir, gitdir, cache }, gitdir, wanted);
}

/**
 * After isomorphic-git checked out a commit (clone, checkout) or refreshed the index (stash), records symlinks and
 * executable files with the modes the commit `ref` has: on a file system without them isomorphic-git records them as
 * plain files, and the next commit would turn them into files. Only entries that still hold the commit's blob as
 * `100644` change. After a merge, pass the merged tree's commit as `ref`.
 */
export async function restoreIndexModes(o: RepoOptions & { ref?: string }): Promise<void> {
  const gitdir = o.gitdir ?? `${o.dir.replace(/\/$/, '')}/.git`;
  const wanted = new Map<string, { mode: string; oid: string }>();
  await iso.walk({
    fs: o.fs,
    dir: o.dir,
    gitdir,
    ...(o.cache ? { cache: o.cache } : {}),
    trees: [iso.TREE({ ref: o.ref ?? 'HEAD' })],
    map: async (filepath, [e]) => {
      if (!e || (await e.type()) !== 'blob') return undefined;
      const mode = (await e.mode()).toString(8);
      if (KEPT_MODES.has(mode)) wanted.set(filepath, { mode, oid: await e.oid() });
      return undefined;
    },
  });
  await setModes(o, gitdir, wanted);
}
