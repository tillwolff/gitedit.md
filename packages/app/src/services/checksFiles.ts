import {
  CHECKS_CONFIG_PATH,
  CHECKS_CONFIG_STARTER,
  PROJECT_DICTIONARY_PATH,
  PROJECT_DICTIONARY_STARTER,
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
  | { readonly kind: 'text'; readonly text: string }
  /** It exists but is not text (`message` absent), or reading it failed (`message`: the reason). */
  | { readonly kind: 'unreadable'; readonly message?: string };

const NOT_TEXT: Readonly<Record<ChecksFileKind, string>> = {
  config: 'The file is not readable text, so the checks use the defaults.',
  dictionary: 'The file is not readable text, so the checks do not use its words.',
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
 * (F32, D-55).
 */
export function checksFilesView(config: ChecksFileRead, dictionary: ChecksFileRead): ChecksFilesView {
  const parsed = config.kind === 'text' ? parseChecksConfig(config.text) : null;
  const configProblems = parsed
    ? parsed.diagnostics.filter((d) => d.severity !== 'info').map((d) => problem(d.message, d.line ?? null))
    : unreadableProblems('config', config);
  const commitBlock = Object.freeze([...(parsed?.config.commit.block ?? [])]);
  const words = dictionary.kind === 'text' ? wordListSize(parseWordList(dictionary.text)) : 0;
  return Object.freeze({
    config: Object.freeze({ ...fileView('config', config, configProblems), commitBlock }),
    dictionary: Object.freeze({ ...fileView('dictionary', dictionary, unreadableProblems('dictionary', dictionary)), words }),
  });
}

/** Same content (the views are small; compared to keep `files` snapshots identity-stable). */
export function sameChecksFiles(a: ChecksFilesView | null, b: ChecksFilesView | null): boolean {
  return a === b || (a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));
}
