/**
 * The globs of a repository's own settings, matched in bounded time (review round 3, R3-8). What a glob means is
 * written down in the comment below this one.
 *
 * `.gitedit/checks.json` (`ignore`, `overrides[].files`) and `.gitedit/config.yml` (`include`, `exclude`) hold globs,
 * and in a repository somebody else wrote they are somebody else's text. They used to go to picomatch, which makes a
 * regular expression of a glob: several `*` in one name took minutes for one path, a glob ending in four backslashes
 * never finished compiling, and `++` became a repeat. No list of "slow shapes" can be complete for a parser we do not
 * control, so no text of a repository file reaches picomatch any more.
 *
 * Here a glob becomes a list of steps (a character, a set, a `*`, a fork for `{a,b}`), and a path is matched by walking
 * it once while keeping the set of steps it may be at. No step is entered twice for the same character of the path, and
 * a glob has at most two steps per character of its own, so a match takes a number of operations that is bounded by
 * `glob length × path length` whatever the glob is: no regular expression, no recursion, no going back over the path,
 * and `{}` groups are forks of the machine, never expanded into a list of strings.
 *
 * Two limits follow from that, and nothing else is refused: one glob has at most {@link MAX_GLOB_LENGTH} characters,
 * and the patterns of one file have at most {@link MAX_GLOB_CHARACTERS} characters together ({@link GlobBudget}).
 * A glob over either limit still matches the path written exactly like it, and the settings say so.
 */

// What a glob means
// =================
//
// The same as in picomatch 4.0.7 with `{ dot: true, windows: false }` for everything in this list (compared pair by
// pair in `packages/checks/test/glob-picomatch.test.ts`; every rule has a row in `test/glob.test.ts`). Paths are
// repository paths: names joined by `/`, none of them empty, `.` or `..`. Matching is case-sensitive and counts UTF-16
// units (`?` and a set take one unit).
//
// - A character stands for itself. That holds for all punctuation without a role below: `+ ( ) | ^ $ . @ # ~ , = "`.
// - `/` separates names. `?` is one character, `*` any number of characters (also none); neither takes a `/`. Names
//   that begin with a dot are matched like every other name.
// - `**` as a whole part of the path stands for folders: `**` alone matches every path, `**/x` matches `x` in the root
//   and in every folder, `x/**` matches everything in `x` and also the path `x` itself, `x/**/y` matches `x/y` and
//   `x/a/b/y`. Several such parts in a row count once. Two exceptions picomatch has: after a name that ends in `*` the
//   path itself is not matched (`*/**` matches no file in the root), nor is it for a pattern that begins with `/`.
// - `**` next to other characters is a `*` (`docs/**.md` is `docs/*.md`), and so are three or more stars. One
//   exception, which is also how GitHub's path filters read it: a pattern that is only `**` and endings of letters,
//   digits and `_` (`**.md`, `**.d.ts`) matches in every folder.
// - `[abc]` is one character of the set, `[a-z]` of a range, `[^abc]` and `[!abc]` one character that is not in the
//   set (and not `/`). A `]` right after the opening is a member, `\` takes the next character as a member, and
//   `[:alpha:]` and the other POSIX classes are known inside a set. A set that only lists characters also matches its
//   own text, so `[id].md` matches the file `[id].md` as well as `i.md` and `d.md`. A `[` without a `]` after it is a
//   plain character.
// - `{a,b}` is a choice between alternatives; they may be empty and hold `/`, `*` and further groups. Each alternative
//   is read like a pattern of its own: `**` at its start or end stands for folders as it does at the start or end of a
//   pattern. Braces without a comma, and a `{` that is never closed, are plain characters.
// - `\` takes the next character as it is written (`\*`, `\[`, `\{`, `\(`, `\!`). At the very end it is a backslash.
// - A leading `!` turns the answer around (two cancel each other). A leading `./` is dropped, also after the `!`.
// - A path written exactly like the glob always matches it, and the empty path matches nothing.
//
// Where this differs from picomatch, on purpose
// =============================================
//
// picomatch handed parts of a glob to the regular expression unchanged. That was never documented here, and it is
// where the freezes came from, so these are read as the list above says:
//
// - Round brackets and `|` are plain characters: `docs/Guide (old)/**` matches that folder (picomatch read `(old)` as
//   a group and matched `docs/Guide old`). picomatch also took `(a|b)`, `?(a)`, `*(a)`, `+(a)`, `@(a)` and `!(a)` as
//   groups; a glob with such a shape is matched as written, and `globWarning` says so.
// - `+` is a plain character everywhere (picomatch: a repeat after `]`, `}` or `)`, and in `++` where the glob has
//   no `/`); so are `$`, `^` and `|` (picomatch: plain alone, but `$$` was the end of the path and `x/a|b` matched
//   `x/a` and `b`) and a `"` (picomatch: quotes around plain text, left out).
// - `\` before a letter or digit is that letter or digit, and `globWarning` says so (picomatch: `\d` was any digit,
//   `\b` a word boundary, and in the desktop app on Windows a `\` in `config.yml` separated folders). A `\` at the
//   end is a backslash (picomatch: did not finish, or matched nothing) and two `\` are always one backslash
//   (picomatch: three or more in a row were one, two or none, depending on what stood around them). `\/` is a `/`
//   wherever it stands (picomatch: not after `**`).
// - `[!a]` is "not a" as in every shell (picomatch: `!` or `a`). A negated set never takes a `/` (picomatch: it did
//   with a POSIX class in it). A range that runs backwards (`[z-a]`) is empty, and a `[` whose `]` never closes the
//   set is a plain character (picomatch: the whole glob then matched nothing, or something else).
// - A `{` that is never closed is a plain character (picomatch: the whole glob matched nothing), and `{a..c}` is the
//   text `a..c` (picomatch: a range).
// - In a `{}` group, `**` follows the rule above. picomatch read `{**/a,b}` without the root (`a` did not match),
//   `{a/**,b}` without `a` itself, `**{a,b}` as folders, and let the part after `/**/` be empty (`a/**/{b,}` matched
//   `a`); a `*` after a dot in a group wanted one more character there (`{a.*,b}` did not match `a.`).
// - `*.*` and `**/*.*` match a name that ends in a dot (picomatch: only in other patterns, such as `x/*.*`), and
//   `!**.md` reads its `**` like `**.md` does (picomatch: as a `*`).
// - A glob with three or more `*` in a row or with a POSIX class is read like every other (picomatch then put plain
//   text of the glob into its regular expression as it was: the `.` of `x.[[:alpha:]]` matched any character).
// - `**` and a negated glob match paths with a line break in them (picomatch: never).
// - Only paths as described above are compared. For a `/` at the end of a path, an empty name or a name `.` or `..`
//   picomatch has rules of its own; here they are characters like the others.

/** A glob longer than this is not read as a pattern. The entries the app writes itself (a page's path, escaped) stay far below. */
export const MAX_GLOB_LENGTH = 1024;

/**
 * The characters the patterns of one settings file may have together: what a new {@link GlobBudget} starts with. A
 * path is matched against every pattern of a list, so this, and not the number of entries, is what bounds the time
 * for one path: at the limit about 5 ms for a path of 60 characters with patterns made to be slow (measured), and
 * microseconds with patterns as people write them. Entries without a wildcard do not count: they are looked up.
 */
export const MAX_GLOB_CHARACTERS = 16_384;

const SLASH = 0x2f;
const STAR = 0x2a;
const QUESTION = 0x3f;
const BACKSLASH = 0x5c;
const SET_OPEN = 0x5b;
const SET_CLOSE = 0x5d;
const GROUP_OPEN = 0x7b;
const GROUP_CLOSE = 0x7d;
const COMMA = 0x2c;
const BANG = 0x21;
const CARET = 0x5e;
const DASH = 0x2d;
const DOT = 0x2e;
const COLON = 0x3a;
const PAREN_OPEN = 0x28;
const PAREN_CLOSE = 0x29;
const PIPE = 0x7c;
const PLUS = 0x2b;
const AT = 0x40;
const UNDERSCORE = 0x5f;

// --- reading a glob ------------------------------------------------------------------------------------------------

/** A character as written (`arg`: its UTF-16 unit). */
const T_CHAR = 0;
/** `?`. */
const T_ANY = 1;
/** A set (`arg`: its index in `sets`). */
const T_SET = 2;
/** A run of `*` (`arg`: how many). */
const T_STARS = 3;
/** `{`, `,` and `}` of a group with alternatives. */
const T_OPEN = 4;
const T_SEP = 5;
const T_CLOSE = 6;

interface GlobSet {
  readonly negated: boolean;
  /** Pairs of first and last unit. */
  readonly ranges: readonly number[];
  /** For a set that only lists characters: its own text, which it matches too. */
  readonly text: string | null;
}

interface Tokens {
  /** The glob began with `!` (after an optional `./`), and whether the `!` turn the answer around. */
  readonly bang: boolean;
  readonly negated: boolean;
  readonly kinds: readonly number[];
  readonly args: readonly number[];
  /** 1 for a character that had a `\` before it. */
  readonly escaped: readonly number[];
  readonly sets: readonly GlobSet[];
  /** For `**` and endings such as `.md`, which matches in every folder: the endings. */
  readonly everywhere: string | null;
  /** No wildcard at all: the glob matches one path, the text of its characters. */
  readonly plain: boolean;
}

/** picomatch's tables for the POSIX classes, as pairs of first and last unit. */
const POSIX_CLASSES: ReadonlyMap<string, readonly number[]> = new Map([
  ['alnum', [0x61, 0x7a, 0x41, 0x5a, 0x30, 0x39]],
  ['alpha', [0x61, 0x7a, 0x41, 0x5a]],
  ['ascii', [0x00, 0x7f]],
  ['blank', [0x20, 0x20, 0x09, 0x09]],
  ['cntrl', [0x00, 0x1f, 0x7f, 0x7f]],
  ['digit', [0x30, 0x39]],
  ['graph', [0x21, 0x7e]],
  ['lower', [0x61, 0x7a]],
  ['print', [0x20, 0x7e]],
  ['punct', [0x21, 0x2f, 0x3a, 0x40, 0x5b, 0x60, 0x7b, 0x7e]],
  ['space', [0x20, 0x20, 0x09, 0x0d]],
  ['upper', [0x41, 0x5a]],
  ['word', [0x41, 0x5a, 0x61, 0x7a, 0x30, 0x39, 0x5f, 0x5f]],
  ['xdigit', [0x41, 0x46, 0x61, 0x66, 0x30, 0x39]],
]);

/** The characters that make a set more than a list of characters (it then does not match its own text). */
const SET_SYNTAX = '-*+?.^${}(|)[]';

const isWordUnit = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;

/** The set that opens at `text[at]` and where the glob goes on, or `null` for a `[` that is a plain character. */
function readSet(text: string, at: number): { readonly set: GlobSet; readonly next: number } | null {
  const length = text.length;
  if (text.indexOf(']', at + 1) === -1) return null;
  let i = at + 1;
  const first = text.charCodeAt(i);
  const negated = first === CARET || first === BANG;
  if (negated) i++;
  const ranges: number[] = [];
  let listOnly = !negated;
  let members = '';
  for (let opening = true; ; opening = false) {
    if (i >= length) return null;
    let c = text.charCodeAt(i);
    if (c === SET_CLOSE && !opening) break;
    if (c === SET_OPEN && text.charCodeAt(i + 1) === COLON) {
      const end = text.indexOf(':]', i + 2);
      const named = end === -1 ? undefined : POSIX_CLASSES.get(text.slice(i + 2, end));
      if (named) {
        for (const unit of named) ranges.push(unit);
        listOnly = false;
        i = end + 2;
        continue;
      }
    }
    if (c === BACKSLASH) {
      if (i + 1 >= length) return null;
      c = text.charCodeAt(++i);
    }
    i++;
    if (SET_SYNTAX.includes(String.fromCharCode(c))) listOnly = false;
    members += String.fromCharCode(c);
    let last = c;
    if (text.charCodeAt(i) === DASH && i + 1 < length && text.charCodeAt(i + 1) !== SET_CLOSE) {
      listOnly = false;
      i++;
      if (text.charCodeAt(i) === BACKSLASH) {
        if (i + 1 >= length) return null;
        i++;
      }
      last = text.charCodeAt(i++);
    }
    // A range that runs backwards holds nothing.
    if (last >= c) ranges.push(c, last);
  }
  return { set: { negated, ranges, text: listOnly ? `[${members}]` : null }, next: i + 1 };
}

/** Whether `text` from `at` on is one or more endings such as `.md` or `.d.ts` (letters, digits and `_`). */
function isEndings(text: string, at: number): boolean {
  let i = at;
  if (i >= text.length) return false;
  while (i < text.length) {
    if (text.charCodeAt(i) !== DOT) return false;
    const start = ++i;
    while (i < text.length && isWordUnit(text.charCodeAt(i))) i++;
    if (i === start) return false;
  }
  return true;
}

function readGlob(glob: string): Tokens {
  let text = glob;
  while (text.startsWith('./')) text = text.slice(2);
  let bangs = 0;
  while (text.charCodeAt(bangs) === BANG) bangs++;
  if (bangs > 0) {
    text = text.slice(bangs);
    while (text.startsWith('./')) text = text.slice(2);
  }
  const bang = bangs > 0;
  const negated = bangs % 2 === 1;
  const kinds: number[] = [];
  const args: number[] = [];
  const escaped: number[] = [];
  const sets: GlobSet[] = [];
  if (text.charCodeAt(0) === STAR && text.charCodeAt(1) === STAR && isEndings(text, 2)) {
    return { bang, negated, kinds, args, escaped, sets, everywhere: text.slice(2), plain: false };
  }
  let plain = true;
  const push = (kind: number, arg: number, wasEscaped = 0) => {
    if (kind !== T_CHAR) plain = false;
    kinds.push(kind);
    args.push(arg);
    escaped.push(wasEscaped);
  };
  /** The `{` that are open: where the token of each is, and where its commas are. */
  const open: { readonly at: number; readonly commas: number[] }[] = [];
  for (let i = 0; i < text.length;) {
    const c = text.charCodeAt(i);
    if (c === BACKSLASH) {
      push(T_CHAR, i + 1 < text.length ? text.charCodeAt(i + 1) : BACKSLASH, 1);
      i += 2;
    } else if (c === QUESTION) {
      push(T_ANY, 0);
      i++;
    } else if (c === STAR) {
      let end = i + 1;
      while (text.charCodeAt(end) === STAR) end++;
      push(T_STARS, end - i);
      i = end;
    } else if (c === SET_OPEN) {
      const read = readSet(text, i);
      if (read) {
        push(T_SET, sets.length);
        sets.push(read.set);
        i = read.next;
      } else {
        push(T_CHAR, c);
        i++;
      }
    } else {
      if (c === GROUP_OPEN) open.push({ at: kinds.length, commas: [] });
      else if (c === COMMA && open.length > 0) open[open.length - 1]!.commas.push(kinds.length);
      push(T_CHAR, c);
      i++;
      const group = c === GROUP_CLOSE ? open.pop() : undefined;
      // Braces without a comma stay the characters they are.
      if (group && group.commas.length > 0) {
        plain = false;
        kinds[group.at] = T_OPEN;
        for (const comma of group.commas) kinds[comma] = T_SEP;
        kinds[kinds.length - 1] = T_CLOSE;
      }
    }
  }
  return { bang, negated, kinds, args, escaped, sets, everywhere: null, plain };
}

// --- the machine ---------------------------------------------------------------------------------------------------

/** Takes one unit (`arg`), then goes on with the next step. */
const K_CHAR = 0;
/** Takes one unit that is not `/`. */
const K_ANY = 1;
/** Takes one unit of a set (`arg`: its index). */
const K_SET = 2;
/** `*`: takes any number of units that are not `/`; the next step is reached without a unit. */
const K_STAR = 3;
/** `**`: takes any number of units. */
const K_FOLDERS = 4;
/** Takes nothing and goes on at several steps (`arg`: where their list starts in `forks`, right after its length). */
const K_FORK = 5;
/** Takes nothing and goes on at step `arg`. */
const K_JUMP = 6;
/** The end of the glob. */
const K_END = 7;

interface Machine {
  readonly kinds: Uint8Array;
  readonly args: Int32Array;
  /** For each step the one a path is at after it: the next step, or where the jumps that stand there lead. */
  readonly after: Int32Array;
  /** The lists of the forks: the length of a list, then the steps it goes on at. */
  readonly forks: Int32Array;
  readonly sets: readonly GlobSet[];
  /** What every matching path begins and ends with: the characters before the first and after the last wildcard. */
  readonly head: string;
  readonly tail: string;
}

function build(tokens: Tokens): Machine {
  const { kinds: t, args: a, sets } = tokens;
  const kinds: number[] = [];
  const args: number[] = [];
  const forks: number[] = [];
  /** How many plain characters stand before the first other step, and how many after the last one. */
  let head = -1;
  let tail = 0;
  /** Not 0 inside a group or another part that a path can do without. */
  let depth = 0;
  const emit = (kind: number, arg: number): number => {
    if (kind === K_CHAR && depth === 0) tail++;
    else {
      if (head === -1) head = kinds.length;
      tail = 0;
    }
    kinds.push(kind);
    args.push(arg);
    return kinds.length - 1;
  };
  /** The two steps `first` and `second`, or none of them. */
  const optional = (first: number, second: number) => {
    depth++;
    const at = emit(K_FORK, forks.length + 1);
    forks.push(2, at + 1, at + 3);
    emit(first, first === K_CHAR ? SLASH : 0);
    emit(second, second === K_CHAR ? SLASH : 0);
    depth--;
  };

  const isSlash = (i: number) => t[i] === T_CHAR && a[i] === SLASH;
  /** A token before which a part of the path begins, and one after which it ends (also true past either end). */
  const beforePart = (i: number) => i < 0 || isSlash(i) || t[i] === T_OPEN || t[i] === T_SEP;
  const afterPart = (i: number) => i >= t.length || isSlash(i) || t[i] === T_SEP || t[i] === T_CLOSE;
  /** `**` as a whole part of the path. */
  const isFolders = (i: number) => t[i] === T_STARS && a[i] === 2 && beforePart(i - 1) && afterPart(i + 1);
  // The last token of the `**` parts in a row that begin at `i`: `**/**/**` counts once.
  const lastFolders = (i: number) => {
    let end = i;
    while (isSlash(end + 1) && isFolders(end + 2)) end += 2;
    return end;
  };

  if (tokens.everywhere !== null) {
    emit(K_FOLDERS, 0);
    for (let i = 0; i < tokens.everywhere.length; i++) emit(K_CHAR, tokens.everywhere.charCodeAt(i));
  }
  const groups: { readonly fork: number; readonly starts: number[]; readonly jumps: number[] }[] = [];
  for (let i = 0; i < t.length; i++) {
    const kind = t[i]!;
    if (kind === T_ANY) emit(K_ANY, 0);
    else if (kind === T_SET) {
      const text = sets[a[i]!]!.text;
      if (text === null) emit(K_SET, a[i]!);
      else {
        // The set, or its own text.
        depth++;
        const fork = emit(K_FORK, forks.length + 1);
        forks.push(2, fork + 1, fork + 3);
        emit(K_SET, a[i]!);
        const jump = emit(K_JUMP, 0);
        for (let k = 0; k < text.length; k++) emit(K_CHAR, text.charCodeAt(k));
        args[jump] = kinds.length;
        depth--;
      }
    } else if (kind === T_OPEN) {
      depth++;
      groups.push({ fork: emit(K_FORK, 0), starts: [kinds.length], jumps: [] });
    } else if (kind === T_SEP) {
      const group = groups[groups.length - 1]!;
      group.jumps.push(emit(K_JUMP, 0));
      group.starts.push(kinds.length);
    } else if (kind === T_CLOSE) {
      const group = groups.pop()!;
      args[group.fork] = forks.length + 1;
      forks.push(group.starts.length, ...group.starts);
      for (const jump of group.jumps) args[jump] = kinds.length;
      depth--;
    } else if (kind === T_STARS) {
      if (!isFolders(i)) emit(K_STAR, 0);
      else {
        i = lastFolders(i);
        // `**/`: no folder at all, or anything and then a slash.
        if (isSlash(i + 1)) {
          optional(K_FOLDERS, K_CHAR);
          i++;
        } else emit(K_FOLDERS, 0);
      }
    } else if (isSlash(i) && isFolders(i + 1) && !isSlash(lastFolders(i + 1) + 1) && !beforePart(i - 1) && t[i - 1] !== T_STARS) {
      // `x/**` at the end: `x` itself, or a slash and anything.
      optional(K_CHAR, K_FOLDERS);
      i = lastFolders(i + 1);
    } else emit(K_CHAR, a[i]!);
  }
  if (head === -1) head = kinds.length;
  const text = (from: number, to: number) => {
    let out = '';
    for (let i = from; i < to; i++) out += String.fromCharCode(args[i]!);
    return out;
  };
  const end = kinds.length;
  const ends = { head: text(0, head), tail: head === end ? '' : text(end - tail, end) };
  emit(K_END, 0);

  // Every fork and jump goes forward, so where a step leads past the jumps is known from the last step to the first.
  const size = kinds.length;
  const target = new Int32Array(size);
  for (let i = size - 1; i >= 0; i--) target[i] = kinds[i] === K_JUMP ? target[args[i]!]! : i;
  const after = new Int32Array(size);
  for (let i = 0; i < size - 1; i++) after[i] = target[i + 1]!;
  for (let i = 0; i < size; i++) {
    if (kinds[i] !== K_FORK) continue;
    const first = args[i]!;
    for (let k = first; k < first + forks[first - 1]!; k++) forks[k] = target[forks[k]!]!;
  }
  return { kinds: Uint8Array.from(kinds), args: Int32Array.from(args), after, forks: Int32Array.from(forks), sets, ...ends };
}

// One set of work lists for every machine: a match is one synchronous call, and none starts inside another.
let workSize = 0;
let now = new Int32Array(0);
let then = new Int32Array(0);
/** For each step the number of the round that entered it last. `round` only grows, over all machines. */
let seen = new Int32Array(0);
/** The steps of forks that are still to enter. */
let waiting = new Int32Array(0);
let round = 0;

function inSet(set: GlobSet, unit: number): boolean {
  const { ranges } = set;
  for (let i = 0; i < ranges.length; i += 2) if (unit >= ranges[i]! && unit <= ranges[i + 1]!) return !set.negated;
  return set.negated && unit !== SLASH;
}

/**
 * Whether the machine takes the whole of `path`.
 *
 * `from` holds the steps the path may be at before a unit (only steps that take a unit, and the end). For each of them
 * that takes the unit, the step after it is entered, and from there every step that is reached without a unit: through
 * forks, and past a `*`, which may take nothing. A step is entered at most once per unit (`seen`), and a fork hands on
 * its list at most once per unit, so one unit costs at most the number of steps plus the length of all fork lists,
 * which is at most a small multiple of the glob's length.
 */
function run(m: Machine, path: string): boolean {
  const { kinds, args, after, forks, sets } = m;
  const size = kinds.length;
  if (size > workSize) {
    workSize = size;
    now = new Int32Array(size);
    then = new Int32Array(size);
    seen = new Int32Array(size);
    waiting = new Int32Array(size);
    round = 0;
  }
  if (round > 0x7fffffff - path.length - 2) {
    seen.fill(0);
    round = 0;
  }
  const entered = seen;
  const todo = waiting;
  let from = now;
  let to = then;
  let turn = round + 1;
  // Before the first unit the path is at the first step. `-1` stands for it in the list, and no unit is -1.
  from[0] = -1;
  let active = 1;
  for (let x = -1; x < path.length; x++) {
    const unit = x === -1 ? -1 : path.charCodeAt(x);
    let count = 0;
    for (let i = 0; i < active; i++) {
      const at = from[i]!;
      let step = 0;
      if (at !== -1) {
        const kind = kinds[at]!;
        // Where the path is after this unit: the step after this one, or this one again for a `*`.
        if (kind === K_CHAR) {
          if (args[at] !== unit) continue;
          step = after[at]!;
        } else if (kind === K_FOLDERS) step = at;
        else if (kind === K_STAR) {
          if (unit === SLASH) continue;
          step = at;
        } else if (kind === K_ANY) {
          if (unit === SLASH) continue;
          step = after[at]!;
        } else if (kind === K_SET) {
          if (!inSet(sets[args[at]!]!, unit)) continue;
          step = after[at]!;
        } else continue;
      }
      for (let left = 0; ;) {
        if (entered[step] !== turn) {
          entered[step] = turn;
          const kind = kinds[step]!;
          if (kind === K_FORK) {
            const first = args[step]!;
            for (let k = first + forks[first - 1]! - 1; k > first; k--) todo[left++] = forks[k]!;
            step = forks[first]!;
            continue;
          }
          to[count++] = step;
          if (kind === K_STAR || kind === K_FOLDERS) {
            step = after[step]!;
            continue;
          }
        }
        if (left === 0) break;
        step = todo[--left]!;
      }
    }
    if (count === 0) {
      round = turn;
      return false;
    }
    active = count;
    const swap = from;
    from = to;
    to = swap;
    turn++;
  }
  round = turn;
  return entered[size - 1] === turn - 1;
}

// The most common shapes answered by comparing text, with the same answers as their machine gives: these are the
// globs of the default settings (`**/*.md`, `**/*.drawio*`, `**/node_modules/**`), which are asked for every file of
// a repository. `null` for every other glob.
function shortcut(tokens: Tokens): ((path: string) => boolean) | null {
  if (tokens.everywhere !== null) {
    const ending = tokens.everywhere;
    return (path) => path.endsWith(ending);
  }
  const { kinds, args } = tokens;
  const count = kinds.length;
  const isStars = (i: number, stars: number) => kinds[i] === T_STARS && args[i] === stars;
  const isSlash = (i: number) => kinds[i] === T_CHAR && args[i] === SLASH;
  /** The characters from token `from` to token `to`, or `null` when one of them is not a plain character. */
  const text = (from: number, to: number, slashes: boolean): string | null => {
    let out = '';
    for (let i = from; i < to; i++) {
      if (kinds[i] !== T_CHAR || (!slashes && args[i] === SLASH)) return null;
      out += String.fromCharCode(args[i]!);
    }
    return out === '' || out.charCodeAt(0) === SLASH || out.charCodeAt(out.length - 1) === SLASH ? null : out;
  };
  const anywhere = count > 2 && isStars(0, 2) && isSlash(1);
  if (anywhere && isStars(2, 1)) {
    // `**/*.md`: a path that ends like this.
    const ending = text(3, count, false);
    if (ending !== null) return (path) => path.endsWith(ending);
    // `**/*.drawio*`: a path whose last name has this in it.
    const part = isStars(count - 1, 1) ? text(3, count - 1, false) : null;
    if (part !== null) return (path) => path.indexOf(part, path.lastIndexOf('/') + 1) !== -1;
    return null;
  }
  const under = count > 2 && isSlash(count - 2) && isStars(count - 1, 2);
  if (anywhere && under) {
    // `**/node_modules/**`: a path with these names in it, from the start of a name to the end of one.
    const names = text(2, count - 2, true);
    if (names === null) return null;
    return (path) => {
      for (let at = path.indexOf(names); at !== -1; at = path.indexOf(names, at + 1)) {
        const end = at + names.length;
        if ((at === 0 || path.charCodeAt(at - 1) === SLASH) && (end === path.length || path.charCodeAt(end) === SLASH)) return true;
      }
      return false;
    };
  }
  if (anywhere) {
    // `**/README.md`: these names, in the root or after a folder.
    const names = text(2, count, true);
    if (names === null) return null;
    const last = `/${names}`;
    return (path) => path === names || path.endsWith(last);
  }
  if (under) {
    // `docs/**`: the path itself, and everything in it.
    const folder = text(0, count - 2, true);
    if (folder === null) return null;
    return (path) => path.startsWith(folder) && (path.length === folder.length || path.charCodeAt(folder.length) === SLASH);
  }
  return null;
}

/** The matcher for a glob that was read: what its machine says, turned around for a leading `!`. */
function matcherOf(tokens: Tokens): (path: string) => boolean {
  let inner = shortcut(tokens);
  if (!inner) {
    const machine = build(tokens);
    const { head, tail } = machine;
    const least = head.length + tail.length;
    inner = tokens.plain
      ? (path: string) => path === head
      : (path: string) => path.length >= least && path.startsWith(head) && path.endsWith(tail) && run(machine, path);
  }
  const matches = inner;
  return tokens.negated ? (path) => !matches(path) : matches;
}

/**
 * A matcher for one glob of a repository's settings (the rules are at the top of this file). It never throws and
 * takes at most `glob length × path length` steps. A glob of more than {@link MAX_GLOB_LENGTH} characters is not read
 * as a pattern: it matches only the path written exactly like it.
 */
export function compileGlob(glob: string): (path: string) => boolean {
  if (glob.length > MAX_GLOB_LENGTH) return (path) => path !== '' && path === glob;
  const matches = matcherOf(readGlob(glob));
  return (path) => path !== '' && (path === glob || matches(path));
}

/**
 * How many characters of patterns the lists of one file may still have compiled ({@link compileGlobs}). Matching a
 * path against a list takes up to `characters of its patterns × length of the path` steps, so their sum is what bounds
 * it. Globs without a wildcard are compared as text and count nothing.
 */
export interface GlobBudget {
  left: number;
}

/** A new budget for the glob lists of one settings file: {@link MAX_GLOB_CHARACTERS}. */
export function globBudget(): GlobBudget {
  return { left: MAX_GLOB_CHARACTERS };
}

/** What the settings say about a glob that did not fit into the budget of its file (`GlobList.overBudget`). */
export const GLOB_OVER_BUDGET =
  'Not used as a pattern, only as a path written exactly like this: the patterns of this file are longer than 16,384 characters together.';

/** A compiled list of globs. */
export interface GlobList {
  /** Whether some glob of the list matches `path`. */
  readonly matches: (path: string) => boolean;
  /**
   * The indices of the globs that did not fit into the budget. Like a glob that is too long, each of them matches only
   * the path written exactly like it.
   */
  readonly overBudget: readonly number[];
}

/**
 * A matcher for a list of globs: `matches(path)` is `true` when some glob of the list matches. Globs without a
 * wildcard go into one set, so that a list of a thousand plain paths costs one lookup; the others are compiled in the
 * order of the list, each one that `budget` still has characters for. Without a budget every glob is compiled: only
 * for lists the app wrote itself.
 */
export function compileGlobs(globs: readonly string[], budget?: GlobBudget): GlobList {
  const exact = new Set<string>();
  const matchers: ((path: string) => boolean)[] = [];
  const overBudget: number[] = [];
  globs.forEach((glob, index) => {
    if (glob === '') return;
    exact.add(glob);
    if (glob.length > MAX_GLOB_LENGTH) return;
    const tokens = readGlob(glob);
    if (tokens.plain && !tokens.negated) {
      exact.add(String.fromCharCode(...tokens.args));
      return;
    }
    if (budget) {
      if (budget.left < glob.length) {
        overBudget.push(index);
        return;
      }
      budget.left -= glob.length;
    }
    matchers.push(matcherOf(tokens));
  });
  exact.delete('');
  const matches = (path: string) => {
    if (exact.has(path)) return true;
    if (path === '') return false;
    for (const isMatch of matchers) if (isMatch(path)) return true;
    return false;
  };
  return { matches, overBudget };
}

/**
 * What the settings say about a glob that is not read the way its writer may expect, as a whole sentence, or `null`:
 * - a glob that is too long (it only matches the path written exactly like it);
 * - round brackets in a shape picomatch read as a group, `(a|b)`, `?(a)`, `*(a)`, `+(a)`, `@(a)` or `!(a)`, which are
 *   matched as written;
 * - a `\` before a letter or a digit, which picomatch read as a class of the regular expression (`\d`) and the
 *   desktop app on Windows as the `\` between folders: it is that letter or digit.
 */
export function globWarning(glob: string): string | null {
  if (glob.length > MAX_GLOB_LENGTH) return 'Not used as a pattern, only as a path written exactly like this: it is longer than 1,024 characters.';
  const { kinds, args, escaped, bang } = readGlob(glob);
  /** The round brackets that are open: for each whether it began as `?(`, `*(`, `+(`, `@(` or `!(`, or had a `|` since. */
  const open: boolean[] = [];
  let letter = -1;
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] !== T_CHAR) continue;
    const c = args[i]!;
    if (escaped[i] === 1) {
      if (letter === -1 && c !== UNDERSCORE && isWordUnit(c)) letter = c;
      continue;
    }
    if (c === PAREN_OPEN) {
      const before = i === 0 ? (bang ? BANG : -1) : kinds[i - 1] === T_CHAR && escaped[i - 1] === 0 ? args[i - 1]! : -1;
      open.push((i > 0 && (kinds[i - 1] === T_ANY || kinds[i - 1] === T_STARS)) || before === PLUS || before === AT || before === BANG);
    } else if (c === PIPE && open.length > 0) open[open.length - 1] = true;
    else if (c === PAREN_CLOSE && open.length > 0 && open.pop()) {
      return 'The round brackets are matched as they are written, not as a group: for alternatives write {a,b}, and \\( and \\) for brackets in a name.';
    }
  }
  if (letter !== -1) {
    const written = String.fromCharCode(letter);
    return `A \\ before a letter or a digit changes nothing: \\${written} is read as ${written}. Folders are separated by /.`;
  }
  return null;
}

// --- the old guard -------------------------------------------------------------------------------------------------

/** The most `**` that stand for folders (one at the very end is not counted: it takes whatever is left). */
const MAX_FOLDER_WILDCARDS = 2;
/** The most `*` in one file or folder name; only one name of a pattern may have that many, the others one. */
const MAX_NAME_WILDCARDS = 2;
/** The most paths the `{a,b}` groups of one pattern stand for (the product over its groups). */
const MAX_ALTERNATIVES = 32;

/**
 * @deprecated The guard in front of picomatch that this file replaces; it goes with its last caller.
 *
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
