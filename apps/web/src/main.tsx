/**
 * Web app entry: the shared app (`@gitedit/app`) in a browser tab. For now it runs on the mock services, the same
 * ones `pnpm dev:web` uses, with nothing leaving the browser: the real services come with the repo worker (OPFS
 * storage, in-browser git over the encrypted relay; see the web plan in apps/web/README.md).
 *
 * `/demo` (`route.ts`) starts with the sample repository open, as the website's demo link expects; any other path
 * starts at Welcome. Production builds register the service worker (`register-sw.ts`), so the app opens offline after
 * one visit.
 *
 * Before anything else it checks the browser (`support.ts`): phones and tablets, and browsers without what the app
 * needs, get a page that says what to do instead of the app (WebUnsupported, WebUnsupportedBrowser boards).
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
import { checkSupport, currentSupportEnv } from './support';
import { PhoneOrTablet, UnsupportedBrowser } from './Unsupported';
import { createWebShell, pageShellEnv } from './web-shell';

const route = routeOf(location.pathname);
document.documentElement.dataset['route'] = route.kind;
const support = checkSupport(currentSupportEnv(), { demo: route.kind === 'demo' });
document.documentElement.dataset['support'] = support.kind;
const root = createRoot(document.getElementById('root')!);

if (support.kind === 'ok') startApp();
else root.render(<StrictMode>{support.kind === 'phone' ? <PhoneOrTablet /> : <UnsupportedBrowser browser={support.browser} />}</StrictMode>);

function startApp(): void {
  // The demo lands on the sample repository's deploy guide, as opening it from Welcome does; a link into the demo
  // (`/demo#/page?path=…`) keeps its own place.
  if (route.kind === 'demo' && location.hash.length <= 1) {
    const landing = formatLocation({ route: { screen: 'page', path: `${MOCK_REPO.docsRoot}/guides/deploy.md` } });
    history.replaceState(history.state, '', `${location.pathname}${location.search}${landing}`);
  }

  const web = createWebShell(route.kind === 'demo', pageShellEnv());
  const services = createMockServices({
    latencyMs: 0,
    startWithRepository: route.kind === 'demo',
    // NFR-05: unwritten edits survive a reload of the tab (the mock keeps its "disk" in memory).
    draftStorage: globalThis.sessionStorage ?? null,
    web,
  });
  // Before the app renders, so a switch of versions while it loads is heard.
  if (import.meta.env.PROD) void registerServiceWorker(web.updates);

  root.render(
    <StrictMode>
      <App services={services} />
    </StrictMode>,
  );

  if (route.kind === 'app') {
    const diag = document.documentElement.dataset;
    try {
      const host = startRepoWorker().connect();
      host.remote.ping().then(
        () => (diag['repoWorker'] = 'ready'),
        () => (diag['repoWorker'] = 'failed'),
      );
    } catch {
      diag['repoWorker'] = 'failed';
    }
  }
}
