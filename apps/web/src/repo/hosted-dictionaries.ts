/**
 * Where the web app serves the spelling dictionaries (D-33, D-60): every language of the pinned catalogue except the
 * built-in English (US), from the app's own origin, so no third party learns who adds which language. The build copies
 * them there (`hosted-dictionaries-build.ts`), with each package's licence text; the repo worker downloads them from
 * there (`dictionaries.ts`) and still checks them against the catalogue's size and SHA-256.
 *
 * The folder names the package and its version (`/dictionaries/dictionary-de@3.0.0/index.dic`), so a file never changes
 * under its URL and may be cached for good (nginx.conf). No imports: vite.config.ts uses this too.
 */

/** The URL path below which the dictionaries are served. */
export const HOSTED_DICTIONARIES_PREFIX = '/dictionaries/';

/** The files of one dictionary, by their catalogue key. */
export const HOSTED_DICTIONARY_FILES = { aff: 'index.aff', dic: 'index.dic', license: 'license' } as const;

/** `/dictionaries/<package>@<version>/<file>` (package and version from the catalogue). */
export function hostedDictionaryPath(pkg: string, version: string, file: keyof typeof HOSTED_DICTIONARY_FILES): string {
  return `${HOSTED_DICTIONARIES_PREFIX}${pkg}@${version}/${HOSTED_DICTIONARY_FILES[file]}`;
}
