/**
 * Staging for the web engine (D-12, FR-GIT-03): isomorphic-git's `add` and `remove`, plus what they get wrong on a
 * file system without executable bits or symlinks (OPFS, and the platform `FileSystem` port): `add` records
 * every file as `100644`, so re-staging an edited script would drop its executable bit, and a checkout records a
 * symlink as a plain file. Here the index keeps the modes git recorded, as desktop git does with `core.fileMode=false`
 * and `core.symlinks=false`.
 */
import * as iso from 'isomorphic-git';
import { GitEditError, type RelPath } from '@gitedit/platform';
import type { IsoGitFs } from './fs';
import { readIndexEntries, type IndexEntry } from './index-file';

export interface WebStageOptions {
  readonly fs: IsoGitFs;
  readonly dir: string;
  readonly gitdir?: string;
  readonly cache?: object;
  /** Files to stage: changed and new files are added, missing ones removed from the index. Not folders. */
  readonly paths: readonly RelPath[];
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

/** Sets `mode` on staged entries whose blob isomorphic-git recorded as `100644`, keeping the blob it stored. */
async function setModes(o: RepoOptions, gitdir: string, wanted: ReadonlyMap<string, string>): Promise<void> {
  if (wanted.size === 0) return;
  for (const e of await readIndex(o.fs, gitdir)) {
    const mode = wanted.get(e.path);
    if (e.stage !== 0 || mode === undefined || e.mode === mode) continue;
    await iso.updateIndex({ fs: o.fs, dir: o.dir, gitdir, ...(o.cache ? { cache: o.cache } : {}), filepath: e.path, oid: e.oid, mode: parseInt(mode, 8) });
  }
}

/**
 * Stages `paths` like `git add -A -- <paths>`: new and changed files are added, missing ones removed. A file the
 * index records as executable or as a symlink keeps that mode (the file system cannot say).
 */
export async function webStage(o: WebStageOptions): Promise<void> {
  const { fs, dir } = o;
  const base = dir.replace(/\/$/, '');
  const gitdir = o.gitdir ?? `${base}/.git`;
  const cache = o.cache ?? {};
  const kept = new Map<string, string>();
  for (const e of await readIndex(fs, gitdir)) if (e.stage === 0 && KEPT_MODES.has(e.mode)) kept.set(e.path, e.mode);
  const wanted = new Map<string, string>();
  for (const filepath of o.paths) {
    const kind = await fs.promises.stat(`${base}/${filepath}`).then(
      (s) => (s.isDirectory() ? 'dir' : 'file'),
      () => 'missing',
    );
    if (kind === 'dir') throw new GitEditError('INVALID_PATH', `${filepath} is a folder; stage its files instead.`, { details: { path: filepath } });
    if (kind === 'missing') {
      await iso.remove({ fs, dir, gitdir, filepath, cache });
      continue;
    }
    await iso.add({ fs, dir, gitdir, filepath, cache });
    const mode = kept.get(filepath);
    if (mode) wanted.set(filepath, mode);
  }
  await setModes({ fs, dir, gitdir, cache }, gitdir, wanted);
}

/**
 * After isomorphic-git checked out a commit (clone, checkout, merge), records symlinks and executable files with the
 * modes the commit has: on a file system without them isomorphic-git records symlinks as plain files, and the next
 * commit would turn them into files.
 */
export async function restoreIndexModes(o: RepoOptions & { ref?: string }): Promise<void> {
  const gitdir = o.gitdir ?? `${o.dir.replace(/\/$/, '')}/.git`;
  const wanted = new Map<string, string>();
  await iso.walk({
    fs: o.fs,
    dir: o.dir,
    gitdir,
    ...(o.cache ? { cache: o.cache } : {}),
    trees: [iso.TREE({ ref: o.ref ?? 'HEAD' })],
    map: async (filepath, [e]) => {
      if (!e || (await e.type()) !== 'blob') return undefined;
      const mode = (await e.mode()).toString(8);
      if (KEPT_MODES.has(mode)) wanted.set(filepath, mode);
      return undefined;
    },
  });
  await setModes(o, gitdir, wanted);
}
