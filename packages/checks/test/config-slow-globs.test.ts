import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectiveSeverity, isIgnoredPage, parseChecksConfig } from '../src/index';

/**
 * Globs of `.gitedit/checks.json` that could take minutes to match (review round 3, R3-8) are not compiled: they froze
 * the checks worker for anyone who opened the repository. picomatch is watched here, and a pattern of this file's
 * `SLOW` list is never matched for real, so that a mistake shows as a failed test and not as one that never ends.
 */

const { compiled, SLOW } = vi.hoisted(() => ({
  compiled: [] as string[],
  SLOW: ['*a*a*a*a*a*a*a*a*b', '+(a|aa)b', '(a*)*b', '**/a/**/a/**/a/**/a/**/b', '[a/]*[a/]*[a/]*[a/]*[a/]*[a/]*b', '{a,aa}+b'],
}));

vi.mock('picomatch', async (importOriginal) => {
  const actual = (await importOriginal<{ default: (globs: string | string[], options?: object) => (path: string) => boolean }>()).default;
  return {
    default: (globs: string | string[], options?: object) => {
      const list = [globs].flat();
      compiled.push(...list);
      const rest = list.filter((glob) => !SLOW.includes(glob));
      return rest.length > 0 ? actual(rest, options) : () => false;
    },
  };
});

beforeEach(() => {
  compiled.length = 0;
});

describe('globs of .gitedit/checks.json that could take minutes (R3-8)', () => {
  it('are not compiled, and the config says so', () => {
    // A marker makes each list its own, so that no earlier test's matcher is reused.
    const lists = { ignore: [...SLOW, 'docs/old/**'], files: [...SLOW, 'docs/legacy/**'] };
    const { config, diagnostics } = parseChecksConfig(
      JSON.stringify({ version: 1, ignore: lists.ignore, overrides: [{ files: lists.files, rules: { spelling: 'off' } }] }),
    );
    expect(diagnostics.map((d) => d.pointer)).toEqual([...SLOW.map((_, i) => `/ignore/${i}`), ...SLOW.map((_, i) => `/overrides/0/files/${i}`)]);
    expect(diagnostics[0]).toMatchObject({
      severity: 'warning',
      code: 'CONFIG_INVALID',
      message:
        'Not used as a pattern, only as a path written exactly like this: it has too many *: one file or folder name may have two, every other name one.',
    });
    expect(diagnostics[1]!.message).toContain('round brackets are not supported');
    expect(diagnostics[5]!.message).toContain('a + right after ] or } is not supported');
    // The config still holds what the file says.
    expect(config.ignore).toEqual(lists.ignore);

    const long = `${'a'.repeat(250)}.md`;
    expect(isIgnoredPage(config, long)).toBe(false);
    expect(effectiveSeverity(config, 'spelling/misspelled', long)).toBe('warning');
    expect(isIgnoredPage(config, 'docs/old/a.md')).toBe(true);
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/legacy/a.md')).toBe('off');
    expect(compiled).toEqual(['docs/old/**', 'docs/legacy/**']);
    // A pattern that is not compiled still stands for the page whose path is written exactly like it.
    expect(isIgnoredPage(config, '+(a|aa)b')).toBe(true);
  });

  it('keep a page with brackets in its path ignored, written with or without backslashes', () => {
    const { config, diagnostics } = parseChecksConfig(JSON.stringify({ version: 1, ignore: ['docs/notes (1).md', 'docs/notes \\(2\\).md', 'docs/older/**'] }));
    expect(diagnostics.map((d) => d.pointer)).toEqual(['/ignore/0']);
    expect(isIgnoredPage(config, 'docs/notes (1).md')).toBe(true);
    expect(isIgnoredPage(config, 'docs/notes (2).md')).toBe(true);
    expect(isIgnoredPage(config, 'docs/older/a/b.md')).toBe(true);
    expect(isIgnoredPage(config, 'docs/notes 1.md')).toBe(false);
    expect(compiled).toEqual(['docs/notes \\(2\\).md', 'docs/older/**']);
  });

  it('are named for a single pattern in "files" too', () => {
    const { diagnostics } = parseChecksConfig(JSON.stringify({ version: 1, overrides: [{ files: '*a*a*a*b', rules: { spelling: 'off' } }] }));
    expect(diagnostics.map((d) => [d.pointer, d.severity])).toEqual([['/overrides/0/files', 'warning']]);
  });
});
