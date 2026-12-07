/**
 * Host utilityProcess (IMPLEMENTATION 2.3: fs, @parcel/watcher, git child processes + askpass bridge). Owner:
 * desktop (wiring) + platform-node (PAL) + git (CLI driver). Thin I/O only; domain logic lives in the workers.
 *
 * Main sends `{ type: 'gitedit:connect', purpose, windowId }` with a MessagePortMain for every renderer/worker
 * connection, and `{ type: 'gitedit:connect-main' }` once for its own connection (asset protocol, trash port). The
 * host tells main how many file writes each window has running (`gitedit:writes`, `host-env.ts`): main holds a closing
 * window while its renderer still writes, and waits for them on quit (NFR-05, D-36).
 */
import { net } from 'electron';
import { fromElectronPort, type ElectronPortLike } from '@gitedit/rpc';
import type { HostMainPortMessage, HostPortMessage, PortPurpose } from '@gitedit/platform-electron';
import { createHostCore } from './host-api';
import { testFsDelayMs, type HostWritesMessage } from './host-env';
import { createNetTransport, type NetLike } from './net-transport';
import { createNetImageTransport, type ImageNetLike } from './image-download';
import { APP_VERSION_ENV, BUNDLED_GIT_ENV, TEST_LINK_ORIGINS_ENV, USER_DATA_ENV } from '../shared/constants';

const parentPort = process.parentPort;
const userDataDir = process.env[USER_DATA_ENV];
if (!userDataDir) {
  console.error('[host] missing user data folder; exiting');
  process.exit(1);
}

// Checks (D-33): dictionary downloads and the opt-in external link check go through Chromium's network stack (system
// proxy and certificates). `net.fetch` for downloads; `net.request` for links, because `net.fetch` cannot report a
// redirect with `redirect: 'manual'` (see net-transport.ts); `net.resolveHost` so private addresses are refused before
// a request. Node's fetch and resolver are the fallback.
const electronNet = typeof net?.fetch === 'function' && typeof net.request === 'function' ? net : null;
// e2e only (main passes it to unpackaged builds only): the tests' local server, which is not a public address.
const testLinkOrigins = (process.env[TEST_LINK_ORIGINS_ENV] ?? '')
  .split(',')
  .map((s) => {
    try {
      const u = new URL(s.trim());
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
    } catch {
      return '';
    }
  })
  .filter((s) => s !== '');
if (testLinkOrigins.length > 0) console.error(`[host] the link check may reach these test origins: ${testLinkOrigins.join(', ')}`);
// e2e only (main passes it to unpackaged builds only): the slow-disk hook.
const slowDiskMs = testFsDelayMs(process.env);
if (slowDiskMs > 0) console.error(`[host] slow-disk test hook: every file write takes ${slowDiskMs} ms longer`);
const core = createHostCore({
  userDataDir,
  appVersion: process.env[APP_VERSION_ENV] ?? '0.0.0',
  // The launcher runs the askpass client with this runtime and ELECTRON_RUN_AS_NODE=1 (see src/host/askpass.ts).
  askpass: { nodePath: process.execPath },
  // The git that ships with the app (Q-02): the fallback when no installed git >= 2.39 is found.
  ...(process.env[BUNDLED_GIT_ENV] ? { bundledGitDir: process.env[BUNDLED_GIT_ENV] } : {}),
  log: (message, err) => console.error(`[host] ${message}`, err ?? ''),
  ...(electronNet
    ? {
        fetch: (url: string, init: RequestInit) => electronNet.fetch(url, init),
        linkTransport: createNetTransport({
          request: electronNet.request.bind(electronNet) as unknown as NetLike['request'],
          isOnline: () => electronNet.isOnline(),
          // Typed against Electron's own declaration, so a changed shape fails the build instead of the lookup.
          ...(typeof electronNet.resolveHost === 'function' ? { resolveHost: (host: string) => electronNet.resolveHost(host) } : {}),
        }),
        imageTransport: createNetImageTransport({
          request: electronNet.request.bind(electronNet) as unknown as ImageNetLike['request'],
          isOnline: () => electronNet.isOnline(),
          ...(typeof electronNet.resolveHost === 'function' ? { resolveHost: (host: string) => electronNet.resolveHost(host) } : {}),
        }),
      }
    : {}),
  ...(testLinkOrigins.length > 0 ? { checks: { allowPrivateAddresses: testLinkOrigins } } : {}),
  ...(slowDiskMs > 0 ? { testFsDelayMs: slowDiskMs } : {}),
  onWrites: (windowId, inFlight) => {
    const message: HostWritesMessage = { type: 'gitedit:writes', windowId, inFlight };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron's parent port, not a window
    parentPort.postMessage(message);
  },
});

const RENDERER_PURPOSES = new Set<PortPurpose>(['host', 'host:workspace-worker', 'host:markdown-worker', 'host:checks-worker']);

parentPort.on('message', (event) => {
  const data = event.data as Partial<HostPortMessage> | Partial<HostMainPortMessage> | null;
  if ((data as { type?: unknown } | null)?.type === 'gitedit:shutdown') {
    shutdown();
    return;
  }
  const port = event.ports[0];
  if (!data || !port) return;
  const endpoint = fromElectronPort(port as unknown as ElectronPortLike);
  if (data.type === 'gitedit:connect-main') {
    core.connect(endpoint, { purpose: 'electron-main', windowId: -1 });
    return;
  }
  if (data.type !== 'gitedit:connect') return;
  const msg = data as Partial<HostPortMessage>;
  if (!msg.purpose || !RENDERER_PURPOSES.has(msg.purpose) || typeof msg.windowId !== 'number') {
    port.close();
    return;
  }
  core.connect(endpoint, { purpose: msg.purpose as Exclude<PortPurpose, 'main'>, windowId: msg.windowId });
});

let stopping = false;
/**
 * Lets the file writes that reached the host finish (bounded; main waits for them), then disposes repositories (kills
 * git children such as the long-lived cat-file), closes the askpass pipe and exits.
 */
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  void core.dispose().finally(() => process.exit(0));
}
process.on('SIGTERM', shutdown);

void core.ready.then(() => console.log(`[host] ready (pid ${process.pid})`));
