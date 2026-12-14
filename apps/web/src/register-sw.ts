import { trustedWorkerUrl } from '@gitedit/app';
import type { ServiceWorkerLike } from './web-shell';

/** How often an open tab asks the server for a newer `sw.js` (the browser also checks after every navigation). */
const UPDATE_CHECK_MS = 60 * 60 * 1000;

/** What the page hears about new versions (`main.tsx` passes the web shell's). */
export interface UpdateListener {
  /** A new version waits next to the running one (`null`: none waits any more). */
  waiting(worker: ServiceWorkerLike | null): void;
  /** Another tab switched to a new version: this one still runs the old one and needs a reload. */
  replaced(): void;
  /** Whether this tab asked for the switch ("Reload to update"), and so reloads itself when it happens. */
  asked(): boolean;
}

/**
 * Registers the service worker (`sw.ts`, the app offline after one visit) in production builds. The dev server has
 * none: it would cache Vite's modules. `register` is a Trusted Types sink, so the URL goes through the app's
 * `gitedit-worker` policy (same origin only), which the CSP in nginx.conf allows. Call it before the app renders, so a
 * switch of versions while the page loads is not missed.
 *
 * Updates (WebEditorUpdate board): a new deployment changes `sw.js`, the browser installs it next to the running one,
 * and it waits there (`sw.ts` never skips waiting on its own, so a tab never runs a mix of two versions). The listener
 * hears about it, and the app shows "Reload to update"; the shell then asks the waiting worker to take over
 * (`skip-waiting`), and the tab that asked reloads once the new one controls it. Other tabs of the app are never
 * reloaded behind the user's back: they show the prompt again, and its button just reloads.
 *
 * The result lands in `document.documentElement.dataset.serviceWorker` (`registered`, `failed`, `unsupported`) for
 * the Playwright suite; a failure is logged and the app runs on without offline support.
 */
export async function registerServiceWorker(listener: UpdateListener): Promise<void> {
  const diag = document.documentElement.dataset;
  if (!('serviceWorker' in navigator)) {
    diag['serviceWorker'] = 'unsupported';
    return;
  }
  const container = navigator.serviceWorker;
  // The first install (`clients.claim()`) has no controller to replace; only a worker that takes over from another one
  // means a new version.
  let controller = container.controller;
  let reloading = false;
  container.addEventListener('controllerchange', () => {
    const replaced = controller;
    controller = container.controller;
    if (replaced === null || reloading) return;
    if (listener.asked()) {
      reloading = true;
      location.reload();
    } else {
      listener.replaced();
    }
  });
  try {
    const reg = await container.register(trustedWorkerUrl('/sw.js') as string, { scope: '/' });
    diag['serviceWorker'] = 'registered';
    watchForUpdates(reg, container, listener);
  } catch (err) {
    diag['serviceWorker'] = 'failed';
    console.warn('[gitedit] the service worker could not be registered; the app works without offline support', err);
  }
}

function watchForUpdates(reg: ServiceWorkerRegistration, container: ServiceWorkerContainer, listener: UpdateListener): void {
  const diag = document.documentElement.dataset;
  const report = () => {
    // A waiting worker with a controller in place is an update; without one it is the first install, about to activate.
    const waiting = reg.waiting && container.controller ? reg.waiting : null;
    if (waiting) diag['swUpdate'] = 'waiting';
    else delete diag['swUpdate'];
    listener.waiting(waiting);
  };
  const follow = (worker: ServiceWorker | null) =>
    worker?.addEventListener('statechange', () => {
      if (worker.state === 'installed' || worker.state === 'redundant') report();
    });
  report();
  // An install the browser started before `register()` answered (its own check after the navigation) fires no
  // `updatefound` here any more.
  follow(reg.installing);
  reg.addEventListener('updatefound', () => follow(reg.installing));
  setInterval(() => void reg.update().catch(() => {}), UPDATE_CHECK_MS);
}
