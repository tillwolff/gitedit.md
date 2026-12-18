import { describe, expect, it } from 'vitest';
import { MAX_GLOB_LENGTH, slowGlobReason } from '../src/index';

/** Which globs of a repository's settings are taken (review round 3, R3-8); `packages/checks/test/glob-time.test.ts` times them. */
describe('slowGlobReason', () => {
  it.each([
    '**/*.md',
    '**/*.drawio*',
    '**/node_modules/**',
    'docs/**',
    'docs/_generated/**',
    'docs/*/img/**',
    '*/*/*/*.md',
    '**/_*/**/*.md',
    '**/*.test.*',
    '**/node_modules/**/test/**',
    '*.{png,jpg,jpeg,gif,svg,webp,avif,bmp,ico}',
    '{docs,guides}/**/*.{md,mdx}',
    '[Dd]ocs/**/*.md',
    '!docs/**',
    'docs/**.md',
    'notes \\(1\\).md',
    'a\\+b/\\*.md',
    'docs/a+b.md',
    '?*.md',
    '**',
    '*',
    'a'.repeat(MAX_GLOB_LENGTH),
  ])('takes %s', (glob) => {
    expect(slowGlobReason(glob)).toBeNull();
  });

  it.each([
    // Two `*` may share one name, in one name of the pattern.
    ['*a*a*b', 'too many *'],
    ['docs/*-*-*.md', 'too many *'],
    ['*a*b/*a*b', 'too many *'],
    ['**/*a*b/**/*a*b', 'too many *'],
    // With a set or a group, the whole pattern counts as one name.
    ['*a[/a]*a[/a]*b', 'more than two *'],
    ['{*a,*b}*c', 'more than two *'],
    ['*a/[ab]*/*b', 'more than two *'],
    // `**` next to other characters counts both ways.
    ['a**b**c**d', 'too many *'],
    ['**/a/**/b/**/c', 'more than two **'],
    ['a**/b**/c**/d', 'more than two **'],
    // Groups and repeats.
    ['+(a|aa)b', 'round brackets'],
    ['(a|aa)+b', 'round brackets'],
    ['!(a)', 'round brackets'],
    ['notes (1).md', 'round brackets'],
    ['[a\\]](', 'round brackets'],
    ['[ab]+.md', 'a + right after'],
    ['{a,aa}+b', 'a + right after'],
    ['{a,a}{a,a}{a,a}{a,a}{a,a}{a,a}', 'more than 32 alternatives'],
    ['{a,{a,{a,{a,{a,{a,a}}}}}}{a,a,a,a,a}', 'more than 32 alternatives'],
    [`${'{a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a,a'}`, 'more than 32 alternatives'],
    ['a'.repeat(MAX_GLOB_LENGTH + 1), 'longer than'],
  ])('does not take %s', (glob, reason) => {
    expect(slowGlobReason(glob)).toContain(reason);
  });

  it('reads a backslash as picomatch does: the next character is a plain one', () => {
    expect(slowGlobReason('\\(a\\)\\*\\*\\*\\*')).toBeNull();
    // An escaped backslash escapes nothing.
    expect(slowGlobReason('\\\\(a)')).toContain('round brackets');
    expect(slowGlobReason('\\\\*a*a*b')).toContain('too many *');
    expect(slowGlobReason('a\\')).toBeNull();
  });
});
