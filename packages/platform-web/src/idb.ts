import { GitEditError, isGitEditError, type AppDataStore, type Draft, type DraftStore, type DraftSummary, type RelPath, type RepoId } from '@gitedit/platform';

/**
 * App data and recovery drafts in IndexedDB (IMPLEMENTATION 2.6, 3.8; NFR-05; web plan: "App data, settings"): the
 * PAL {@link AppDataStore} of the web app. Nothing is ever written into a repository (FR-GIT-11).
 *
 * One database (`gitedit` by default) with two object stores: `appdata` (key → JSON value) and `drafts` (one record per
 * repository and path). Each `set`, `put` and `delete` is one IndexedDB transaction, so it is atomic per key, as the
 * PAL asks; values are structured clones, so they must be JSON-serializable data (no functions or class instances).
 */

export const IDB_NAME = 'gitedit';
export const IDB_VERSION = 1;
const APPDATA = 'appdata';
const DRAFTS = 'drafts';

/** The draft record's key: repository and path, which no RepoId or RelPath contains in between. */
const draftKey = (repoId: RepoId, path: RelPath) => `${repoId}\u0000${path}`;
/** The keys of every draft of `repoId`. */
const draftRange = (range: typeof IDBKeyRange, repoId: RepoId) => range.bound(`${repoId}\u0000`, `${repoId}\u0000￿`);

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new DOMException('The transaction was aborted.', 'AbortError'));
    tx.onerror = () => reject(tx.error);
  });
}

function toStoreError(e: unknown, what: string): GitEditError {
  if (isGitEditError(e)) return e;
  const name = typeof e === 'object' && e !== null && 'name' in e ? String((e as { name: unknown }).name) : '';
  if (name === 'QuotaExceededError')
    return new GitEditError('IO_ERROR', `Could not ${what}: the browser's storage for this site is full.`, { details: { reason: 'quota' }, cause: e });
  if (name === 'DataCloneError') return new GitEditError('INVALID_ARGUMENT', `Could not ${what}: the value cannot be stored.`, { cause: e });
  return new GitEditError('IO_ERROR', `Could not ${what}.`, { cause: e, retryable: true });
}

export interface IdbAppDataOptions {
  /** Default `globalThis.indexedDB`; tests pass `fake-indexeddb`. */
  readonly indexedDB?: IDBFactory;
  /** Default `globalThis.IDBKeyRange`. */
  readonly keyRange?: typeof IDBKeyRange;
  /** Database name; the beta uses its own origin, so the default fits both. */
  readonly name?: string;
}

/** An {@link AppDataStore} that can be closed (tests, a worker that shuts down). */
export interface IdbAppDataStore extends AppDataStore {
  close(): void;
}

/** Opens (and on first use creates) the database. `UNSUPPORTED` where the browser has no IndexedDB. */
export async function openIdbAppDataStore(o: IdbAppDataOptions = {}): Promise<IdbAppDataStore> {
  const factory = o.indexedDB ?? globalThis.indexedDB;
  const range = o.keyRange ?? globalThis.IDBKeyRange;
  if (!factory || !range) throw new GitEditError('UNSUPPORTED', 'This browser cannot store settings for web pages (no IndexedDB).');
  const open = factory.open(o.name ?? IDB_NAME, IDB_VERSION);
  open.onupgradeneeded = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains(APPDATA)) db.createObjectStore(APPDATA);
    if (!db.objectStoreNames.contains(DRAFTS)) db.createObjectStore(DRAFTS);
  };
  // A newer version of the app wants to upgrade the database while this tab still has it open: this tab's open waits
  // (`blocked`) until the other tab lets go. Say so instead of waiting without a word.
  const blocked = new Promise<never>((_, reject) => {
    open.onblocked = () =>
      reject(
        new GitEditError('LOCKED', 'GitEdit.md was updated in another tab. Close the other GitEdit.md tabs, then reload this one.', {
          details: { reason: 'blocked' },
          retryable: true,
        }),
      );
  });
  let db: IDBDatabase;
  try {
    db = await Promise.race([request(open), blocked]);
  } catch (e) {
    throw toStoreError(e, 'open the browser storage');
  }
  // This tab lets a newer version upgrade the database: it closes its connection, so its later reads and writes fail
  // (`IO_ERROR`) instead of blocking the new version's tab. The update prompt then asks this tab to reload.
  db.onversionchange = () => db.close();

  async function read<T>(store: string, what: string, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    try {
      const tx = db.transaction(store, 'readonly');
      const result = await request(f(tx.objectStore(store)));
      await done(tx);
      return result;
    } catch (e) {
      throw toStoreError(e, what);
    }
  }

  async function write(store: string, what: string, f: (s: IDBObjectStore) => void): Promise<void> {
    try {
      const tx = db.transaction(store, 'readwrite');
      f(tx.objectStore(store));
      await done(tx);
    } catch (e) {
      throw toStoreError(e, what);
    }
  }

  const drafts: DraftStore = {
    get: async (repoId, path) => (await read<Draft | undefined>(DRAFTS, 'read a draft', (s) => s.get(draftKey(repoId, path)))) ?? undefined,
    put: (draft) => write(DRAFTS, 'keep a draft', (s) => void s.put(draft, draftKey(draft.repoId, draft.path))),
    delete: (repoId, path) => write(DRAFTS, 'delete a draft', (s) => void s.delete(draftKey(repoId, path))),
    async list(repoId) {
      const all = await read<Draft[]>(DRAFTS, 'list drafts', (s) => s.getAll(repoId === undefined ? undefined : draftRange(range, repoId)));
      const encoder = new TextEncoder();
      return all.map((d): DraftSummary => ({
        repoId: d.repoId,
        path: d.path,
        baseBlobOid: d.baseBlobOid,
        savedAt: d.savedAt,
        byteLength: encoder.encode(d.text).length,
        ...(d.lastEditBy ? { lastEditBy: d.lastEditBy } : {}),
      }));
    },
  };

  return {
    get: async <T>(key: string) => (await read<T | undefined>(APPDATA, `read "${key}"`, (s) => s.get(key))) ?? undefined,
    set: (key, value) => write(APPDATA, `save "${key}"`, (s) => void s.put(value, key)),
    delete: (key) => write(APPDATA, `delete "${key}"`, (s) => void s.delete(key)),
    async keys(prefix) {
      const keys = await read<IDBValidKey[]>(APPDATA, 'list settings', (s) =>
        s.getAllKeys(prefix === undefined || prefix === '' ? undefined : range.bound(prefix, `${prefix}￿`)),
      );
      return keys.map(String).sort();
    },
    drafts,
    close: () => db.close(),
  };
}
