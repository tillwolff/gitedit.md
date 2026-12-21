/**
 * Desktop renderer entry (IMPLEMENTATION 2.3). Renders the shared app with the real AppServices
 * (`@gitedit/app/services/real`) composed from:
 * - main (`MainApi`: dialogs, external links, window registry, theme, accounts) and the host (`HostApi`: inspection,
 *   init, clone, open/close, app data) over ports brokered by main;
 * - the workspace worker (with `@gitedit/platform-electron`'s host proxies on its own host port), the markdown
 *   worker and the checks worker (D-33; its own host port, English (US) bundled), all bundled from this folder;
 * - the draw.io editor at `gitedit-drawio://app/<version>/` (main serves the bundled webapp).
 *
 * `?services=mock` keeps the mock AppServices (demos, design reviews).
 *
 * After a host crash main starts a new host and emits `host-restarted` (B3, NFR-05): the window then reconnects. Its host
 * connection is one `SwitchableRpc` for good (`@gitedit/rpc`), so the services, listeners and PAL proxies built over it
 * keep working: `reconnectHost` gets a new port, the app opens its repositories on it, then the main thread and the
 * workers switch to new ports (their watchers watch again and rescan), the git state is read again and page writes that
 * failed are written. Calls made meanwhile wait for the new host; the ones that ran when it ended fail (`RPC_CLOSED`).
 *
 * Boot diagnostics for the Electron smoke test land in `document.documentElement.dataset` (`mainPing`, `hostPing`,
 * `workspaceWorkerPing`, `markdownWorkerPing`, `checksWorkerPing`, `workerHostPing`, `checksWorkerHostPing`, `boot`) and
 * in `window.__gitedit`.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, requestOpenRepository, trustedWorkerUrl } from '@gitedit/app';
import { composeRealServices, type RealServicesComposition } from '@gitedit/app/services/real';
import { createPageParser, spawnParseWorker } from '@gitedit/app/workers/parse';
import type { AppServices, WindowFrameService, WindowFrameState } from '@gitedit/app/services';
import type {
  AppHostClient,
  ChecksWorkerApi,
  ChecksWorkerEvents,
  MarkdownWorkerApi,
  WorkspaceWorkerApi,
  WorkspaceWorkerEvents,
} from '@gitedit/app/workers/core';
import { DRAWIO_VERSION } from '@gitedit/drawio';
import { GitEditError, ValueStore, toGitEditError, type AccountStatus } from '@gitedit/platform';
import { drawioSandboxBase, type HostApi, type HostEvents, type UpdateState } from '@gitedit/platform-electron';
import {
  connectHost,
  connectMain,
  createHostAppDataStore,
  createMainDialogs,
  createMainExternal,
  getBridge,
  requestPort,
  type HostClient,
  type MainClient,
} from '@gitedit/platform-electron/renderer';
import { createRpc, createSwitchableRpc, fromWorker, transfer, type DomPortLike, type Rpc } from '@gitedit/rpc';
import workspaceWorkerUrl from './workspace.worker.ts?worker&url';
import markdownWorkerUrl from './markdown.worker.ts?worker&url';
import checksWorkerUrl from './checks.worker.ts?worker&url';
import '@gitedit/app/styles.css';
import type { HostContractCheck } from './contract';
import { createDesktopAiBackend } from './ai-backend';
import { writeBeforeClose } from './before-close';
import { usesAppWindowFrame } from '../shared/constants';

export type { HostContractCheck };

const diag = document.documentElement.dataset;
const params = new URLSearchParams(location.search);
const useMock = params.get('services') === 'mock';
const bridge = getBridge();

// --- connections -------------------------------------------------------------------------------------------------------
const mainP: Promise<MainClient> = bridge ? connectMain() : Promise.reject(new Error('window.gitedit bridge missing (preload not loaded)'));
const hostP: Promise<HostClient> = bridge ? connectHost() : Promise.reject(new Error('window.gitedit bridge missing (preload not loaded)'));
mainP.catch(() => {});
/** The window's host connection across host restarts (B3): calls wait for the first port, and for a new one after a crash. */
const host = createSwitchableRpc<HostApi, HostEvents>({ name: 'renderer->host' });
hostP.then(
  (rpc) => host.attach(rpc),
  (err: unknown) => host.fail(toGitEditError(err)),
);

const wsWorker = new Worker(trustedWorkerUrl(workspaceWorkerUrl), { type: 'module', name: 'workspace' });
const mdWorker = new Worker(trustedWorkerUrl(markdownWorkerUrl), { type: 'module', name: 'markdown' });
const ckWorker = new Worker(trustedWorkerUrl(checksWorkerUrl), { type: 'module', name: 'checks' });
const workspace: Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents> = createRpc<WorkspaceWorkerApi, Record<string, never>, WorkspaceWorkerEvents>(
  fromWorker(wsWorker as unknown as DomPortLike),
  {},
  { name: 'renderer->workspace-worker' },
);
const markdown: Rpc<MarkdownWorkerApi> = createRpc<MarkdownWorkerApi>(
  fromWorker(mdWorker as unknown as DomPortLike),
  {},
  { name: 'renderer->markdown-worker' },
);
const checks: Rpc<ChecksWorkerApi, ChecksWorkerEvents> = createRpc<ChecksWorkerApi, Record<string, never>, ChecksWorkerEvents>(
  fromWorker(ckWorker as unknown as DomPortLike),
  {},
  { name: 'renderer->checks-worker' },
);

/** The workspace and checks workers get their own host ports (file bytes never cross this thread); again after a host restart. */
async function attachWorkers(o: { timeoutMs?: number } = {}): Promise<void> {
  const [wsPort, ckPort] = await Promise.all([requestPort('host:workspace-worker', o), requestPort('host:checks-worker', o)]);
  await Promise.all([
    workspace.remote.attachHost(transfer(wsPort as unknown as MessagePort, [wsPort])),
    checks.remote.attachHost(transfer(ckPort as unknown as MessagePort, [ckPort])),
  ]);
}
const workersReady = attachWorkers();
workersReady.catch(() => {});

/**
 * A client whose calls wait for the connection (the app renders before the ports arrive). Only `remote` and `on` are
 * usable; that is all the services and PAL proxies touch.
 */
function lazyClient<C extends MainClient>(p: Promise<C>): C {
  type Conn = { remote: Record<string, (...a: unknown[]) => unknown>; on(event: string, l: (payload: unknown) => void): () => void };
  const conn = p as unknown as Promise<Conn>;
  const remote = new Proxy(
    {},
    {
      get(_t, key) {
        if (typeof key !== 'string' || key === 'then') return undefined;
        return (...args: unknown[]) => conn.then((c) => c.remote[key]!(...args));
      },
    },
  );
  const on = (event: string, listener: (payload: unknown) => void) => {
    let off: (() => void) | null = null;
    let cancelled = false;
    void conn.then((c) => {
      if (!cancelled) off = c.on(event, listener);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  };
  return { remote, on } as unknown as C;
}

const main = lazyClient(mainP);

/**
 * The window buttons in the page header (Window frame board): main opens the window without an OS title bar on
 * Windows and Linux (`main/window-frame.ts`); maximized / focused follow main's `window-state` event.
 */
function windowFrame(): WindowFrameService | undefined {
  if (!bridge || !usesAppWindowFrame(bridge.platform)) return undefined;
  const state = new ValueStore<WindowFrameState>({ maximized: false, focused: document.hasFocus() });
  void main.remote.windowState().then(
    (s) => state.set(s),
    () => {},
  );
  main.on('window-state', (s) => state.set(s as WindowFrameState));
  return {
    state,
    minimize: () => main.remote.minimizeWindow(),
    toggleMaximize: () => main.remote.toggleMaximizeWindow(),
    close: () => main.remote.closeWindow(),
  };
}

// --- services ------------------------------------------------------------------------------------------------------------
const frame = windowFrame();

function realServices(): RealServicesComposition {
  const versions = bridge?.versions;
  return composeRealServices({
    os: bridge?.platform ?? 'other',
    capabilities: { nativeFolderDialog: true, clone: true, revealInFileManager: true, multipleWindows: true, gitHooks: true, hostPaths: true, trash: true },
    version: versions?.app ?? '0.0.0',
    shell: 'desktop',
    versions: versions
      ? [
          { name: 'Electron', version: versions.electron },
          { name: 'Chromium', version: versions.chrome },
          { name: 'Node', version: versions.node },
        ]
      : [],
    dialogs: { ...createMainDialogs(main), pickCloneDestination: (o) => main.remote.pickCloneDestination(o) },
    external: createMainExternal(main),
    host: host as unknown as AppHostClient,
    appData: createHostAppDataStore(host),
    workers: { workspace, markdown, checks },
    ready: workersReady,
    // Pages are checked in a parse worker of this window before it parses them or the markdown worker does (R3-15, #186).
    pages: createPageParser({ spawn: spawnParseWorker }),
    // The bundled draw.io webapp, served by main on its own sandbox origin (D-17, FR-DIO-08).
    drawioBase: drawioSandboxBase(DRAWIO_VERSION),
    // Its frames are their own site on their own scheme, so Chromium's site isolation runs them in a renderer process
    // of their own (IMPLEMENTATION 2.3): booting the editor on idle after start-up never holds up typing here (D-30).
    drawioIsolated: true,
    window: {
      openRepositoryWindow: (absRoot, o) => main.remote.openRepositoryWindow(absRoot, o),
      setWindowRepository: (absRoot, title) => main.remote.setWindowRepository(absRoot, title),
      confirmRepositoryFolder: (absPath, purpose) => main.remote.confirmRepositoryFolder(absPath, purpose),
      setThemeSource: (theme) => main.remote.setThemeSource(theme),
      // "Images from other websites: Click to load" at the network level (B7): main's request filter.
      setRemoteImageMode: (mode) => main.remote.setRemoteImageMode(mode),
      allowRemoteImages: (urls) => main.remote.allowRemoteImages(urls),
      ...(frame ? { frame } : {}),
    },
    // Settings > Git "Choose…": main's native file dialog; the host checks and keeps the file (never a renderer path).
    chooseGitProgram: () => main.remote.chooseGitProgram(),
    // Settings > Updates and the status bar's "Update to …" (D-35): the updater runs in main.
    updates: {
      state: () => main.remote.updateState(),
      check: () => main.remote.checkForUpdates(),
      setAutomatic: (on) => main.remote.setAutomaticUpdates(on),
      install: () => main.remote.installUpdate(),
      openInstaller: () => main.remote.openUpdateInstaller(),
      onState: (listener) => main.on('update-state', (s) => listener(s as UpdateState)),
    },
    // Settings > Checks "Open file": main opens the window's repository file by name (never a renderer path).
    openRepositoryFile: (path) => main.remote.openRepositoryFile(path),
    accounts: {
      status: (provider) => main.remote.accountStatus(provider),
      signIn: (provider, o, signal) => (signal ? main.remote.accountSignIn(provider, o, signal) : main.remote.accountSignIn(provider, o)),
      signOut: (provider) => main.remote.accountSignOut(provider),
      // A sign-in or sign-out in any window (FR-REPO-03): the account is one for the whole app.
      onChange: (listener) => main.on('account-changed', (s) => listener(s as AccountStatus)),
    },
    // Print and export (FR-MD-13): main's Save dialog, PDF rendering and print dialog (never a renderer path).
    documents: {
      chooseExportFile: (o) => main.remote.chooseExportFile(o),
      writeExportFile: (target, doc, o) => main.remote.writeExportFile(target.id, doc, o?.signal),
      print: (doc, o) => main.remote.printDocument(doc, o?.signal),
    },
    pathForFile: (file) => bridge?.getPathForFile(file) || null,
    // AI (FR-AI-29, FR-AI-35): provider requests and the MCP hub in the host, the API key in main.
    ai: { backend: createDesktopAiBackend(host, main) },
  });
}

const real = useMock ? null : realServices();
// The mock services (and their sample data) are a separate chunk, loaded only for `?services=mock`.
const services: AppServices = real
  ? real.services
  : (await import('@gitedit/app/services/mock')).createMockServices({ latencyMs: 0, ...(frame ? { windowFrame: frame } : {}) });

if (!real) {
  // `?services=mock` keeps nothing on disk: let main close or quit right away (the answer to `before-close`).
  main.on('before-close', () => void main.remote.setDocumentEdited(false));
}

if (real) {
  // Close guard (NFR-05, D-36): main asks before closing, before quitting (while the host still runs) and before
  // "Restart to update". The open pages and the diagram editor write what is pending, then the pages once more: a new
  // slash-menu diagram's first write inserts its image into its page (`ctx.flushWrites`). The answer says whether edits
  // are left that could not be written (a locked file, no permission, a full disk): main then asks the user
  // (`before-close.ts`).
  main.on('before-close', () => {
    void writeBeforeClose(real).then((unwritten) => main.remote.setDocumentEdited(unwritten));
  });
  // A folder this window was opened for (command line, second instance, "open in new window").
  // Welcome opens it, so not-a-repository, another window and failures are shown as for Open folder… (FR-REPO-01).
  const openPath = (absPath: string) => requestOpenRepository(absPath);
  main.on('open-path', (e) => openPath((e as { absPath: string }).absPath));
  // B3: main restarted the host after a crash. Another restart while this one runs reconnects once more after it. The
  // first connections settle first (a crash during start-up: their ports from the old host must not replace the new
  // ones). A restarted host may be slow to hand out ports (it gets the old grants first): up to a minute, three tries.
  const firstConnections = Promise.allSettled([hostP, workersReady]);
  let reconnecting: Promise<void> | null = null;
  let again = false;
  const RECONNECT_TRIES = 3;
  const reconnectOnce = async () => {
    const next = await connectHost({ timeoutMs: 60_000 });
    await real.reconnectHost({
      host: next,
      attach: async () => {
        host.attach(next);
        await attachWorkers({ timeoutMs: 60_000 });
      },
    });
  };
  const reconnectHost = (): void => {
    if (reconnecting) {
      again = true;
      return;
    }
    reconnecting = (async () => {
      await firstConnections;
      for (let attempt = 1; ; attempt++) {
        try {
          await reconnectOnce();
          return;
        } catch (err) {
          if (attempt >= RECONNECT_TRIES) throw err;
          console.warn('[gitedit] reconnecting to the restarted host failed; trying again', err);
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    })()
      .catch((err: unknown) => {
        console.error('[gitedit] could not reconnect to the restarted host', err);
        host.fail(new GitEditError('RPC_CLOSED', 'The window could not reconnect to the restarted host process.', { cause: err }));
      })
      .finally(() => {
        reconnecting = null;
        if (again) {
          again = false;
          reconnectHost();
        }
      });
  };
  main.on('host-restarted', () => reconnectHost());
  void mainP
    .then((m) => m.remote.consumeLaunchPath())
    .then(
      (p) => p && openPath(p),
      () => {},
    );
}

// --- boot diagnostics (Electron smoke test) ----------------------------------------------------------------------------
async function boot(): Promise<Record<string, unknown>> {
  diag['boot'] = 'running';
  if (!bridge) throw new Error('window.gitedit bridge missing (preload not loaded)');
  const [m, h] = await Promise.all([mainP, hostP]);
  const [mainPing, hostPing] = await Promise.all([m.remote.ping('renderer'), h.remote.ping('renderer')]);
  diag['mainPing'] = mainPing.from === 'main' ? 'ok' : 'fail';
  diag['hostPing'] = hostPing.from === 'host' ? 'ok' : 'fail';
  const [ws, md, ck] = await Promise.all([workspace.remote.ping('renderer'), markdown.remote.ping('renderer'), checks.remote.ping('renderer')]);
  diag['workspaceWorkerPing'] = ws.from === 'workspace-worker' ? 'ok' : 'fail';
  diag['markdownWorkerPing'] = md.from === 'markdown-worker' ? 'ok' : 'fail';
  diag['checksWorkerPing'] = ck.from === 'checks-worker' ? 'ok' : 'fail';
  await workersReady;
  const [viaWorker, viaChecks] = await Promise.all([workspace.remote.pingHost('workspace-worker'), checks.remote.pingHost('checks-worker')]);
  diag['workerHostPing'] = viaWorker.from === 'host' ? 'ok' : 'fail';
  diag['checksWorkerHostPing'] = viaChecks.from === 'host' ? 'ok' : 'fail';
  diag['services'] = real ? 'real' : 'mock';
  diag['boot'] = 'ok';
  return { bridge, main: m, host, workers: { workspace, markdown, checks }, pings: { mainPing, hostPing, ws, md, ck, viaWorker, viaChecks } };
}

(globalThis as { __gitedit?: unknown }).__gitedit = { services, ...(real ? { real } : {}) };
boot().then(
  (wiring) => Object.assign((globalThis as { __gitedit?: Record<string, unknown> }).__gitedit!, wiring),
  (err: unknown) => {
    diag['boot'] = 'error';
    diag['bootError'] = err instanceof Error ? err.message : String(err);
    console.error('[gitedit] boot failed', err);
  },
);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App services={services} />
  </StrictMode>,
);
