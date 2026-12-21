/**
 * Web app entry: the shared app (`@gitedit/app`) in a browser tab.
 *
 * - `/demo` (`route.ts`) starts with the sample repository open, as the website's demo link expects. Where the browser
 *   can run the app, it is a real git repository (made at build time, `demo-repo.ts`) unpacked into memory and run by
 *   the real services (`repo/demo.ts`): it edits, commits and branches, every load starts fresh, and nothing leaves the
 *   browser or stays in its storage. Elsewhere (no OPFS or Trusted Types) the demo runs on the mock services, the same
 *   ones `pnpm dev:web` uses.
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
import { readBrowserSession } from './browser-session';
import { startRealServices } from './real-services';
import { registerServiceWorker } from './register-sw';
import { SANDBOX_ORIGIN } from './sandbox';
import { prepareSandboxOffline, whenSandboxIdle } from './sandbox-offline';
import { isReload, keepRepositoryAcrossReloads, tabStorage } from './reopen';
import { startRepoWorker } from './repo/client';
import { DEMO_REPO_ROOT, demoWorkerName } from './repo/demo';
import demoRepoUrl from '../.demo/demo-platform.zip?url';
import { routeOf } from './route';
import { serveRepoAssets, type AssetHost } from './serve-assets';
import { pageStorageEnv, watchStorage } from './storage-state';
import { appSupported, checkSupport, currentSupportEnv, hasFileStorage } from './support';
import { DemoNotLoaded, NoFileStorage, PhoneOrTablet, UnsupportedBrowser } from './Unsupported';
import { createWebShell, pageShellEnv, type WebShell } from './web-shell';

/** The desktop release or beta installer version, provided by vite.config.ts (#187). */
declare const __GITEDIT_APP_VERSION__: string;
/** The commit this build was made from, or `null` (`vite.config.ts` `define`, F58). */
declare const __GITEDIT_SOURCE_COMMIT__: string | null;

/**
 * Where the demo lands: the sample repository's deploy guide (the real demo repository and the mock keep their docs in
 * `docs/`). Not read from the mock, which loads only when the demo runs on it (F58).
 */
const DEMO_LANDING = 'docs/guides/deploy.md';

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
    const landing = formatLocation({ route: { screen: 'page', path: DEMO_LANDING } });
    history.replaceState(history.state, '', `${location.pathname}${location.search}${landing}`);
  }

  // How full the browser's storage is (not in the demo, which stores nothing): the start page and pages warn. Measured
  // once the window turns out to have file storage (`start` below).
  const storage = route.kind === 'demo' ? null : watchStorage(pageStorageEnv());
  // Folders of the computer: Chromium's File System Access API (the local folder mode, experimental).
  const web = createWebShell(route.kind === 'demo', pageShellEnv(), {
    sourceCommit: __GITEDIT_SOURCE_COMMIT__,
    ...(storage ? { storage: storage.view } : {}),
    // The demo opens nothing of the computer: its repository is in memory (src/repo/demo.ts).
    localFolders: route.kind !== 'demo' && localFoldersSupported(),
  });
  // Before the app renders, so a switch of versions while it loads is heard.
  if (import.meta.env.PROD) void registerServiceWorker(web.updates);
  const diag = document.documentElement.dataset;

  if (route.kind === 'demo' && appSupported(currentSupportEnv())) {
    startRealDemo(web);
    return;
  }

  if (route.kind === 'demo') {
    startMockDemo(web);
    return;
  }

  // Private windows of Safari and Firefox give a site no file storage at all: say so instead of a start page that fails.
  void hasFileStorage().then((ok) => {
    if (ok) {
      storage?.start();
      startRealApp(web, storage);
    } else {
      diag['support'] = 'no-storage';
      root.render(
        <StrictMode>
          <NoFileStorage />
        </StrictMode>,
      );
    }
  });
}

/** The app on the real services: the repo worker, the start page, a repository reopened after a reload. */
function startRealApp(web: WebShell, storage: { refresh(): void } | null): void {
  const diag = document.documentElement.dataset;
  // Whether this tab continues the browser session (a reload): a GitHub sign-in without "Stay signed in" ends with it.
  const repo = startRepoWorker({ session: readBrowserSession({ storage: tabStorage(), doc: document, secure: location.protocol === 'https:' }) });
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
  // A repository opened, closed or downloaded: measure the storage again.
  real.services.repositories.current.subscribe(() => storage?.refresh());
  // Once a repository is open, ask the browser to keep its storage (Firefox asks the user, so not on every start).
  const offAsk = real.services.repositories.current.subscribe((r) => {
    if (!r) return;
    queueMicrotask(() => offAsk());
    void ensurePersistentStorage();
    keepSandboxForOffline();
  });
  // A reload (or "Reload to update") reopens the tab's repository first, so the app starts on the screen it showed.
  const reopened = keepRepositoryAcrossReloads({ storage: tabStorage(), repositories: real.services.repositories, reloaded: isReload() });
  // Repository images: the service worker asks this page for them (`repo-assets.ts`).
  if ('serviceWorker' in navigator) serveRepoAssets(navigator.serviceWorker, real.ctx.host as unknown as AssetHost);
  void reopened.then(() =>
    root.render(
      <StrictMode>
        <App services={real.services} gallery={false} />
      </StrictMode>,
    ),
  );
}

/**
 * The demo on the real services: a repo worker of the demo's own (`repo/demo.ts`) unpacks the sample repository into
 * memory; once it answers, the real services start and open it before the app renders. If that fails (the zip cannot
 * be loaded, the repository does not open), the mock demo runs instead and the real services are disposed.
 */
function startRealDemo(web: ReturnType<typeof createWebShell>): void {
  const diag = document.documentElement.dataset;
  const zipUrl = new URL(demoRepoUrl, location.href).href;
  const repo = startRepoWorker({ name: demoWorkerName({ tab: crypto.randomUUID(), zipUrl }) });
  const mock = (err: unknown) => {
    console.warn('[demo] the sample repository could not be opened; the demo runs on sample data instead', err);
    repo.terminate();
    diag['repoWorker'] = 'failed';
    startMockDemo(web);
  };
  // The worker answers once the repository is unpacked, or with the reason it could not be.
  repo
    .connect()
    .remote.ping()
    .then(() => {
      const real = startRealServices({ repo, web, version: __GITEDIT_APP_VERSION__ });
      return real.services.repositories
        .open(DEMO_REPO_ROOT)
        .then((result) => {
          if (result.kind !== 'opened') throw new Error(`the demo repository did not open (${result.kind})`);
          diag['services'] = 'real';
          diag['repoWorker'] = 'ready';
          if ('serviceWorker' in navigator) serveRepoAssets(navigator.serviceWorker, real.ctx.host as unknown as AssetHost);
          root.render(
            <StrictMode>
              <App services={real.services} gallery={false} />
            </StrictMode>,
          );
          keepForOffline(zipUrl);
          keepSandboxForOffline();
        })
        .catch((err: unknown) => {
          real.services.dispose();
          throw err;
        });
    })
    .catch(mock);
}

/**
 * Diagrams and Office previews offline (`sandbox-offline.ts`): once a repository or the demo opens, the sandbox origin
 * registers its service worker, once the tab is idle (`whenSandboxIdle`). Production builds only, as the app's own worker.
 */
function keepSandboxForOffline(): void {
  if (import.meta.env.PROD) whenSandboxIdle(() => void prepareSandboxOffline(SANDBOX_ORIGIN, { doc: document, win: window, online: navigator.onLine }), window);
}

/**
 * The demo on the mock services (browsers that cannot run the app, or a sample repository that did not open). The mock
 * (sample data, Shiki, `@gitedit/render` with KaTeX) loads only here, so the start page never downloads it (F58).
 */
function startMockDemo(web: ReturnType<typeof createWebShell>): void {
  const diag = document.documentElement.dataset;
  void import('@gitedit/app/services/mock').then(
    ({ createMockServices }) => {
      // NFR-05: unwritten edits survive a reload of the tab (the mock keeps its "disk" in memory).
      const services = createMockServices({ latencyMs: 0, startWithRepository: true, draftStorage: tabStorage(), web });
      diag['services'] = 'mock';
      root.render(
        <StrictMode>
          <App services={services} gallery={false} />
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
}

/**
 * Has the service worker cache the demo's repository, so the demo opens offline after one visit. On a first visit the
 * page and its workers load before the service worker controls them; once it does, one request through it caches the
 * file (`/assets/*` is cache-first).
 */
function keepForOffline(url: string): void {
  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  const fetchThrough = () => void fetch(url).catch(() => {});
  if (sw.controller) return fetchThrough();
  sw.addEventListener('controllerchange', fetchThrough, { once: true });
}
