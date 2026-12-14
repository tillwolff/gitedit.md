/// <reference lib="webworker" />
// isomorphic-git needs `Buffer`: installed before anything else runs.
import './buffer-global';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { openIdbAppDataStore, openLocalFolderStore, openTabChannel, opfsRoot, type LocalDirectoryHandle, type LocalFolderStore } from '@gitedit/platform-web';
import { createRpc, fromMessagePort } from '@gitedit/rpc';
import { createRelayHttp, loadTls } from '@gitedit/tls';
import tlsWasmUrl from '@gitedit/tls/wasm/gitedit_tls_bg.wasm?url';
import { createRepoHost, type RepoHost } from './host';
import { receiveLocalFolder } from './local-share';
import { isRepoConnect, isRepoLocalFolder } from './protocol';
import { RELAY_URL, TEST_ONLY_TLS_ROOTS } from './relay-url';

/**
 * The repo worker (web plan: "Files"): one per tab, owns the tab's repositories in OPFS and its app data in IndexedDB,
 * and serves every connection the page hands it (`repo-connect` with a `MessagePort`). Asking the browser to keep the
 * storage (`ensurePersistentStorage`) is the page's job (`persist()` exists only in windows); it asks when the first
 * repository is created, not on every start, since Firefox shows a prompt for it.
 *
 * Folders of the user's computer (the local folder mode, F59) come from the page's store of picked folders
 * (`openLocalFolderStore`), opened on first use: a handle the page kept there can be read here once the user allowed it.
 * A folder picked in this visit comes straight from the page (`repo-local-folder`), so it is never read back from there.
 *
 * Git hosts are reached through the relay with TLS in this worker (D-60): the TLS client's WebAssembly loads on the
 * first clone or fetch, so reading a repository offline never needs it.
 */
declare const self: DedicatedWorkerGlobalScope;

let folders: Promise<LocalFolderStore> | null = null;
/** Folders the page handed over in this visit (`repo-local-folder`), and the ones read once from the store. */
const known = new Map<string, { readonly name: string; readonly handle: LocalDirectoryHandle }>();
const localFolders = {
  get: async (id: string) => {
    const kept = known.get(id);
    if (kept) return kept;
    folders ??= openLocalFolderStore().catch((err: unknown) => {
      folders = null;
      throw err;
    });
    const rec = await (await folders).get(id);
    // A folder the page handed over while this read was on its way is the newer one: keep that.
    if (rec && !known.has(id)) known.set(id, { name: rec.name, handle: rec.handle });
    return known.get(id) ?? rec;
  },
};

const host: Promise<RepoHost> = (async () => {
  const [root, appData] = await Promise.all([opfsRoot(), openIdbAppDataStore()]);
  return createRepoHost({
    root,
    appData,
    tabs: openTabChannel(),
    online: () => self.navigator.onLine,
    // Phase 2 of the web plan: repositories are read-only in the browser (WEB_READ_ONLY_REASON).
    readOnly: true,
    localFolders,
    http: async () => {
      await loadTls(new URL(tlsWasmUrl, self.location.href));
      return createRelayHttp({
        relayUrl: RELAY_URL,
        userAgent: 'GitEdit.md (web)',
        ...(TEST_ONLY_TLS_ROOTS ? { extraRootsPem: TEST_ONLY_TLS_ROOTS, mozillaRoots: false } : {}),
      }).git;
    },
  });
})();
host.catch((err: unknown) => console.error('[repo-worker] could not start', err));

self.addEventListener('message', (e: MessageEvent) => {
  const port = e.ports[0];
  if (isRepoLocalFolder(e.data)) {
    if (port) receiveLocalFolder(port, e.data, (f) => known.set(f.id, { name: f.name, handle: f.handle }));
    return;
  }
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
