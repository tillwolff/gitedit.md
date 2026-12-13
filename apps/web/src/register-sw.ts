import { trustedWorkerUrl } from '@gitedit/app';
import type { ServiceWorkerLike } from './web-shell';

/** How often an open tab asks the server for a newer `sw.js` (the browser also checks on every navigation). */
const UPDATE_CHECK_MS = 60 * 60 * 1000;

/**
 * Registers the service worker (`sw.ts`, the app offline after one visit) in production builds. The dev server has
 * none: it would cache Vite's modules. `register` is a Trusted Types sink, so the URL goes through the app's
 * `gitedit-worker` policy (same origin only), which the CSP in nginx.conf allows.
 *
 * Updates (WebEditorUpdate board): a new deployment changes `sw.js`, the browser installs it next to the running one,
 * and it waits there (`sw.ts` never skips waiting on its own, so a tab never runs a mix of two versions). `onWaiting`
 * hears about it, and the app shows "Reload to update"; the shell then asks the waiting worker to take over
 * (`skip-waiting`), and this tab reloads once the new one controls it. Other tabs reload with it.
 *
 * The result lands in `document.documentElement.dataset.serviceWorker` (`registered`, `failed`, `unsupported`) for
 * the Playwright suite; a failure is logged and the app runs on without offline support.
 */
export async function registerServiceWorker(onWaiting: (worker: ServiceWorkerLike | null) => void = () => {}): Promise<void> {
  const diag = document.documentElement.dataset;
  if (!('serviceWorker' in navigator)) {
    diag['serviceWorker'] = 'unsupported';
    return;
  }
  const container = navigator.serviceWorker;
  // The first install (`clients.claim()`) has no controller to replace; only a worker that takes over from another one
  // reloads the tab, so it runs the version that now serves it.
  let controller = container.controller;
  let reloading = false;
  container.addEventListener('controllerchange', () => {
    const replaced = controller;
    controller = container.controller;
    if (replaced === null || reloading) return;
    reloading = true;
    location.reload();
  });
  try {
    const reg = await container.register(trustedWorkerUrl('/sw.js') as string, { scope: '/' });
    diag['serviceWorker'] = 'registered';
    watchForUpdates(reg, container, onWaiting);
  } catch (err) {
    diag['serviceWorker'] = 'failed';
    console.warn('[gitedit] the service worker could not be registered; the app works without offline support', err);
  }
}

function watchForUpdates(reg: ServiceWorkerRegistration, container: ServiceWorkerContainer, onWaiting: (worker: ServiceWorkerLike | null) => void): void {
  const diag = document.documentElement.dataset;
  const report = () => {
    // A waiting worker with a controller in place is an update; without one it is the first install, about to activate.
    const waiting = reg.waiting && container.controller ? reg.waiting : null;
    if (waiting) diag['swUpdate'] = 'waiting';
    onWaiting(waiting);
  };
  report();
  reg.addEventListener('updatefound', () => {
    const next = reg.installing;
    next?.addEventListener('statechange', () => {
      if (next.state === 'installed' || next.state === 'redundant') report();
    });
  });
  setInterval(() => void reg.update().catch(() => {}), UPDATE_CHECK_MS);
}
