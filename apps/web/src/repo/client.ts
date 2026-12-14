import { trustedWorkerUrl } from '@gitedit/app';
import type { AppHostApi, AppHostClient, AppHostEvents } from '@gitedit/app/workers/core';
import { createRpc, fromMessagePort, type Rpc } from '@gitedit/rpc';
import { GitEditError } from '@gitedit/platform';
import { localFolderSender, type SharedLocalFolder } from './local-share';
import { REPO_CONNECT, type RepoConnectMessage } from './protocol';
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
  /**
   * Hands a folder the page just picked to the worker (F59, `local-share.ts`): resolves once the worker has it; rejects
   * when it could not take it, or when the worker failed to start or was terminated.
   */
  shareLocalFolder(folder: SharedLocalFolder): Promise<void>;
  terminate(): void;
}

export function startRepoWorker(): RepoWorker {
  const worker = new Worker(trustedWorkerUrl(repoWorkerUrl), { type: 'module', name: 'repo' });
  const connections = new Set<Rpc<AppHostApi, AppHostEvents>>();
  const folders = localFolderSender(worker);
  // The script failed to load or threw at the top level: calls in flight fail instead of waiting for ever.
  worker.addEventListener('error', () => {
    for (const rpc of connections) rpc.close();
    folders.fail(new GitEditError('RPC_CLOSED', 'The browser storage for repositories could not be opened.'));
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
    shareLocalFolder: (folder) => folders.share(folder),
    terminate() {
      for (const rpc of connections) rpc.close();
      folders.fail(new GitEditError('RPC_CLOSED', 'The repo worker was stopped.'));
      worker.terminate();
    },
  };
}
