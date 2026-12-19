/**
 * The limits of `.gitedit/config.yml` (P4 of the review of the round 3 fixes). The file is the repository's own and is
 * read without being asked, so what it can cost is bounded. This module imports nothing: the hosts read the size limit
 * from it without the rest of the config code.
 */

/**
 * The largest `.gitedit/config.yml` that is used: a megabyte, as for the two checks files. A larger one is neither
 * read past this size nor parsed: the defaults apply, with a diagnostic of severity `error`. (A real config has a few
 * hundred bytes. A megabyte takes the YAML parser between half a second and three seconds and up to 0.7 GB of memory,
 * depending on what it is made of; both grow with the size and not faster. A file of mistakes costs no more than one
 * without: the reader ends at the mistake after the hundredth, R3-16.)
 */
export const MAX_CONFIG_FILE_BYTES = 1024 * 1024;

/**
 * The most YAML errors of the file that become a diagnostic each: the first ones, then one diagnostic that says how
 * many are not listed, or the one error that is left itself. A megabyte holds a million mistakes, and the
 * diagnostics go to the window with the config. (The YAML reader stops at as many errors, `MAX_YAML_ERRORS` of
 * `@gitedit/markdown`, with one more that says so: that one is listed.)
 */
export const MAX_CONFIG_YAML_ERRORS = 100;

/**
 * The most notes (`info`: a key that no setting has) that are said about one config; one more then says how many
 * are not listed (as for `.gitedit/checks.json`). Under its megabyte the file can hold a hundred thousand such keys,
 * and what is said about the config goes to the window with it (R3-16). Its errors and warnings are bounded by the
 * settings there are and by {@link MAX_CONFIG_LIST_ENTRIES}.
 */
export const MAX_CONFIG_NOTES = 100;

/**
 * The most entries of a list of the file that are used (`include`, `exclude`, `spaces`, `pages.folderPageFiles`,
 * `git.protectedBranches`): every file of the repository is held against every entry of `include` and `exclude`, and
 * every folder against every entry of `folderPageFiles`. What is over the limit is left out, with a `warning`. An
 * entry counts by its place in the list, whether it is used or not.
 */
export const MAX_CONFIG_LIST_ENTRIES = 1000;

/** Whether `text` is longer than {@link MAX_CONFIG_FILE_BYTES} as UTF-8: such a config is not used. */
export function configFileTooLarge(text: string): boolean {
  // A UTF-16 unit is one to three bytes of UTF-8.
  if (text.length > MAX_CONFIG_FILE_BYTES) return true;
  if (text.length * 3 <= MAX_CONFIG_FILE_BYTES) return false;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // (the two halves of a pair are four bytes together: two each)
    bytes += c < 0x80 ? 1 : c < 0x800 || (c & 0xf800) === 0xd800 ? 2 : 3;
  }
  return bytes > MAX_CONFIG_FILE_BYTES;
}
