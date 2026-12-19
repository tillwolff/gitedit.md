/**
 * The pinned dictionary catalogue (FR-CHECK-13, D-33): 30 Hunspell dictionaries from wooorm/dictionaries, each with a
 * pinned jsDelivr URL, byte size and SHA-256 for `index.aff`, `index.dic` and the licence. English (US) is built in; the
 * others are downloaded on demand (by the desktop host from jsDelivr, by the web app from its own origin, which copies
 * them at build time) and verified against these hashes. The data lives in `catalogue.json`,
 * which `scripts/dictionaries.mjs` reads too (one source of truth).
 */
import data from './catalogue.json';

export interface DictionaryFile {
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface DictionaryInfo {
  /** BCP-47 tag: 'en-US', 'en-GB', 'de-DE', 'de-AT', 'de-CH', 'fr', 'es', … */
  readonly lang: string;
  /** 'English (US)', 'German (Germany)', 'German (Switzerland)', … */
  readonly name: string;
  /** npm package, e.g. 'dictionary-de'. */
  readonly package: string;
  readonly version: string;
  /** SPDX expression. */
  readonly license: string;
  /** The package's licence text (informational: `licenseFile` pins it). */
  readonly licenseUrl: string;
  /** The package's licence file, pinned like the dictionary: the web app serves it next to the files (D-33, D-60). */
  readonly licenseFile: DictionaryFile;
  readonly aff: DictionaryFile;
  readonly dic: DictionaryFile;
  /** True only for en-US, which ships with the app. */
  readonly bundled?: boolean;
  /**
   * The dictionary spells loanwords without their accents (SCOWL-based English: `cafe`, `naive`, `resume`), so a word
   * whose Latin diacritics fold to a dictionary word is correct too (`café`, `naïve`, `résumé`; see `foldDiacritics`
   * in `speller.ts`). Set for en-US, en-GB, en-AU and en-CA only: elsewhere accents are part of the spelling (German
   * `Haustür` is not `Haustuer`, French `où` is not `ou`).
   */
  readonly foldDiacritics?: boolean;
}

function freezeEntry(e: (typeof data.entries)[number]): DictionaryInfo {
  const info: DictionaryInfo = {
    lang: e.lang,
    name: e.name,
    package: e.package,
    version: e.version,
    license: e.license,
    licenseUrl: e.licenseUrl,
    licenseFile: Object.freeze({ url: e.licenseFile.url, bytes: e.licenseFile.bytes, sha256: e.licenseFile.sha256 }),
    aff: Object.freeze({ url: e.aff.url, bytes: e.aff.bytes, sha256: e.aff.sha256 }),
    dic: Object.freeze({ url: e.dic.url, bytes: e.dic.bytes, sha256: e.dic.sha256 }),
    ...(e.bundled ? { bundled: true } : {}),
    ...(e.foldDiacritics ? { foldDiacritics: true } : {}),
  };
  return Object.freeze(info);
}

export const DICTIONARY_CATALOGUE: readonly DictionaryInfo[] = Object.freeze(data.entries.map(freezeEntry));

/** The language that ships with the app. */
export const BUNDLED_LANG = 'en-US';

/** Preferred dictionary per primary language when only the language is given. */
const LANGUAGE_DEFAULTS: Readonly<Record<string, string>> = { en: 'en-US', de: 'de-DE', pt: 'pt-BR', no: 'nb' };

/** Regions that write like another region of the same language: Liechtenstein writes Swiss German (no ß). */
const REGION_ALIASES: Readonly<Record<string, string>> = { 'de-LI': 'de-CH' };

/**
 * Canonical BCP-47 casing: `de_de` -> `de-DE`, `EN-us` -> `en-US`, `sr-latn-rs` -> `sr-Latn-RS`. POSIX locale suffixes
 * (`.UTF-8`, `@euro`) are dropped. Returns '' for an empty tag.
 */
export function normalizeLang(lang: string): string {
  const tag = String(lang ?? '').trim();
  // cut at the first `.` or `@` (an index search: a `[.@].*$` replace takes quadratic time on many dots)
  const cut = tag.search(/[.@]/);
  const base = cut < 0 ? tag : tag.slice(0, cut);
  if (base === '') return '';
  const parts = base.split(/[-_]+/).filter((p) => p !== '');
  return parts
    .map((p, i) => {
      if (i === 0) return p.toLowerCase();
      if (/^[a-z]{4}$/i.test(p)) return p[0]!.toUpperCase() + p.slice(1).toLowerCase(); // script
      if (/^[a-z]{2}$/i.test(p) || /^\d{3}$/.test(p)) return p.toUpperCase(); // region
      return p.toLowerCase();
    })
    .join('-');
}

const byLang = new Map(DICTIONARY_CATALOGUE.map((d) => [d.lang, d]));

/**
 * BCP-47 -> catalogue entry: exact match, then language + region without script or variants (`de-Latn-CH` -> de-CH),
 * then a region that writes the same way (`de-LI` -> de-CH), then the language's default (`de` -> de-DE, `en` -> en-US,
 * `pt` -> pt-BR, `de-AT-x` -> de-AT, `fr-CA` -> fr). Every caller (the spelling engine, "Install dictionary", the
 * missing-language list) resolves through this one function.
 * Case-insensitive; `_` is accepted for `-`.
 */
export function dictionaryFor(lang: string): DictionaryInfo | undefined {
  const tag = normalizeLang(lang);
  if (tag === '') return undefined;
  const exact = byLang.get(tag);
  if (exact) return exact;
  const parts = tag.split('-');
  const language = parts[0]!;
  const region = parts.slice(1).find((p) => /^[A-Z]{2}$|^\d{3}$/.test(p));
  if (region) {
    const regional = byLang.get(`${language}-${region}`) ?? byLang.get(REGION_ALIASES[`${language}-${region}`] ?? '');
    if (regional) return regional;
  }
  return byLang.get(language) ?? byLang.get(LANGUAGE_DEFAULTS[language] ?? '');
}
