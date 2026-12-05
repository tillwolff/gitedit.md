import { isGitEditError, type RelPath, type RepoId } from '@gitedit/platform';
import type { ConflictEntry, StashEntry } from '@gitedit/git';
import type { GitCore } from './gitState';

/**
 * Stash entries whose changes went back with conflicts (FR-GIT-03, FR-GIT-04): the one git keeps a pull's set-aside
 * edits in when they overlap what it brought (Sync's overlap, `PullResult.autostash`; also when a pull that stopped at
 * conflicts ends), and GitEdit's own entries that "Put my changes back" or a merge applied with conflicts. The files
 * hold both versions then (Conflicted in Changes, Mark resolved), so the entry is only a copy; it stays while one of
 * them is unmerged or still has git's marker lines, and is dropped, by its commit id, once every one is sorted out:
 * marked resolved, committed, or resolved in another tool. Left in the stash list, git's entry piles up there, and
 * GitEdit's ("Changes set aside on main …") would be put back again the next time that branch is opened.
 *
 * Which entries these are is kept in app data per repository (`repo/<id>/overlap-stashes`: commit id, message and the
 * files), so the drop also happens after an app restart or a window reload. Only an entry listed with that commit id and
 * message is dropped: never one the user made, nor one another tool pushed meanwhile.
 */
export interface OverlapStashes {
  /** The stash entry `oid` keeps changes that went back with conflicts in `paths`: dropped once those are sorted out. */
  keep(entry: { readonly oid: string; readonly message: string; readonly paths: readonly RelPath[] }): Promise<void>;
  /**
   * After a merge or rebase with a pull's set-aside changes ended (Finish, Cancel): git's new `autostash` entry, if the
   * changes overlapped (`before`: the stash entries' commit ids before it ended).
   */
  adoptAutostash(before: ReadonlySet<string>): Promise<void>;
  /** The stash entries' commit ids now (`[]` when they cannot be read), for {@link OverlapStashes.adoptAutostash}. */
  stashOids(): Promise<ReadonlySet<string>>;
  /** Drops the entries whose files are sorted out now (it runs by itself whenever the Changes view changes). */
  settle(): Promise<void>;
}

interface KeptEntry {
  readonly oid: string;
  readonly message: string;
  readonly paths: readonly RelPath[];
}

interface Saved {
  readonly v: 1;
  readonly entries: readonly KeptEntry[];
}

/** The labels `stash apply` writes on its marker lines, git's autostash apply included (not translated). */
const STASH_LABELS: NonNullable<ConflictEntry['markerLabels']> = { ours: 'Updated upstream', theirs: 'Stashed changes' };
/** The message git stores a merge's or rebase's set-aside changes with when they do not go back cleanly. */
const AUTOSTASH = 'autostash';
const recordKey = (repoId: RepoId) => `repo/${repoId}/overlap-stashes`;

export function createOverlapStashes(
  core: GitCore,
  o: { readonly countMarkers: (bytes: Uint8Array, labels?: ConflictEntry['markerLabels']) => { readonly open: number; readonly close: number } },
): OverlapStashes {
  const { ctx } = core;
  const host = () => core.host();
  let entries: KeptEntry[] = [];
  let generation = 0;
  let loaded: Promise<void> = Promise.resolve();
  let running: Promise<void> | null = null;
  let again = false;

  const persist = async (repoId: RepoId) => {
    if (entries.length > 0) await ctx.appData.set(recordKey(repoId), { v: 1, entries } satisfies Saved);
    else await ctx.appData.delete(recordKey(repoId));
  };

  /**
   * Whether `path` still has git's marker lines: more `<<<<<<< Updated upstream` or `>>>>>>> Stashed changes` lines than
   * the side with the most has as its own text (the version committed now, the set-aside one), so a page that shows such
   * lines as an example does not keep the entry forever. A file that cannot be read counts as not sorted out.
   */
  const markersLeft = async (id: RepoId, oid: string, path: RelPath): Promise<boolean> => {
    let bytes: Uint8Array;
    try {
      bytes = await host().fsReadFile(id, path);
    } catch (err) {
      return !isGitEditError(err, 'NOT_FOUND');
    }
    const file = o.countMarkers(bytes, STASH_LABELS);
    if (file.open === 0 && file.close === 0) return false;
    const sides = await Promise.all(
      ['HEAD', oid].map((rev) =>
        host()
          .gitReadBlob(id, rev, path)
          .then(
            (b) => o.countMarkers(b.bytes, STASH_LABELS),
            () => ({ open: 0, close: 0 }),
          ),
      ),
    );
    const most = (k: 'open' | 'close') => Math.max(0, ...sides.map((s) => s[k]));
    return file.open > most('open') || file.close > most('close');
  };

  const settleCore = async () => {
    await loaded;
    const r = ctx.repo.get();
    if (!r || entries.length === 0) return;
    const gen = generation;
    const id = r.repoId;
    // The files of a merge or rebase in progress are its own; one that ends puts set-aside changes back first.
    if ((await host().gitSnapshot(id)).operation) return;
    const unmerged = new Set((await host().gitStatus(id, {})).filter((e) => e.kind === 'unmerged').map((e) => e.path));
    const done: KeptEntry[] = [];
    for (const e of entries) {
      if (e.paths.some((p) => unmerged.has(p))) continue;
      let left = false;
      for (const p of e.paths) if (!left) left = await markersLeft(id, e.oid, p);
      if (!left) done.push(e);
    }
    if (done.length === 0 || gen !== generation) return;
    const listed = await host().gitStashes(id);
    for (const e of done) {
      if (listed.some((s) => s.oid === e.oid && s.message === e.message)) {
        try {
          await host().gitStashDrop(id, e.oid);
        } catch (err) {
          // Gone already (dropped in another tool): forgotten. Otherwise (the list kept changing) it is tried again.
          if (!isGitEditError(err, 'NOT_FOUND')) continue;
        }
      }
      if (gen !== generation) return;
      entries = entries.filter((x) => x.oid !== e.oid);
    }
    await persist(id);
  };

  const settle = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = settleCore()
      // Tried again on the next change of the Changes view; the entry stays until then.
      .catch(() => {})
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          void settle();
        }
      });
    return running;
  };

  const opened = (r: { readonly repoId: RepoId } | null) => {
    generation++;
    entries = [];
    if (!r) return;
    const gen = generation;
    loaded = ctx.appData
      .get<Saved>(recordKey(r.repoId))
      .then((saved) => {
        if (gen !== generation || saved?.v !== 1 || !Array.isArray(saved.entries)) return;
        const kept = new Set(entries.map((e) => e.oid));
        entries = [...saved.entries.filter((e) => !kept.has(e.oid)), ...entries];
      })
      .catch(() => {});
    void loaded.then(() => settle());
  };
  ctx.repo.subscribe(opened);
  if (ctx.repo.get()) opened(ctx.repo.get());
  // Mark resolved, a commit, a pull's unstage of the sorted-out files, or a resolve in another tool: the Changes view
  // shows the files no longer conflicted.
  core.changes.subscribe((c) => {
    if (!c || entries.length === 0) return;
    const conflicted = new Set(c.groups.conflicted.map((e) => e.path));
    if (entries.some((e) => e.paths.every((p) => !conflicted.has(p)))) void settle();
  });

  const keep: OverlapStashes['keep'] = async (entry) => {
    await loaded;
    const r = ctx.repo.get();
    if (!r || entry.paths.length === 0) return;
    entries = [...entries.filter((e) => e.oid !== entry.oid), { oid: entry.oid, message: entry.message, paths: [...entry.paths] }];
    await persist(r.repoId).catch(ctx.onError);
  };

  const stashOids = async (): Promise<ReadonlySet<string>> => {
    const r = ctx.repo.get();
    const list: StashEntry[] = r
      ? await host()
          .gitStashes(r.repoId)
          .catch(() => [])
      : [];
    return new Set(list.map((s) => s.oid));
  };

  return {
    keep,
    stashOids,
    async adoptAutostash(before) {
      const r = ctx.repo.get();
      if (!r) return;
      const id = r.repoId;
      const entry = (await host().gitStashes(id)).find((s) => !before.has(s.oid) && s.message === AUTOSTASH);
      if (!entry || (await host().gitSnapshot(id)).operation) return;
      const paths = (await host().gitConflicts(id)).map((c) => c.path);
      await keep({ oid: entry.oid, message: entry.message, paths });
    },
    settle,
  };
}
