/// <reference lib="webworker" />
// isomorphic-git needs `Buffer`: installed before anything else runs.
import './buffer-global';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { gitHubAppConfig, type GitHubFetch } from '@gitedit/git/hosts';
import {
  openIdbAppDataStore,
  openLocalFolderStore,
  openSecretStore,
  openTabChannel,
  opfsRoot,
  type LocalDirectoryHandle,
  type LocalFolderStore,
} from '@gitedit/platform-web';
import { createRpc, fromMessagePort } from '@gitedit/rpc';
import { createRelayHttp, loadTls, type RelayHttp } from '@gitedit/tls';
import tlsWasmUrl from '@gitedit/tls/wasm/gitedit_tls_bg.wasm?url';
import { createWebAccounts, type WebAccounts, type WebAccountsApi, type WebAccountsEvents } from './accounts';
import { createMemoryAppData } from '@gitedit/workspace';
import { demoConfigOf, demoLocks, prepareDemo } from './demo';
import { createRepoHost, type RepoHost } from './host';
import { receiveLocalFolder } from './local-share';
import { endsSessionSignIns, firstTabOfBrowserSession, type BrowserSession } from '../browser-session';
import { isAccountsConnect, isRepoConnect, isRepoLocalFolder, isRepoSession } from './protocol';
import { RELAY_URL, TEST_ONLY_GITHUB_ORIGIN, TEST_ONLY_TLS_ROOTS } from './relay-url';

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
 * first clone, fetch or sign-in, so reading a repository offline never needs it. The sign-ins live here too
 * (`./accounts.ts`): tokens never leave this worker, and every request to a git host gets its headers from them.
 */
declare const self: DedicatedWorkerGlobalScope;

/** The demo (`/demo`): its repository and settings in memory, no sign-ins, no remotes (`./demo.ts`); `null` in the app. */
const demo = demoConfigOf(self.name);

/** The demo's sample repository, an asset of the app (cached by the service worker for offline use). */
async function loadDemoZip(url: string): Promise<Uint8Array> {
  const r = await self.fetch(url);
  if (!r.ok) throw new GitEditError('NETWORK', 'The demo repository could not be loaded.', { retryable: true });
  return new Uint8Array(await r.arrayBuffer());
}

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

let relay: Promise<RelayHttp> | null = null;
/** The relay's HTTP client, made on first use (loading the TLS WebAssembly). */
const relayHttp = (): Promise<RelayHttp> => {
  relay ??= (async () => {
    await loadTls(new URL(tlsWasmUrl, self.location.href));
    return createRelayHttp({
      relayUrl: RELAY_URL,
      userAgent: 'GitEdit.md (web)',
      ...(TEST_ONLY_TLS_ROOTS ? { extraRootsPem: TEST_ONLY_TLS_ROOTS, mozillaRoots: false } : {}),
    });
  })().catch((err: unknown) => {
    relay = null;
    throw err;
  });
  return relay;
};

/** `api.github.com` allows browsers (CORS): called directly, without cookies or a referrer. */
const apiFetch: GitHubFetch = (url, init) =>
  self.fetch(url, {
    method: init.method ?? 'GET',
    headers: Object.fromEntries(Object.entries(init.headers).filter(([k]) => k.toLowerCase() !== 'user-agent')),
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    // The profile check never redirects; a redirect is refused rather than followed with the token.
    redirect: 'error',
  });

// The demo's channel reaches no other tab: two demo tabs have repositories of their own.
const tabs = demo ? openTabChannel(() => new BroadcastChannel(`gitedit-demo-tab:${demo.tab}`)) : openTabChannel();

/**
 * The page's first message says what its tab knows about the browser session (`browser-session.ts`); a page that
 * sends none (a connection came first) counts as continuing.
 */
let tellSession: (session: BrowserSession) => void = () => {};
const pageSession = new Promise<BrowserSession>((resolve) => (tellSession = resolve));
// Taken at once, so another tab that starts sees this one (the demo's tabs keep no sign-in and take no part).
const firstTab = demo ? Promise.resolve(false) : firstTabOfBrowserSession(self.navigator.locks);

const accounts: Promise<WebAccounts> = (async () => {
  if (demo) throw new GitEditError('UNSUPPORTED', 'The demo does not sign in.');
  return createWebAccounts({
    secrets: await openSecretStore(),
    // A new browser session ends a sign-in made without "Stay signed in". Asked at once: with this rule the accounts
    // read the sign-ins when they are made (here: as soon as the page's session message is in), not when the page
    // first asks, so the answer is about this tab's start. `triedAt`: a read tried again after one that failed.
    newBrowserSession: async (triedAt) => endsSessionSignIns(await pageSession, await firstTab, triedAt),
    tabs,
    relayFetch: async () => (await relayHttp()).fetch,
    apiFetch,
    app: gitHubAppConfig(),
    ...(TEST_ONLY_GITHUB_ORIGIN ? { testGitHubOrigin: TEST_ONLY_GITHUB_ORIGIN } : {}),
    log: (message, err) => console.warn(`[repo-worker] ${message}`, err),
  });
})();
if (!demo) accounts.catch((err: unknown) => console.error('[repo-worker] the sign-ins could not be opened', err));
else accounts.catch(() => {});

const host: Promise<RepoHost> = (async () => {
  const [root, appData] = demo
    ? [await prepareDemo(await loadDemoZip(demo.zipUrl)), createMemoryAppData()]
    : await Promise.all([opfsRoot(), openIdbAppDataStore()]);
  return createRepoHost({
    root,
    appData,
    tabs,
    ...(demo ? { locks: demoLocks(self.navigator.locks, demo.tab), demo: true } : {}),
    online: () => self.navigator.onLine,
    // The demo opens no folders of the computer (the page offers none there either).
    ...(demo ? {} : { localFolders }),
    http: async () => (await relayHttp()).git,
    // Without a sign-in store (no WebCrypto), git goes anonymous.
    auth: async (url) => (await accounts.catch(() => null))?.auth(url) ?? null,
    // The signed-in account's name and noreply email, when the repository and the commit form name nobody.
    identity: async () => (await accounts.catch(() => null))?.identity() ?? null,
  });
})();
host.catch((err: unknown) => console.error('[repo-worker] could not start', err));

/** One sign-in connection per `accounts-connect` (the page's): calls, and every account change as an event. */
function serveAccounts(port: MessagePort): void {
  accounts.then(
    (a) => {
      const rpc = createRpc<Record<string, never>, WebAccountsApi, Record<string, never>, WebAccountsEvents>(
        fromMessagePort(port),
        { ...a.api },
        { name: 'repo-worker->accounts' },
      );
      const off = a.onChange((s) => {
        if (!rpc.closed) rpc.emit('account-changed', s);
      });
      rpc.onClose(off);
    },
    (err: unknown) => {
      const reason = isGitEditError(err) ? err : new GitEditError('UNSUPPORTED', 'This browser cannot keep a sign-in.', { cause: err });
      const fail = async (): Promise<never> => {
        throw reason;
      };
      createRpc(fromMessagePort(port), { status: fail, signIn: fail, signOut: fail, setStaySignedIn: fail });
    },
  );
}

self.addEventListener('message', (e: MessageEvent) => {
  const port = e.ports[0];
  if (isRepoSession(e.data)) return tellSession({ continuing: e.data.continuing, startedAt: e.data.startedAt });
  tellSession({ continuing: true, startedAt: null });
  if (isRepoLocalFolder(e.data)) {
    if (port) receiveLocalFolder(port, e.data, (f) => known.set(f.id, { name: f.name, handle: f.handle }));
    return;
  }
  if (isAccountsConnect(e.data) && port) return serveAccounts(port);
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
