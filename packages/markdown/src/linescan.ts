/**
 * Scans of one line in linear time where a regular expression takes the square of the line's length (`/[ \t]+$/`
 * walks from every position inside a run of blanks to its end and fails there). The front matter scanner and the
 * title scanner read the start of every page of a repository, which is text somebody else may have written.
 *
 * Each function gives what its expression gave for every input, which `test/linescan.test.ts` holds against the
 * expressions themselves. `closesFence` is exported from the index for the editor's projection (`@gitedit/md-bridge`),
 * which tests the closing fence of a code block the same way; `trimEndBlank` stays internal.
 */

const SPACE = 0x20;
const TAB = 0x09;

/**
 * `s` without the spaces and tabs at its end: what `s.replace(/[ \t]+$/, '')` gives. Not `trimEnd()`, which also
 * takes line breaks, no-break spaces and the other white space of Unicode that a YAML value keeps.
 */
export function trimEndBlank(s: string): string {
  let end = s.length;
  while (end > 0) {
    const c = s.charCodeAt(end - 1);
    if (c !== SPACE && c !== TAB) break;
    end--;
  }
  return end === s.length ? s : s.slice(0, end);
}

/**
 * Whether `line` closes a code fence opened with `size` characters `char` (`` ` `` or `~`): up to three spaces, at
 * least `size` of `char`, then only spaces and tabs. What `^ {0,3}<char>{<size>,}[ \t]*$` tests, without an
 * expression that is built for every line inside a fence and holds the fence's length as a number.
 */
export function closesFence(line: string, char: string, size: number): boolean {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === SPACE) i++;
  const from = i;
  while (i < line.length && line[i] === char) i++;
  if (i - from < size) return false;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (c !== SPACE && c !== TAB) return false;
    i++;
  }
  return true;
}
