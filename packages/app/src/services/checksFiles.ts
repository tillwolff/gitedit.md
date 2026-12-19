import {
  CHECKS_CONFIG_PATH,
  CHECKS_CONFIG_STARTER,
  PROJECT_DICTIONARY_PATH,
  PROJECT_DICTIONARY_STARTER,
  MAX_CHECKS_FILE_BYTES,
  checksFileTooLarge,
  parseChecksConfig,
  parseWordList,
  wordListSize,
} from '@gitedit/checks';
import type { ChecksFileKind, ChecksFileProblem, ChecksFileView, ChecksFilesView } from './types';

/**
 * The repository's checks files as Settings → Checks shows them (FR-CHECK-15, FR-CHECK-19), shared by the real and the
 * mock ChecksService: `ChecksService.files` is built from one read of each file, `openFile` creates a missing one
 * with its starter text.
 */

/** The repository-relative path of a checks file: the only files a shell opens for Settings → Checks. */
export type ChecksFilePath = typeof CHECKS_CONFIG_PATH | typeof PROJECT_DICTIONARY_PATH;

/** Where each checks file lives. */
export const CHECKS_FILE_PATHS: Readonly<Record<ChecksFileKind, ChecksFilePath>> = Object.freeze({
  config: CHECKS_CONFIG_PATH,
  dictionary: PROJECT_DICTIONARY_PATH,
});

/** What "Create file" writes (`@gitedit/checks` starters: `checks.json` with only the version, a commented word list). */
export const CHECKS_FILE_STARTERS: Readonly<Record<ChecksFileKind, string>> = Object.freeze({
  config: CHECKS_CONFIG_STARTER,
  dictionary: PROJECT_DICTIONARY_STARTER,
});

/** What reading one checks file gave. */
export type ChecksFileRead =
  | { readonly kind: 'missing' }
  /**
   * `bytes`: the file's size as it is stored (its encoding, byte order mark and line endings), which is what the checks
   * worker measures. Without it the text is measured as UTF-8, which is smaller for a file saved as UTF-16 or with
   * CRLF: Settings then showed the words of a file the checks did not use (P11 of the review of the round 3 fixes).
   */
  | { readonly kind: 'text'; readonly text: string; readonly bytes?: number }
  /** It exists but is not text (`message` absent), or reading it failed (`message`: the reason). */
  | { readonly kind: 'unreadable'; readonly message?: string };

const NOT_TEXT: Readonly<Record<ChecksFileKind, string>> = {
  config: 'The file is not readable text, so the checks use the defaults.',
  dictionary: 'The file is not readable text, so the checks do not use its words.',
};

/** Over `MAX_CHECKS_FILE_BYTES`: the checks do not read such a file, and neither does this view (review R3-9). */
const TOO_LARGE: Readonly<Record<ChecksFileKind, string>> = {
  config: 'The file is larger than 1 MB, so the checks use the defaults.',
  dictionary: 'The file is larger than 1 MB, so the checks do not use its words.',
};

function problem(message: string, line: number | null = null): ChecksFileProblem {
  return Object.freeze({ message, line });
}

function fileView(kind: ChecksFileKind, read: ChecksFileRead, problems: readonly ChecksFileProblem[]): ChecksFileView {
  return Object.freeze({ kind, path: CHECKS_FILE_PATHS[kind], exists: read.kind !== 'missing', problems: Object.freeze([...problems]) });
}

function unreadableProblems(kind: ChecksFileKind, read: ChecksFileRead): readonly ChecksFileProblem[] {
  if (read.kind !== 'unreadable') return [];
  return [problem(read.message ? `The file could not be read: ${read.message}` : NOT_TEXT[kind])];
}

/**
 * The view of both files. `checks.json` problems are its diagnostics of severity `error` and `warning` (invalid JSON,
 * wrong values: the settings the checks skip); notes (comments, trailing commas, unknown keys) are not problems. The
 * word count is that of {@link parseWordList} (every section, a word once per section). `commitBlock` is `commit.block`
 * (F32, D-55). A file of more than a megabyte has one problem saying so, as the checks do not use it (R3-9).
 */
export function checksFilesView(config: ChecksFileRead, dictionary: ChecksFileRead): ChecksFilesView {
  // A file the checks do not use for its size is not parsed here either: one problem, no settings, no words.
  const tooLarge = (read: { readonly text: string; readonly bytes?: number }) =>
    read.bytes !== undefined ? read.bytes > MAX_CHECKS_FILE_BYTES : checksFileTooLarge(read.text);
  const used = (read: ChecksFileRead): string | null => (read.kind === 'text' && !tooLarge(read) ? read.text : null);
  const otherProblems = (kind: ChecksFileKind, read: ChecksFileRead) => (read.kind === 'text' ? [problem(TOO_LARGE[kind])] : unreadableProblems(kind, read));
  const configText = used(config);
  const parsed = configText !== null ? parseChecksConfig(configText) : null;
  const configProblems = parsed
    ? parsed.diagnostics.filter((d) => d.severity !== 'info').map((d) => problem(d.message, d.line ?? null))
    : otherProblems('config', config);
  const commitBlock = Object.freeze([...(parsed?.config.commit.block ?? [])]);
  const wordsText = used(dictionary);
  const words = wordsText !== null ? wordListSize(parseWordList(wordsText)) : 0;
  return Object.freeze({
    config: Object.freeze({ ...fileView('config', config, configProblems), commitBlock }),
    dictionary: Object.freeze({ ...fileView('dictionary', dictionary, wordsText !== null ? [] : otherProblems('dictionary', dictionary)), words }),
  });
}

/** Same content (the views are small; compared to keep `files` snapshots identity-stable). */
export function sameChecksFiles(a: ChecksFilesView | null, b: ChecksFilesView | null): boolean {
  return a === b || (a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));
}
