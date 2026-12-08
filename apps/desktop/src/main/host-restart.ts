/**
 * Restarting the host after a crash (B3, NFR-05). Owner: desktop.
 *
 * When the host utilityProcess ends while the app is not quitting, main starts a new one at once, hands it what the old
 * one had from main (the folder and file grants; the AI keys and the GitHub sign-in already follow every start), and
 * then tells every window (`host-restarted`): each one opens its repository again over new ports, its workers watch
 * again and rescan, and the page writes that failed are written (`apps/desktop/src/renderer/main.tsx`).
 *
 * A host that keeps crashing is not restarted forever: after {@link HOST_RESTART_LIMIT} restarts within
 * {@link HOST_RESTART_WINDOW_MS} main stops, and the windows show "A background process stopped" with Reload (which
 * starts a host again).
 */

/** Restarts allowed within {@link HOST_RESTART_WINDOW_MS}. */
export const HOST_RESTART_LIMIT = 3;
export const HOST_RESTART_WINDOW_MS = 60_000;

export interface RestartBudget {
  /** Whether another restart is allowed now; counts it when it is. */
  take(): boolean;
}

export function createRestartBudget(o: { readonly limit?: number; readonly windowMs?: number; readonly now?: () => number } = {}): RestartBudget {
  const limit = o.limit ?? HOST_RESTART_LIMIT;
  const windowMs = o.windowMs ?? HOST_RESTART_WINDOW_MS;
  const now = o.now ?? Date.now;
  let times: number[] = [];
  return {
    take() {
      const t = now();
      times = times.filter((x) => t - x < windowMs);
      if (times.length >= limit) return false;
      times.push(t);
      return true;
    },
  };
}
