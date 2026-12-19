/**
 * Small string helpers that replace trailing-run regular expressions such as `/\/+$/`: an unanchored pattern like that
 * is tried at every start position, so a long run of the character that is not at the end takes quadratic time
 * (CodeQL `js/polynomial-redos`). These scan from the end once.
 */

/** `s` without the run of characters from `chars` at its end (`trimTrailing('a//', '/')` is `'a'`). */
export function trimTrailing(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** `s` without trailing `/` and `\` (host path separators). */
export function trimTrailingSeparators(s: string): string {
  return trimTrailing(s, '/\\');
}
