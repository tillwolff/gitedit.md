import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUNDLED_LANG, DICTIONARY_CATALOGUE, dictionaryFor, normalizeLang } from '../src/index';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireDictionaries } from './helpers';
import {
  BUNDLED_LANGS,
  catalogue,
  catalogueEntry,
  dictionaryPaths,
  ensureDictionaries,
  FETCH_COMMAND,
  TEST_LANGS,
  vendorDir,
  verifyFile,
} from '../scripts/dictionaries.mjs';

/** FR-CHECK-13 / D-33: the pinned dictionary catalogue and the fetch helper. */

describe('DICTIONARY_CATALOGUE', () => {
  it('pins 30 dictionaries with URLs, sizes and SHA-256 for both files', () => {
    expect(DICTIONARY_CATALOGUE).toHaveLength(30);
    const langs = DICTIONARY_CATALOGUE.map((d) => d.lang);
    expect(new Set(langs).size).toBe(30);
    for (const d of DICTIONARY_CATALOGUE) {
      for (const f of [d.aff, d.dic]) {
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(f.bytes).toBeGreaterThan(0);
        expect(f.url).toBe(`https://cdn.jsdelivr.net/npm/${d.package}@${d.version}/${f === d.aff ? 'index.aff' : 'index.dic'}`);
      }
      expect(d.licenseUrl).toBe(`https://cdn.jsdelivr.net/npm/${d.package}@${d.version}/license`);
      expect(d.licenseFile.url).toBe(d.licenseUrl);
      expect(d.licenseFile.bytes).toBeGreaterThan(0);
      expect(d.licenseFile.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(d.name).toMatch(/^[A-Z][\p{L} ()-]+$/u);
      expect(d.license.length).toBeGreaterThan(2);
      expect(Object.isFrozen(d) && Object.isFrozen(d.aff)).toBe(true);
    }
  });

  it('bundles English (US) only, and names languages for people', () => {
    expect(DICTIONARY_CATALOGUE.filter((d) => d.bundled).map((d) => d.lang)).toEqual([BUNDLED_LANG]);
    const name = (l: string) => DICTIONARY_CATALOGUE.find((d) => d.lang === l)?.name;
    expect(name('en-US')).toBe('English (US)');
    expect(name('en-GB')).toBe('English (UK)');
    expect(name('de-DE')).toBe('German (Germany)');
    expect(name('de-AT')).toBe('German (Austria)');
    expect(name('de-CH')).toBe('German (Switzerland)');
    expect(name('pt-BR')).toBe('Portuguese (Brazil)');
  });

  it('is the same data the fetch script uses', () => {
    expect(catalogue().map((e) => ({ lang: e.lang, aff: e.aff, dic: e.dic }))).toEqual(
      DICTIONARY_CATALOGUE.map((d) => ({ lang: d.lang, aff: d.aff, dic: d.dic })),
    );
    expect(BUNDLED_LANGS).toEqual(['en-US']);
    expect(TEST_LANGS).toEqual(['en-US', 'en-GB', 'de-DE', 'de-AT', 'de-CH']);
    expect(FETCH_COMMAND).toBe('pnpm --filter @gitedit/spell run fetch');
    expect(dictionaryPaths('de-DE').dic.startsWith(vendorDir)).toBe(true);
    expect(() => catalogueEntry('xx-YY')).toThrowError(/not in the dictionary catalogue/);
  });

  it('verifies vendored files by size and SHA-256', async () => {
    await requireDictionaries(['en-US']);
    const e = catalogueEntry('en-US');
    expect(await verifyFile(dictionaryPaths('en-US').aff, e.aff)).toBe(true);
    expect(await verifyFile(dictionaryPaths('en-US').aff, { ...e.aff, sha256: '0'.repeat(64) })).toBe(false);
    expect(await verifyFile(dictionaryPaths('en-US').aff, { ...e.aff, bytes: 1 })).toBe(false);
    expect(await verifyFile(`${vendorDir}/missing/index.aff`, e.aff)).toBe(false);
  });
});

describe('ensureDictionaries failures', () => {
  const sl = catalogueEntry('sl');
  // A folder of its own: the real vendor folder may hold `sl` (the web app's build fetches every language).
  let vendor = '';
  beforeEach(() => void (vendor = mkdtempSync(join(tmpdir(), 'ge-spell-vendor-'))));
  afterEach(() => rmSync(vendor, { recursive: true, force: true }));

  it('names the URL and the fetch command when the network fails, and writes nothing', async () => {
    const offline = (() => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch;
    await expect(ensureDictionaries({ langs: ['sl'], fetch: offline, retries: 1, log: () => {}, vendorDir: vendor })).rejects.toThrowError(
      /could not fetch the sl dictionary \(https:\/\/cdn\.jsdelivr\.net\/npm\/dictionary-sl@3\.0\.0\/index\.aff\): fetch failed.*pnpm --filter @gitedit\/spell run fetch/s,
    );
    expect(existsSync(dictionaryPaths('sl', vendor).dir)).toBe(false);
  });

  it('rejects files with the wrong size or hash without retrying', async () => {
    let calls = 0;
    const wrongHash = (async () => {
      calls++;
      return new Response(new Uint8Array(sl.aff.bytes));
    }) as unknown as typeof fetch;
    await expect(ensureDictionaries({ langs: ['sl'], fetch: wrongHash, retries: 3, log: () => {}, vendorDir: vendor })).rejects.toThrowError(
      /SHA-256 mismatch/,
    );
    expect(calls).toBe(1);
    const wrongSize = (async () => new Response('short')) as unknown as typeof fetch;
    await expect(ensureDictionaries({ langs: ['sl'], fetch: wrongSize, retries: 0, log: () => {}, vendorDir: vendor })).rejects.toThrowError(/size mismatch/);
    const notFound = (async () => new Response('', { status: 404, statusText: 'Not Found' })) as unknown as typeof fetch;
    await expect(ensureDictionaries({ langs: ['sl'], fetch: notFound, retries: 0, log: () => {}, vendorDir: vendor })).rejects.toThrowError(
      /HTTP 404 Not Found/,
    );
    expect(existsSync(dictionaryPaths('sl', vendor).dir)).toBe(false);
  });
});

describe('normalizeLang / dictionaryFor', () => {
  it('normalises BCP-47 casing and separators', () => {
    expect(normalizeLang('de_de')).toBe('de-DE');
    expect(normalizeLang(' EN-us ')).toBe('en-US');
    expect(normalizeLang('sr_latn_rs')).toBe('sr-Latn-RS');
    expect(normalizeLang('de_DE.UTF-8')).toBe('de-DE');
    expect(normalizeLang('ca_ES@valencia')).toBe('ca-ES');
    // linear time on many dots (a regular expression cut took quadratic time)
    const dots = `de${'.\n'.repeat(50_000)}`;
    const t = performance.now();
    expect(normalizeLang(dots)).toBe('de');
    expect(performance.now() - t).toBeLessThan(100);
    expect(normalizeLang('es-419')).toBe('es-419');
    expect(normalizeLang('')).toBe('');
  });

  it('finds exact entries, then language + region, then the language default', () => {
    const lang = (l: string) => dictionaryFor(l)?.lang;
    expect(lang('de-CH')).toBe('de-CH');
    expect(lang('de_at')).toBe('de-AT');
    expect(lang('DE')).toBe('de-DE');
    expect(lang('de-LI')).toBe('de-CH');
    expect(lang('de-Latn-LI')).toBe('de-CH');
    expect(lang('de-Latn-CH')).toBe('de-CH');
    expect(lang('en')).toBe('en-US');
    expect(lang('en-NZ')).toBe('en-US');
    expect(lang('en-gb')).toBe('en-GB');
    expect(lang('pt')).toBe('pt-BR');
    expect(lang('pt-PT')).toBe('pt-PT');
    expect(lang('fr-CA')).toBe('fr');
    expect(lang('no')).toBe('nb');
    expect(lang('nb-NO')).toBe('nb');
    expect(lang('fi')).toBeUndefined();
    expect(lang('')).toBeUndefined();
  });
});
