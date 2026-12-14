/**
 * Web app entry: the shared app (`@gitedit/app`) in a browser tab.
 *
 * - `/demo` (`route.ts`) runs on the mock services, the same ones `pnpm dev:web` uses, and starts with the sample
 *   repository open, as the website's demo link expects. Nothing leaves the browser and the demo never touches the
 *   browser's storage.
 * - Any other path runs the real services (`real-services.ts`) over the tab's repo worker (`repo/`: repositories in
 *   OPFS, app data in IndexedDB, git over the encrypted relay; the web plan's phase 2, D-60) and starts at the web
 *   start page (WebStart): open a public repository by its address, then read it, offline too. Repositories are
 *   read-only until the web app writes (phase 3). A reload reopens the tab's repository before the app renders, so
 *   it starts where the tab was (`reopen.ts`).
 *
 * Production builds register the service worker (`register-sw.ts`), so the app opens offline after one visit.
 *
 * Before anything else it checks the browser (`support.ts`): phones and tablets, and browsers without what the app
 * needs, get a page that says what to do instead of the app (WebUnsupported, WebUnsupportedBrowser boards).
 *
 * `data-repo-worker` on `<html>` reports whether the repo worker answers (`ready` or `failed`), `data-services`
 * which services run (`mock` or `real`) and `data-workers` whether the workspace, markdown and checks workers have
 * started (`idle` on the start page, `started` once a repository opens; F58), for the Playwright suite.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, formatLocation } from '@gitedit/app';
import '@gitedit/app/styles.css';
import { ensurePersistentStorage, localFoldersSupported } from '@gitedit/platform-web';
import { startRealServices } from './real-services';
import { registerServiceWorker } from './register-sw';
import { isReload, keepRepositoryAcrossReloads, tabStorage } from './reopen';
import { startRepoWorker } from './repo/client';
import { routeOf } from './route';
import { serveRepoAssets, type AssetHost } from './serve-assets';
import { checkSupport, currentSupportEnv } from './support';
import { DemoNotLoaded, PhoneOrTablet, UnsupportedBrowser } from './Unsupported';
import { createWebShell, pageShellEnv } from './web-shell';

/** The app's version (apps/desktop's package.json; `vite.config.ts` `define`). */
declare const __GITEDIT_APP_VERSION__: string;
/** The commit this build was made from, or `null` (`vite.config.ts` `define`, F58). */
declare const __GITEDIT_SOURCE_COMMIT__: string | null;

const route = routeOf(location.pathname);
document.documentElement.dataset['route'] = route.kind;
const support = checkSupport(currentSupportEnv(), { demo: route.kind === 'demo' });
document.documentElement.dataset['support'] = support.kind;
const root = createRoot(document.getElementById('root')!);

if (support.kind === 'ok') startApp();
else root.render(<StrictMode>{support.kind === 'phone' ? <PhoneOrTablet /> : <UnsupportedBrowser browser={support.browser} />}</StrictMode>);

function startApp(): void {
  // Folders of the computer: Chromium's File System Access API (the local folder mode, experimental).
  const web = createWebShell(route.kind === 'demo', pageShellEnv(), { sourceCommit: __GITEDIT_SOURCE_COMMIT__, localFolders: localFoldersSupported() });
  // Before the app renders, so a switch of versions while it loads is heard.
  if (import.meta.env.PROD) void registerServiceWorker(web.updates);
  const diag = document.documentElement.dataset;

  if (route.kind === 'demo') {
    // The mock services (with their sample repository and Shiki) load for the demo only: the start page never needs them.
    void import('@gitedit/app/services/mock').then(
      ({ createMockServices, MOCK_REPO }) => {
        // The demo lands on the sample repository's deploy guide, as opening it from Welcome does; a link into the demo
        // (`/demo#/page?path=…`) keeps its own place.
        if (location.hash.length <= 1) {
          const landing = formatLocation({ route: { screen: 'page', path: `${MOCK_REPO.docsRoot}/guides/deploy.md` } });
          history.replaceState(history.state, '', `${location.pathname}${location.search}${landing}`);
        }
        const services = createMockServices({
          latencyMs: 0,
          startWithRepository: true,
          // NFR-05: unwritten edits survive a reload of the tab (the mock keeps its "disk" in memory).
          draftStorage: tabStorage(),
          web,
        });
        diag['services'] = 'mock';
        root.render(
          <StrictMode>
            <App services={services} />
          </StrictMode>,
        );
      },
      () => {
        // The demo's code did not load (offline before the service worker had it, or a deploy replaced it).
        diag['services'] = 'failed';
        root.render(
          <StrictMode>
            <DemoNotLoaded />
          </StrictMode>,
        );
      },
    );
    return;
  }

  const repo = startRepoWorker();
  diag['workers'] = 'idle';
  const real = startRealServices({ repo, web, version: __GITEDIT_APP_VERSION__, onWorkersStart: () => (diag['workers'] = 'started') });
  diag['services'] = 'real';
  repo
    .connect()
    .remote.ping()
    .then(
      () => (diag['repoWorker'] = 'ready'),
      () => (diag['repoWorker'] = 'failed'),
    );
  // Once a repository is open, ask the browser to keep its storage (Firefox asks the user, so not on every start).
  const offAsk = real.services.repositories.current.subscribe((r) => {
    if (!r) return;
    queueMicrotask(() => offAsk());
    void ensurePersistentStorage();
  });
  // A reload (or "Reload to update") reopens the tab's repository first, so the app starts on the screen it showed.
  const reopened = keepRepositoryAcrossReloads({ storage: tabStorage(), repositories: real.services.repositories, reloaded: isReload() });
  // Repository images: the service worker asks this page for them (`repo-assets.ts`).
  if ('serviceWorker' in navigator) serveRepoAssets(navigator.serviceWorker, real.ctx.host as unknown as AssetHost);
  void reopened.then(() =>
    root.render(
      <StrictMode>
        <App services={real.services} />
      </StrictMode>,
    ),
  );
}
