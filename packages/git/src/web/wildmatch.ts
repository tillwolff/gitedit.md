/**
 * git's pattern matching for `.gitattributes` (`wildmatch.c`), in a time that only grows with the length of the pattern
 * times the length of the path (review round 3, R3-8).
 *
 * The patterns of a repository's `.gitattributes` are somebody else's text. A regular expression made from one (what
 * picomatch does) can take minutes for a single file name where the pattern has several `*` in one name, and without
 * end where it has a group such as `(a|aa)+`, which freezes the worker that holds the repository. Such an expression
 * also reads `(`, `+`, `{` and `[[:digit:]]` in its own way, where git takes the first three as plain characters, and
 * counts characters where git counts bytes: a rule such as `secret(s)/* filter=git-crypt` then did not match the files
 * git encrypts.
 *
 * Here a pattern becomes a list of steps (a byte, a set of bytes, or a run of bytes for `*`), and a path is matched by
 * walking it once while keeping the set of steps it may be at. No step is tried twice for the same byte, so a match
 * takes at most `steps × bytes` operations whatever the pattern is.
 *
 * What git does and this follows (checked against `git check-attr` in `test/web-wildmatch.test.ts`):
 * - Bytes of the UTF-8 text, not characters: `?` is one byte, a set holds bytes.
 * - With `pathname` (a pattern with a `/`): `*`, `?` and a set never match `/`; `**` as a whole part of the path
 *   matches any number of folders (`**` with a slash after it also none); `**` next to anything else is a `*`.
 * - Without (a pattern for the file name alone): `*` and `**` match anything.
 * - Sets: `[abc]`, ranges, `[!a]` or `[^a]`, `]` first is a member, `\` escapes, POSIX classes (`[[:digit:]]`). A set
 *   that does not end, an unknown class and a `\` at the very end never match.
 * - `ignoreCase` (`core.ignorecase`): ASCII letters only. git lowers the path's byte and the pattern's plain letters,
 *   but not an escaped letter or a single letter in a set, so `\A` and `[A]` then match nothing; ranges also take the
 *   upper-case form of the byte.
 *
 * One difference to older git: there a pattern such as `a**` followed by `/b` read its `**` as folders, because git cut
 * the plain start `a` off the pattern first. This follows git's fix of late 2025 (`match_pathname(): give fnmatch one
 * char of prefix context`).
 */

const SLASH = 0x2f;
const STAR = 0x2a;
const QUESTION = 0x3f;
const BACKSLASH = 0x5c;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const BANG = 0x21;
const CARET = 0x5e;
const DASH = 0x2d;
const COLON = 0x3a;

const isUpper = (c: number) => c >= 0x41 && c <= 0x5a;
const isLower = (c: number) => c >= 0x61 && c <= 0x7a;
const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isAlpha = (c: number) => isUpper(c) || isLower(c);
const isAlnum = (c: number) => isAlpha(c) || isDigit(c);
/** git's own `isspace`: space, tab, line feed, carriage return. */
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isPrint = (c: number) => c >= 0x20 && c <= 0x7e;

/** The POSIX classes of `wildmatch.c`, with git's own character tables (ASCII only). */
const POSIX_CLASSES: ReadonlyMap<string, (c: number, ignoreCase: boolean) => boolean> = new Map<string, (c: number, ignoreCase: boolean) => boolean>([
  ['alnum', isAlnum],
  ['alpha', isAlpha],
  ['blank', (c) => c === 0x20 || c === 0x09],
  ['cntrl', (c) => c < 0x20 || c === 0x7f],
  ['digit', isDigit],
  ['graph', (c) => isPrint(c) && !isSpace(c)],
  ['lower', isLower],
  ['print', isPrint],
  ['punct', (c) => isPrint(c) && !isAlnum(c) && c !== 0x20],
  ['space', isSpace],
  ['upper', (c, ignoreCase) => isUpper(c) || (ignoreCase && isLower(c))],
  ['xdigit', (c) => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66)],
]);

const ALL = new Uint8Array(256).fill(1);
const NOT_SLASH = new Uint8Array(256).fill(1);
NOT_SLASH[SLASH] = 0;
const NONE = new Uint8Array(256);

/**
 * The bytes the set that opens at `p[at]` takes, and where the pattern goes on; `null` where git gives up on the whole
 * pattern (the set does not end, or names a class git does not know). A line-by-line reading of the `[` case of
 * `dowild`, for every byte at once.
 */
function readSet(p: Uint8Array, at: number, o: { readonly pathname: boolean; readonly ignoreCase: boolean }): { set: Uint8Array; next: number } | null {
  const byte = (i: number) => p[i] ?? 0;
  const matched = new Uint8Array(256);
  let k = at + 1;
  let ch = byte(k);
  if (ch === CARET) ch = BANG;
  const negated = ch === BANG;
  if (negated) ch = byte(++k);
  let prev = 0;
  do {
    if (ch === 0) return null;
    if (ch === BACKSLASH) {
      ch = byte(++k);
      if (ch === 0) return null;
      matched[ch] = 1;
    } else if (ch === DASH && prev !== 0 && byte(k + 1) !== 0 && byte(k + 1) !== CLOSE) {
      ch = byte(++k);
      if (ch === BACKSLASH) {
        ch = byte(++k);
        if (ch === 0) return null;
      }
      for (let t = prev; t <= ch; t++) matched[t] = 1;
      // git also asks for the upper-case form of a lower-case byte.
      if (o.ignoreCase) for (let t = 0x61; t <= 0x7a; t++) if (t - 0x20 >= prev && t - 0x20 <= ch) matched[t] = 1;
      ch = 0;
    } else if (ch === OPEN && byte(k + 1) === COLON) {
      const start = k + 2;
      k = start;
      while (byte(k) !== 0 && byte(k) !== CLOSE) k++;
      if (byte(k) === 0) return null;
      const length = k - start - 1;
      if (length < 0 || byte(k - 1) !== COLON) {
        // No `:]`: an ordinary `[` in the set, and the set goes on after it.
        k = start - 2;
        ch = OPEN;
        matched[OPEN] = 1;
      } else {
        const test = length <= 6 ? POSIX_CLASSES.get(String.fromCharCode(...p.subarray(start, start + length))) : undefined;
        if (!test) return null;
        for (let t = 0; t < 256; t++) if (test(t, o.ignoreCase)) matched[t] = 1;
        ch = 0;
      }
    } else matched[ch] = 1;
    prev = ch;
    ch = byte(++k);
  } while (ch !== CLOSE);
  const set = new Uint8Array(256);
  for (let t = 0; t < 256; t++) set[t] = (matched[t] === 1) !== negated && !(o.pathname && t === SLASH) ? 1 : 0;
  return { set, next: k + 1 };
}

const NEVER = (): boolean => false;

/**
 * A matcher for one pattern, both as UTF-8 bytes. `pathname`: the pattern is for a path (`/` is special, git's
 * `WM_PATHNAME`); without it the pattern is for a file name. `ignoreCase`: git's `core.ignorecase`.
 */
export function compileWildmatch(pattern: Uint8Array, o: { readonly pathname: boolean; readonly ignoreCase: boolean }): (text: Uint8Array) => boolean {
  // A NUL ends a pattern in git (a C string).
  const nul = pattern.indexOf(0);
  const p = nul === -1 ? pattern : pattern.subarray(0, nul);
  /** For each step the byte it takes, or -1 where `sets` has the bytes. */
  const bytes: number[] = [];
  const sets: (Uint8Array | null)[] = [];
  /** 1 where the step takes any number of bytes of its set (a `*`). */
  const stars: number[] = [];
  // A step that takes no byte and goes on in two places, the next step and this one; 0: an ordinary step.
  const forks: number[] = [];
  const push = (byte: number, set: Uint8Array | null, star: boolean) => {
    bytes.push(byte);
    sets.push(set);
    stars.push(star ? 1 : 0);
    forks.push(0);
  };
  for (let i = 0; i < p.length;) {
    const c = p[i]!;
    if (c === BACKSLASH) {
      if (i + 1 >= p.length) return NEVER;
      push(p[i + 1]!, null, false);
      i += 2;
    } else if (c === QUESTION) {
      push(-1, o.pathname ? NOT_SLASH : ALL, false);
      i++;
    } else if (c === STAR) {
      let end = i + 1;
      while (p[end] === STAR) end++;
      let slashes = !o.pathname;
      if (
        o.pathname &&
        end - i >= 2 &&
        (i === 0 || p[i - 1] === SLASH) &&
        (end === p.length || p[end] === SLASH || (p[end] === BACKSLASH && p[end + 1] === SLASH))
      ) {
        if (p[end] === SLASH) {
          // `**/`: either no folder at all (on to what follows the slash), or anything and then a slash.
          push(-1, NONE, false);
          forks[forks.length - 1] = bytes.length + 2;
          push(-1, ALL, true);
          push(SLASH, null, false);
          i = end + 1;
          continue;
        }
        slashes = true;
      }
      push(-1, slashes ? ALL : NOT_SLASH, true);
      i = end;
    } else if (c === OPEN) {
      const set = readSet(p, i, o);
      if (!set) return NEVER;
      push(-1, set.set, false);
      i = set.next;
    } else {
      push(o.ignoreCase && isUpper(c) ? c + 0x20 : c, null, false);
      i++;
    }
  }

  const n = bytes.length;
  /** Adds the steps reachable without a byte from the ones set in `at[from..to]`; returns the last one set. */
  const close = (at: Uint8Array, from: number, to: number): number => {
    for (let i = from; i <= to && i < n; i++) {
      if (at[i] !== 1) continue;
      const fork = forks[i]!;
      if (stars[i] === 1 || fork !== 0) {
        at[i + 1] = 1;
        if (i + 1 > to) to = i + 1;
      }
      if (fork !== 0) {
        at[fork] = 1;
        if (fork > to) to = fork;
      }
    }
    return to;
  };
  return (text) => {
    // `now[i]`: the pattern up to step `i` matches the text read so far; step `n` is the end of the pattern.
    let now = new Uint8Array(n + 1);
    let then = new Uint8Array(n + 1);
    now[0] = 1;
    let first = 0;
    let last = close(now, 0, 0);
    for (let x = 0; x < text.length; x++) {
      let t = text[x]!;
      if (o.ignoreCase && isUpper(t)) t += 0x20;
      let nextFirst = -1;
      let nextLast = -1;
      for (let i = first; i <= last; i++) {
        if (now[i] !== 1) continue;
        now[i] = 0;
        if (i === n) break;
        const byte = bytes[i]!;
        if (byte >= 0 ? byte !== t : sets[i]![t] !== 1) continue;
        const to = stars[i] === 1 ? i : i + 1;
        then[to] = 1;
        if (nextFirst === -1) nextFirst = to;
        nextLast = to;
      }
      if (nextFirst === -1) return false;
      first = nextFirst;
      last = close(then, nextFirst, nextLast);
      [now, then] = [then, now];
    }
    return now[n] === 1;
  };
}
