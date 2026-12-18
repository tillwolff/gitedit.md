import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DICTIONARY_CATALOGUE } from '@gitedit/spell/catalogue';
import { catalogueEntry, dictionaryPaths, ensureDictionaries, verifyFile } from '@gitedit/spell/dictionaries';
import {
  ensureBundledDictionaries,
  hostedDictionaries,
  hostedDictionariesPlugin,
  hostedDictionaryFiles,
  type EnsureDictionaries,
} from '../hosted-dictionaries-build';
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

describe('the built-in English (US) dictionary of a build (review R3-10)', () => {
  /** Runs the plugin's `buildStart` as a build (or the dev server) would. */
  const start = async (command: 'build' | 'serve', o: Parameters<typeof hostedDictionariesPlugin>[0]) => {
    const plugin = hostedDictionariesPlugin(o);
    const hook = <T>(h: T): Extract<T, (...args: never[]) => unknown> => (typeof h === 'function' ? h : (h as { handler: unknown }).handler) as never;
    hook(plugin.configResolved!).call({} as never, { root: '/app', build: { outDir: 'dist' }, command } as never);
    await hook(plugin.buildStart!).call({ info: () => {} } as never, {} as never);
  };
  const hosted: EnsureDictionaries = async (o) =>
    (o?.langs ?? []).map((lang) => ({
      lang,
      dir: `/v/${lang}`,
      aff: `/v/${lang}/index.aff`,
      dic: `/v/${lang}/index.dic`,
      license: `/v/${lang}/license`,
      fetched: false,
    }));

  it('is checked before the build reads anything, and a build stops when it is not the pinned file', async () => {
    const order: string[] = [];
    await start('build', {
      ensureBundled: async () => void order.push('bundled'),
      ensureHosted: async (o) => (order.push(`hosted: ${o?.langs?.length} languages, licences ${o?.licenses}`), hosted(o)),
    });
    expect(order).toEqual(['bundled', `hosted: ${DICTIONARY_CATALOGUE.length - 1} languages, licences true`]);

    const refused = start('build', {
      ensureBundled: async () => Promise.reject(new Error('[spell] could not fetch the en-US dictionary')),
      ensureHosted: async () => (order.push('hosted after a refusal'), []),
    });
    await expect(refused).rejects.toThrow(/en-US dictionary/);
    expect(order).not.toContain('hosted after a refusal');

    // The dev server checks nothing (it serves what `fetch` put there).
    order.length = 0;
    await start('serve', { ensureBundled: async () => void order.push('bundled'), ensureHosted: async () => (order.push('hosted'), []) });
    expect(order).toEqual([]);
  });

  it('asks for exactly the bundled files, and does not accept another word list in their place', async () => {
    const real = dictionaryPaths('en-US');
    // The pinned files are on every machine that runs the tests (the root postinstall fetches them).
    await ensureDictionaries({ langs: ['en-US'], log: () => {} });
    const entry = catalogueEntry('en-US');
    const vendor = await mkdtemp(join(tmpdir(), 'ge-web-bundled-'));
    try {
      const copy = dictionaryPaths('en-US', vendor);
      await mkdir(copy.dir, { recursive: true });
      await copyFile(real.aff, copy.aff);
      // One more word than the pinned list has.
      await writeFile(copy.dic, Buffer.concat([await readFile(real.dic), Buffer.from('gitedit\n')]));
      const asked: string[] = [];
      const offline = (async (url: unknown) => (asked.push(String(url)), Promise.reject(new TypeError('fetch failed')))) as unknown as typeof fetch;
      await expect(ensureBundledDictionaries({ vendorDir: vendor, fetch: offline, retries: 0, log: () => {} })).rejects.toThrow(
        /could not fetch the en-US dictionary/,
      );
      expect(asked).toEqual([entry.dic.url]);

      // With the network, the pinned file takes its place.
      const pinned = (async () => new Response(await readFile(real.dic))) as unknown as typeof fetch;
      await ensureBundledDictionaries({ vendorDir: vendor, fetch: pinned, retries: 0, log: () => {} });
      expect(await verifyFile(copy.dic, entry.dic)).toBe(true);

      // And files that are the pinned ones need no network.
      asked.length = 0;
      await ensureBundledDictionaries({ vendorDir: vendor, fetch: offline, retries: 0, log: () => {} });
      expect(asked).toEqual([]);
    } finally {
      await rm(vendor, { recursive: true, force: true });
    }
  });
});
