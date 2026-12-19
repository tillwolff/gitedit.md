/**
 * Scans of one line that stand where a regular expression took the square of the line's length (R3-14). The front
 * matter scanner and the title scanner read the start of every page of a repository, which is text somebody else
 * may have written: one value of 64,000 spaces between two letters took 3 s with `/[ \t]+$/`, because from every
 * position inside the run the expression walks to the end of the run and fails there.
 *
 * Internal to this package (not exported from its index); each function gives what its expression gave for every
 * input, which `test/linescan.test.ts` holds against the expressions themselves.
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
