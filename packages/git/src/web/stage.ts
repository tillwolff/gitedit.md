/**
 * Staging for the web engine (D-12, FR-GIT-03): isomorphic-git's `add` and `remove`, plus the one thing they get
 * wrong on a file system without an executable bit (OPFS, and the platform {@link FileSystem} port): `add` records
 * every file as `100644`, so re-staging an edited script would silently drop its executable bit. Here a file that
 * the index records as executable stays executable, as desktop git does with `core.fileMode=false`.
 */
import * as iso from 'isomorphic-git';
import type { RelPath } from '@gitedit/platform';
import type { IsoGitFs } from './fs';
import { readIndexEntries } from './index-file';

export interface WebStageOptions {
  readonly fs: IsoGitFs;
  readonly dir: string;
  readonly gitdir?: string;
  readonly cache?: object;
  /** Files to stage: changed and new files are added, missing ones removed from the index. */
  readonly paths: readonly RelPath[];
}

export async function webStage(o: WebStageOptions): Promise<void> {
  const { fs, dir } = o;
  const gitdir = o.gitdir ?? `${dir.replace(/\/$/, '')}/.git`;
  const cache = o.cache ?? {};
  const indexBytes = await fs.promises.readFile(`${gitdir}/index`).catch(() => new Uint8Array());
  const modes = new Map<string, string>();
  for (const e of readIndexEntries(typeof indexBytes === 'string' ? new TextEncoder().encode(indexBytes) : indexBytes))
    if (e.stage === 0) modes.set(e.path, e.mode);
  const base = dir.replace(/\/$/, '');
  for (const filepath of o.paths) {
    const exists = await fs.promises.stat(`${base}/${filepath}`).then(
      (s) => s.isFile(),
      () => false,
    );
    if (!exists) {
      await iso.remove({ fs, dir, gitdir, filepath, cache });
      continue;
    }
    await iso.add({ fs, dir, gitdir, filepath, cache });
    if (modes.get(filepath) === '100755') {
      const bytes = await fs.promises.readFile(`${base}/${filepath}`);
      const { oid } = await iso.hashBlob({ object: bytes });
      await iso.updateIndex({ fs, dir, gitdir, cache, filepath, oid, mode: 0o100755 });
    }
  }
}
