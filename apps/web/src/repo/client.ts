import { trustedWorkerUrl } from '@gitedit/app';
import type { AppHostApi, AppHostClient, AppHostEvents } from '@gitedit/app/workers/core';
import { createRpc, fromMessagePort } from '@gitedit/rpc';
import { REPO_CONNECT, type RepoConnectMessage } from './protocol';
import repoWorkerUrl from './repo.worker.ts?worker&url';

/**
 * Starts the tab's repo worker. `connect()` opens a connection for the page itself; `port()` makes one to hand to
 * another worker (the workspace worker's host port), which then talks to the repository without the main thread.
 */
export interface RepoWorker {
  connect(): AppHostClient;
  port(): MessagePort;
  terminate(): void;
}

export function startRepoWorker(): RepoWorker {
  const worker = new Worker(trustedWorkerUrl(repoWorkerUrl), { type: 'module', name: 'repo' });
  const port = (): MessagePort => {
    const channel = new MessageChannel();
    const message: RepoConnectMessage = { type: REPO_CONNECT };
    worker.postMessage(message, [channel.port2]);
    return channel.port1;
  };
  return {
    connect: () => createRpc<AppHostApi, Record<string, never>, AppHostEvents>(fromMessagePort(port()), {}, { name: 'repo' }),
    port,
    terminate: () => worker.terminate(),
  };
}
