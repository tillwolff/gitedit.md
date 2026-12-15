import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import type { AppHostApi, AppHostClient } from '@gitedit/app/workers/core';
import { openLocalFolderStore, type LocalDirectoryHandle, type LocalFolderStore } from '@gitedit/platform-web';
import { localFolderAccess, withLocalPermission } from '../src/local-folders';
import { localFolderIdOf } from '../src/repo/paths';

/** A picked folder: asks for permission once (`prompt` until `requestPermission`). */
function folder(name: string) {
  let state: PermissionState = 'prompt';
  const requests = vi.fn(async () => (state = 'granted'));
  const handle = { kind: 'directory', name, queryPermission: async () => state, requestPermission: requests } as unknown as LocalDirectoryHandle;
  return { handle, requests };
}

/** The store of picked folders, in memory (IndexedDB would clone the handles' methods away). */
function memoryStore(): LocalFolderStore {
  const recs = new Map<string, { id: string; name: string; handle: LocalDirectoryHandle; addedAt: number }>();
  let n = 0;
  return {
    async add(handle) {
      const rec = { id: (++n).toString(16).padStart(16, '0'), name: handle.name, handle, addedAt: 0 };
      recs.set(rec.id, rec);
      return rec;
    },
    get: async (id) => recs.get(id),
    list: async () => [...recs.values()],
    remove: async (id) => void recs.delete(id),
    close: () => {},
  };
}

describe('local folders on the page (F59)', () => {
  it('Open local folder: the picker, then the folder kept under /local/<id>; closing the picker opens nothing', async () => {
    const store = memoryStore();
    const { handle } = folder('handbook');
    let result: unknown = handle;
    const picker = { showDirectoryPicker: vi.fn(async () => result) };
    const access = localFolderAccess({ store: async () => store, picker });
    const path = await access.pick();
    expect(localFolderIdOf(path!)).not.toBeNull();
    expect(picker.showDirectoryPicker).toHaveBeenCalledWith({ id: 'gitedit-folder', mode: 'readwrite' });
    expect((await store.list()).map((r) => r.name)).toEqual(['handbook']);
    result = Promise.reject(Object.assign(new Error('closed'), { name: 'AbortError' }));
    expect(await access.pick()).toBeNull();
  });

  it('hands a folder picked in this visit to the repo worker, and never reads it back from the store (F59)', async () => {
    const store = memoryStore();
    const get = vi.spyOn(store, 'get');
    const f = folder('handbook');
    const share = vi.fn(async () => {});
    const access = localFolderAccess({ store: async () => store, picker: { showDirectoryPicker: async () => f.handle }, share });
    const path = await access.pick();
    const id = localFolderIdOf(path!)!;
    expect(share).toHaveBeenCalledWith({ id, name: 'handbook', handle: f.handle });
    await access.allow(path!);
    expect(f.requests).toHaveBeenCalledWith({ mode: 'readwrite' });
    expect(get).not.toHaveBeenCalled();
  });

  it('asks for the permission again before the repo worker inspects or opens a local folder, not for other paths', async () => {
    const store = memoryStore();
    const f = folder('handbook');
    const { id } = await store.add(f.handle);
    const access = localFolderAccess({ store: async () => store });
    const calls: string[] = [];
    const host = {
      remote: {
        inspectFolder: async (p: string) => void calls.push(`inspect ${p}`),
        openRepository: async (p: string) => void calls.push(`open ${p}`),
        ping: async () => 'pong',
      } as unknown as AppHostApi,
      on: () => () => {},
    } as AppHostClient;
    const wrapped = withLocalPermission(host, access.allow);
    await wrapped.remote.inspectFolder('/repos/github.com+acme+platform');
    expect(f.requests).not.toHaveBeenCalled();
    await wrapped.remote.inspectFolder(`/local/${id}`);
    expect(f.requests).toHaveBeenCalledWith({ mode: 'readwrite' });
    await wrapped.remote.openRepository(`/local/${id}`);
    expect(f.requests).toHaveBeenCalledOnce();
    expect(calls).toEqual(['inspect /repos/github.com+acme+platform', `inspect /local/${id}`, `open /local/${id}`]);
    expect(wrapped.on).toBe(host.on);
    // A folder this browser forgot: the repo worker says so.
    await wrapped.remote.inspectFolder('/local/ffffffffffffffff');
  });

  it('asks to read the folder when the user does not allow editing it (D-61: it opens read-only)', async () => {
    const store = memoryStore();
    const states: Record<string, PermissionState> = { read: 'prompt', readwrite: 'prompt' };
    const requests = vi.fn(async ({ mode }: { mode: 'read' | 'readwrite' }) => (states[mode] = mode === 'read' ? 'granted' : 'denied'));
    const handle = { kind: 'directory', name: 'handbook', queryPermission: async ({ mode }: { mode: string }) => states[mode], requestPermission: requests };
    const { id } = await store.add(handle as unknown as LocalDirectoryHandle);
    await localFolderAccess({ store: async () => store }).allow(`/local/${id}`);
    expect(requests.mock.calls).toEqual([[{ mode: 'readwrite' }], [{ mode: 'read' }]]);
  });

  it('keeps picked folders in their own IndexedDB database', async () => {
    const indexedDB = new IDBFactory();
    const access = localFolderAccess({
      store: () => openLocalFolderStore({ indexedDB }),
      picker: { showDirectoryPicker: async () => ({ kind: 'directory', name: 'wiki' }) },
    });
    const path = (await access.pick())!;
    const again = await openLocalFolderStore({ indexedDB });
    expect((await again.get(localFolderIdOf(path)!))?.name).toBe('wiki');
    again.close();
  });
});
