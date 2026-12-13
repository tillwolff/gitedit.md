/// <reference lib="webworker" />
import { openIdbAppDataStore, openTabChannel, opfsRoot } from '@gitedit/platform-web';
import { fromMessagePort } from '@gitedit/rpc';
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

self.addEventListener('message', (e: MessageEvent) => {
  const port = e.ports[0];
  if (!isRepoConnect(e.data) || !port) return;
  host.then(
    (h) => h.connect(fromMessagePort(port)),
    (err: unknown) => {
      // Without OPFS or IndexedDB there is nothing to serve: every call on this port fails with the reason.
      console.error('[repo-worker] could not start', err);
      port.close();
    },
  );
});
