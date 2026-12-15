import { useSyncExternalStore } from 'react';
import type { Observable } from '@gitedit/platform';
import { Banner, Button, Callout } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { AppServices, WebStorageView, WebShellService } from '../services/types';

/**
 * The web app's storage notices (NFR-05, F58): the browser's storage for the site is nearly full (writes fail when it
 * is full, and the browser may clear the site's data, unpushed commits with it), and Safari clears the data of a site
 * not visited for 7 days. `WebShellService.storage` says which; the demo has none.
 */

/** `850 MB`, `9.1 GB` (1024-byte units, like {@link sizeLabel}). */
export function storageSizeLabel(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${Math.max(1, Math.round(mb))} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** "9.1 GB of 10.0 GB used", or `null` when the browser does not say. */
export function storageUsedLabel(view: WebStorageView): string | null {
  return view.usage !== null && view.quota !== null ? `${storageSizeLabel(view.usage)} of ${storageSizeLabel(view.quota)} used` : null;
}

const NEARLY_FULL_TEXT =
  'When it is full, edits can’t be saved, and if this computer runs out of space the browser may clear this site’s data. Push your work and free up space on this computer.';

/** "Later" on pages: hidden for the rest of the visit (per window's services). */
const hiddenFor = new WeakMap<AppServices, { hidden: boolean; readonly listeners: Set<() => void> }>();
function laterState(services: AppServices) {
  let s = hiddenFor.get(services);
  if (!s) hiddenFor.set(services, (s = { hidden: false, listeners: new Set() }));
  return s;
}
function hideForThisVisit(services: AppServices): void {
  const s = laterState(services);
  s.hidden = true;
  for (const l of s.listeners) l();
}

/** The storage view of the web shell, `null` outside the web app or before it is measured. */
const NO_STORAGE: Observable<WebStorageView | null> = { get: () => null, subscribe: () => () => {} };
function useStorage(web: WebShellService | undefined): WebStorageView | null {
  return useObservable(web?.storage ?? NO_STORAGE);
}

/** On pages (above the editor, with the "Only in this browser" banner): the storage is nearly full. */
export function StorageFullBanner() {
  const services = useServices();
  const view = useStorage(services.app.web);
  const later = laterState(services);
  const hidden = useSyncExternalStore(
    (onChange) => {
      later.listeners.add(onChange);
      return () => later.listeners.delete(onChange);
    },
    () => later.hidden,
  );
  if (!view?.nearlyFull || hidden || services.app.web?.demo) return null;
  const used = storageUsedLabel(view);
  return (
    <Banner
      variant="warning"
      role="status"
      icon="alert-circle"
      title="Browser storage nearly full."
      actions={
        <Button variant="ghost" size={30} hint="Press to hide this until you open GitEdit.md again" onPress={() => hideForThisVisit(services)}>
          Later
        </Button>
      }
    >
      {used ? `${used}. ` : ''}
      {NEARLY_FULL_TEXT}
    </Banner>
  );
}

/** On the start page, under "Repositories in this browser": nearly full, as a warning. */
export function StorageFullCallout() {
  const services = useServices();
  const view = useStorage(services.app.web);
  if (!view?.nearlyFull) return null;
  const used = storageUsedLabel(view);
  return (
    <Callout tone="warning" icon="alert-circle" label="Browser storage" title="Browser storage nearly full.">
      {used ? `${used}. ` : ''}
      {NEARLY_FULL_TEXT}
    </Callout>
  );
}

/**
 * The start page's note under the repositories: where pushed and unpushed work lives, and in Safari that it clears the
 * site's data after 7 days without a visit (which leaves nothing behind to explain it afterwards, so it is said before).
 */
export function useStorageNote(): string {
  const services = useServices();
  const view = useStorage(services.app.web);
  const days = view?.clearsAfterIdleDays ?? null;
  const base = 'Pushed work is safe on your git host. Work you haven’t pushed lives only in this browser.';
  return days === null ? base : `${base} Safari clears it after ${days} days without a visit, so push before you take a break.`;
}
