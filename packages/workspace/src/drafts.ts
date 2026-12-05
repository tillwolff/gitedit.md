import type { Draft, DraftStore, RelPath, RepoId } from '@gitedit/platform';
import { merge3 } from './core/merge3';

/**
 * Recovery drafts (NFR-05, FR-EDIT-15, D-28, D-36; IMPLEMENTATION 3.4 "Recovery drafts", 3.8 "Drafts and user
 * state"). Drafts live in app data, never in the repo, keyed by repo, path and base blob OID. Since D-36 every edit is
 * written to the file as it is made and nothing writes drafts any more: this service only lists, reconciles and
 * deletes the drafts that earlier versions of GitEdit.md kept. Writing a page leaves them alone (a kept draft is older
 * than the file, so its base must stay the version it was typed on for `reconcile` to merge it correctly).
 */

export type DraftRecovery =
  | { readonly kind: 'none' }
  /** The disk file still has the draft's base: restore the draft as-is. */
  | { readonly kind: 'restore'; readonly draft: Draft }
  /** The disk changed; a clean 3-way merge (base, draft, disk) succeeded. */
  | { readonly kind: 'merged'; readonly draft: Draft; readonly text: string }
  /** The disk changed and the merge conflicts: the UI offers compare / keep draft / discard. */
  | { readonly kind: 'conflict'; readonly draft: Draft; readonly diskText: string; readonly baseText: string | null }
  /** The file was deleted on disk. */
  | { readonly kind: 'orphaned'; readonly draft: Draft };

export interface DraftService {
  discard(path: RelPath): Promise<void>;
  /** Reconciles a draft with the current disk content (`baseText` is read from git by the draft's base oid). */
  reconcile(path: RelPath, disk: { text: string; oid: string } | null, readBase: (oid: string) => Promise<string | null>): Promise<DraftRecovery>;
  /**
   * Kept drafts, newest first; `baseBlobOid` tells whether the disk moved on since (NFR-05 recovery review),
   * `lastEditBy` who made the last edit (FR-AI-27).
   */
  list(): Promise<readonly { path: RelPath; savedAt: number; baseBlobOid: string | null; lastEditBy?: 'you' | 'ai' }[]>;
}

export function createDraftService(store: DraftStore, repoId: RepoId): DraftService {
  return {
    async discard(path) {
      await store.delete(repoId, path);
    },
    async reconcile(path, disk, readBase) {
      const draft = await store.get(repoId, path);
      if (!draft) return { kind: 'none' };
      if (disk === null) return draft.baseBlobOid === null ? { kind: 'restore', draft } : { kind: 'orphaned', draft };
      if (draft.text === disk.text) {
        await store.delete(repoId, path); // nothing to recover
        return { kind: 'none' };
      }
      if (draft.baseBlobOid === disk.oid) return { kind: 'restore', draft };
      const baseText = draft.baseBlobOid ? await readBase(draft.baseBlobOid).catch(() => null) : null;
      if (baseText === null) return { kind: 'conflict', draft, diskText: disk.text, baseText: null };
      const merged = merge3(baseText, draft.text, disk.text);
      if (merged.clean) return { kind: 'merged', draft, text: merged.text };
      return { kind: 'conflict', draft, diskText: disk.text, baseText };
    },
    async list() {
      const all = await store.list(repoId);
      return all
        .map((d) => ({ path: d.path, savedAt: d.savedAt, baseBlobOid: d.baseBlobOid, ...(d.lastEditBy ? { lastEditBy: d.lastEditBy } : {}) }))
        .sort((a, b) => b.savedAt - a.savedAt);
    },
  };
}
