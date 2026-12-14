/**
 * A reload keeps the tab's place (D-60): the repository the tab has open is remembered in `sessionStorage` (this tab
 * only, and only while it stays open), and after a reload, "Reload to update" among them, the tab opens it again and
 * returns to the screen it showed. Until it has, the app shows the start page (a repository screen without a
 * repository goes there). A repository that can no longer be opened (removed from this browser) is forgotten.
 *
 * The desktop app has no reload; its windows open at Welcome.
 */

/** The `sessionStorage` key of the tab's open repository (its folder, `/repos/<name>`). */
export const OPEN_REPOSITORY_KEY = 'gitedit:open-repository';

export interface ReopenDeps {
  readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  readonly repositories: {
    readonly current: { subscribe(listener: (repo: { readonly absPath: string } | null) => void): () => void };
    open(absPath: string): Promise<{ readonly kind: string }>;
  };
  /** The hash the tab had when it loaded (before the app replaced it with the start page). */
  readonly hash: string;
  /** Whether a hash shows a screen of the open repository (the app's `parseLocation` and `REPOSITORY_SCREENS`). */
  isRepositoryScreen(hash: string): boolean;
  /** Returns to `hash` without a new history entry (the app's router). */
  restore(hash: string): void;
}

/**
 * Reopens the repository the tab had open before the reload, then keeps the remembered repository up to date. The
 * promise settles once the reopening is done or given up (tests).
 */
export function keepRepositoryAcrossReloads(d: ReopenDeps): Promise<void> {
  const read = (): string | null => {
    try {
      return d.storage?.getItem(OPEN_REPOSITORY_KEY) ?? null;
    } catch {
      return null;
    }
  };
  const write = (absPath: string | null) => {
    try {
      if (absPath === null) d.storage?.removeItem(OPEN_REPOSITORY_KEY);
      else d.storage?.setItem(OPEN_REPOSITORY_KEY, absPath);
    } catch {
      // Storage switched off or full: the tab just starts at the start page after a reload.
    }
  };
  const saved = read();
  let open = false;
  d.repositories.current.subscribe((repo) => {
    if (repo) write(repo.absPath);
    // Closed in this tab (Switch repository): a reload starts at the start page.
    else if (open) write(null);
    open = repo !== null;
  });
  if (saved === null) return Promise.resolve();
  return d.repositories.open(saved).then(
    (result) => {
      if (result.kind !== 'opened') return write(null);
      if (d.isRepositoryScreen(d.hash)) d.restore(d.hash);
    },
    () => write(null),
  );
}
