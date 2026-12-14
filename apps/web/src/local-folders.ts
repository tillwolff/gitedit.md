import type { AppHostApi, AppHostClient } from '@gitedit/app/workers/core';
import { folderPermission, openLocalFolderStore, pickLocalFolder, type LocalFolderStore, type PickerHost } from '@gitedit/platform-web';
import { localFolderIdOf, localRootPath } from './repo/paths';

/** What a local folder's row says instead of a path: the browser never tells a page where a picked folder is. */
export const LOCAL_FOLDER_LABEL = 'Folder on this computer';

/**
 * The local folder mode on the page (experimental, Chromium only; F59): "Open local folder…" shows the browser's
 * folder picker and keeps the folder in the store of picked folders, which names it `/local/<id>` for the app. The
 * browser asks for its permission again after a reload, and only a window may ask, right after the user pressed
 * something: so before the repo worker opens a local folder, this asks (the press on the start page's row or button
 * is still fresh). Read access only for now: git in the browser only reads local folders.
 */
export function localFolderAccess(o: { readonly store?: () => Promise<LocalFolderStore>; readonly picker?: PickerHost } = {}) {
  let store: Promise<LocalFolderStore> | null = null;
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
      const handle = await pickLocalFolder({ mode: 'read', ...(o.picker ? { host: o.picker } : {}) });
      if (!handle) return null;
      return localRootPath((await (await open()).add(handle)).id);
    },
    /** Asks for the permission of the local folder at `absPath` when the browser needs to ask again. */
    async allow(absPath: string): Promise<void> {
      const id = localFolderIdOf(absPath);
      if (id === null) return;
      const rec = await (await open()).get(id);
      // Unknown here: the repo worker says so (the folder is not there any more).
      if (rec) await folderPermission(rec.handle, 'read', { request: true });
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
