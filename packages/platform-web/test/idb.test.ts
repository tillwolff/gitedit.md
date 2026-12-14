import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { Draft } from '@gitedit/platform';
import { openIdbAppDataStore } from '../src/idb';

const open = (factory = new IDBFactory()) => openIdbAppDataStore({ indexedDB: factory, keyRange: IDBKeyRange });
const draft = (repoId: string, path: string, text: string): Draft => ({ repoId, path, baseBlobOid: null, text, savedAt: 1, lastEditBy: 'you' });

describe('openIdbAppDataStore (app data and drafts in IndexedDB, NFR-05)', () => {
  it('keeps JSON values by key and lists keys by prefix, sorted', async () => {
    const store = await open();
    expect(await store.get('settings')).toBeUndefined();
    await store.set('settings', { theme: 'dark', pageMode: 'edit' });
    await store.set('repo/a/tree-state', { open: ['docs'] });
    await store.set('repo/b/tree-state', {});
    await store.set('recent-repositories', []);
    expect(await store.get('settings')).toEqual({ theme: 'dark', pageMode: 'edit' });
    expect(await store.keys('repo/')).toEqual(['repo/a/tree-state', 'repo/b/tree-state']);
    expect(await store.keys()).toEqual(['recent-repositories', 'repo/a/tree-state', 'repo/b/tree-state', 'settings']);
    await store.delete('settings');
    expect(await store.get('settings')).toBeUndefined();
    store.close();
  });

  it('survives a reopen (the next visit)', async () => {
    const factory = new IDBFactory();
    const first = await open(factory);
    await first.set('settings', { theme: 'light' });
    await first.drafts.put(draft('acme/platform', 'docs/a.md', 'hello'));
    first.close();
    const second = await open(factory);
    expect(await second.get('settings')).toEqual({ theme: 'light' });
    expect((await second.drafts.get('acme/platform', 'docs/a.md'))?.text).toBe('hello');
    second.close();
  });

  it('keeps one draft per repository and path, and lists them per repository', async () => {
    const store = await open();
    await store.drafts.put(draft('acme/platform', 'docs/a.md', 'one'));
    await store.drafts.put(draft('acme/platform', 'docs/a.md', 'two'));
    await store.drafts.put(draft('acme/platform', 'docs/ü.md', 'drei'));
    await store.drafts.put(draft('acme/platform-x', 'docs/a.md', 'other repo'));
    expect((await store.drafts.get('acme/platform', 'docs/a.md'))?.text).toBe('two');
    const mine = await store.drafts.list('acme/platform');
    expect(mine.map((d) => [d.path, d.byteLength, d.lastEditBy])).toEqual([
      ['docs/a.md', 3, 'you'],
      ['docs/ü.md', 4, 'you'],
    ]);
    expect(await store.drafts.list()).toHaveLength(3);
    await store.drafts.delete('acme/platform', 'docs/a.md');
    expect(await store.drafts.get('acme/platform', 'docs/a.md')).toBeUndefined();
    store.close();
  });

  it('is UNSUPPORTED without IndexedDB', async () => {
    await expect(
      openIdbAppDataStore({ indexedDB: undefined as unknown as IDBFactory, keyRange: undefined as unknown as typeof IDBKeyRange }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    });
  });
});
