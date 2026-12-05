// Types of dictionaries.mjs (the Node helper that fetches, verifies and locates the pinned Hunspell dictionaries).
export interface CatalogueFile {
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}
export interface CatalogueEntry {
  readonly lang: string;
  readonly name: string;
  readonly package: string;
  readonly version: string;
  readonly license: string;
  readonly licenseUrl: string;
  readonly bundled: boolean;
  /** Accept words whose Latin diacritics fold to a dictionary word (English only; see catalogue.ts). */
  readonly foldDiacritics: boolean;
  readonly aff: CatalogueFile;
  readonly dic: CatalogueFile;
}
export interface VendoredDictionary {
  readonly lang: string;
  readonly dir: string;
  readonly aff: string;
  readonly dic: string;
  /** Some file was downloaded by this call. */
  readonly fetched: boolean;
}
export const vendorDir: string;
export const FETCH_COMMAND: string;
export const BUNDLED_LANGS: readonly string[];
export const TEST_LANGS: readonly string[];
export function catalogue(): readonly CatalogueEntry[];
export function catalogueEntry(lang: string): CatalogueEntry;
export function dictionaryPaths(lang: string): { dir: string; aff: string; dic: string };
export function verifyFile(path: string, expected: CatalogueFile): Promise<boolean>;
export function ensureDictionaries(o?: {
  langs?: readonly string[];
  log?: (message: string) => void;
  fetch?: typeof fetch;
  retries?: number;
  timeoutMs?: number;
}): Promise<VendoredDictionary[]>;
export function readDictionary(lang: string): Promise<{ aff: Uint8Array; dic: Uint8Array }>;
