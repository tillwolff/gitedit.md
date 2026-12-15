import type { LockManagerLike } from '@gitedit/platform-web';

/**
 * Whether the browser session is new (F58 review, T1): "Stay signed in on this browser" off means the GitHub sign-in
 * ends when the browser closes, not only after 8 hours. Three signs tell a running session from a new one:
 *
 * - a session cookie (`continuesBrowserSession`), set by the first page of the session: browsers drop it when they
 *   close, and keep it when only the app's tabs close (a bookmark opened later continues the session);
 * - the tab's `sessionStorage`, for a browser that blocks the cookie: set by an earlier load of this tab, so a reload
 *   continues the session;
 * - a shared Web Lock every repo worker holds for its life (`firstTabOfBrowserSession`): another open tab holds it.
 *
 * Without any of them, this tab is the first of a new browser session. A browser that restores its tabs restores the
 * cookie and `sessionStorage` too, and so continues the session, as it does for every site's session cookies.
 */

/** The `sessionStorage` key this tab sets on its first load. */
export const BROWSER_SESSION_KEY = 'gitedit:browser-session';

/** The session cookie (no expiry: it ends with the browser). Its value says nothing about anyone. */
export const BROWSER_SESSION_COOKIE = 'gitedit-session';

/** The Web Lock every repo worker holds (shared) while it runs. */
export const BROWSER_SESSION_LOCK = 'gitedit:browser-session';

export interface BrowserSessionEnv {
  /** The tab's `sessionStorage`; `null` where it is blocked or missing. */
  readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** `document`, for its cookie; `null` where there is none. */
  readonly doc: { cookie: string } | null;
  /** Whether the page is served over HTTPS (the cookie is then `Secure`). */
  readonly secure: boolean;
}

/**
 * Whether an earlier page ran in this browser session, and marks this one (the cookie and the tab's storage). `true`
 * when the tab's storage is blocked and no cookie can be read: nothing can tell, and a sign-in is then kept as before
 * rather than lost on every reload.
 */
export function continuesBrowserSession(env: BrowserSessionEnv): boolean {
  let cookie: boolean | null = null;
  try {
    if (env.doc) {
      cookie = env.doc.cookie.split(';').some((c) => c.trim() === `${BROWSER_SESSION_COOKIE}=1`);
      env.doc.cookie = `${BROWSER_SESSION_COOKIE}=1; Path=/; SameSite=Strict${env.secure ? '; Secure' : ''}`;
      // Cookies blocked in the browser's settings read as none and drop writes without an error: nothing tells then.
      if (!env.doc.cookie.split(';').some((c) => c.trim() === `${BROWSER_SESSION_COOKIE}=1`)) cookie = null;
    }
  } catch {
    cookie = null;
  }
  let mark: boolean | null = null;
  try {
    if (env.storage) {
      mark = env.storage.getItem(BROWSER_SESSION_KEY) === '1';
      env.storage.setItem(BROWSER_SESSION_KEY, '1');
    }
  } catch {
    mark = null;
  }
  if (cookie === true || mark === true) return true;
  // Neither could be read: nothing tells.
  return cookie === null && mark === null;
}

/**
 * `true` when no other tab holds the session lock. Holds it (shared) for the rest of this worker's life either way: the
 * shared request is queued before the probe lets go, so a tab that probes in between finds it taken. `false` without
 * Web Locks (nothing can tell).
 */
export async function firstTabOfBrowserSession(locks: LockManagerLike | null | undefined): Promise<boolean> {
  if (!locks) return false;
  const hold = () => void locks.request(BROWSER_SESSION_LOCK, { mode: 'shared' }, () => new Promise<never>(() => {})).catch(() => {});
  try {
    const free = await locks.request(BROWSER_SESSION_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      hold();
      return lock !== null;
    });
    return free === true;
  } catch {
    return false;
  }
}
