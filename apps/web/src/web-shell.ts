import { ValueStore, type Observable } from '@gitedit/platform';
import type { WebShellService, WebStorageView } from '@gitedit/app/services';
import type { UpdateListener } from './register-sw';

/** What the web shell needs from the page; tests pass fakes. */
export interface WebShellEnv {
  /** `location.replace` / `location.assign`. */
  readonly navigate: (url: string, mode: 'replace' | 'assign') => void;
  /** Reloads the tab. */
  readonly reload: () => void;
  /** The tab's `sessionStorage`, where the mock keeps unwritten edits (NFR-05); cleared when the demo starts over or ends. */
  readonly session: Pick<Storage, 'clear'> | null;
}

/** The part of a waiting `ServiceWorker` the shell uses. */
export interface ServiceWorkerLike {
  postMessage(message: unknown): void;
}

/** The web shell: the app's `AppInfoService.web` and what `register-sw.ts` reports to. */
export interface WebShell extends WebShellService {
  readonly updates: UpdateListener;
}

/** The message `sw.ts` answers with `skipWaiting()`. */
export const SKIP_WAITING = { type: 'skip-waiting' } as const;

/**
 * The web shell's part of the app's services (`AppInfoService.web`): the demo banner's actions (WebEditorDemo board),
 * "Reload to update" (WebEditorUpdate board) and how full the browser's storage is (`storage`).
 *
 * "Reload to update" asks the waiting service worker to take over (`SKIP_WAITING`); `register-sw.ts` reloads this tab
 * once it controls the page. With no waiting worker (another tab already switched, `updates.replaced`) it just reloads.
 */
export function createWebShell(
  demo: boolean,
  env: WebShellEnv,
  o: {
    readonly sourceCommit?: string | null;
    readonly localFolders?: boolean;
    /** The browser's storage for this site (`storage-state.ts`); never in the demo, which stores nothing. */
    readonly storage?: Observable<WebStorageView | null>;
  } = {},
): WebShell {
  const updateReady = new ValueStore(false);
  let waiting: ServiceWorkerLike | null = null;
  let replaced = false;
  let asked = false;
  return {
    demo,
    ...(o.sourceCommit ? { sourceCommit: o.sourceCommit } : {}),
    localFolders: !demo && o.localFolders === true,
    ...(!demo && o.storage ? { storage: o.storage } : {}),
    updateReady,
    startOverDemo() {
      env.session?.clear();
      env.navigate('/demo', 'replace');
    },
    leaveDemo() {
      env.session?.clear();
      env.navigate('/', 'assign');
    },
    openDemo() {
      env.session?.clear();
      env.navigate('/demo', 'assign');
    },
    reloadToUpdate() {
      asked = true;
      if (waiting && !replaced) waiting.postMessage(SKIP_WAITING);
      else env.reload();
    },
    updates: {
      waiting(worker) {
        waiting = worker;
        updateReady.set(replaced || worker !== null);
      },
      replaced() {
        replaced = true;
        updateReady.set(true);
      },
      asked: () => asked,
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
