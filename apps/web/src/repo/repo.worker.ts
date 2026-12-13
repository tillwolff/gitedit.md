/// <reference lib="webworker" />
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { openIdbAppDataStore, openTabChannel, opfsRoot } from '@gitedit/platform-web';
import { createRpc, fromMessagePort } from '@gitedit/rpc';
import { createRepoHost, type RepoHost } from './host';
import { isRepoConnect } from './protocol';

/**
 * The repo worker (web plan: "Files"): one per tab, owns the tab's repositories in OPFS and its app data in IndexedDB,
 * and serves every connection the page hands it (`repo-connect` with a `MessagePort`). Asking the browser to keep the
 * storage (`ensurePersistentStorage`) is the page's job (`persist()` exists only in windows); it asks when the first
 * repository is created, not on every start, since Firefox shows a prompt for it.
 */
declare const self: DedicatedWorkerGlobalScope;

const host: Promise<RepoHost> = (async () => {
  const [root, appData] = await Promise.all([opfsRoot(), openIdbAppDataStore()]);
  return createRepoHost({ root, appData, tabs: openTabChannel() });
})();
host.catch((err: unknown) => console.error('[repo-worker] could not start', err));

self.addEventListener('message', (e: MessageEvent) => {
  const port = e.ports[0];
  if (!isRepoConnect(e.data) || !port) return;
  host.then(
    (h) => h.connect(fromMessagePort(port)),
    (err: unknown) => {
      // Without OPFS or IndexedDB there is nothing to serve. A closed port is not noticed in every browser, so the
      // connection answers its check (`ping`) with the reason; every other call fails as unknown.
      const reason = isGitEditError(err) ? err : new GitEditError('UNSUPPORTED', 'The browser storage for repositories could not be opened.', { cause: err });
      createRpc(fromMessagePort(port), {
        ping: async () => {
          throw reason;
        },
      });
    },
  );
});
