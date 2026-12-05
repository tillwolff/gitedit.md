import type { ReactNode } from 'react';
import type { IconName } from '@gitedit/ui';
import type { AppServices, IsoDate, Observable, RepoPath } from '../../services/types';

/**
 * The recovery dialog's items (NFR-05, D-28), pluggable per kind: pages register here (`pageItems.tsx`); diagrams
 * (draw.io drafts) add their own {@link RecoverySource} with `kind: 'diagram'` and a before/after image comparison.
 *
 * The dialog knows nothing about a kind: it lists every source's items, shows the selected item's `renderCompare()`,
 * and calls `restore()` / `discard()` (after a confirmation) on it.
 */
export interface RecoveryItem {
  /** `'page'`, `'diagram'`, … (one per {@link RecoverySource}). */
  readonly kind: string;
  /** Unique across kinds: `${kind}:${path}` ({@link recoveryKey}). Selection, `o.item` in the URL, the "known" set. */
  readonly key: string;
  readonly path: RepoPath;
  /** List row title ("Deploy to production", "overview.drawio.svg"). */
  readonly title: string;
  /** List row sub line (the path relative to the docs root). */
  readonly description: string;
  /** When the draft was last written. */
  readonly savedAt: IsoDate;
  readonly icon: IconName;
  /** "page" / "diagram", for confirmations ("Discard the unsaved changes to this page?"). */
  readonly noun: string;
  /** The side-by-side comparison of the selected item (fills the dialog body; fetch inside, key by `key`). */
  renderCompare(): ReactNode;
  /**
   * "Restore": write the draft into the file and open its editor (D-36; pages: Edit). The dialog closes when it
   * resolves (a rejection is shown in the dialog); the draft leaves the list once it is written.
   */
  restore(): Promise<void>;
  /** "Discard" (confirmed by the dialog): drop the draft; the file stays as it is on disk. */
  discard(): Promise<void>;
}

/** Where items of one kind come from. Register with {@link registerRecoverySource}. */
export interface RecoverySource {
  readonly kind: string;
  /** Live items of this kind (identity-stable while unchanged; `[]` without a repository). */
  items(services: AppServices): Observable<readonly RecoveryItem[]>;
  /**
   * Fresh count right after a repository opened (drafts left by an earlier run, a crash or a closed window). The
   * dialog opens by itself when any source reports items here.
   */
  pending(services: AppServices): Promise<number>;
}

const sources: RecoverySource[] = [];

/** Adds a source (once per kind; a second registration of the same kind replaces the first). Returns an unregister. */
export function registerRecoverySource(source: RecoverySource): () => void {
  const i = sources.findIndex((s) => s.kind === source.kind);
  if (i >= 0) sources.splice(i, 1, source);
  else sources.push(source);
  return () => {
    const k = sources.indexOf(source);
    if (k >= 0) sources.splice(k, 1);
  };
}

/** The registered sources, in registration order (pages first). */
export function recoverySources(): readonly RecoverySource[] {
  return sources;
}

export function recoveryKey(kind: string, path: RepoPath): string {
  return `${kind}:${path}`;
}

/**
 * Every source's items as one observable, newest draft first. Snapshots keep their identity until a source changes
 * (`useObservable`). Create it once per services instance.
 */
export function combinedRecoveryItems(services: AppServices, list: readonly RecoverySource[] = recoverySources()): Observable<readonly RecoveryItem[]> {
  const parts = list.map((s) => s.items(services));
  let lastParts: readonly (readonly RecoveryItem[])[] | null = null;
  let last: readonly RecoveryItem[] = [];
  const get = () => {
    const now = parts.map((p) => p.get());
    if (!lastParts || now.some((p, i) => p !== lastParts![i])) {
      lastParts = now;
      last = now.flat().sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    }
    return last;
  };
  return {
    get,
    subscribe(listener) {
      const offs = parts.map((p) => p.subscribe(() => listener(get())));
      return () => {
        for (const off of offs) off();
      };
    },
  };
}
