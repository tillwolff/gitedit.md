/**
 * Restarting the host after a crash (B3, NFR-05). Owner: desktop.
 *
 * When the host utilityProcess ends while the app is not quitting, main starts a new one at once, hands it what the old
 * one had from main (the folder and file grants; the AI keys and the GitHub sign-in already follow every start), and
 * then tells every window (`host-restarted`): each one opens its repository again over new ports, its workers watch
 * again and rescan, and the page writes that failed are written (`apps/desktop/src/renderer/main.tsx`). Renderer ports
 * wait until the grants are in. Closing a window meanwhile waits for its answer ({@link HOST_LOSS_WAIT_MS}).
 *
 * A host that keeps crashing is not restarted at once forever: after {@link HOST_RESTART_LIMIT} restarts within
 * {@link HOST_RESTART_WINDOW_MS} main stops, and the windows show "A background process stopped" with Reload. The next
 * host that starts (a Reload, an image read) gets the grants too, and every window is told about it.
 */

/**
 * How long after a host came back main still waits for a closing window's answer while it writes nothing on the host:
 * the window's writes wait for the new host in the window (they reach it once the window reconnected). While the host is
 * gone main waits too (up to the close guard's longest wait); the window answers when its writes failed.
 */
export const HOST_LOSS_WAIT_MS = 15_000;
/** `HostMainApi.allowPickedFiles` takes at most this many paths per call (`validate.ts`). */
export const PICKED_FILES_PER_CALL = 1000;
/** `HostMainApi.allowRepositoryFolders` takes at most this many paths per call (`validate.ts`). */
export const FOLDERS_PER_CALL = 100;

/** `list` in parts of at most `size`. */
export function inChunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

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
