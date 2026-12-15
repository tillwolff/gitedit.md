import type { LockManagerLike } from '@gitedit/platform-web';

/**
 * Whether the browser session is new (F58 review, T1): "Stay signed in on this browser" off means the GitHub sign-in
 * ends when the browser closes, not only after 8 hours. Two signs tell a running session from a new one:
 *
 * - the tab's `sessionStorage` (`continuesBrowserSession`): set by an earlier load of this tab, so a reload (whose old
 *   worker may be gone before the new one starts) continues the session; a browser that restores its tabs restores
 *   this too, as it does session cookies;
 * - a shared Web Lock every repo worker holds for its life (`firstTabOfBrowserSession`): another open tab holds it.
 *
 * Without either, this tab is the first of a new browser session. (A tab opened in the instant another one reloads
 * counts as new too; it only signs out a sign-in the user chose not to keep.)
 */

/** The `sessionStorage` key this tab sets on its first load. */
export const BROWSER_SESSION_KEY = 'gitedit:browser-session';

/** The Web Lock every repo worker holds (shared) while it runs. */
export const BROWSER_SESSION_LOCK = 'gitedit:browser-session';

/**
 * Whether an earlier load of this tab ran in this browser session, and marks this one. `true` when `storage` is
 * blocked or missing: nothing can tell, and a sign-in is then kept as before rather than lost on every reload.
 */
export function continuesBrowserSession(storage: Pick<Storage, 'getItem' | 'setItem'> | null): boolean {
  if (!storage) return true;
  try {
    const continuing = storage.getItem(BROWSER_SESSION_KEY) === '1';
    storage.setItem(BROWSER_SESSION_KEY, '1');
    return continuing;
  } catch {
    return true;
  }
}

/**
 * `true` when no other tab holds the session lock; then holds it (shared) for the rest of this worker's life. `false`
 * without Web Locks (nothing can tell).
 */
export async function firstTabOfBrowserSession(locks: LockManagerLike | null | undefined): Promise<boolean> {
  if (!locks) return false;
  try {
    const free = await locks.request(BROWSER_SESSION_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock) => lock !== null);
    void locks.request(BROWSER_SESSION_LOCK, { mode: 'shared' }, () => new Promise<never>(() => {})).catch(() => {});
    return free === true;
  } catch {
    return false;
  }
}
