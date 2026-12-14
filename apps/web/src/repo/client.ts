import { trustedWorkerUrl } from '@gitedit/app';
import type { AppHostApi, AppHostClient, AppHostEvents } from '@gitedit/app/workers/core';
import { createRpc, fromMessagePort, type Rpc } from '@gitedit/rpc';
import { REPO_CONNECT, REPO_LOCAL_FOLDER, type RepoConnectMessage, type RepoLocalFolderMessage } from './protocol';
import repoWorkerUrl from './repo.worker.ts?worker&url';

/**
 * Starts the tab's repo worker. `connect()` opens a connection for the page itself; `port()` makes one to hand to
 * another worker (the workspace worker's host port), which then talks to the repository without the main thread.
 *
 * Only Chromium tells the worker when a `MessagePort` closes, so whoever ends a connection closes its repositories
 * first (`closeRepository`); otherwise the worker keeps them (and their writer lock) until the tab closes.
 */
export interface RepoWorker {
  connect(): AppHostClient;
  port(): MessagePort;
  /** Hands a folder the page just picked to the worker (F59); resolves once the worker has it. */
  shareLocalFolder(folder: { readonly id: string; readonly name: string; readonly handle: unknown }): Promise<void>;
  terminate(): void;
}

export function startRepoWorker(): RepoWorker {
  const worker = new Worker(trustedWorkerUrl(repoWorkerUrl), { type: 'module', name: 'repo' });
  const connections = new Set<Rpc<AppHostApi, AppHostEvents>>();
  // The script failed to load or threw at the top level: calls in flight fail instead of waiting for ever.
  worker.addEventListener('error', () => {
    for (const rpc of connections) rpc.close();
  });
  const port = (): MessagePort => {
    const channel = new MessageChannel();
    const message: RepoConnectMessage = { type: REPO_CONNECT };
    worker.postMessage(message, [channel.port2]);
    return channel.port1;
  };
  return {
    connect() {
      const rpc = createRpc<AppHostApi, Record<string, never>, AppHostEvents>(fromMessagePort(port()), {}, { name: 'repo' });
      connections.add(rpc);
      rpc.onClose(() => connections.delete(rpc));
      return rpc;
    },
    port,
    shareLocalFolder(folder) {
      const channel = new MessageChannel();
      const answered = new Promise<void>((resolve) => {
        channel.port1.onmessage = () => {
          channel.port1.close();
          resolve();
        };
      });
      const message: RepoLocalFolderMessage = { type: REPO_LOCAL_FOLDER, id: folder.id, name: folder.name, handle: folder.handle };
      worker.postMessage(message, [channel.port2]);
      return answered;
    },
    terminate() {
      for (const rpc of connections) rpc.close();
      worker.terminate();
    },
  };
}
