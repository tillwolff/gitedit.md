import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { RelPath, WatchEvent } from '@gitedit/platform';
import {
  createOpfsFileSystem,
  folderPermission,
  isLocalFolderId,
  LOCAL_FOLDER_CAPS,
  localFoldersSupported,
  openLocalFolderStore,
  pickLocalFolder,
  watchLocalFolder,
  type FsObserverConstructor,
  type FsObserverRecord,
  type LocalDirectoryHandle,
} from '../src/index';
import { MemDir } from '../src/testing';

const enc = (s: string) => new TextEncoder().encode(s);
const rel = (p: string) => p as RelPath;
const domError = (name: string) => Object.assign(new Error(name), { name });

async function write(root: MemDir, path: string, text: string) {
  await createOpfsFileSystem(root).writeFile(rel(path), enc(text), { mkdirp: true });
}

describe('picking a folder (File System Access API, Chromium only)', () => {
  it('is offered only where the browser has the picker', () => {
    expect(localFoldersSupported({})).toBe(false);
    expect(localFoldersSupported({ showDirectoryPicker: async () => new MemDir('docs') })).toBe(true);
  });

  it('returns the folder, null when the user closes the picker, and says why it failed otherwise', async () => {
    const dir = new MemDir('handbook');
    let asked: unknown;
    const host = {
      showDirectoryPicker: async (o?: unknown) => {
        asked = o;
        return dir;
      },
    };
    expect(await pickLocalFolder({ mode: 'read', host })).toBe(dir);
    expect(asked).toEqual({ id: 'gitedit-folder', mode: 'read' });
    await expect(pickLocalFolder({ mode: 'read', host: { showDirectoryPicker: () => Promise.reject(domError('AbortError')) } })).resolves.toBeNull();
    await expect(pickLocalFolder({ mode: 'read', host: { showDirectoryPicker: () => Promise.reject(domError('SecurityError')) } })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(pickLocalFolder({ mode: 'read', host: {} })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('asks for permission again only when told to, and a request without a recent press stays "prompt"', async () => {
    const handle = Object.assign(new MemDir('docs'), {
      state: 'prompt' as PermissionState,
      async queryPermission() {
        return this.state;
      },
      async requestPermission() {
        return (this.state = 'granted' as PermissionState);
      },
    });
    expect(await folderPermission(handle, 'read')).toBe('prompt');
    expect(await folderPermission(handle, 'read', { request: true })).toBe('granted');
    const noActivation = Object.assign(new MemDir('docs'), {
      queryPermission: async () => 'prompt' as PermissionState,
      requestPermission: () => Promise.reject(domError('SecurityError')),
    });
    expect(await folderPermission(noActivation, 'read', { request: true })).toBe('prompt');
    expect(await folderPermission(new MemDir('opfs'), 'readwrite')).toBe('granted');
  });

  it('a folder whose permission was taken back fails with PERMISSION_DENIED, not as a missing file', async () => {
    const dir = new MemDir('docs');
    dir.getFileHandle = () => Promise.reject(domError('NotAllowedError'));
    const fs = createOpfsFileSystem(dir, { caps: LOCAL_FOLDER_CAPS });
    expect(fs.caps).toBe(LOCAL_FOLDER_CAPS);
    await expect(fs.readFile(rel('a.md'))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});

describe('openLocalFolderStore (picked folders across visits)', () => {
  // Handles are structured clones in IndexedDB; plain objects stand in for them here.
  const handle = (name: string) => ({ kind: 'directory', name }) as unknown as LocalDirectoryHandle;

  it('keeps folders by id across a reopen and forgets them', async () => {
    const factory = new IDBFactory();
    const store = await openLocalFolderStore({ indexedDB: factory });
    const a = await store.add(handle('handbook'));
    const b = await store.add(handle('wiki'));
    expect(isLocalFolderId(a.id)).toBe(true);
    expect(a.id).not.toBe(b.id);
    store.close();
    const again = await openLocalFolderStore({ indexedDB: factory });
    expect((await again.get(a.id))?.name).toBe('handbook');
    expect((await again.list()).map((r) => r.name).sort()).toEqual(['handbook', 'wiki']);
    await again.remove(a.id);
    expect(await again.get(a.id)).toBeUndefined();
    expect(await again.get('../x')).toBeUndefined();
    again.close();
  });
});

describe('watchLocalFolder (changes other programs make)', () => {
  it('polls file times where there is no FileSystemObserver: creates, updates and deletes after the first look', async () => {
    const root = new MemDir('repo');
    await write(root, 'docs/a.md', 'a');
    await write(root, '.git/objects/ab/cdef', 'x');
    const batches: WatchEvent[][] = [];
    const w = watchLocalFolder(root, {
      observer: null,
      intervalMs: 60_000,
      onEvents: (e) => batches.push(e),
      ignore: (p) => p === '.git/objects',
    });
    expect(w.mode()).toBe('poll');
    await w.pollNow(); // waits for the first look, which reports nothing
    expect(batches).toEqual([]);
    await write(root, 'docs/a.md', 'changed');
    await write(root, 'docs/b.md', 'new');
    await write(root, '.git/HEAD', 'ref: refs/heads/main\n');
    await write(root, '.git/objects/ab/0123', 'ignored');
    await w.pollNow();
    expect(batches.flat().sort((x, y) => ('path' in x && 'path' in y ? x.path.localeCompare(y.path) : 0))).toEqual([
      { type: 'create', path: '.git/HEAD' },
      { type: 'update', path: 'docs/a.md' },
      { type: 'create', path: 'docs/b.md' },
    ]);
    batches.length = 0;
    await createOpfsFileSystem(root).remove(rel('docs'), { recursive: true });
    await w.pollNow();
    expect(batches.flat().sort((x, y) => ('path' in x && 'path' in y ? x.path.localeCompare(y.path) : 0))).toEqual([
      { type: 'delete', path: 'docs/a.md' },
      { type: 'delete', path: 'docs/b.md' },
    ]);
    w.close();
  });

  it('uses FileSystemObserver where the browser has it, and polls after it fails', async () => {
    let callback: ((r: readonly FsObserverRecord[]) => void) | null = null;
    let observed: unknown = null;
    let disconnected = false;
    const Observer = class {
      constructor(cb: (r: readonly FsObserverRecord[]) => void) {
        callback = cb;
      }
      async observe(_h: unknown, o: unknown) {
        observed = o;
      }
      disconnect() {
        disconnected = true;
      }
    } as unknown as FsObserverConstructor;
    const batches: WatchEvent[][] = [];
    const w = watchLocalFolder(new MemDir('repo'), { observer: Observer, intervalMs: 60_000, onEvents: (e) => batches.push(e) });
    expect(w.mode()).toBe('observer');
    expect(observed).toEqual({ recursive: true });
    callback!([
      { type: 'appeared', relativePathComponents: ['docs', 'new.md'] },
      { type: 'modified', relativePathComponents: ['.git', 'index'] },
      { type: 'disappeared', relativePathComponents: ['old.md'] },
      { type: 'moved', relativePathComponents: ['docs', 'b.md'], relativePathMovedFrom: ['docs', 'a.md'] },
      { type: 'unknown', relativePathComponents: [] },
    ]);
    expect(batches).toEqual([
      [
        { type: 'create', path: 'docs/new.md' },
        { type: 'update', path: '.git/index' },
        { type: 'delete', path: 'old.md' },
        { type: 'delete', path: 'docs/a.md' },
        { type: 'create', path: 'docs/b.md' },
        { type: 'overflow' },
      ],
    ]);
    callback!([{ type: 'errored', relativePathComponents: [] }]);
    expect(batches.at(-1)).toEqual([{ type: 'overflow' }]);
    expect(w.mode()).toBe('poll');
    expect(disconnected).toBe(true);
    w.close();
  });
});
