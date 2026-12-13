/**
 * `git status` for the web engine (D-12, FR-GIT-02), on isomorphic-git: the same {@link StatusEntry} list the CLI
 * engine parses from `git status --porcelain=v2 --untracked-files=all --find-renames`, so the Changes screen cannot
 * tell the engines apart. isomorphic-git's own `statusMatrix` loses what the app needs (blob ids, modes, the
 * "deleted in the index but still on disk" pair, renames), so this walks HEAD, the worktree and the index itself and
 * adds git's rename detection ({@link detectRenames}) between HEAD and the index, as `git status` does.
 *
 * Conflicted index entries (stages 1 to 3) are read from the index file itself ({@link readIndexConflicts}), since
 * isomorphic-git's walker returns one of their stages as if it were staged.
 *
 * Not covered: the `.gitattributes` clean filters (`text`, `eol`). A file checked in with LF whose worktree copy has
 * CRLF shows as modified, where git shows nothing (a known gap in the parity tests).
 */
import * as iso from 'isomorphic-git';
import type { RelPath } from '@gitedit/platform';
import type { FileState, StatusEntry } from '../types';
import type { IsoGitFs } from './fs';
import { readIndexConflicts } from './index-file';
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

export async function webStatus(o: WebStatusOptions): Promise<StatusEntry[]> {
  const { fs, dir } = o;
  const gitdir = o.gitdir ?? `${dir.replace(/\/$/, '')}/.git`;
  const cache = o.cache ?? {};
  let headRef: string | null = null;
  try {
    headRef = await iso.resolveRef({ fs, dir, gitdir, ref: 'HEAD' });
  } catch {
    headRef = null; // unborn branch: every index entry is added
  }
  const trees = headRef ? [iso.TREE({ ref: 'HEAD' }), iso.WORKDIR(), iso.STAGE()] : [iso.WORKDIR(), iso.STAGE()];
  const rows = (await iso.walk({
    fs,
    dir,
    gitdir,
    cache,
    trees,
    map: async (filepath, entries) => {
      if (filepath === '.') return undefined;
      const [head, workdir, stage] = headRef ? entries : [null, ...entries];
      const [ht, wt, st] = await Promise.all([head?.type(), workdir?.type(), stage?.type()]);
      if (ht === 'commit' || st === 'commit') return null; // submodules: not supported on the web
      const blob = ht === 'blob' || wt === 'blob' || st === 'blob';
      if (!blob) {
        // A folder: walk into it unless it is ignored and nothing in it is tracked.
        if (wt === 'tree' && !ht && !st && !o.ignored && (await iso.isIgnored({ fs, dir, gitdir, filepath }))) return null;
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
        if (!row.headOid && !row.stageOid && (await iso.isIgnored({ fs, dir, gitdir, filepath }))) {
          if (!o.ignored) return null;
          row.ignored = true;
        } else {
          row.workdirOid = await workdir!.oid();
          row.workdirMode = await workdir!.mode();
        }
      }
      return row;
    },
  })) as Row[] | undefined;

  const indexBytes = await fs.promises.readFile(`${gitdir}/index`).catch(() => new Uint8Array());
  const conflicts = readIndexConflicts(typeof indexBytes === 'string' ? new TextEncoder().encode(indexBytes) : indexBytes);
  const conflicted = new Set<string>(conflicts.map((c) => c.path));

  const unmerged: StatusEntry[] = conflicts.map((c) => ({ path: c.path, kind: 'unmerged', index: 'unmerged', worktree: 'unmerged', conflict: c.kind }));
  const tracked: StatusEntry[] = [];
  const untracked: StatusEntry[] = [];
  const ignored: StatusEntry[] = [];
  const deleted: (RenameCandidate & { entry: StatusEntry })[] = [];
  const added: (RenameCandidate & { entry: StatusEntry })[] = [];
  const read = (oid: string) => async () => (await iso.readBlob({ fs, dir, gitdir, oid, cache })).blob;

  for (const r of flatten(rows)) {
    if (conflicted.has(r.path)) continue;
    if (r.ignored) {
      ignored.push({ path: r.path, kind: 'ignored', index: 'unmodified', worktree: 'unmodified' });
      continue;
    }
    if (!r.headOid && !r.stageOid) {
      if (r.workdirOid) untracked.push({ path: r.path, kind: 'untracked', index: 'unmodified', worktree: 'added' });
      continue;
    }
    let index: FileState = 'unmodified';
    if (r.headOid && !r.stageOid) index = 'deleted';
    else if (!r.headOid && r.stageOid) index = 'added';
    else if (r.headOid !== r.stageOid || r.headMode !== r.stageMode) index = isLink(r.headMode) !== isLink(r.stageMode) ? 'type-changed' : 'modified';
    let worktree: FileState = 'unmodified';
    if (r.stageOid) {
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
