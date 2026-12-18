/**
 * Which glob patterns of a repository's own settings the app takes (review round 3, R3-8).
 *
 * `.gitedit/checks.json` (`ignore`, `overrides[].files`) and `.gitedit/config.yml` (`include`, `exclude`) hold picomatch
 * globs, and in a repository somebody else wrote they are somebody else's text. picomatch makes a regular expression of
 * a glob, and a regular expression can take very long for one path: every `*` in a file or folder name multiplies the
 * work by the length of that name (four in one name take over a second for a name of 255 characters, five over a
 * minute), every `**` by the number of folders, and a group with a repeat such as `+(a|aa)` doubles it with every
 * character. That froze the worker that matched the pattern.
 *
 * {@link slowGlobReason} says which patterns are left out. What it lets through has, apart from `**`, at most two `*`
 * that can share one name, so a match stays in the range of a millisecond for the longest name a file system takes.
 * The patterns people write for documentation pass: every Markdown file at any depth, `docs/**`, `*.{png,jpg}`, a `*`
 * for each folder of a path, and the defaults of `include` and `exclude`.
 */

/** A glob longer than this is not taken. The entries the app writes itself (a page's path, escaped) stay far below. */
export const MAX_GLOB_LENGTH = 1024;
/** The most `**` that stand for folders (one at the very end is not counted: it takes whatever is left). */
const MAX_FOLDER_WILDCARDS = 2;
/** The most `*` in one file or folder name; only one name of a pattern may have that many, the others one. */
const MAX_NAME_WILDCARDS = 2;
/** The most paths the `{a,b}` groups of one pattern stand for (the product over its groups). */
const MAX_ALTERNATIVES = 32;

/**
 * Why `glob` (picomatch syntax) is not taken, as the end of a sentence that begins "This pattern is ignored: "; `null`
 * for a pattern that is fine. The reading of the pattern is the careful one wherever picomatch's and this one could
 * differ: a `*` in a set counts, and with a set or a `{}` group in the pattern the whole pattern counts as one name.
 */
export function slowGlobReason(glob: string): string | null {
  if (glob.length > MAX_GLOB_LENGTH) return 'it is longer than 1,024 characters';
  let oneName = false;
  let before = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '\\') {
      i++;
      before = '';
      continue;
    }
    if (c === '(' || c === ')') return 'round brackets are not supported (write \\( and \\) for brackets in a name)';
    if (c === '+' && (before === ']' || before === '}')) return 'a + right after ] or } is not supported (write \\+ for a plus sign in a name)';
    if (c === '{' || c === '[') oneName = true;
    before = c;
  }

  let folders = 0;
  let inName = 0;
  let fullNames = 0;
  let alternatives = 1;
  const groups: number[] = [];
  const endName = (): boolean => {
    if (inName > MAX_NAME_WILDCARDS) return false;
    if (inName === MAX_NAME_WILDCARDS) fullNames++;
    inName = 0;
    return fullNames <= 1;
  };
  const tooManyStars = oneName
    ? 'it has more than two * next to other characters, which is the most for a pattern with [ ] or { }'
    : 'it has too many *: one file or folder name may have two, every other name one';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '\\') i++;
    else if (c === '*') {
      let end = i + 1;
      while (glob[end] === '*') end++;
      const whole = (i === 0 || glob[i - 1] === '/') && (end === glob.length || glob[end] === '/');
      // A name that is one `*` matches in one way only, and so does `**` at the very end.
      if (!whole) inName++;
      if (end - i >= 2 && !(whole && end === glob.length)) folders++;
      i = end - 1;
    } else if (c === '/' && !oneName) {
      if (!endName()) return tooManyStars;
    } else if (c === '{') groups.push(1);
    else if (c === ',' && groups.length > 0) groups[groups.length - 1]!++;
    else if (c === '}' && groups.length > 0) alternatives *= groups.pop()!;
    if (alternatives > MAX_ALTERNATIVES) return 'its { } groups stand for more than 32 alternatives';
  }
  for (const group of groups) alternatives *= group;
  if (alternatives > MAX_ALTERNATIVES) return 'its { } groups stand for more than 32 alternatives';
  if (!endName()) return tooManyStars;
  if (folders > MAX_FOLDER_WILDCARDS) return 'it has more than two ** (one at the very end is not counted)';
  return null;
}
