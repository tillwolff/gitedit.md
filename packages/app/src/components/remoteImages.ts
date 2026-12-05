import { ValueStore, type Observable, type Unsubscribe } from '@gitedit/platform';
import type { RemoteImageGate } from '@gitedit/render/dom';
import { useObservable, useServices } from '../services/context';
import type { AppServices, RepoPath, UserSettings } from '../services/types';

/**
 * Images from other websites (setting "Images from other websites: Load | Click to load", Q-28, FR-ASSET-01, NFR-08).
 *
 * With "Click to load", an `http(s)` image in a page makes no request until the user presses its placeholder
 * (`@gitedit/render/dom` in Read mode, the Source preview, diffs and merge panes; the editor's image node view in
 * Edit). What the user loaded is remembered here, per repository and page, for the rest of the session (never
 * stored): an image loaded in Read is loaded in Edit, the preview and the diffs of that page too, and stays loaded
 * when the page is opened again. "Load all images on this page" loads every image of the page, including ones added
 * later. Nothing is shared between pages: a URL loaded on one page still waits on another.
 *
 * Every view asks {@link remoteImageGate} for the page's gate: a snapshot that changes identity exactly when the setting
 * or the page's loaded images change, so views re-apply it only then.
 */
export type LoadedRemoteImages = ReadonlySet<string> | 'all';

interface Store {
  readonly loaded: ValueStore<ReadonlyMap<string, LoadedRemoteImages>>;
  readonly gates: Map<
    string,
    {
      readonly mode: UserSettings['remoteImages'];
      readonly entry: LoadedRemoteImages | undefined;
      readonly added: ReadonlyMap<string, string>;
      readonly gate: RemoteImageGate;
    }
  >;
}

const stores = new WeakMap<AppServices, Store>();

function storeOf(services: AppServices): Store {
  let store = stores.get(services);
  if (!store) {
    store = { loaded: new ValueStore<ReadonlyMap<string, LoadedRemoteImages>>(new Map()), gates: new Map() };
    stores.set(services, store);
  }
  return store;
}

/** Page key: repository id and page path (two repositories can both have a `README.md`). */
function keyOf(services: AppServices, page: RepoPath): string {
  return `${services.repositories.current.get()?.id ?? ''}\u0000${page}`;
}

/** Remembers that the user loaded `url` on `page` (`null`: every image of the page). */
export function loadRemoteImage(services: AppServices, page: RepoPath, url: string | null): void {
  const key = keyOf(services, page);
  storeOf(services).loaded.update((map) => {
    const entry = map.get(key);
    if (entry === 'all' || (url !== null && entry?.has(url))) return map;
    const next = new Map(map);
    next.set(key, url === null ? 'all' : new Set([...(entry ?? []), url]));
    return next;
  });
}

/**
 * The gate for `page`: the current setting and the images loaded on the page. The same object until either changes
 * (`mode` defaults to the current setting).
 */
export function remoteImageGate(
  services: AppServices,
  page: RepoPath,
  mode: UserSettings['remoteImages'] = services.settings.value.get().remoteImages,
): RemoteImageGate {
  const store = storeOf(services);
  const key = keyOf(services, page);
  const entry = store.loaded.get().get(key);
  // FR-AI-13: images an AI edit added wait for a press whatever the setting says.
  const added = services.ai.addedImages.get();
  const cached = store.gates.get(key);
  if (cached && cached.mode === mode && cached.entry === entry && cached.added === added) return cached.gate;
  const gate: RemoteImageGate = {
    mode,
    isLoaded: (url) => entry === 'all' || (entry?.has(url) ?? false),
    load: (url) => loadRemoteImage(services, page, url),
    held: (url) => added.get(url) ?? null,
  };
  store.gates.set(key, { mode, entry, added, gate });
  return gate;
}

/** Loaded images of every page (changes when an image is loaded anywhere). */
export function loadedRemoteImages(services: AppServices): Observable<ReadonlyMap<string, LoadedRemoteImages>> {
  return storeOf(services).loaded;
}

/** Calls `listener` whenever the gate of `page` may have changed (the setting, or an image loaded on any page). */
export function onRemoteImagesChange(services: AppServices, listener: () => void): Unsubscribe {
  const offSettings = services.settings.value.subscribe(listener);
  const offLoaded = storeOf(services).loaded.subscribe(listener);
  const offAdded = services.ai.addedImages.subscribe(listener);
  return () => {
    offSettings();
    offLoaded();
    offAdded();
  };
}

/** React: the gate of `page`, re-rendering when it changes. */
export function useRemoteImageGate(page: RepoPath): RemoteImageGate {
  const services = useServices();
  const mode = useObservable(services.settings.value).remoteImages;
  useObservable(storeOf(services).loaded);
  useObservable(services.repositories.current);
  useObservable(services.ai.addedImages);
  return remoteImageGate(services, page, mode);
}
