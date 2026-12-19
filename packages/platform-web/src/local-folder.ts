import { GitEditError, isGitEditError, toRelPath, type FsCaps, type RelPath, type WatchEvent } from '@gitedit/platform';
import type { OpfsDirectoryHandle, OpfsFileHandle } from './opfs';

/**
 * The local folder mode (the web plan, "Local folder mode": experimental, Chromium browsers only; F59): a folder of the
 * user's own computer, picked with the File System Access API (`showDirectoryPicker`), opened as a repository in place
 * of one in the browser's own storage. Its handle is the same `FileSystemDirectoryHandle` as an OPFS folder's, so
 * `createOpfsFileSystem(handle, { caps: LOCAL_FOLDER_CAPS })` is its PAL file system; what differs is here:
 *
 * - Picking a folder ({@link pickLocalFolder}) and the browser's permission for it ({@link folderPermission}): a page
 *   gets a handle only from the picker, may use it while the permission lasts, and after a reload has to ask again
 *   (`requestPermission`, only in a window and only right after the user pressed something).
 * - Remembering picked folders across visits ({@link openLocalFolderStore}): handles are kept in IndexedDB, the one
 *   place a browser keeps them, under an id the app names the folder by (`/local/<id>`).
 * - Seeing what other programs change ({@link watchLocalFolder}): `FileSystemObserver` where the browser has it
 *   (Chromium 133 and later), otherwise polling the folder's file times.
 */

/** A folder handle from the picker: an {@link OpfsDirectoryHandle} with the permission calls of the File System Access API. */
export interface LocalDirectoryHandle extends OpfsDirectoryHandle {
  queryPermission?(d: { mode: LocalFolderMode }): Promise<PermissionState>;
  requestPermission?(d: { mode: LocalFolderMode }): Promise<PermissionState>;
  isSameEntry?(other: LocalDirectoryHandle): Promise<boolean>;
}

/** `readwrite` to edit and commit in a local folder (D-61); `read` is what the browser may still allow when the user refuses that. */
export type LocalFolderMode = 'read' | 'readwrite';

/**
 * What a local folder's file system reports: the case and the names are whatever the computer's disk does (Windows and
 * macOS ignore case), no links or executable bit through the browser, folder renames by copy, other programs seen by
 * the {@link watchLocalFolder} watcher, no trash, and the disk may be a network drive.
 */
export const LOCAL_FOLDER_CAPS: FsCaps = {
  caseSensitive: 'unknown',
  unicodeNormalizing: false,
  symlinks: false,
  execBit: false,
  dirRename: 'copy-delete',
  // `watchLocalFolder` polls where the browser has no FileSystemObserver (Chromium before 133); nothing reads this
  // value to decide how to watch.
  watch: 'observer',
  trash: false,
};

/** The part of `window` the picker needs (structural, so tests pass a stand-in). */
export interface PickerHost {
  showDirectoryPicker?(o?: { id?: string; mode?: LocalFolderMode; startIn?: string }): Promise<unknown>;
}

/** Whether this browser can open folders of the computer (Chromium 86 and later; not Firefox or Safari). */
export function localFoldersSupported(host: PickerHost | undefined = globalThis as PickerHost): boolean {
  return typeof host?.showDirectoryPicker === 'function';
}

const domName = (e: unknown): string => (typeof e === 'object' && e !== null && 'name' in e ? String((e as { name: unknown }).name) : '');

/**
 * Shows the browser's folder picker. `null` when the user closed it. `UNSUPPORTED` in browsers without it,
 * `PERMISSION_DENIED` for a folder the browser does not let pages open (the home folder, system folders).
 */
export async function pickLocalFolder(o: { readonly mode: LocalFolderMode; readonly host?: PickerHost }): Promise<LocalDirectoryHandle | null> {
  const host = o.host ?? (globalThis as PickerHost);
  if (!localFoldersSupported(host)) throw new GitEditError('UNSUPPORTED', 'This browser cannot open folders of your computer. Use Chrome or Edge.');
  try {
    // `id`: the picker opens where it was used last for GitEdit.md.
    return (await host.showDirectoryPicker!({ id: 'gitedit-folder', mode: o.mode })) as LocalDirectoryHandle;
  } catch (e) {
    if (domName(e) === 'AbortError') return null;
    if (domName(e) === 'SecurityError' || domName(e) === 'NotAllowedError')
      throw new GitEditError('PERMISSION_DENIED', 'The browser does not let web pages open this folder. Choose the folder of a repository.', { cause: e });
    throw new GitEditError('IO_ERROR', 'The folder could not be opened.', { cause: e });
  }
}

/**
 * The browser's permission for `handle`: `granted`, `prompt` (it has to ask again, as after a reload) or `denied`.
 * With `request` it asks the user when it is `prompt`; that works only in a window, right after the user pressed
 * something. Handles without the permission calls (OPFS's in tests) are `granted`.
 */
export async function folderPermission(handle: LocalDirectoryHandle, mode: LocalFolderMode, o: { readonly request?: boolean } = {}): Promise<PermissionState> {
  if (typeof handle.queryPermission !== 'function') return 'granted';
  const state = await handle.queryPermission({ mode });
  if (state !== 'prompt' || !o.request || typeof handle.requestPermission !== 'function') return state;
  try {
    return await handle.requestPermission({ mode });
  } catch {
    // No user activation (the press was too long ago) or not in a window: still `prompt`.
    return 'prompt';
  }
}

// --- remembering folders ------------------------------------------------------------------------------------------

/** A picked folder as the store keeps it. `id` names it in the app (`/local/<id>`). */
export interface LocalFolderRecord {
  readonly id: string;
  readonly name: string;
  readonly handle: LocalDirectoryHandle;
  readonly addedAt: number;
}

export interface LocalFolderStore {
  /** Keeps `handle` and returns its record; the folder picked before (`isSameEntry`) keeps its id. */
  add(handle: LocalDirectoryHandle): Promise<LocalFolderRecord>;
  get(id: string): Promise<LocalFolderRecord | undefined>;
  list(): Promise<LocalFolderRecord[]>;
  remove(id: string): Promise<void>;
  close(): void;
}

/** Its own database, so the app data's schema never has to change for it. */
export const LOCAL_FOLDERS_DB = 'gitedit-local-folders';
const FOLDERS = 'folders';

/** A folder id: 16 lower-case hex digits. */
export const isLocalFolderId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);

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
  isGitEditError(e) ? e : new GitEditError('IO_ERROR', `Could not ${what}: the browser's storage did not answer.`, { cause: e, retryable: true });

/**
 * Opens the store of picked folders (`gitedit-local-folders`, one object store `folders` by id). The page adds
 * folders after the picker; the repo worker reads them to open one. `UNSUPPORTED` without IndexedDB.
 */
export async function openLocalFolderStore(o: { readonly indexedDB?: IDBFactory; readonly name?: string } = {}): Promise<LocalFolderStore> {
  const factory = o.indexedDB ?? globalThis.indexedDB;
  if (!factory) throw new GitEditError('UNSUPPORTED', 'This browser cannot remember folders (no IndexedDB).');
  const open = factory.open(o.name ?? LOCAL_FOLDERS_DB, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(FOLDERS)) open.result.createObjectStore(FOLDERS, { keyPath: 'id' });
  };
  let db: IDBDatabase;
  try {
    db = await request(open);
  } catch (e) {
    throw storeError(e, 'open the list of folders');
  }
  db.onversionchange = () => db.close();

  async function read<T>(what: string, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    try {
      const tx = db.transaction(FOLDERS, 'readonly');
      const result = await request(f(tx.objectStore(FOLDERS)));
      await done(tx);
      return result;
    } catch (e) {
      throw storeError(e, what);
    }
  }

  async function write(what: string, f: (s: IDBObjectStore) => void): Promise<void> {
    try {
      const tx = db.transaction(FOLDERS, 'readwrite');
      f(tx.objectStore(FOLDERS));
      await done(tx);
    } catch (e) {
      throw storeError(e, what);
    }
  }

  const list = () => read<LocalFolderRecord[]>('list the folders', (s) => s.getAll());

  return {
    async add(handle) {
      for (const r of await list()) {
        const same = r.handle === handle || (typeof r.handle.isSameEntry === 'function' && (await r.handle.isSameEntry(handle).catch(() => false)));
        if (same) {
          // The newer handle: its permission is the one the user just gave.
          const rec = { ...r, handle, name: handle.name };
          await write('remember the folder', (s) => void s.put(rec));
          return rec;
        }
      }
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      const rec: LocalFolderRecord = { id: [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(''), name: handle.name, handle, addedAt: Date.now() };
      await write('remember the folder', (s) => void s.put(rec));
      return rec;
    },
    get: (id) => (isLocalFolderId(id) ? read<LocalFolderRecord | undefined>('read the folder', (s) => s.get(id)) : Promise.resolve(undefined)),
    list,
    remove: (id) => write('forget the folder', (s) => void s.delete(id)),
    close: () => db.close(),
  };
}

// --- watching -----------------------------------------------------------------------------------------------------

/** One record of `FileSystemObserver` (Chromium 133+). */
export interface FsObserverRecord {
  readonly type: 'appeared' | 'disappeared' | 'modified' | 'moved' | 'unknown' | 'errored';
  readonly relativePathComponents: readonly string[];
  readonly relativePathMovedFrom?: readonly string[] | null;
}

export interface FsObserverLike {
  observe(handle: LocalDirectoryHandle, o: { recursive: boolean }): Promise<void>;
  disconnect(): void;
}

export type FsObserverConstructor = new (callback: (records: readonly FsObserverRecord[]) => void) => FsObserverLike;

export interface LocalFolderWatchOptions {
  /** Changes, paths relative to the folder (`.git/HEAD` included); `overflow` when the caller should look again. */
  readonly onEvents: (events: WatchEvent[]) => void;
  /** Paths the polling fallback does not look into (`.git/objects`, `node_modules`); folders are passed as `dir`. */
  readonly ignore?: (path: RelPath, kind: 'file' | 'dir') => boolean;
  /** `FileSystemObserver`; default the global one. `null`: always poll. */
  readonly observer?: FsObserverConstructor | null;
  /** Pause between two polls (each starts after the last finished). Default 2 s. */
  readonly intervalMs?: number;
}

export interface LocalFolderWatch {
  /** `observer` or `poll`: how changes are found now (polling also after the observer failed). */
  readonly mode: () => 'observer' | 'poll';
  /** Polls once now (polling mode), e.g. when the user comes back to the tab; resolves when done. */
  pollNow(): Promise<void>;
  close(): void;
}

const pathOf = (parts: readonly string[]): RelPath | null => {
  try {
    return parts.length === 0 ? null : toRelPath(parts.join('/'));
  } catch {
    return null;
  }
};

/** File times and sizes of every file below `dir` that `ignore` lets through. */
async function scan(dir: OpfsDirectoryHandle, ignore: LocalFolderWatchOptions['ignore']): Promise<Map<RelPath, string>> {
  const out = new Map<RelPath, string>();
  const visit = async (d: OpfsDirectoryHandle, prefix: string): Promise<void> => {
    let entries: [string, OpfsFileHandle | OpfsDirectoryHandle][];
    try {
      entries = [];
      for await (const e of d.entries()) entries.push(e);
    } catch {
      return; // removed while scanning
    }
    for (const [name, h] of entries) {
      const path = pathOf(prefix === '' ? [name] : [prefix, name]);
      if (path === null) continue;
      if (h.kind === 'directory') {
        if (!ignore?.(path, 'dir')) await visit(h, path);
      } else if (!ignore?.(path, 'file')) {
        try {
          const f = await h.getFile();
          out.set(path, `${f.size}:${f.lastModified}`);
        } catch {
          // removed while scanning
        }
      }
    }
  };
  await visit(dir, '');
  return out;
}

/**
 * Watches `handle` for changes other programs make (desktop git, an editor): with `FileSystemObserver` where the browser
 * has it, otherwise (and after the observer reports an error) by polling every file's size and time. The first poll only
 * takes stock; events are what changed after it.
 */
export function watchLocalFolder(handle: LocalDirectoryHandle, o: LocalFolderWatchOptions): LocalFolderWatch {
  const Observer = o.observer === undefined ? (globalThis as { FileSystemObserver?: FsObserverConstructor }).FileSystemObserver : o.observer;
  const interval = o.intervalMs ?? 2000;
  let closed = false;
  let mode: 'observer' | 'poll' = Observer ? 'observer' : 'poll';
  let observer: FsObserverLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let known: Map<RelPath, string> | null = null;
  let polling: Promise<void> | null = null;

  const poll = (): Promise<void> => {
    polling ??= (async () => {
      const now = await scan(handle, o.ignore);
      if (closed) return;
      const before = known;
      known = now;
      if (!before) return;
      const events: WatchEvent[] = [];
      for (const [p, sig] of now) {
        const old = before.get(p);
        if (old === undefined) events.push({ type: 'create', path: p });
        else if (old !== sig) events.push({ type: 'update', path: p });
      }
      for (const p of before.keys()) if (!now.has(p)) events.push({ type: 'delete', path: p });
      if (events.length > 0) o.onEvents(events);
    })().finally(() => {
      polling = null;
    });
    return polling;
  };

  const schedule = () => {
    if (closed || mode !== 'poll') return;
    timer = setTimeout(() => {
      timer = null;
      void poll()
        .catch(() => {})
        .finally(schedule);
    }, interval);
  };

  const startPolling = () => {
    mode = 'poll';
    observer?.disconnect();
    observer = null;
    void poll()
      .catch(() => {})
      .finally(schedule);
  };

  if (Observer) {
    try {
      observer = new Observer((records) => {
        if (closed) return;
        const events: WatchEvent[] = [];
        let failed = false;
        for (const r of records) {
          const path = pathOf(r.relativePathComponents);
          switch (r.type) {
            case 'appeared':
              if (path) events.push({ type: 'create', path });
              break;
            case 'disappeared':
              if (path) events.push({ type: 'delete', path });
              break;
            case 'modified':
              if (path) events.push({ type: 'update', path });
              break;
            case 'moved': {
              const from = pathOf(r.relativePathMovedFrom ?? []);
              if (from) events.push({ type: 'delete', path: from });
              if (path) events.push({ type: 'create', path });
              break;
            }
            case 'errored':
              failed = true;
              events.push({ type: 'overflow' });
              break;
            default:
              events.push({ type: 'overflow' });
          }
        }
        if (events.length > 0) o.onEvents(events);
        // The observer stopped (the folder went away or the browser gave up on it): poll instead.
        if (failed) startPolling();
      });
      observer.observe(handle, { recursive: true }).catch(() => {
        if (!closed) startPolling();
      });
    } catch {
      startPolling();
    }
  } else startPolling();

  return {
    mode: () => mode,
    pollNow: () => (mode === 'poll' && !closed ? poll() : Promise.resolve()),
    close() {
      closed = true;
      observer?.disconnect();
      observer = null;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
