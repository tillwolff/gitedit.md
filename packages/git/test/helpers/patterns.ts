/**
 * Generated patterns and paths for the comparisons of the web engine's pattern matching with git's own
 * (`web-wildmatch.test.ts`, `web-ignore.test.ts`).
 */
import fc from 'fast-check';

/**
 * Before late 2025 git cut the plain start off a pattern before matching, so `**` right after a plain start that does
 * not end with a slash (`a**` and then `/b`) counted as folders. git fixed that. This is wider than what the engine
 * takes for such a pattern (`PathPattern.dependsOnGitVersion`): any `**` after a plain start, whatever follows it. The
 * comparison of `.gitignore`, which the engine reads in one way only, leaves these patterns out; the comparison of
 * `.gitattributes` does not, and so also shows that the engine's narrower rule is enough.
 */
export function dependsOnGitVersion(pattern: string): boolean {
  const p = pattern.startsWith('/') ? pattern.slice(1) : pattern;
  const plain = p.search(/[*?[\\]/);
  return plain > 0 && p[plain - 1] !== '/' && p.startsWith('**', plain);
}

const plain = ['a', 'b', 'c', 'A', 'B', '.', '-', '+', '(', ')', '{', '}', ',', '!', '^', ':', 'ä', ']', '1'];
const sets = ['[ab]', '[a-c]', '[!a]', '[^b-c]', '[]a]', '[a-]', '[A]', '[A-B]', '[[:digit:]]', '[[:upper:]]', '[[:alpha:]-]', '[\\]]', '[.-a]'];
const odd = ['[/]', '[!/]', '[a', '[[:nope:]]', '[[:a]', '[a\\', '\\a', '\\A', '\\+', '\\[', '\\\\', '\\/', '\\'];
// Any order of the parts, and patterns made of whole parts of a path, where `**` and `*` often stand alone.
const anyOrder = fc
  .array(fc.constantFrom(...plain, ...sets, ...odd, '*', '*', '**', '**', '***', '?', '?', '/', '/', '/'), { minLength: 1, maxLength: 7 })
  .map((parts) => parts.join(''));
const inName = fc.constantFrom('a', 'a', 'b', 'b', 'A', '.', '1', '(', '*', '*', '?', '**', ...sets, ...odd);
const folder = fc.oneof(
  { weight: 3, arbitrary: fc.array(inName, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('')) },
  { weight: 2, arbitrary: fc.constant('**') },
  { weight: 1, arbitrary: fc.constant('*') },
);
const byFolders = fc.tuple(fc.constantFrom('', '', '/'), fc.array(folder, { minLength: 1, maxLength: 4 })).map(([lead, folders]) => lead + folders.join('/'));
/** Patterns as `.gitattributes` and `.gitignore` take them, many of them odd, some that git versions read differently. */
export const anyPatternOfAnyGit = fc.oneof(anyOrder, byFolders, byFolders).filter((p) => !p.startsWith('#') && !p.startsWith('[attr]'));
/** The same without the ones git versions read differently. */
export const anyPattern = anyPatternOfAnyGit.filter((p) => !dependsOnGitVersion(p));
/** Patterns of the shape git versions read differently: a plain start, `**` right after it, then nothing or more folders. */
export const versionPattern = fc
  .tuple(
    fc.constantFrom('', '', '/', 'a/', '*/'),
    fc.array(fc.constantFrom('a', 'a', 'b', 'A', '.', '1'), { minLength: 1, maxLength: 2 }).map((parts) => parts.join('')),
    fc.constantFrom('**', '**', '***'),
    fc.constantFrom('', '', '/b', '/*', '/**/a', '/a/b', '\\/a', 'b/a'),
  )
  .map(([lead, start, stars, rest]) => `${lead}${start}${stars}${rest}`)
  .filter((p) => p.includes('/'));
const nameOf = (chars: readonly string[], maxLength: number) =>
  fc
    .array(fc.constantFrom(...chars), { minLength: 1, maxLength })
    .map((picked) => picked.join(''))
    .filter((n) => n !== '.' && n !== '..');
/** Paths of files: few characters and short names, which the patterns often match, and names with every plain character. */
export const anyPath = fc
  .oneof(
    fc.array(nameOf(['a', 'b', 'A', '.', '1', '('], 3), { minLength: 1, maxLength: 4 }),
    fc.array(nameOf(['a', 'b', 'c', 'A', 'B', '.', '-', '+', '(', ')', '{', '}', ',', '!', '^', 'ä', ']', '[', '1'], 4), { minLength: 1, maxLength: 4 }),
  )
  .map((names) => names.join('/'));
