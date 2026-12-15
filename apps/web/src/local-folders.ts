import type { AppHostApi, AppHostClient } from '@gitedit/app/workers/core';
import {
  folderPermission,
  openLocalFolderStore,
  pickLocalFolder,
  type LocalDirectoryHandle,
  type LocalFolderStore,
  type PickerHost,
} from '@gitedit/platform-web';
import type { SharedLocalFolder } from './repo/local-share';
import { localFolderIdOf, localRootPath } from './repo/paths';

/** What a local folder's row says instead of a path: the browser never tells a page where a picked folder is. */
export const LOCAL_FOLDER_LABEL = 'Folder on this computer';

/**
 * The local folder mode on the page (experimental, Chromium only; F59): "Open local folder…" shows the browser's
 * folder picker and keeps the folder in the store of picked folders, which names it `/local/<id>` for the app. The
 * browser asks for its permission again after a reload, and only a window may ask, right after the user pressed
 * something: so before the repo worker opens a local folder, this asks (the press on the start page's row or button
 * is still fresh). It asks to edit the folder (`readwrite`): pages are edited and committed in place (D-61's write
 * phase); when the user allows reading only, the folder opens read-only. A folder picked in this visit
 * goes to the repo worker directly (`share`), and its handle is kept here too: neither reads it back from the store.
 * Picking still reads the store's handles (`add` compares them with `isSameEntry` to keep a folder's id), which
 * Chromium on Windows survives for folders of the computer but not for the origin's own storage (the e2e stand-in's).
 */
export function localFolderAccess(
  o: {
    readonly store?: () => Promise<LocalFolderStore>;
    readonly picker?: PickerHost;
    /** Hands a picked folder to the repo worker (`RepoWorker.shareLocalFolder`), so it never reads it back from the store. */
    readonly share?: (folder: SharedLocalFolder) => Promise<void>;
  } = {},
) {
  let store: Promise<LocalFolderStore> | null = null;
  // Folders picked or read in this visit: their handle is used again as it is, not read back from the store.
  const known = new Map<string, LocalDirectoryHandle>();
  const open = () => {
    store ??= (o.store ?? (() => openLocalFolderStore()))().catch((err: unknown) => {
      store = null;
      throw err;
    });
    return store;
  };
  return {
    /** The picker, then the folder kept: its path, or `null` when the user closed the picker. */
    async pick(): Promise<string | null> {
      const handle = await pickLocalFolder({ mode: 'readwrite', ...(o.picker ? { host: o.picker } : {}) });
      if (!handle) return null;
      const rec = await (await open()).add(handle);
      known.set(rec.id, handle);
      await o.share?.({ id: rec.id, name: rec.name, handle });
      return localRootPath(rec.id);
    },
    /** Asks for the permission of the local folder at `absPath` when the browser needs to ask again. */
    async allow(absPath: string): Promise<void> {
      const id = localFolderIdOf(absPath);
      if (id === null) return;
      if (!known.has(id)) {
        const stored = (await (await open()).get(id))?.handle;
        // Unknown here: the repo worker says so (the folder is not there any more).
        if (!stored) return;
        // A folder picked again while this read was on its way is the newer one: keep that.
        if (!known.has(id)) known.set(id, stored);
      }
      // Editing; when the user does not allow it, reading (the repo worker then opens the folder read-only).
      const handle = known.get(id)!;
      if ((await folderPermission(handle, 'readwrite', { request: true })) !== 'granted') await folderPermission(handle, 'read', { request: true });
    },
  };
}

/** The repo worker's connection, asking for a local folder's permission before it is inspected or opened. */
export function withLocalPermission(host: AppHostClient, allow: (absPath: string) => Promise<void>): AppHostClient {
  const remote = new Proxy(host.remote, {
    get(target, key, receiver) {
      if (key === 'inspectFolder' || key === 'openRepository') {
        const call = Reflect.get(target, key, receiver) as (absPath: string, ...rest: unknown[]) => Promise<unknown>;
        return async (absPath: string, ...rest: unknown[]) => {
          await allow(absPath);
          return call(absPath, ...rest);
        };
      }
      return Reflect.get(target, key, receiver) as unknown;
    },
  }) as AppHostApi;
  return new Proxy(host, {
    get: (target, key, receiver) => (key === 'remote' ? remote : (Reflect.get(target, key, receiver) as unknown)),
  });
}
