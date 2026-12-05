import { create } from 'zustand';
import { setOverlay } from '../../router';

/**
 * What this window knows about recovery drafts (NFR-05, D-28, D-36). Since D-36 every edit is written to disk as it is
 * made and nothing writes drafts any more; the dialog only shows drafts that earlier versions of GitEdit.md kept.
 * Transient UI state, reset when another repository opens:
 *
 * - `promptPending`: such drafts were found when the repository opened; the dialog opens as soon as a repository screen
 *   shows (not over Welcome or Setup).
 */
export interface RecoveryState {
  /** The services instance and repository this state belongs to. */
  readonly owner: object | null;
  readonly repoId: string | null;
  readonly promptPending: boolean;
}

export const useRecoveryStore = create<RecoveryState>()(() => ({ owner: null, repoId: null, promptPending: false }));

/** A repository opened (or closed: `null`), or other services took over: forget what the previous one knew. */
export function resetRecovery(owner: object | null, repoId: string | null): void {
  useRecoveryStore.setState({ owner, repoId, promptPending: false });
}

/** Opens the "Recover unsaved changes" dialog (`overlay=recovery`), optionally with `key` selected. */
export function openRecovery(key?: string, o: { readonly replace?: boolean } = {}): void {
  setOverlay('recovery', key ? { item: key } : {}, o);
}
