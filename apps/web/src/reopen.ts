/**
 * A reload keeps the tab's place (D-60): the repository the tab has open is remembered in `sessionStorage` (this tab
 * only, and only while it stays open). After a reload, "Reload to update" among them, the tab opens it again before
 * the app renders, so the app starts on the screen the URL names, as before the reload. Only a reload does this: a
 * link or a typed address that leads to the app starts at the start page. A repository that can no longer be opened
 * (removed from this browser) is forgotten; one that failed for a passing reason is tried again at the next reload.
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
  /** Whether this page load is a reload of the tab (`PerformanceNavigationTiming.type === 'reload'`). */
  readonly reloaded: boolean;
}

/** Errors after which the repository is gone from this browser (anything else may pass: kept for the next reload). */
const GONE = new Set(['NOT_FOUND', 'NOT_A_REPOSITORY', 'INVALID_PATH']);

/**
 * Remembers the tab's open repository and, on a reload, opens it again. Render the app once the promise settles (it
 * never rejects), so nothing the user does races the reopening and the app starts where the tab was.
 */
export async function keepRepositoryAcrossReloads(d: ReopenDeps): Promise<void> {
  const write = (absPath: string | null) => {
    try {
      if (absPath === null) d.storage?.removeItem(OPEN_REPOSITORY_KEY);
      else d.storage?.setItem(OPEN_REPOSITORY_KEY, absPath);
    } catch {
      // Storage switched off or full: the tab just starts at the start page after a reload.
    }
  };
  let saved: string | null = null;
  try {
    saved = d.storage?.getItem(OPEN_REPOSITORY_KEY) ?? null;
  } catch {
    saved = null;
  }
  let open = false;
  d.repositories.current.subscribe((repo) => {
    if (repo) write(repo.absPath);
    // Closed in this tab (Switch repository): a reload starts at the start page.
    else if (open) write(null);
    open = repo !== null;
  });
  if (saved === null || !d.reloaded) return;
  try {
    const result = await d.repositories.open(saved);
    if (result.kind !== 'opened') write(null);
  } catch (err) {
    if (GONE.has(String((err as { code?: unknown } | null)?.code))) write(null);
  }
}

/** Whether this page load reloaded the tab (the browser's navigation timing; `false` where it is not available). */
export function isReload(perf: Pick<Performance, 'getEntriesByType'> | undefined = globalThis.performance): boolean {
  try {
    const nav = perf?.getEntriesByType('navigation')[0] as { type?: string } | undefined;
    return nav?.type === 'reload';
  } catch {
    return false;
  }
}

/** The tab's `sessionStorage`, or `null` where the browser blocks it (reading it then throws `SecurityError`). */
export function tabStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}
