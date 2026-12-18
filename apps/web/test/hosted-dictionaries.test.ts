import { describe, expect, it } from 'vitest';
import { DICTIONARY_CATALOGUE } from '@gitedit/spell/catalogue';
import { hostedDictionaries, hostedDictionaryFiles } from '../hosted-dictionaries-build';
import { HOSTED_DICTIONARIES_PREFIX, hostedDictionaryPath } from '../src/repo/hosted-dictionaries';

describe('spelling dictionaries from the app’s own origin (D-33, D-60)', () => {
  it('serves every language of the catalogue but the built-in English (US), under its package and version', () => {
    const hosted = hostedDictionaries();
    expect(hosted).toHaveLength(DICTIONARY_CATALOGUE.length - 1);
    expect(hosted.map((d) => d.lang)).not.toContain('en-US');
    expect(hosted.map((d) => d.lang)).toEqual(expect.arrayContaining(['de-DE', 'de-AT', 'de-CH', 'en-GB', 'fr', 'sl']));
    expect(hostedDictionaryPath('dictionary-de', '3.0.0', 'dic')).toBe('/dictionaries/dictionary-de@3.0.0/index.dic');
    expect(hostedDictionaryPath('dictionary-de', '3.0.0', 'license')).toBe('/dictionaries/dictionary-de@3.0.0/license');
    expect(HOSTED_DICTIONARIES_PREFIX).toBe('/dictionaries/');
  });

  it('copies each dictionary’s files and licence text, and refuses one fetched without its licence', () => {
    const vendored = hostedDictionaries().map((d) => ({
      lang: d.lang,
      aff: `/v/${d.lang}/index.aff`,
      dic: `/v/${d.lang}/index.dic`,
      license: `/v/${d.lang}/license`,
    }));
    const files = hostedDictionaryFiles(vendored);
    expect(files).toHaveLength(vendored.length * 3);
    expect(files).toEqual(
      expect.arrayContaining([
        ['/dictionaries/dictionary-de@3.0.0/index.aff', '/v/de-DE/index.aff'],
        ['/dictionaries/dictionary-de@3.0.0/index.dic', '/v/de-DE/index.dic'],
        ['/dictionaries/dictionary-de@3.0.0/license', '/v/de-DE/license'],
      ]),
    );
    expect(new Set(files.map(([path]) => path)).size).toBe(files.length);
    const withoutLicence = vendored.map(({ license: _l, ...rest }) => rest);
    expect(() => hostedDictionaryFiles(withoutLicence)).toThrow(/licence/);
    expect(() => hostedDictionaryFiles(vendored.slice(1))).toThrow(/dictionary was not fetched/);
  });
});
