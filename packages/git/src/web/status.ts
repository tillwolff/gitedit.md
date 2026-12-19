/**
 * `git status` for the web engine (D-12, FR-GIT-02), on isomorphic-git: the same {@link StatusEntry} list the CLI
 * engine parses from `git status --porcelain=v2 --untracked-files=all --find-renames`, so the Changes screen cannot
 * tell the engines apart. isomorphic-git's own `statusMatrix` loses what the app needs (blob ids, modes, the
 * "deleted in the index but still on disk" pair, renames), so this walks HEAD, the worktree and the index itself and
 * adds git's rename detection ({@link detectRenames}) between HEAD and the index, as `git status` does.
 *
 * Conflicted index entries (stages 1 to 3) are read from the index file itself ({@link readIndexEntries}), since
 * isomorphic-git's walker returns one of their stages as if it were staged.
 *
 * Not covered: the `.gitattributes` clean filters (`text`, `eol`; isomorphic-git applies only `core.autocrlf` from the
 * repository's own config). A file checked in with LF whose worktree copy has CRLF shows as modified, where git shows
 * nothing (a known gap in the parity tests).
 */
import * as iso from 'isomorphic-git';
import type { RelPath } from '@gitedit/platform';
import type { FileState, StatusEntry } from '../types';
import type { IsoGitFs } from './fs';
import { ignoreReaderOf } from './ignore';
import { conflictKindOfStages, readIndexEntries } from './index-file';
import { comparePathBytes, detectRenames, type RenameCandidate } from './renames';
import type { SpanHash } from './similarity';

export interface WebStatusOptions {
  readonly fs: IsoGitFs;
  /** Worktree root as isomorphic-git sees it (`'/'` with {@link createIsoGitFs}). */
  readonly dir: string;
  readonly gitdir?: string;
  /** isomorphic-git's object cache, shared between calls. */
  readonly cache?: object;
  /** Chunk hashes for rename detection, by blob id. */
  readonly renameCache?: Map<string, SpanHash>;
  /** Also list ignored files (`kind: 'ignored'`). */
  readonly ignored?: boolean;
  /** Compare file modes between the index and the worktree; leave off where the file system has no executable bit. */
  readonly execBit?: boolean;
  /**
   * Look only at these files and folders (and the folders on their way): the caller knows that nothing else changed
   * (the web host's journal of the paths it wrote, IMPLEMENTATION 3.7 "a dirty-path journal"). Default: everything.
   */
  readonly paths?: readonly string[];
}

interface Row {
  path: RelPath;
  headOid?: string;
  headMode?: number;
  stageOid?: string;
  stageMode?: number;
  workdirOid?: string;
  workdirMode?: number;
  ignored?: boolean;
}

const ZERO = '0000000000000000000000000000000000000000';
const modeString = (m: number | undefined) => (m === undefined ? '000000' : m.toString(8).padStart(6, '0'));
const isLink = (m: number | undefined) => m === 0o120000;

/**
 * The repository's status as the CLI engine's `Repo.status()` returns it: changed and renamed files, then conflicted,
 * untracked and (with `ignored`) ignored ones, each in git's path order. Read-only: unlike isomorphic-git's own walk it
 * never rewrites the index (its refresh would record every file as `100644` on a file system without modes).
 */
export async function webStatus(o: WebStatusOptions): Promise<StatusEntry[]> {
  const { fs, dir } = o;
  const base = dir.replace(/\/$/, '');
  const gitdir = o.gitdir ?? `${base}/.git`;
  const cache = o.cache ?? {};
  let headRef: string | null = null;
  try {
    headRef = await iso.resolveRef({ fs, dir, gitdir, ref: 'HEAD' });
  } catch (e) {
    if (!(e instanceof iso.Errors.NotFoundError)) throw e;
    headRef = null; // unborn branch: every index entry is added
  }
  // One read of the index for what isomorphic-git's walker hides: conflict stages and the extended flags.
  const indexBytes = await fs.promises.readFile(`${gitdir}/index`).catch((e: { code?: string }) => {
    if (e.code === 'ENOENT') return new Uint8Array();
    throw e;
  });
  const entries = readIndexEntries(typeof indexBytes === 'string' ? new TextEncoder().encode(indexBytes) : indexBytes);
  const stages = new Map<string, { 1?: string; 2?: string; 3?: string }>();
  const flags = new Map<string, { skipWorktree: boolean; intentToAdd: boolean }>();
  for (const e of entries) {
    if (e.stage === 0) {
      if (e.skipWorktree || e.intentToAdd) flags.set(e.path, e);
    } else stages.set(e.path, { ...stages.get(e.path), [e.stage]: e.oid });
  }
  // With `paths`: a path is looked at when it is one of them, inside one, or a folder on the way to one.
  const limit = o.paths ? (p: string) => o.paths!.some((q) => q === '' || p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`)) : null;
  const nested: RelPath[] = [];
  const ignoredFolders: RelPath[] = [];
  // Not isomorphic-git's `isIgnored`: a line of `.gitignore` could hold that one up for minutes (R3-13, `ignore.ts`).
  const isIgnored = await ignoreReaderOf({ fs, dir, gitdir });
  const trees = headRef ? [iso.TREE({ ref: 'HEAD' }), iso.WORKDIR({ refresh: false }), iso.STAGE()] : [iso.WORKDIR({ refresh: false }), iso.STAGE()];
  const rows = (await iso.walk({
    fs,
    dir,
    gitdir,
    cache,
    trees,
    map: async (filepath, walked) => {
      if (filepath === '.') return undefined;
      if (limit && !limit(filepath)) return null;
      if (filepath === '.git' || filepath.endsWith('/.git')) return null;
      const [head, workdir, stage] = headRef ? walked : [null, ...walked];
      const [ht, wt, st] = await Promise.all([head?.type(), workdir?.type(), stage?.type()]);
      if (ht === 'commit' || st === 'commit') return null; // submodules: not supported on the web
      const blob = ht === 'blob' || wt === 'blob' || st === 'blob';
      if (!blob) {
        if (wt === 'tree' && !ht && !st) {
          // A folder nothing in HEAD or the index lives in. Ignored: skipped, or one ignored entry as git lists it
          // (`! build/`); a repository of its own: one untracked entry.
          if (await isIgnored(filepath, 'dir')) {
            if (o.ignored) ignoredFolders.push(filepath as RelPath);
            return null;
          }
          if (await isRepository(fs, `${base}/${filepath}`)) {
            nested.push(filepath as RelPath);
            return null;
          }
        }
        return undefined;
      }
      const row: Row = { path: filepath as RelPath };
      if (ht === 'blob') {
        row.headOid = await head!.oid();
        row.headMode = await head!.mode();
      }
      if (st === 'blob') {
        row.stageOid = await stage!.oid();
        row.stageMode = await stage!.mode();
      }
      if (wt === 'blob') {
        // git asks the ignore rules for every file that is not in the index, also for one of the last commit that
        // was taken out of the index (`git rm --cached`): that one is a staged deletion and no new file (P7).
        if (!row.stageOid && (await isIgnored(filepath, 'file'))) {
          if (!o.ignored && !row.headOid) return null;
          row.ignored = true;
        } else if (!flags.get(filepath)?.skipWorktree) {
          row.workdirOid = await workdir!.oid();
          row.workdirMode = await workdir!.mode();
        }
      }
      return row;
    },
  })) as Row[] | undefined;

  const unmerged: StatusEntry[] = [...stages].map(([path, s]) => ({
    path: path as RelPath,
    kind: 'unmerged',
    index: 'unmerged',
    worktree: 'unmerged',
    conflict: conflictKindOfStages(s),
  }));
  const tracked: StatusEntry[] = [];
  const untracked: StatusEntry[] = nested.map((path) => ({ path, kind: 'untracked', index: 'unmodified', worktree: 'added', nestedRepository: true }));
  const ignored: StatusEntry[] = ignoredFolders.map((path) => ({ path, kind: 'ignored', index: 'unmodified', worktree: 'unmodified' }));
  const deleted: (RenameCandidate & { entry: StatusEntry })[] = [];
  const added: (RenameCandidate & { entry: StatusEntry })[] = [];
  const read = (oid: string) => async () => (await iso.readBlob({ fs, dir, gitdir, oid, cache })).blob;

  for (const r of flatten(rows)) {
    if (stages.has(r.path)) continue;
    if (r.ignored) {
      if (o.ignored) ignored.push({ path: r.path, kind: 'ignored', index: 'unmodified', worktree: 'unmodified' });
      // An ignored file the last commit holds: its deletion from the index is listed below, the file itself is not.
      if (!r.headOid) continue;
    }
    if (!r.headOid && !r.stageOid) {
      if (r.workdirOid) untracked.push({ path: r.path, kind: 'untracked', index: 'unmodified', worktree: 'added' });
      continue;
    }
    const f = flags.get(r.path);
    if (f?.intentToAdd) {
      // `git add -N`: tracked, nothing staged (the index holds the empty blob).
      if (!r.headOid) {
        if (r.workdirOid) tracked.push({ path: r.path, kind: 'tracked', index: 'unmodified', worktree: 'added', headOid: ZERO, indexOid: ZERO });
        else tracked.push({ path: r.path, kind: 'tracked', index: 'unmodified', worktree: 'deleted', headOid: r.stageOid!, indexOid: r.stageOid! });
        continue;
      }
      // Removed from the index and added again with -N: a deletion staged, a new file in the worktree (`DA`).
      const entry: StatusEntry = {
        path: r.path,
        kind: 'tracked',
        index: 'deleted',
        worktree: r.workdirOid ? 'added' : 'unmodified',
        headOid: r.headOid,
        indexOid: ZERO,
      };
      tracked.push(entry);
      deleted.push({ path: r.path, oid: r.headOid, mode: modeString(r.headMode), read: read(r.headOid), entry });
      continue;
    }
    let index: FileState = 'unmodified';
    if (r.headOid && !r.stageOid) index = 'deleted';
    else if (!r.headOid && r.stageOid) index = 'added';
    else if (r.headOid !== r.stageOid || r.headMode !== r.stageMode) index = isLink(r.headMode) !== isLink(r.stageMode) ? 'type-changed' : 'modified';
    let worktree: FileState = 'unmodified';
    if (r.stageOid && f?.skipWorktree) {
      // Outside the sparse checkout: git does not look at the worktree.
    } else if (r.stageOid) {
      if (!r.workdirOid) worktree = 'deleted';
      else if (r.workdirOid !== r.stageOid || (o.execBit && r.workdirMode !== r.stageMode)) worktree = 'modified';
    } else if (r.workdirOid) {
      // Deleted in the index but still on disk: git lists it twice, as a deletion and as a new file.
      untracked.push({ path: r.path, kind: 'untracked', index: 'unmodified', worktree: 'added' });
    }
    if (index === 'unmodified' && worktree === 'unmodified') continue;
    const entry: StatusEntry = { path: r.path, kind: 'tracked', index, worktree, headOid: r.headOid ?? ZERO, indexOid: r.stageOid ?? ZERO };
    tracked.push(entry);
    if (index === 'deleted') deleted.push({ path: r.path, oid: r.headOid!, mode: modeString(r.headMode), read: read(r.headOid!), entry });
    if (index === 'added') added.push({ path: r.path, oid: r.stageOid!, mode: modeString(r.stageMode), read: read(r.stageOid!), entry });
  }

  if (deleted.length && added.length) {
    const { pairs } = await detectRenames(deleted, added, o.renameCache ? { cache: o.renameCache } : {});
    const gone = new Set<StatusEntry>();
    for (const p of pairs) {
      const src = deleted.find((d) => d.path === p.from)!;
      const dst = added.find((a) => a.path === p.to)!;
      gone.add(src.entry);
      const i = tracked.indexOf(dst.entry);
      tracked[i] = { ...dst.entry, origPath: p.from, index: 'renamed', score: p.similarity, headOid: src.oid };
    }
    for (let i = tracked.length - 1; i >= 0; i--) if (gone.has(tracked[i]!)) tracked.splice(i, 1);
  }
  const byPath = (a: StatusEntry, b: StatusEntry) => comparePathBytes(a.path, b.path);
  // git's porcelain v2 order: changed files, then conflicted, untracked and ignored ones, each sorted by path.
  return [...tracked.sort(byPath), ...unmerged.sort(byPath), ...untracked.sort(byPath), ...ignored.sort(byPath)];
}

/** A worktree folder git treats as a repository of its own: a `.git` folder with a `HEAD`, or a `.git` file naming one. */
async function isRepository(fs: IsoGitFs, folder: string): Promise<boolean> {
  const dotgit = await fs.promises.stat(`${folder}/.git`).catch(() => null);
  if (!dotgit) return false;
  if (dotgit.isDirectory())
    return fs.promises.stat(`${folder}/.git/HEAD`).then(
      () => true,
      () => false,
    );
  const text = await fs.promises.readFile(`${folder}/.git`, 'utf8').catch(() => '');
  return typeof text === 'string' && text.startsWith('gitdir: ');
}

function flatten(rows: unknown): Row[] {
  const out: Row[] = [];
  const visit = (x: unknown) => {
    if (!x) return;
    if (Array.isArray(x)) for (const y of x) visit(y);
    else out.push(x as Row);
  };
  visit(rows);
  return out;
}
