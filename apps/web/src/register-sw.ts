import { trustedWorkerUrl } from '@gitedit/app';

/**
 * Registers the service worker (`sw.ts`, the app offline after one visit) in production builds. The dev server has
 * none: it would cache Vite's modules. `register` is a Trusted Types sink, so the URL goes through the app's
 * `gitedit-worker` policy (same origin only), which the CSP in nginx.conf allows.
 *
 * The result lands in `document.documentElement.dataset.serviceWorker` (`registered`, `failed`, `unsupported`) for
 * the Playwright suite; a failure is logged and the app runs on without offline support.
 */
export async function registerServiceWorker(): Promise<void> {
  const diag = document.documentElement.dataset;
  if (!('serviceWorker' in navigator)) {
    diag['serviceWorker'] = 'unsupported';
    return;
  }
  try {
    await navigator.serviceWorker.register(trustedWorkerUrl('/sw.js') as string, { scope: '/' });
    diag['serviceWorker'] = 'registered';
  } catch (err) {
    diag['serviceWorker'] = 'failed';
    console.warn('[gitedit] the service worker could not be registered; the app works without offline support', err);
  }
}
