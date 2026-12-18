/**
 * git's pattern matching for `.gitattributes` and `.gitignore` (`wildmatch.c`), in a time that only grows with the
 * length of the pattern times the length of the path (review round 3, R3-8).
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
 * takes at most `steps × bytes` operations whatever the pattern is, and a step can be reached only by the bytes read so
 * far, so also at most about `bytes × bytes`.
 *
 * What a pattern costs to keep (the review of the round 3 fixes, P5): five bytes for each step, and 32 bytes for each
 * different set (`[...]`, one bit for each byte value; equal sets of a pattern share one). A run of `**` parts
 * (`**` and a slash, again and again) is one such part: it matches the same paths, and the steps no longer grow with
 * the run. A match allocates nothing: the two lists of steps a path may be at are shared by every matcher (a pattern
 * of more than {@link SHARED_STEPS} steps, which the readers of `.gitignore` and `.gitattributes` never compile, keeps a
 * pair of its own).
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
 * One difference to older git is not here but one level up, where git compares the plain start of a pattern before it
 * calls this (`path-pattern.ts`): there a pattern such as `a**` followed by `/b` read its `**` as folders, because git
 * cut the plain start `a` off the pattern first. This function reads the pattern it is given as a whole.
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

/** What a step takes: a byte value below 256, one of these, or `SET` plus the number of the pattern's set. */
const ANY = 256;
const NOT_SLASH = 257;
/** No byte at all: the step before a `**` part, which goes on without one in two places. */
const NOTHING = 258;
const SET = 512;

/** The step takes any number of the bytes it takes (a `*`). */
const STAR_STEP = 1;
/** The step goes on, without a byte, at the next step and three steps on (past a `**` part). */
const FORK_STEP = 2;

/** One bit for each byte value, in eight words: the set read last by {@link readSet}. */
const bits = new Uint32Array(8);
const setBit = (c: number) => {
  bits[c >>> 5]! |= 1 << (c & 31);
};

/**
 * Reads the set that opens at `p[at]` into {@link bits} and returns where the pattern goes on; -1 where git gives up
 * on the whole pattern (the set does not end, or names a class git does not know). A line-by-line reading of the `[`
 * case of `dowild`, for every byte at once.
 */
function readSet(p: Uint8Array, at: number, o: { readonly pathname: boolean; readonly ignoreCase: boolean }): number {
  const byte = (i: number) => p[i] ?? 0;
  bits.fill(0);
  let k = at + 1;
  let ch = byte(k);
  if (ch === CARET) ch = BANG;
  const negated = ch === BANG;
  if (negated) ch = byte(++k);
  let prev = 0;
  do {
    if (ch === 0) return -1;
    if (ch === BACKSLASH) {
      ch = byte(++k);
      if (ch === 0) return -1;
      setBit(ch);
    } else if (ch === DASH && prev !== 0 && byte(k + 1) !== 0 && byte(k + 1) !== CLOSE) {
      ch = byte(++k);
      if (ch === BACKSLASH) {
        ch = byte(++k);
        if (ch === 0) return -1;
      }
      for (let t = prev; t <= ch; t++) setBit(t);
      // git also asks for the upper-case form of a lower-case byte.
      if (o.ignoreCase) for (let t = 0x61; t <= 0x7a; t++) if (t - 0x20 >= prev && t - 0x20 <= ch) setBit(t);
      ch = 0;
    } else if (ch === OPEN && byte(k + 1) === COLON) {
      const start = k + 2;
      k = start;
      while (byte(k) !== 0 && byte(k) !== CLOSE) k++;
      if (byte(k) === 0) return -1;
      const length = k - start - 1;
      if (length < 0 || byte(k - 1) !== COLON) {
        // No `:]`: an ordinary `[` in the set, and the set goes on after it.
        k = start - 2;
        ch = OPEN;
        setBit(OPEN);
      } else {
        const test = length <= 6 ? POSIX_CLASSES.get(String.fromCharCode(...p.subarray(start, start + length))) : undefined;
        if (!test) return -1;
        for (let t = 0; t < 256; t++) if (test(t, o.ignoreCase)) setBit(t);
        ch = 0;
      }
    } else setBit(ch);
    prev = ch;
    ch = byte(++k);
  } while (ch !== CLOSE);
  if (negated) for (let w = 0; w < 8; w++) bits[w] = ~bits[w]!;
  if (o.pathname) bits[SLASH >>> 5]! &= ~(1 << (SLASH & 31));
  return k + 1;
}

/** A compiled pattern: its steps, and the sets some of them take a byte from. */
interface Steps {
  readonly count: number;
  /** For each step what it takes: a byte, {@link ANY}, {@link NOT_SLASH}, {@link NOTHING} or {@link SET} plus a set's number. */
  readonly takes: Int32Array;
  /** For each step {@link STAR_STEP}, {@link FORK_STEP} or 0. */
  readonly kinds: Uint8Array;
  /** Eight words for each set: one bit for each byte value. */
  readonly sets: Uint32Array;
  readonly ignoreCase: boolean;
}

/**
 * The longest pattern, in steps, that is matched with the two lists every matcher shares: no line the readers of
 * `.gitignore` (4,096 bytes) and `.gitattributes` (2,047) compile has more, since no step is shorter than a byte.
 */
export const SHARED_STEPS = 4096;
const sharedNow = new Uint8Array(SHARED_STEPS + 1);
const sharedThen = new Uint8Array(SHARED_STEPS + 1);

function compile(p: Uint8Array, o: { readonly pathname: boolean; readonly ignoreCase: boolean }): Steps | null {
  // No step takes less than one byte of the pattern (a `**` part: three steps of three bytes).
  const takes = new Int32Array(p.length);
  const kinds = new Uint8Array(p.length);
  const words: number[] = [];
  /** The sets read so far by their bits: equal ones share their eight words. */
  let known: Map<string, number> | null = null;
  let n = 0;
  for (let i = 0; i < p.length;) {
    const c = p[i]!;
    if (c === BACKSLASH) {
      if (i + 1 >= p.length) return null;
      takes[n++] = p[i + 1]!;
      i += 2;
    } else if (c === QUESTION) {
      takes[n++] = o.pathname ? NOT_SLASH : ANY;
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
          takes[n] = NOTHING;
          kinds[n++] = FORK_STEP;
          takes[n] = ANY;
          kinds[n++] = STAR_STEP;
          takes[n++] = SLASH;
          i = end + 1;
          // The same part again matches nothing more ("any folders" twice is "any folders"): a run of them is one.
          for (;;) {
            let stars = i;
            while (p[stars] === STAR) stars++;
            if (stars - i < 2 || p[stars] !== SLASH) break;
            i = stars + 1;
          }
          continue;
        }
        slashes = true;
      }
      takes[n] = slashes ? ANY : NOT_SLASH;
      kinds[n++] = STAR_STEP;
      i = end;
    } else if (c === OPEN) {
      const next = readSet(p, i, o);
      if (next === -1) return null;
      const key = bits.join(',');
      let set = (known ??= new Map()).get(key);
      if (set === undefined) {
        set = words.length >>> 3;
        known.set(key, set);
        for (let w = 0; w < 8; w++) words.push(bits[w]!);
      }
      takes[n++] = SET + set;
      i = next;
    } else {
      takes[n++] = o.ignoreCase && isUpper(c) ? c + 0x20 : c;
      i++;
    }
  }
  return { count: n, takes: takes.slice(0, n), kinds: kinds.slice(0, n), sets: Uint32Array.from(words), ignoreCase: o.ignoreCase };
}

/** Adds the steps reachable without a byte from the ones set in `at[from..to]`; returns the last one set. */
function close(s: Steps, at: Uint8Array, from: number, to: number): number {
  const { kinds, count } = s;
  for (let i = from; i <= to && i < count; i++) {
    if (at[i] !== 1) continue;
    const kind = kinds[i]!;
    if (kind === 0) continue;
    at[i + 1] = 1;
    if (i + 1 > to) to = i + 1;
    if (kind === FORK_STEP) {
      at[i + 3] = 1;
      if (i + 3 > to) to = i + 3;
    }
  }
  return to;
}

/** Whether the steps match `text` from `from` to its end. The two lists are empty before and after. */
function run(s: Steps, now: Uint8Array, then: Uint8Array, text: Uint8Array, from: number): boolean {
  const { count, takes, kinds, sets, ignoreCase } = s;
  // `now[i]`: the pattern up to step `i` matches the text read so far; step `count` is the end of the pattern.
  now[0] = 1;
  let first = 0;
  let last = close(s, now, 0, 0);
  for (let x = from; x < text.length; x++) {
    let t = text[x]!;
    if (ignoreCase && isUpper(t)) t += 0x20;
    let nextFirst = -1;
    let nextLast = -1;
    for (let i = first; i <= last; i++) {
      if (now[i] !== 1) continue;
      now[i] = 0;
      if (i === count) break;
      const take = takes[i]!;
      if (take < 256) {
        if (take !== t) continue;
      } else if (take === NOT_SLASH) {
        if (t === SLASH) continue;
      } else if (take !== ANY) {
        if (take < SET || ((sets[((take - SET) << 3) + (t >>> 5)]! >>> (t & 31)) & 1) === 0) continue;
      }
      const to = kinds[i] === STAR_STEP ? i : i + 1;
      then[to] = 1;
      if (nextFirst === -1) nextFirst = to;
      nextLast = to;
    }
    if (nextFirst === -1) return false;
    first = nextFirst;
    last = close(s, then, nextFirst, nextLast);
    const swap = now;
    now = then;
    then = swap;
  }
  const matched = now[count] === 1;
  for (let i = first; i <= last; i++) now[i] = 0;
  return matched;
}

/** Whether a compiled pattern matches `text` from the byte at `from` (default: the start) to its end. */
export type Wildmatch = (text: Uint8Array, from?: number) => boolean;

const NEVER: Wildmatch = () => false;

/**
 * A matcher for one pattern, both as UTF-8 bytes. `pathname`: the pattern is for a path (`/` is special, git's
 * `WM_PATHNAME`); without it the pattern is for a file name. `ignoreCase`: git's `core.ignorecase`.
 */
export function compileWildmatch(pattern: Uint8Array, o: { readonly pathname: boolean; readonly ignoreCase: boolean }): Wildmatch {
  // A NUL ends a pattern in git (a C string).
  const nul = pattern.indexOf(0);
  const steps = compile(nul === -1 ? pattern : pattern.subarray(0, nul), o);
  if (!steps) return NEVER;
  if (steps.count <= SHARED_STEPS) return (text, from = 0) => run(steps, sharedNow, sharedThen, text, from);
  let own: [Uint8Array, Uint8Array] | null = null;
  return (text, from = 0) => {
    own ??= [new Uint8Array(steps.count + 1), new Uint8Array(steps.count + 1)];
    return run(steps, own[0], own[1], text, from);
  };
}
