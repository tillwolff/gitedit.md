import { isGitEditError, ValueStore, type Observable, type Task } from '@gitedit/platform';
import type { AppServices } from '../../services/types';
import { languageInUse } from './model';

/**
 * Dictionary downloads started from Settings → Spelling → "Add language…" (FR-CHECK-13). They outlive the dialog and
 * the Settings screen (the download goes on, and reopening the dialog shows its progress), so they are kept per
 * services instance, not in component state. A finished download adds the language to the default languages
 * (`settings.spellcheck.languages`); a cancelled one leaves no trace; a failed one stays listed with its error until
 * it is retried or the dialog's row is downloaded again.
 */
export interface DictionaryDownload {
  /** Catalogue tag (`de-DE`). */
  readonly lang: string;
  readonly status: 'downloading' | 'failed';
  /** Bytes downloaded and expected (task progress), when known. */
  readonly completed: number | null;
  readonly total: number | null;
  /** 0..1 when known. */
  readonly fraction: number | null;
  /** What went wrong (`failed` only), one sentence. */
  readonly error: string | null;
}

interface Downloads {
  readonly store: ValueStore<ReadonlyMap<string, DictionaryDownload>>;
  readonly tasks: Map<string, Task<void>>;
}

const EMPTY: ReadonlyMap<string, DictionaryDownload> = new Map();
const byServices = new WeakMap<AppServices, Downloads>();

function downloadsOf(services: AppServices): Downloads {
  let d = byServices.get(services);
  if (!d) byServices.set(services, (d = { store: new ValueStore(EMPTY), tasks: new Map() }));
  return d;
}

function put(d: Downloads, lang: string, next: DictionaryDownload | null): void {
  const map = new Map(d.store.get());
  if (next) map.set(lang, next);
  else map.delete(lang);
  d.store.set(map);
}

/** The downloads of these services, by catalogue tag (identity-stable observable). */
export function dictionaryDownloads(services: AppServices): Observable<ReadonlyMap<string, DictionaryDownload>> {
  return downloadsOf(services).store;
}

/** The message a failed download shows (the dialog row; not designed). */
export function downloadErrorMessage(err: unknown): string {
  if (isGitEditError(err, 'NETWORK')) return 'The download failed. Check the connection and try again.';
  if (isGitEditError(err, 'CONFLICT')) return 'The download was damaged and was not used. Try again.';
  if (isGitEditError(err, 'NOT_FOUND')) return 'This language has no dictionary to download.';
  return err instanceof Error && err.message ? err.message : 'The download failed.';
}

/**
 * Downloads the dictionary of `lang` (a catalogue tag; no-op while one runs) and, once it is installed, adds the
 * language to the default languages unless it is there already (in any spelling of its tag). `o.onDone` runs once the language is installed and added, `o.onFailed`
 * when the download failed (not when it was cancelled).
 */
export function startDictionaryDownload(
  services: AppServices,
  lang: string,
  o: { readonly onDone?: () => void; readonly onFailed?: (message: string) => void } = {},
): void {
  const d = downloadsOf(services);
  if (d.tasks.has(lang)) return;
  const task = services.checks.installDictionary(lang);
  d.tasks.set(lang, task);
  const show = () => {
    const p = task.progress.get();
    put(d, lang, {
      lang,
      status: 'downloading',
      completed: p.completed ?? null,
      total: p.total ?? null,
      fraction: p.fraction ?? (p.completed !== undefined && p.total ? p.completed / p.total : null),
      error: null,
    });
  };
  const fail = (error: string) => {
    put(d, lang, { lang, status: 'failed', completed: null, total: null, fraction: null, error });
    o.onFailed?.(error);
  };
  show();
  const stop = task.progress.subscribe(show);
  task.result.then(
    async () => {
      stop();
      d.tasks.delete(lang);
      try {
        const s = services.settings.value.get();
        // Chosen already, however it is written (`de` is German (Germany)): not a second time.
        if (!languageInUse(lang, s.spellcheck.languages, services.checks.dictionaries.get()))
          await services.settings.update({ spellcheck: { ...s.spellcheck, languages: [...s.spellcheck.languages, lang] } });
        put(d, lang, null);
        o.onDone?.();
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    },
    (err: unknown) => {
      stop();
      d.tasks.delete(lang);
      if (isGitEditError(err, 'CANCELLED')) put(d, lang, null);
      else fail(downloadErrorMessage(err));
    },
  );
}

/** Stops the download of `lang` (no-op when none runs); its row goes back to "Download". */
export function cancelDictionaryDownload(services: AppServices, lang: string): void {
  downloadsOf(services).tasks.get(lang)?.cancel('Download cancelled');
}

/** Forgets a failed download (its row offers "Download" again). */
export function dismissDictionaryDownload(services: AppServices, lang: string): void {
  const d = downloadsOf(services);
  if (d.store.get().get(lang)?.status === 'failed') put(d, lang, null);
}
