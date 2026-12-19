import { GitEditError, type Dialogs, type OpenExternal, type ShellIntegration } from '@gitedit/platform';
import { createRpc, fromMessagePort, type DomPortLike, type Rpc } from '@gitedit/rpc';
import { PORT_MESSAGE_TYPE, type GitEditBridge, type PortPurpose } from '../bridge';
import type { HostApi, HostEvents } from '../host-api';
import type { MainApi, MainEvents } from '../main-api';

/**
 * Main-world (renderer) helpers. Only valid inside the Electron renderer (they need `window.gitedit`).
 */

interface WindowLike {
  gitedit?: GitEditBridge;
  addEventListener(type: 'message', l: (e: { data: unknown; source: unknown; ports: readonly unknown[] }) => void): void;
  removeEventListener(type: 'message', l: (e: { data: unknown; source: unknown; ports: readonly unknown[] }) => void): void;
}

function win(): WindowLike {
  return globalThis as unknown as WindowLike;
}

/** The preload bridge, or `null` outside Electron (dev:web). */
export function getBridge(): GitEditBridge | null {
  return win().gitedit ?? null;
}

let nonceCounter = 0;

/** Requests a MessagePort from main and waits for it (default timeout 10 s). */
export function requestPort(purpose: PortPurpose, o: { timeoutMs?: number } = {}): Promise<DomPortLike> {
  const bridge = getBridge();
  if (!bridge) return Promise.reject(new GitEditError('UNSUPPORTED', 'Not running inside the GitEdit desktop shell.'));
  const nonce = `${purpose}:${Date.now()}:${++nonceCounter}`;
  return new Promise((resolve, reject) => {
    const w = win();
    const timer = setTimeout(() => {
      w.removeEventListener('message', onMessage);
      reject(new GitEditError('RPC_TIMEOUT', `No "${purpose}" port from the main process.`));
    }, o.timeoutMs ?? 10_000);
    function onMessage(e: { data: unknown; source: unknown; ports: readonly unknown[] }) {
      const d = e.data as { type?: unknown; nonce?: unknown } | null;
      if (e.source !== w || !d || d.type !== PORT_MESSAGE_TYPE || d.nonce !== nonce) return;
      clearTimeout(timer);
      w.removeEventListener('message', onMessage);
      const port = e.ports[0] as DomPortLike | undefined;
      if (port) resolve(port);
      else reject(new GitEditError('INTERNAL', 'Port message without a port.'));
    }
    w.addEventListener('message', onMessage);
    bridge.requestPort(purpose, nonce);
  });
}

export type MainClient = Rpc<MainApi, MainEvents>;
export type HostClient = Rpc<HostApi, HostEvents>;

export async function connectMain(): Promise<MainClient> {
  const port = await requestPort('main');
  return createRpc<MainApi, Record<string, never>, MainEvents>(fromMessagePort(port), {}, { name: 'renderer->main' });
}

/** `timeoutMs`: how long to wait for the port (default 10 s; a host restarted after a crash may take longer, B3). */
export async function connectHost(o: { timeoutMs?: number } = {}): Promise<HostClient> {
  const port = await requestPort('host', o);
  return createRpc<HostApi, Record<string, never>, HostEvents>(fromMessagePort(port), {}, { name: 'renderer->host' });
}

// --- PAL proxies over HostApi / MainApi (owner: platform-electron) ------------------------------------------------

export { createHostAppDataStore, createHostFileSystem, createHostRepo, createHostWatcher, UNKNOWN_FS_CAPS, type HostConnection } from './proxies';

export function createMainDialogs(main: MainClient): Dialogs {
  return {
    pickFolder: (o) => main.remote.pickFolder(o),
    pickFiles: (o) => main.remote.pickFiles(o),
  };
}

export function createMainExternal(main: MainClient): OpenExternal & ShellIntegration {
  return {
    open: (url) => main.remote.openExternal(url),
    revealInFileManager: (absPath) => main.remote.revealInFileManager(absPath),
  };
}
