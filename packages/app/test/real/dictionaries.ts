/**
 * Real Hunspell dictionaries for app tests: the pinned files of `packages/spell/vendor` (fetched by the root
 * postinstall or `pnpm --filter @gitedit/spell run fetch`), read with node:fs in tests only. When they are missing and
 * cannot be downloaded the tests fail with the command to run; they never skip silently.
 */
import { ensureDictionaries, FETCH_COMMAND, readDictionary } from '@gitedit/spell/dictionaries';
import type { DictionaryBytes } from '../../src/workers/checksCore';

const cache = new Map<string, Promise<DictionaryBytes>>();

/** The vendored files of a catalogue language (`en-US`, `en-GB`, `de-DE`, `de-AT`, `de-CH`). */
export function vendorDictionary(lang: string): Promise<DictionaryBytes> {
  let p = cache.get(lang);
  if (!p) {
    p = (async () => {
      try {
        await ensureDictionaries({ langs: [lang], log: () => {} });
      } catch (err) {
        throw new Error(`The ${lang} dictionary is missing and could not be downloaded. Run "${FETCH_COMMAND}" with network access.\n${String(err)}`, {
          cause: err,
        });
      }
      return readDictionary(lang);
    })();
    cache.set(lang, p);
    p.catch(() => cache.delete(lang));
  }
  return p;
}

/** `ChecksWorkerOptions.loadBundledDictionary` as the desktop shell has it: English (US) built in. */
export const bundledEnglish = async (lang: string): Promise<DictionaryBytes | null> => (lang === 'en-US' ? vendorDictionary('en-US') : null);
