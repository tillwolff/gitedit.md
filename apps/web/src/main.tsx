/**
 * Web app entry: the shared app (`@gitedit/app`) in a browser tab. For now it runs on the mock services, the same
 * ones `pnpm dev:web` uses, with nothing leaving the browser: the real services come with the repo worker (OPFS
 * storage, in-browser git over the encrypted relay; see the web plan in apps/web/README.md).
 *
 * `/demo` (`route.ts`) starts with the sample repository open, as the website's demo link expects; any other path
 * starts at Welcome. Production builds register the service worker (`register-sw.ts`), so the app opens offline after
 * one visit.
 *
 * Outside the demo the tab also starts its repo worker (`repo/`: OPFS, IndexedDB) and checks that it answers, which
 * `data-repo-worker` reports (`ready` or `failed`); the app does not use it yet. The demo never touches the browser's
 * storage.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, formatLocation } from '@gitedit/app';
import { createMockServices, MOCK_REPO } from '@gitedit/app/services/mock';
import '@gitedit/app/styles.css';
import { registerServiceWorker } from './register-sw';
import { startRepoWorker } from './repo/client';
import { routeOf } from './route';

const route = routeOf(location.pathname);
document.documentElement.dataset['route'] = route.kind;
// The demo lands on the sample repository's deploy guide, as opening it from Welcome does; a link into the demo
// (`/demo#/page?path=…`) keeps its own place.
if (route.kind === 'demo' && location.hash.length <= 1) {
  const landing = formatLocation({ route: { screen: 'page', path: `${MOCK_REPO.docsRoot}/guides/deploy.md` } });
  history.replaceState(history.state, '', `${location.pathname}${location.search}${landing}`);
}

const services = createMockServices({
  latencyMs: 0,
  startWithRepository: route.kind === 'demo',
  // NFR-05: unwritten edits survive a reload of the tab (the mock keeps its "disk" in memory).
  draftStorage: globalThis.sessionStorage ?? null,
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App services={services} />
  </StrictMode>,
);

if (import.meta.env.PROD) void registerServiceWorker();

if (route.kind === 'app') {
  const root = document.documentElement;
  try {
    const host = startRepoWorker().connect();
    host.remote.ping().then(
      () => (root.dataset['repoWorker'] = 'ready'),
      () => (root.dataset['repoWorker'] = 'failed'),
    );
  } catch {
    root.dataset['repoWorker'] = 'failed';
  }
}
