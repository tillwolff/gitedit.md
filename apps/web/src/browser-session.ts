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
 *
 * The lock alone picked the wrong tab when two tabs opened together after a restart (round 3 review, R3-5): the first
 * page found no cookie and set it, the second page found it, and when the second tab's worker started first, the one
 * tab that held the lock was told "continuing" and the one that knew better was not the first. The sign-in then
 * outlived the browser. So where the cookie works, the page that finds the session new says when
 * ({@link BrowserSession.startedAt}), and its worker ends every such sign-in saved before that moment even when it is
 * not the first tab; a sign-in another tab makes in the new session is younger and stays ({@link endsSessionSignIns}).
 *
 * The worker reads the sign-ins when it starts (once the page's first message is in), not when the page first asks:
 * what the first tab ends is what was stored when it started. A sign-in another tab makes later in the session stays,
 * also when that read failed and is tried again ({@link endsSessionSignIns}).
 *
 * What this does not do. The page marks the session when it loads, and only that load says the session is new: a page
 * that is closed, reloaded or left before its worker has started and read the sign-ins leaves the sign-in until its 8
 * hours are over. That is a moment when the app comes from the service worker's cache, and as long as the load on a
 * slow first load after an update. The tab's mark counts before the cookie: a tab the browser brings back with its
 * `sessionStorage` but without the session cookie continues the session. In a browser that restores its last session
 * with its session cookies (above) the sign-in ends only with its 8 hours. Clearing the cookie while the app is open
 * in another tab ends the sign-in in every tab the next time a tab opens. And none of this is a barrier against
 * somebody who uses the browser's developer tools on this profile: the sign-in is still stored (encrypted) until a
 * tab removes it, and whoever sets the cookie by hand continues the session. It keeps the next person who simply
 * opens the app from being signed in.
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

/** What a page knows about the browser session when it loads ({@link readBrowserSession}). */
export interface BrowserSession {
  /**
   * Whether an earlier page ran in this browser session. `true` too when the tab's storage is blocked and no cookie can
   * be read: nothing can tell, and a sign-in is then kept as before rather than lost on every reload.
   */
  readonly continuing: boolean;
  /**
   * When this page found the browser session new by its cookie (`now()`): the cookie works, was not there, and this tab
   * was not loaded before. `null` when the session continues or the cookie cannot tell.
   */
  readonly startedAt: number | null;
}

/** Whether an earlier page ran in this browser session ({@link readBrowserSession}), marking this one. */
export function continuesBrowserSession(env: BrowserSessionEnv): boolean {
  return readBrowserSession(env).continuing;
}

/** Reads the signs of a running browser session and marks this page (the cookie and the tab's storage). */
export function readBrowserSession(env: BrowserSessionEnv, now: () => number = Date.now): BrowserSession {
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
  if (cookie === true || mark === true) return { continuing: true, startedAt: null };
  // Neither could be read: nothing tells.
  if (cookie === null && mark === null) return { continuing: true, startedAt: null };
  // New. The cookie says so itself where it works (it was read as absent and kept what was written).
  return { continuing: false, startedAt: cookie === false ? now() : null };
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

/**
 * Which sign-ins made without "Stay signed in" a tab ends when it starts (`accounts.ts` `newBrowserSession`): those
 * saved before `before`, or none (`false`). `session` is what the tab's page read ({@link readBrowserSession}),
 * `firstTab` what its worker's lock said ({@link firstTabOfBrowserSession}). The worker reads the sign-ins when it
 * starts, without being asked, so "when it starts" is true of that read.
 *
 * - No other tab is open and the page found the session new (by its cookie, or by the tab's mark where the cookie is
 *   blocked): all of them. This case asks no clock, so a clock set back since the sign-in changes nothing.
 * - Another tab's worker started first, but this tab's page found the session new by its cookie: every such sign-in
 *   saved before that moment (round 3 review, R3-5). This compares two readings of the clock; `accounts.ts` also ends a
 *   sign-in whose time has not come yet, which is what a clock set back leaves.
 * - The first case again, but the read at the start failed (storage trouble) and is tried again (`triedAt`: when the
 *   first try began): other tabs may have opened and signed in since, so "all of them" would take their sign-in too.
 *   Those saved before the page found the session new, or before the first try where the cookie cannot tell (no
 *   other tab's worker ran before it). Two readings of the clock, as in the second case.
 */
export function endsSessionSignIns(session: BrowserSession, firstTab: boolean, triedAt: number | null = null): false | { readonly before: number } {
  if (firstTab && !session.continuing) return { before: triedAt === null ? Number.POSITIVE_INFINITY : (session.startedAt ?? triedAt) };
  return session.startedAt !== null ? { before: session.startedAt } : false;
}
