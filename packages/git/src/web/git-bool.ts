/**
 * Whether git reads the value of a setting as true (`git_parse_maybe_bool`): `true`, `yes` and `on` in any case, and
 * every whole number but 0, written as git takes one (a sign, decimal or `0x…`, and `k`, `m` or `g` after it). A key
 * without a value is true as well; `parseGitConfig` hands that on as `true`. Everything else counts as false here: for
 * a value that is neither true nor false git stops with an error, and a folder with such a setting does not work in
 * git either.
 *
 * `core.ignorecase = 2` and `core.autocrlf = 1` are true for git, and were false for a reader that knew only the
 * words (P11 of the review of the round 3 fixes).
 */
export function gitTrue(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const text = value.trim();
  if (/^(?:true|yes|on)$/i.test(text)) return true;
  const number = /^[-+]?(?:0x([0-9a-f]+)|([0-9]+))[kmg]?$/i.exec(text);
  return number !== null && /[^0]/.test(number[1] ?? number[2] ?? '');
}
