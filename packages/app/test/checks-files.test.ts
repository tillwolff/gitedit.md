import { describe, expect, it } from 'vitest';
import {
  CHECKS_CONFIG_PATH,
  CHECKS_CONFIG_STARTER,
  MAX_CHECKS_FILE_BYTES,
  PROJECT_DICTIONARY_PATH,
  PROJECT_DICTIONARY_STARTER,
  checksFileTooLarge,
} from '@gitedit/checks';
import { CHECKS_FILE_PATHS, CHECKS_FILE_STARTERS, checksFilesView, sameChecksFiles, type ChecksFileRead } from '../src/services/checksFiles';
import { blocksSecrets, withSafetyBlock } from '../src/services/commitChecks';

/**
 * The checks files as Settings → Checks shows them (FR-CHECK-15, FR-CHECK-19): what exists, the project dictionary's
 * word count and the `checks.json` problems the checks skip (errors and warnings, not notes). Shared by the real and
 * the mock ChecksService.
 */

const missing: ChecksFileRead = { kind: 'missing' };
const text = (t: string): ChecksFileRead => ({ kind: 'text', text: t });

describe('checksFilesView', () => {
  it('names both files and their starters after @gitedit/checks', () => {
    expect(CHECKS_FILE_PATHS).toEqual({ config: CHECKS_CONFIG_PATH, dictionary: PROJECT_DICTIONARY_PATH });
    expect(CHECKS_FILE_PATHS).toEqual({ config: '.gitedit/checks.json', dictionary: '.gitedit/dictionary.txt' });
    expect(CHECKS_FILE_STARTERS).toEqual({ config: CHECKS_CONFIG_STARTER, dictionary: PROJECT_DICTIONARY_STARTER });
  });

  it('missing files: not there, no problems, no words', () => {
    expect(checksFilesView(missing, missing)).toEqual({
      config: { kind: 'config', path: '.gitedit/checks.json', exists: false, problems: [], commitBlock: [] },
      dictionary: { kind: 'dictionary', path: '.gitedit/dictionary.txt', exists: false, problems: [], words: 0 },
    });
  });

  it('the starter files have no problems and no words', () => {
    const v = checksFilesView(text(CHECKS_CONFIG_STARTER), text(PROJECT_DICTIONARY_STARTER));
    expect(v.config).toMatchObject({ exists: true, problems: [] });
    expect(v.dictionary).toMatchObject({ exists: true, problems: [], words: 0 });
  });

  it('counts the words of every language section, each once per section', () => {
    const dict = '# Project words\nGitEdit\nkubectl\nGitEdit\n\n[de-DE]\n# German\nHaustür\nGitEdit\n\n[en_gb]\ncolour\n';
    expect(checksFilesView(missing, text(dict)).dictionary.words).toBe(5);
    expect(checksFilesView(missing, text('Helm\n')).dictionary.words).toBe(1);
    expect(checksFilesView(missing, text('')).dictionary).toMatchObject({ exists: true, words: 0 });
  });

  it('lists the errors and warnings of checks.json with their lines; notes the checks accept do not count', () => {
    // Comments, trailing commas and unknown keys are notes (severity info): the checks use the file as it is.
    const lenient = '{\n  // ours\n  "version": 1,\n  "nope": true,\n  "rules": { "a11y/link-text": "off", },\n}\n';
    expect(checksFilesView(text(lenient), missing).config.problems).toEqual([]);

    const wrong = '{\n  "version": 1,\n  "language": "english",\n  "rules": { "a11y/link-text": "loud" }\n}\n';
    expect(checksFilesView(text(wrong), missing).config.problems).toEqual([
      { message: 'Expected a language tag such as "en-US" or "de-DE"; using the default.', line: 3 },
      { message: 'Expected "off", "error", "warning" or "info"; this setting is ignored.', line: 4 },
    ]);

    const invalid = '{\n  "version": 1,\n  "rules": {\n}\n';
    const problems = checksFilesView(text(invalid), missing).config.problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toMatch(/^The file is not valid JSON: .* Using the defaults\.$/);
    expect(problems[0]!.line).toBeGreaterThan(0);
  });

  it('a file that is not text, or cannot be read, is one problem (and the dictionary counts no words)', () => {
    const v = checksFilesView({ kind: 'unreadable' }, { kind: 'unreadable' });
    expect(v.config).toEqual({
      kind: 'config',
      path: '.gitedit/checks.json',
      exists: true,
      problems: [{ message: 'The file is not readable text, so the checks use the defaults.', line: null }],
      commitBlock: [],
    });
    expect(v.dictionary).toEqual({
      kind: 'dictionary',
      path: '.gitedit/dictionary.txt',
      exists: true,
      problems: [{ message: 'The file is not readable text, so the checks do not use its words.', line: null }],
      words: 0,
    });
    expect(checksFilesView({ kind: 'unreadable', message: 'Permission denied.' }, missing).config.problems).toEqual([
      { message: 'The file could not be read: Permission denied.', line: null },
    ]);
  });

  it('a file of more than a megabyte is one problem, and is not read for settings or words (R3-9)', () => {
    const line = `${'w'.repeat(15)}\n`;
    const atLimit = line.repeat(MAX_CHECKS_FILE_BYTES / line.length);
    expect(atLimit.length).toBe(MAX_CHECKS_FILE_BYTES);
    expect(checksFilesView(missing, text(atLimit)).dictionary).toMatchObject({ problems: [], words: 1 });
    expect(checksFilesView(missing, text(`${atLimit}x\n`)).dictionary).toEqual({
      kind: 'dictionary',
      path: '.gitedit/dictionary.txt',
      exists: true,
      problems: [{ message: 'The file is larger than 1 MB, so the checks do not use its words.', line: null }],
      words: 0,
    });
    // Bytes count, not characters: "ä" is two, "€" three, "😀" four.
    const half = MAX_CHECKS_FILE_BYTES / 2;
    expect(checksFilesView(missing, text('ä'.repeat(half))).dictionary.problems).toEqual([]);
    expect(checksFilesView(missing, text(`${'ä'.repeat(half)}a`)).dictionary.problems).toHaveLength(1);
    expect(checksFileTooLarge(`${'€'.repeat(349_525)}a`)).toBe(false);
    expect(checksFileTooLarge(`${'€'.repeat(349_525)}ä`)).toBe(true);
    expect(checksFileTooLarge('😀'.repeat(MAX_CHECKS_FILE_BYTES / 4))).toBe(false);
    expect(checksFileTooLarge(`${'😀'.repeat(MAX_CHECKS_FILE_BYTES / 4)}a`)).toBe(true);

    const big = `{ "commit": { "block": ["safety"] }, "rules": { "nope": 1 } }\n// ${'x'.repeat(MAX_CHECKS_FILE_BYTES)}\n`;
    expect(checksFilesView(text(big), missing).config).toEqual({
      kind: 'config',
      path: '.gitedit/checks.json',
      exists: true,
      problems: [{ message: 'The file is larger than 1 MB, so the checks use the defaults.', line: null }],
      commitBlock: [],
    });
  });

  // P11 of the review of the round 3 fixes: the checks worker counts the file as it is stored. A word list saved with
  // CRLF or as UTF-16 is larger there than its text is as UTF-8, and Settings showed the words of a file the checks
  // did not use.
  it('goes by the size the file has as it is stored, when that is known', () => {
    const words = 'Acmeflow\nkubectl\n';
    const stored = (bytes: number) => checksFilesView(missing, { kind: 'text', text: words, bytes }).dictionary;
    expect(stored(MAX_CHECKS_FILE_BYTES)).toMatchObject({ problems: [], words: 2 });
    expect(stored(MAX_CHECKS_FILE_BYTES + 1)).toMatchObject({
      problems: [{ message: 'The file is larger than 1 MB, so the checks do not use its words.', line: null }],
      words: 0,
    });
    // Stored in an encoding with one byte for a letter that takes two as UTF-8: used, as the checks use it.
    const umlauts = 'ä'.repeat(MAX_CHECKS_FILE_BYTES / 2 + 10);
    expect(checksFileTooLarge(umlauts)).toBe(true);
    expect(checksFilesView(missing, { kind: 'text', text: umlauts, bytes: umlauts.length }).dictionary).toMatchObject({ problems: [], words: 1 });
    expect(checksFilesView({ kind: 'text', text: '{ "version": 1 }', bytes: MAX_CHECKS_FILE_BYTES + 1 }, missing).config.problems).toEqual([
      { message: 'The file is larger than 1 MB, so the checks use the defaults.', line: null },
    ]);
  });

  it('gives the rules whose problems stop a commit (commit.block; F32, D-55)', () => {
    expect(checksFilesView(text('{ "commit": { "block": ["safety"] } }'), missing).config.commitBlock).toEqual(['safety']);
    expect(checksFilesView(text('{ "version": 1 }'), missing).config.commitBlock).toEqual([]);
    expect(checksFilesView(missing, missing).config.commitBlock).toEqual([]);
  });

  it('the Settings switch "Stop commits with a possible secret" adds or removes only the safety rules (F32, D-55)', () => {
    expect(blocksSecrets(['safety'])).toBe(true);
    expect(blocksSecrets(['safety/secret'])).toBe(true);
    expect(blocksSecrets(['safety/conflict-marker', 'link'])).toBe(false);
    expect(withSafetyBlock([], true)).toEqual(['safety']);
    expect(withSafetyBlock(['link'], true)).toEqual(['link', 'safety']);
    expect(withSafetyBlock(['safety/secret'], true)).toEqual(['safety/secret']);
    expect(withSafetyBlock(['link', 'safety', 'safety/conflict-marker', 'safety/secret'], false)).toEqual(['link']);
    expect(withSafetyBlock([], false)).toEqual([]);
  });

  it('views are frozen and compare by content', () => {
    const a = checksFilesView(text('{ "language": 3 }'), text('a\nb\n'));
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.config)).toBe(true);
    expect(Object.isFrozen(a.config.problems)).toBe(true);
    expect(Object.isFrozen(a.config.problems[0])).toBe(true);
    expect(Object.isFrozen(a.dictionary)).toBe(true);
    expect(sameChecksFiles(a, checksFilesView(text('{ "language": 3 }'), text('b\na\n')))).toBe(true);
    expect(sameChecksFiles(a, checksFilesView(text('{ "language": 3 }'), text('a\nb\nc\n')))).toBe(false);
    expect(sameChecksFiles(a, checksFilesView(missing, text('a\nb\n')))).toBe(false);
    expect(sameChecksFiles(null, null)).toBe(true);
    expect(sameChecksFiles(a, null)).toBe(false);
  });
});
