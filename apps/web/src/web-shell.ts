import { ValueStore } from '@gitedit/platform';
import type { WebShellService } from '@gitedit/app/services';

/** What the web shell needs from the page; tests pass fakes. */
export interface WebShellEnv {
  /** `location.replace` / `location.assign`. */
  readonly navigate: (url: string, mode: 'replace' | 'assign') => void;
  /** Reloads the tab. */
  readonly reload: () => void;
  /** The tab's `sessionStorage`, where the mock keeps unwritten edits (NFR-05); cleared when the demo starts over or ends. */
  readonly session: Pick<Storage, 'clear'> | null;
}

export interface WebShell extends WebShellService {
  /** The service worker installed a newer version that waits for this tab (`register-sw.ts`). */
  setWaiting(worker: ServiceWorkerLike | null): void;
}

/** The part of a waiting `ServiceWorker` the shell uses. */
export interface ServiceWorkerLike {
  postMessage(message: unknown): void;
}

/** The message `sw.ts` answers with `skipWaiting()`. */
export const SKIP_WAITING = { type: 'skip-waiting' } as const;

/**
 * The web shell's part of the app's services (`AppInfoService.web`): the demo banner's actions (WebEditorDemo board)
 * and "Reload to update" (WebEditorUpdate board).
 *
 * "Reload to update" asks the waiting service worker to take over (`SKIP_WAITING`); `register-sw.ts` reloads the tab
 * once it controls the page. With no waiting worker (it went away, or another tab already updated) it just reloads.
 */
export function createWebShell(demo: boolean, env: WebShellEnv): WebShell {
  const updateReady = new ValueStore(false);
  let waiting: ServiceWorkerLike | null = null;
  return {
    demo,
    updateReady,
    startOverDemo() {
      env.session?.clear();
      env.navigate('/demo', 'replace');
    },
    leaveDemo() {
      env.session?.clear();
      env.navigate('/', 'assign');
    },
    reloadToUpdate() {
      if (waiting) waiting.postMessage(SKIP_WAITING);
      else env.reload();
    },
    setWaiting(worker) {
      waiting = worker;
      updateReady.set(worker !== null);
    },
  };
}

/** {@link WebShellEnv} for the real page. */
export function pageShellEnv(): WebShellEnv {
  let session: Storage | null = null;
  try {
    session = globalThis.sessionStorage ?? null;
  } catch {
    // Storage can be switched off (Safari's "block all cookies"); then there is nothing to clear.
  }
  return {
    navigate: (url, mode) => (mode === 'replace' ? location.replace(url) : location.assign(url)),
    reload: () => location.reload(),
    session,
  };
}
