import { ValueStore, type Observable } from '@gitedit/platform';
import type { WebStorageView } from '@gitedit/app/services';
import type { StorageManagerLike } from '@gitedit/platform-web';
import { browserName } from './support';

/**
 * How full the browser's storage for this site is, and whether the browser clears it after days without a visit
 * (NFR-05, F58: "warn before the storage quota is reached", Safari's 7-day rule). The app shows it on the start page and
 * on pages (`WebShellService.storage`).
 *
 * Browsers give a site a share of the disk (Chromium and Safari about 60%, Firefox 10% or up to 10 GiB until storage is
 * persistent), so the quota also shrinks when the disk fills up. At the quota writes fail (an edit is not saved, a
 * download stops); when the disk runs short, browsers clear sites whose storage is not persistent, unpushed commits
 * with it.
 */

/** Under this much room left a quota of 2 GB or more counts as nearly full (any quota from 90% used). */
export const LOW_BYTES = 500 * 1024 * 1024;
/** From this share of the quota in use the storage counts as nearly full. */
export const NEARLY_FULL_SHARE = 0.9;
/**
 * Safari clears the data of a site after 7 days of Safari use without a visit to it (not calendar days), unless it runs
 * as a web app (Add to Dock, Home Screen).
 */
export const SAFARI_IDLE_DAYS = 7;

/** The {@link WebStorageView} of an estimate. */
export function storageView(
  estimate: { usage?: number; quota?: number } | null,
  env: { readonly userAgent: string; readonly standalone: boolean },
): WebStorageView {
  const usage = typeof estimate?.usage === 'number' ? estimate.usage : null;
  const quota = typeof estimate?.quota === 'number' && estimate.quota > 0 ? estimate.quota : null;
  // The 500 MB floor applies from a 2 GB quota on: a small quota (a private window's) is not nearly full from its first byte.
  const nearlyFull = usage !== null && quota !== null && (usage >= quota * NEARLY_FULL_SHARE || (quota >= 4 * LOW_BYTES && quota - usage < LOW_BYTES));
  const clearsAfterIdleDays = browserName(env.userAgent) === 'Safari' && !env.standalone ? SAFARI_IDLE_DAYS : null;
  return { usage, quota, nearlyFull, clearsAfterIdleDays };
}

/** What {@link watchStorage} reads; tests pass fakes. */
export interface StorageWatchEnv {
  readonly storage: StorageManagerLike | undefined;
  readonly userAgent: string;
  /** The app runs as an installed web app (`display-mode: standalone`). */
  readonly standalone: boolean;
  /** Whether the tab is visible (no measuring in a hidden tab). */
  readonly visible: () => boolean;
  /** Calls `listener` when the tab becomes visible again. */
  readonly onVisible: (listener: () => void) => void;
  readonly setInterval: (fn: () => void, ms: number) => unknown;
}

/** How often a visible tab measures again (writes of the app and of other tabs change it). */
export const MEASURE_EVERY_MS = 60_000;

/**
 * From `start()` on: measures then, every {@link MEASURE_EVERY_MS} while the tab is visible, when it becomes visible,
 * and on `refresh()` (a repository opened). Nothing before `start()` (a window without file storage never starts it).
 * A failed estimate keeps the last view.
 */
export function watchStorage(env: StorageWatchEnv): { readonly view: Observable<WebStorageView | null>; start(): void; refresh(): void } {
  const view = new ValueStore<WebStorageView | null>(null, sameView);
  let started = false;
  let measuring = false;
  let again = false;
  const refresh = () => {
    if (!started) return;
    if (measuring) {
      again = true;
      return;
    }
    measuring = true;
    void (async () => {
      do {
        again = false;
        try {
          const estimate = env.storage?.estimate ? await env.storage.estimate() : null;
          view.set(storageView(estimate, env));
        } catch {
          // Unknown this time: keep what we knew.
          if (view.get() === null) view.set(storageView(null, env));
        }
      } while (again);
      measuring = false;
    })();
  };
  const start = () => {
    if (started) return;
    started = true;
    refresh();
    env.setInterval(() => {
      if (env.visible()) refresh();
    }, MEASURE_EVERY_MS);
    env.onVisible(refresh);
  };
  return { view, start, refresh };
}

function sameView(a: WebStorageView | null, b: WebStorageView | null): boolean {
  if (a === null || b === null) return a === b;
  return a.usage === b.usage && a.quota === b.quota && a.nearlyFull === b.nearlyFull && a.clearsAfterIdleDays === b.clearsAfterIdleDays;
}

/** {@link StorageWatchEnv} for the real page. */
export function pageStorageEnv(): StorageWatchEnv {
  return {
    storage: globalThis.navigator?.storage,
    userAgent: navigator.userAgent,
    standalone: typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches,
    visible: () => document.visibilityState === 'visible',
    onVisible: (listener) =>
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') listener();
      }),
    setInterval: (fn, ms) => setInterval(fn, ms),
  };
}
