import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFilter, resolveConfigText } from '../src/index';

/**
 * `include` and `exclude` globs of `.gitedit/config.yml` that could take minutes to match (review round 3, R3-8) are
 * not compiled: they froze the workspace worker, and with it the page tree, for anyone who opened the repository.
 * picomatch is watched here, and a pattern of this file's `SLOW` list is never matched for real, so that a mistake
 * shows as a failed test and not as one that never ends.
 */

const { compiled, SLOW } = vi.hoisted(() => ({
  compiled: [] as string[],
  SLOW: ['*a*a*a*a*a*a*a*a*b', '+(a|aa)b', '**/a/**/a/**/a/**/a/**/b', '[ab]+.md'],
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

const yamlList = (globs: readonly string[]) => `[${globs.map((g) => JSON.stringify(g)).join(', ')}]`;

describe('include and exclude globs that could take minutes (R3-8)', () => {
  it('are not compiled, and the config says so', () => {
    const config = resolveConfigText(`version: 1\ninclude: ${yamlList(['**/*.md', ...SLOW])}\nexclude: ${yamlList([...SLOW, 'drafts/**', 'old (2019).md'])}\n`);
    expect(config.diagnostics.map((d) => [d.pointer, d.severity])).toEqual([
      ...SLOW.map((_, i) => [`/include/${i + 1}`, 'warning']),
      ...SLOW.map((_, i) => [`/exclude/${i}`, 'warning']),
      ['/exclude/5', 'warning'],
    ]);
    expect(config.diagnostics[0]!.message).toBe(
      'Not used as a pattern, only as a path written exactly like this: it has too many *: one file or folder name may have two, every other name one.',
    );
    // The config still holds what the file says.
    expect(config.repo.exclude).toEqual([...SLOW, 'drafts/**', 'old (2019).md']);

    const isTreeFile = createFileFilter(config);
    expect(compiled.toSorted()).toEqual(['**/*.md', 'drafts/**']);
    expect(isTreeFile(`${'a'.repeat(250)}.md`)).toBe(true);
    expect(isTreeFile(`${'a/'.repeat(100)}b.md`)).toBe(true);
    expect(isTreeFile('drafts/a.md')).toBe(false);
    // A pattern that is not compiled still stands for the file whose path is written exactly like it.
    expect(isTreeFile('old (2019).md')).toBe(false);
    expect(isTreeFile('old 2019.md')).toBe(true);
  });

  it('leave the defaults and ordinary patterns as they were', () => {
    const config = resolveConfigText('version: 1\nexclude: ["**/node_modules/**", "docs/_drafts/**", "*.{tmp,bak}.md"]\n');
    expect(config.diagnostics).toEqual([]);
    const isTreeFile = createFileFilter(config);
    expect(compiled.toSorted()).toEqual(['**/*.drawio*', '**/*.md', '**/node_modules/**', '*.{tmp,bak}.md', 'docs/_drafts/**']);
    expect(isTreeFile('docs/a.md')).toBe(true);
    expect(isTreeFile('docs/_drafts/a.md')).toBe(false);
    expect(isTreeFile('x/node_modules/y/a.md')).toBe(false);
    expect(isTreeFile('a.tmp.md')).toBe(false);
  });
});
