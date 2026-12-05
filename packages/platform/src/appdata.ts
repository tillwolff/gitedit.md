import type { RelPath } from './paths';

/**
 * App data and drafts (IMPLEMENTATION 2.6, 3.8 "Drafts and user state"; NFR-05).
 * Desktop: JSON files and drafts under Electron `userData` (written by the host). Web: IndexedDB + OPFS.
 * Nothing here is ever written inside a repository (FR-GIT-11).
 */

/** Stable id of an opened repository: a hash of its absolute root path (desktop) or `owner/name@host` (web). */
export type RepoId = string;

/**
 * Key-value store for user settings, recent repositories, per-repo UI state (expand/collapse, recent pages).
 * Values must be JSON-serializable. Writes are atomic per key. Keys are namespaced by convention:
 * `settings`, `recent-repositories`, `repo/<RepoId>/tree-state`, `repo/<RepoId>/recent-pages`, ...
 */
export interface AppDataStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Keys with the given prefix. */
  keys(prefix?: string): Promise<string[]>;
  readonly drafts: DraftStore;
}

/** A crash-recovery draft (IMPLEMENTATION 3.4 "Recovery drafts"). */
export interface Draft {
  readonly repoId: RepoId;
  readonly path: RelPath;
  /** The blob the edit started from; on reopen, a mismatch triggers a 3-way merge. `null` for new files. */
  readonly baseBlobOid: string | null;
  /** Full canonical text (LF, no BOM). */
  readonly text: string;
  /** Selection in canonical UTF-16 offsets. */
  readonly selection?: { readonly anchor: number; readonly head: number };
  /** Serialized canonical undo history (opaque JSON owned by `@gitedit/editor`, Q-11). */
  readonly history?: unknown;
  /** Mode the user was in. */
  readonly mode?: 'wysiwyg' | 'source';
  /** Who made the last unsaved edit (FR-AI-27: the purple dot); absent in drafts written before it was kept. */
  readonly lastEditBy?: 'you' | 'ai';
  /** ms since epoch. */
  readonly savedAt: number;
}

export interface DraftSummary {
  readonly repoId: RepoId;
  readonly path: RelPath;
  readonly baseBlobOid: string | null;
  readonly savedAt: number;
  readonly byteLength: number;
  readonly lastEditBy?: 'you' | 'ai';
}

export interface DraftStore {
  get(repoId: RepoId, path: RelPath): Promise<Draft | undefined>;
  /** Overwrites. Implementations write atomically (a torn draft is worse than an old one). */
  put(draft: Draft): Promise<void>;
  delete(repoId: RepoId, path: RelPath): Promise<void>;
  list(repoId?: RepoId): Promise<DraftSummary[]>;
}
