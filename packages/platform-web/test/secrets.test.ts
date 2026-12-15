import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { openSecretStore, type CryptoLike } from '../src/secrets';

const open = (factory = new IDBFactory()) => openSecretStore({ indexedDB: factory });

/** The raw records in the database, as anyone reading the browser's files would see them. */
async function rawRecords(factory: IDBFactory): Promise<{ keys: unknown[]; secrets: unknown[] }> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = factory.open('gitedit-secrets');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const all = (store: string) =>
    new Promise<unknown[]>((resolve, reject) => {
      const r = db.transaction(store).objectStore(store).getAll();
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const result = { keys: await all('keys'), secrets: await all('secrets') };
  db.close();
  return result;
}

describe('openSecretStore (sign-in tokens encrypted at rest, D-60)', () => {
  it('keeps, reads and removes secrets by name, across a reopen', async () => {
    const factory = new IDBFactory();
    const store = await open(factory);
    expect(await store.get('github')).toBeNull();
    await store.set('github', 'ghu_secret-token');
    await store.set('gitlab', 'glpat-other');
    expect(await store.get('github')).toBe('ghu_secret-token');
    store.close();
    const again = await open(factory);
    expect(await again.get('github')).toBe('ghu_secret-token');
    expect(await again.get('gitlab')).toBe('glpat-other');
    await again.delete('github');
    expect(await again.get('github')).toBeNull();
    expect(await again.get('gitlab')).toBe('glpat-other');
    again.close();
  });

  it('stores no token in the clear, and a key that cannot be exported', async () => {
    const factory = new IDBFactory();
    const store = await open(factory);
    await store.set('github', 'ghu_secret-token');
    store.close();
    const raw = await rawRecords(factory);
    expect(raw.keys).toHaveLength(1);
    const key = raw.keys[0] as CryptoKey;
    expect(key.extractable).toBe(false);
    expect(key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow(/extractable/i);
    const record = raw.secrets[0] as { iv: Uint8Array; data: ArrayBuffer };
    const bytes = new TextDecoder('latin1').decode(new Uint8Array(record.data));
    expect(bytes).not.toContain('ghu_secret-token');
    expect(record.iv).toHaveLength(12);
  });

  it('binds each secret to its name: a record moved to another name does not decrypt and is dropped', async () => {
    const factory = new IDBFactory();
    const store = await open(factory);
    await store.set('github', 'ghu_secret-token');
    store.close();
    // Copy the github record under another name, as someone editing the database could.
    const db = await new Promise<IDBDatabase>((resolve) => {
      const r = factory.open('gitedit-secrets');
      r.onsuccess = () => resolve(r.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction('secrets', 'readwrite');
      const s = tx.objectStore('secrets');
      const g = s.get('github');
      g.onsuccess = () => s.put(g.result, 'gitlab');
      tx.oncomplete = () => resolve();
    });
    db.close();
    const again = await open(factory);
    expect(await again.get('gitlab')).toBeNull();
    expect(await again.get('github')).toBe('ghu_secret-token');
    again.close();
  });

  it('reads a secret whose key is gone as absent', async () => {
    const factory = new IDBFactory();
    const store = await open(factory);
    await store.set('github', 'ghu_secret-token');
    store.close();
    const db = await new Promise<IDBDatabase>((resolve) => {
      const r = factory.open('gitedit-secrets');
      r.onsuccess = () => resolve(r.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction('keys', 'readwrite');
      tx.objectStore('keys').clear();
      tx.oncomplete = () => resolve();
    });
    db.close();
    const again = await open(factory);
    expect(await again.get('github')).toBeNull();
    // A new key is made for what comes next.
    await again.set('github', 'ghu_new');
    expect(await again.get('github')).toBe('ghu_new');
    again.close();
  });

  it('two stores opened at once share one key', async () => {
    const factory = new IDBFactory();
    const [a, b] = await Promise.all([open(factory), open(factory)]);
    await Promise.all([a.set('one', '1'), b.set('two', '2')]);
    expect(await a.get('two')).toBe('2');
    expect(await b.get('one')).toBe('1');
    a.close();
    b.close();
    expect((await rawRecords(factory)).keys).toHaveLength(1);
  });

  it('wipe deletes the database and the key; this store and another tab’s open a new one on next use (F58 review, T2)', async () => {
    const factory = new IDBFactory();
    const [a, b] = await Promise.all([open(factory), open(factory)]);
    await a.set('github', 'ghu_old');
    await a.wipe();
    expect((await factory.databases()).map((d) => d.name)).not.toContain('gitedit-secrets');
    // The other tab's store let go of the database and opens a new, empty one.
    expect(await b.get('github')).toBeNull();
    await b.set('github', 'ghu_new');
    expect(await a.get('github')).toBe('ghu_new');
    a.close();
    b.close();
  });

  it('a write that a wipe overtakes lands in the new database, readable with its key (F58 review, T2)', async () => {
    const factory = new IDBFactory();
    // Encryption held until released, so another tab's wipe lands between the key read and the write.
    let hold: Promise<void> | null = null;
    const crypto = {
      getRandomValues: <T extends ArrayBufferView>(a: T): T => globalThis.crypto.getRandomValues(a as unknown as Uint8Array<ArrayBuffer>) as unknown as T,
      subtle: new Proxy(globalThis.crypto.subtle, {
        get(target, prop) {
          if (prop === 'encrypt')
            return async (...args: Parameters<SubtleCrypto['encrypt']>) => {
              const wait = hold;
              hold = null;
              if (wait) await wait;
              return target.encrypt(...args);
            };
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }),
    } as unknown as CryptoLike;
    const a = await openSecretStore({ indexedDB: factory, crypto });
    const b = await open(factory);
    // A knows its key now.
    await a.set('gitlab', 'glpat-old');
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const write = a.set('github', 'ghu_new');
    await new Promise((r) => setTimeout(r, 10));
    await b.wipe();
    release();
    await write;
    expect(await a.get('github')).toBe('ghu_new');
    const fresh = await open(factory);
    expect(await fresh.get('github')).toBe('ghu_new');
    expect(await fresh.get('gitlab')).toBeNull();
    expect((await rawRecords(factory)).keys).toHaveLength(1);
    for (const s of [a, b, fresh]) s.close();
  });

  it('is unsupported without IndexedDB', async () => {
    // Node has no IndexedDB of its own.
    await expect(openSecretStore()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});
