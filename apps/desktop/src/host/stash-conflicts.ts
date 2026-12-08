import { isAbsolute } from 'node:path';
import type { StashConflictMarker, StashConflictRecords } from '@gitedit/git';
import type { AppDataStore } from '@gitedit/platform';

/**
 * The conflicts GitEdit's own `stash apply` left (a pull's set-aside changes that did not go back cleanly, FR-GIT-03;
 * set-aside work put back, FR-GIT-04), noted by the host in its private store (`<userData>/host-data`, which no HostApi
 * call reaches) so their markers keep git's labels (`Updated upstream`, `Stashed changes`) after the app or its host
 * restarts (B4, FR-GIT-07). Without the note every marker line in those files counted, so Stage all kept a page that
 * shows markers as an example (a code block about conflicts) conflicted after a restart.
 *
 * Each record is a git dir and the conflicts' keys (path and both sides' blobs, `CliRepo`'s `conflictKey`): a key only
 * counts while the index has a conflict with that path and those blobs, so a later conflict another tool left in the
 * page is not taken for it. `CliRepo.conflicts` drops a repository's record once it has no conflicts, and the host asks
 * it when it opens a repository that has one, so a record whose conflicts were sorted out in a terminal while the app
 * was closed is dropped then. (One case stays as it was before this note: `git checkout -m` on a file of that conflict
 * writes its markers again with other labels, the same blobs, which the app then takes for the page's own text.)
 */
export const STASH_CONFLICTS_KEY = 'git-stash-conflicts';

/** At most this many repositories are noted (the oldest are left out); after a restart, one left out counts every marker line, as before. */
export const MAX_REPOS = 64;
/** At most this many conflicts per repository are noted; a stash apply that left more is kept in memory for this run only. */
export const MAX_ENTRIES = 10_000;

/** One conflict's key: a path (no NUL), then the blob ids of both sides (hex, empty for a missing side). */
const ENTRY = /^[^\0]+\0(?:[0-9a-f]{40}|[0-9a-f]{64})?\0(?:[0-9a-f]{40}|[0-9a-f]{64})?$/;

interface StoredRecord {
  readonly gitDir: string;
  readonly entries: readonly string[];
}

/** The note as read: git dir to record, oldest first; a missing or malformed value reads as none, unusable entries are left out. */
export async function readStashConflicts(store: Pick<AppDataStore, 'get'>): Promise<Map<string, StashConflictMarker>> {
  const out = new Map<string, StashConflictMarker>();
  const value = await store.get<unknown>(STASH_CONFLICTS_KEY);
  const records = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).records : undefined;
  if (!Array.isArray(records)) return out;
  for (const r of records.slice(-MAX_REPOS)) {
    if (!r || typeof r !== 'object') continue;
    const { gitDir, entries } = r as Record<string, unknown>;
    if (typeof gitDir !== 'string' || gitDir.length > 4096 || gitDir.includes('\0') || !isAbsolute(gitDir) || !Array.isArray(entries)) continue;
    if (entries.length > MAX_ENTRIES) continue;
    const ok = entries.filter((e): e is string => typeof e === 'string' && e.length <= 8192 && ENTRY.test(e));
    if (ok.length === 0) continue;
    out.delete(gitDir);
    out.set(gitDir, { entries: new Set(ok) });
  }
  return out;
}

export interface StoredStashConflicts extends StashConflictRecords {
  /** Resolves when every change made so far is written (or failed and was logged). */
  flush(): Promise<void>;
}

/**
 * Records kept in memory (`initial`, from {@link readStashConflicts}) and written to `store` after every change, in
 * order: the newest {@link MAX_REPOS} that have at most {@link MAX_ENTRIES} conflicts (memory keeps them all for this
 * run). A write that fails is logged and the records stay in memory for this run. `store` `null` (the note could not be
 * read, so a write would drop the other repositories' records) keeps them in memory only.
 */
export function storedStashConflicts(
  store: Pick<AppDataStore, 'set'> | null,
  initial: Map<string, StashConflictMarker>,
  log: (message: string, err?: unknown) => void,
): StoredStashConflicts {
  const records = new Map(initial);
  let writing: Promise<void> = Promise.resolve();
  const save = () => {
    if (!store) return;
    // One with more conflicts than that stays in memory only: after a restart every marker line in them counts.
    const kept = [...records].filter(([, m]) => m.entries.size <= MAX_ENTRIES).slice(-MAX_REPOS);
    const value = kept.length === 0 ? undefined : { records: kept.map(([gitDir, m]): StoredRecord => ({ gitDir, entries: [...m.entries] })) };
    writing = writing
      .then(() => store.set(STASH_CONFLICTS_KEY, value))
      .catch((err: unknown) => log('the conflicts of put-back changes could not be noted; their markers lose their labels after a restart', err));
  };
  return {
    get: (gitDir) => records.get(gitDir),
    set(gitDir, marker) {
      // The newest last: the note keeps the newest.
      records.delete(gitDir);
      records.set(gitDir, marker);
      save();
    },
    delete(gitDir) {
      if (records.delete(gitDir)) save();
    },
    async flush() {
      // Also the writes of changes made while waiting (a pull that ended meanwhile).
      for (let last: Promise<void> | null = null; last !== writing;) {
        last = writing;
        await last;
      }
    },
  };
}
