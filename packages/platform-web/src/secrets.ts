import { GitEditError, isGitEditError } from '@gitedit/platform';

/**
 * Secrets at rest in the browser (D-60; web plan: "Sign-in, secrets"): the web app's sign-in tokens, encrypted with a
 * **non-extractable** AES-GCM key that lives in IndexedDB next to them. What the key adds is limited (F58 review, T2):
 * no script can read its bytes (`exportKey` refuses), so a token is never plain text in what script can dump. It does
 * not protect the browser's files: the browser stores the key's bytes in the same profile (Chromium in its IndexedDB
 * files), so whoever can copy the profile can decrypt the tokens, and script on this origin can use the key (XSS stays
 * the real risk, which the CSP with Trusted Types and keeping tokens inside the repo worker answer).
 *
 * Its own database (`gitedit-secrets`: `keys` with the one key, `secrets` with name → `{ iv, data }`), so the app
 * data's database and its version stay as they are. Each secret is bound to its name (AES-GCM additional data), so
 * records cannot be swapped. A secret that no longer decrypts (the key was cleared on its own) reads as absent and is
 * removed. Once the last sign-in is gone, {@link SecretStore.wipe} deletes the whole database, key included, so the
 * browser can drop its files; the store opens a new one on next use.
 */
export interface SecretStore {
  /** The secret, or `null` when none is stored (or it no longer decrypts). */
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  /**
   * Deletes the database with every secret and the key (sign-out of the last account). Other tabs' stores let go of it
   * and, like this one, open a new database on next use.
   */
  wipe(): Promise<void>;
  close(): void;
}

export const SECRETS_IDB_NAME = 'gitedit-secrets';
const VERSION = 1;
const KEYS = 'keys';
const SECRETS = 'secrets';
const KEY_ID = 'main';

/** The parts of WebCrypto the store uses (`crypto` in windows, workers and Node). */
export interface CryptoLike {
  readonly subtle: SubtleCrypto;
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

export interface SecretStoreOptions {
  /** Default `globalThis.indexedDB`; tests pass `fake-indexeddb`. */
  readonly indexedDB?: IDBFactory;
  /** Default `globalThis.crypto`. */
  readonly crypto?: CryptoLike;
  /** Database name (tests). */
  readonly name?: string;
}

interface SecretRecord {
  readonly v: 1;
  readonly iv: Uint8Array;
  readonly data: ArrayBuffer;
}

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

const storeError = (e: unknown, what: string) =>
  isGitEditError(e) ? e : new GitEditError('IO_ERROR', `Could not ${what} in this browser's storage.`, { cause: e, retryable: true });

/** Opens the store, creating the database and its key on first use. `UNSUPPORTED` without IndexedDB or WebCrypto. */
export async function openSecretStore(o: SecretStoreOptions = {}): Promise<SecretStore> {
  const factory = o.indexedDB ?? globalThis.indexedDB;
  const webCrypto = o.crypto ?? (globalThis.crypto as CryptoLike | undefined);
  if (!factory) throw new GitEditError('UNSUPPORTED', 'This browser cannot keep a sign-in (no IndexedDB).');
  if (!webCrypto?.subtle)
    throw new GitEditError('UNSUPPORTED', 'This browser cannot keep a sign-in safely (no WebCrypto; the page must be served over HTTPS).');
  const subtle = webCrypto.subtle;
  const dbName = o.name ?? SECRETS_IDB_NAME;

  /** The open database; opened again after a wipe (here or in another tab) or when the browser closed it. */
  let opened: Promise<IDBDatabase> | null = null;
  /** The key of each opened database, read (or made) once: a key never outlives its database (a wipe). */
  const keys = new WeakMap<IDBDatabase, Promise<CryptoKey>>();
  let current: IDBDatabase | null = null;
  const forget = (db: IDBDatabase) => {
    db.close();
    if (current === db) {
      current = null;
      opened = null;
    }
  };
  const database = (): Promise<IDBDatabase> => {
    const attempt: Promise<IDBDatabase> = (opened ??= (async () => {
      const open = factory.open(dbName, VERSION);
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(KEYS)) db.createObjectStore(KEYS);
        if (!db.objectStoreNames.contains(SECRETS)) db.createObjectStore(SECRETS);
      };
      const db = await request(open);
      current = db;
      // Another tab wipes the database (or upgrades it): let go, and open again on next use.
      db.onversionchange = () => forget(db);
      db.onclose = () => forget(db);
      return db;
    })().catch((e: unknown) => {
      if (opened === attempt) opened = null;
      throw storeError(e, 'open the sign-in storage');
    }));
    return attempt;
  };
  await database();

  /**
   * The key: the stored one, else a new one stored in the same transaction that looked (a key made by another tab at
   * the same moment wins, since `add` fails when one is there and the stored one is read again).
   */
  const keyOf = (db: IDBDatabase): Promise<CryptoKey> => {
    const known = keys.get(db);
    if (known) return known;
    const made = (async () => {
      const read = async () => {
        const tx = db.transaction(KEYS, 'readonly');
        const k = await request(tx.objectStore(KEYS).get(KEY_ID) as IDBRequest<CryptoKey | undefined>);
        await done(tx);
        return k;
      };
      const stored = await read();
      if (stored) return stored;
      const fresh = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      try {
        const tx = db.transaction(KEYS, 'readwrite');
        tx.objectStore(KEYS).add(fresh, KEY_ID);
        await done(tx);
        return fresh;
      } catch {
        const other = await read();
        if (other) return other;
        throw new GitEditError('IO_ERROR', 'Could not create the key that protects your sign-in.', { retryable: true });
      }
    })().catch((e: unknown) => {
      if (keys.get(db) === made) keys.delete(db);
      throw storeError(e, 'read the key that protects your sign-in');
    });
    keys.set(db, made);
    return made;
  };

  const ad = (name: string) => new TextEncoder().encode(`gitedit-secret:${name}`);

  async function remove(name: string): Promise<void> {
    try {
      const db = await database();
      const tx = db.transaction(SECRETS, 'readwrite');
      tx.objectStore(SECRETS).delete(name);
      await done(tx);
    } catch (e) {
      throw storeError(e, 'remove a sign-in');
    }
  }

  return {
    async get(name) {
      let record: SecretRecord | undefined;
      let db: IDBDatabase;
      try {
        db = await database();
        const tx = db.transaction(SECRETS, 'readonly');
        record = (await request(tx.objectStore(SECRETS).get(name))) as SecretRecord | undefined;
        await done(tx);
      } catch (e) {
        throw storeError(e, 'read a sign-in');
      }
      if (!record || record.v !== 1 || !(record.iv instanceof Uint8Array)) return null;
      // The key of the database the record came from.
      const k = await keyOf(db);
      try {
        const plain = await subtle.decrypt({ name: 'AES-GCM', iv: record.iv as Uint8Array<ArrayBuffer>, additionalData: ad(name) }, k, record.data);
        return new TextDecoder().decode(plain);
      } catch {
        // Made with a key that is gone, or changed: of no use, so it goes (unless the database changed meanwhile).
        if (current === db) await remove(name).catch(() => {});
        return null;
      }
    },
    async set(name, value) {
      // Encrypted with the key of the database it is written to. A wipe (here or in another tab) in between closes that
      // database: the write is made again in the new one, never left as a record that no key opens.
      for (let attempt = 0; ; attempt++) {
        let db: IDBDatabase;
        try {
          db = await database();
        } catch (e) {
          throw storeError(e, 'keep a sign-in');
        }
        const gone = () => current !== db && attempt < 2;
        try {
          const k = await keyOf(db);
          const iv = webCrypto.getRandomValues(new Uint8Array(12));
          const data = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: ad(name) }, k, new TextEncoder().encode(value));
          const record: SecretRecord = { v: 1, iv, data };
          if (gone()) continue;
          if (current !== db) throw new GitEditError('IO_ERROR', 'The sign-in storage was removed while a sign-in was kept.', { retryable: true });
          const tx = db.transaction(SECRETS, 'readwrite');
          tx.objectStore(SECRETS).put(record, name);
          await done(tx);
          return;
        } catch (e) {
          // The database closed under the write (a wipe, or the browser): again, in the new one.
          if (gone()) continue;
          throw storeError(e, 'keep a sign-in');
        }
      }
    },
    delete: remove,
    async wipe() {
      if (current) forget(current);
      try {
        await new Promise<void>((resolve, reject) => {
          const del = factory.deleteDatabase(dbName);
          del.onsuccess = () => resolve();
          del.onerror = () => reject(del.error);
          // Another connection that does not let go (an older tab): the delete waits for it and finishes later.
          del.onblocked = () => resolve();
        });
      } catch (e) {
        throw storeError(e, 'remove the sign-in storage');
      }
    },
    close: () => {
      if (current) forget(current);
    },
  };
}
