import { trustedWorkerUrl } from '@gitedit/app';
import type { RealAccountsApi } from '@gitedit/app/services/real';
import type { AppHostApi, AppHostClient, AppHostEvents } from '@gitedit/app/workers/core';
import type { GitHostId } from '@gitedit/app/services';
import { createRpc, fromMessagePort, type Rpc } from '@gitedit/rpc';
import type { WebAccountsApi, WebAccountsEvents } from './accounts';
import { ACCOUNTS_CONNECT, REPO_CONNECT, type AccountsConnectMessage, type RepoConnectMessage } from './protocol';
import repoWorkerUrl from './repo.worker.ts?worker&url';

/**
 * Starts the tab's repo worker. `connect()` opens a connection for the page itself; `port()` makes one to hand to
 * another worker (the workspace worker's host port), which then talks to the repository without the main thread.
 * `accounts()` is the page's sign-in (D-60): account states and sign-ins, never a token.
 *
 * Only Chromium tells the worker when a `MessagePort` closes, so whoever ends a connection closes its repositories
 * first (`closeRepository`); otherwise the worker keeps them (and their writer lock) until the tab closes.
 */
export interface RepoWorker {
  connect(): AppHostClient;
  port(): MessagePort;
  accounts(): RealAccountsApi;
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
    accounts() {
      const channel = new MessageChannel();
      const message: AccountsConnectMessage = { type: ACCOUNTS_CONNECT };
      worker.postMessage(message, [channel.port2]);
      const rpc = createRpc<WebAccountsApi, Record<string, never>, WebAccountsEvents>(fromMessagePort(channel.port1), {}, { name: 'accounts' });
      connections.add(rpc as unknown as Rpc<AppHostApi, AppHostEvents>);
      rpc.onClose(() => connections.delete(rpc as unknown as Rpc<AppHostApi, AppHostEvents>));
      return {
        hosts: WEB_GIT_HOSTS,
        status: (provider) => rpc.remote.status(provider),
        signIn: (provider, o, signal) => rpc.remote.signIn(provider, o, signal),
        signOut: (provider) => rpc.remote.signOut(provider),
        setStaySignedIn: (on) => rpc.remote.setStaySignedIn(on),
        onChange: (listener) => rpc.on('account-changed', listener),
      };
    },
    terminate() {
      for (const rpc of connections) rpc.close();
      worker.terminate();
    },
  };
}

/** The git hosts the web app signs in to by token besides GitHub (WebSignIn board). */
export const WEB_GIT_HOSTS: readonly GitHostId[] = ['gitlab', 'bitbucket', 'azure', 'codeberg'];
