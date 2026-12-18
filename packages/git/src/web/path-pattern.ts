/**
 * One line's pattern of `.gitignore` or `.gitattributes` as git's `dir.c` holds and matches it (`parse_path_pattern`,
 * `match_basename`, `match_pathname`), above {@link compileWildmatch} (the review of the round 3 fixes, P5 and P1).
 *
 * git does not hand every line to its matcher, and neither does this: a repository's ignore file may hold tens of
 * thousands of lines, and status asks each of them for every new file.
 * - A pattern without a slash is for the last name of the path. Without `*`, `?`, `[` or `\` it is compared byte by
 *   byte (`PATTERN_FLAG_NODIR`), and a `*` followed by plain bytes (`*.log`) is compared with the end of the name
 *   (`PATTERN_FLAG_ENDSWITH`).
 * - A pattern with a slash is for the path from the folder of its file (one slash at its start is dropped). Its plain
 *   start is compared first (`nowildcardlen`), and only what follows goes to the matcher.
 * - The matcher of a line is compiled when a path first gets that far, so a line no path reaches costs its bytes.
 *
 * **The one pattern shape git versions read differently** ({@link PathPattern.dependsOnGitVersion}). Because git cut
 * the plain start off before matching, `**` right after a plain start that does not end with a slash (`/secrets**`,
 * `config/prod**`, `a**` and then `/b`) stood at the start of what the matcher saw, and counted as "any folders". git
 * fixed that in late 2025 (`match_pathname(): give fnmatch one char of prefix context`): since then the `**` there is a
 * `*` that stops at a slash. The older reading (git 2.43 among them) matches more paths, never fewer.
 * {@link matchesPathPattern} gives the newer reading, {@link matchedBeforeGitFix} the older one. `.gitignore` is read
 * with the newer one alone (`ignore.ts` says why that is the mild side); `.gitattributes` with both (`attributes.ts`).
 */
import { compileWildmatch, type Wildmatch } from './wildmatch';

const SLASH = 0x2f;
const STAR = 0x2a;
const BANG = 0x21;
const BACKSLASH = 0x5c;

/** git's `is_glob_special`: where the plain start of a pattern ends. */
const isSpecial = (c: number) => c === STAR || c === 0x3f || c === 0x5b || c === BACKSLASH;

/** An empty pattern: no path. */
const NEVER = 0;
/** Every path: a line the reader could not read and takes for the widest one ({@link everyPath}). */
const EVERY = 1;
/** No slash and no wildcard: the last name of the path is the pattern. */
const NAME = 2;
/** No slash, `*` and then plain bytes: the last name ends with them. */
const NAME_END = 3;
/** No slash: the matcher on the last name. */
const NAME_WILD = 4;
/** A slash: the plain start compared, the rest by the matcher, on the path from the file's folder. */
const PATH = 5;

/** A pattern of an ignore or attributes file. Make one with {@link parsePathPattern}. */
export interface PathPattern {
  /** A `!` stood in front: an ignore file takes the path back in (an attributes file has no such line). */
  readonly negative: boolean;
  /** A slash stood at the end: for folders only. */
  readonly mustBeDir: boolean;
  /**
   * git before its fix of late 2025 and git since read this pattern differently (see the module comment):
   * {@link matchesPathPattern} and {@link matchedBeforeGitFix} may differ.
   */
  readonly dependsOnGitVersion: boolean;
  /** @internal The pattern is `source[start..end]`: without the `!`, the slash at the end and, for a pattern with a slash, one at the start. */
  readonly source: Uint8Array;
  /** @internal */
  readonly start: number;
  /** @internal */
  readonly end: number;
  /** @internal */
  readonly kind: number;
  /** @internal For a pattern with a slash: the bytes before the first wildcard character (git's `nowildcardlen`). */
  readonly plain: number;
  /** @internal `core.ignorecase`. */
  readonly ignoreCase: boolean;
  /**
   * @internal One byte a path must have for the pattern to match it, or -1: the last byte of the name for a `*.log`,
   * the last byte of the plain start for a pattern with a slash (a lower-case letter with `ignoreCase`). Asked before
   * anything else of the pattern is read: of tens of thousands of lines nearly all are left at this byte.
   */
  readonly probe: number;
  /** @internal The matcher of what follows the plain start (of the whole pattern where it has no slash), once a path got that far. */
  rest: Wildmatch | null;
  /** @internal For a pattern that {@link dependsOnGitVersion}: the matcher of the whole pattern. */
  whole: Wildmatch | null;
}

/**
 * The pattern `source[start..end]` of one line, as git's `parse_path_pattern` reads it: a `!` in front and a slash at
 * the end are taken off and remembered. The bytes are not copied: `source` has to stay as it is.
 */
export function parsePathPattern(source: Uint8Array, start: number, end: number, o: { readonly ignoreCase: boolean }): PathPattern {
  const negative = start < end && source[start] === BANG;
  if (negative) start++;
  const mustBeDir = start < end && source[end - 1] === SLASH;
  if (mustBeDir) end--;
  let slash = false;
  /** The first wildcard character after the first byte. */
  let special = -1;
  for (let i = start; i < end; i++) {
    const c = source[i]!;
    if (c === SLASH) slash = true;
    else if (special === -1 && i > start && isSpecial(c)) special = i;
  }
  let kind: number;
  let plain = 0;
  let dependsOnGitVersion = false;
  if (start === end) kind = NEVER;
  else if (!slash) {
    const first = source[start]!;
    kind = isSpecial(first) ? (first === STAR && special === -1 ? NAME_END : NAME_WILD) : special === -1 ? NAME : NAME_WILD;
  } else {
    kind = PATH;
    if (source[start] === SLASH) start++;
    if (start === end) kind = NEVER;
    else {
      plain = isSpecial(source[start]!) ? 0 : special === -1 ? end - start : special - start;
      // `**` right after a plain start that does not end with a slash, as a whole part of the path from there on.
      const stars = start + plain;
      if (plain > 0 && source[stars - 1] !== SLASH && stars + 1 < end && source[stars] === STAR && source[stars + 1] === STAR) {
        let after = stars + 2;
        while (after < end && source[after] === STAR) after++;
        dependsOnGitVersion = after === end || source[after] === SLASH || (source[after] === BACKSLASH && after + 1 < end && source[after + 1] === SLASH);
      }
    }
  }
  let probe = -1;
  if (kind === NAME_END && end - start > 1) probe = source[end - 1]!;
  else if (kind === PATH && plain > 0) probe = source[start + plain - 1]!;
  if (o.ignoreCase && probe >= 0x41 && probe <= 0x5a) probe += 0x20;
  return { negative, mustBeDir, dependsOnGitVersion, source, start, end, kind, plain, ignoreCase: o.ignoreCase, probe, rest: null, whole: null };
}

const NO_BYTES = new Uint8Array(0);

/** A pattern that matches every path: what a reader puts in place of a line (or a file) it could not read. */
export function everyPath(o: { readonly negative: boolean }): PathPattern {
  return {
    negative: o.negative,
    mustBeDir: false,
    dependsOnGitVersion: false,
    source: NO_BYTES,
    start: 0,
    end: 0,
    kind: EVERY,
    plain: 0,
    ignoreCase: false,
    probe: -1,
    rest: null,
    whole: null,
  };
}

/** Whether a pattern can match anything at all (an empty one cannot, and a reader need not keep it). */
export function matchesNothing(p: PathPattern): boolean {
  return p.kind === NEVER;
}

/** git's `fspathncmp`: `n` bytes of `a` from `ai` and of `b` from `bi` are the same, ASCII letters whatever their case with `ignoreCase`. */
function same(a: Uint8Array, ai: number, b: Uint8Array, bi: number, n: number, ignoreCase: boolean): boolean {
  // From the end: names differ there more often than at their start (`*.md` against `*.png`).
  for (let k = n - 1; k >= 0; k--) {
    const x = a[ai + k]!;
    const y = b[bi + k]!;
    if (x === y) continue;
    if (!ignoreCase || (x ^ y) !== 0x20) return false;
    const letter = x | 0x20;
    if (letter < 0x61 || letter > 0x7a) return false;
  }
  return true;
}

/**
 * Whether one look at the path already says that the pattern does not match it: the length of the name for a pattern
 * without wildcard, {@link PathPattern.probe} for the others that have one. Small on purpose, so that the loop over
 * the lines of a file runs it in place.
 */
function cannotMatch(p: PathPattern, path: Uint8Array, from: number, nameAt: number): boolean {
  const kind = p.kind;
  if (kind === NAME) return path.length - nameAt !== p.end - p.start;
  const probe = p.probe;
  if (probe === -1) return false;
  // The last byte of the name, or the byte of the path where the plain start ends: none, and the path is too short.
  const at = kind === NAME_END ? path.length - 1 : from + p.plain - 1;
  if (kind === NAME_END ? at < nameAt : at >= path.length) return true;
  const c = path[at]!;
  return c !== probe && !(p.ignoreCase && c >= 0x41 && c <= 0x5a && c + 0x20 === probe);
}

/** `match_basename` and `match_pathname` of `dir.c`. `beforeFix`: with the reading of git before its fix. */
function matches(p: PathPattern, path: Uint8Array, from: number, nameAt: number, beforeFix: boolean): boolean {
  const { source, start, end } = p;
  switch (p.kind) {
    case NAME:
      return path.length - nameAt === end - start && same(source, start, path, nameAt, end - start, p.ignoreCase);
    case NAME_END: {
      const n = end - start - 1;
      return n <= path.length - nameAt && same(source, start + 1, path, path.length - n, n, p.ignoreCase);
    }
    case NAME_WILD:
      return (p.rest ??= compileWildmatch(source.subarray(start, end), { pathname: false, ignoreCase: p.ignoreCase }))(path, nameAt);
    case PATH: {
      const plain = p.plain;
      if (plain > path.length - from || !same(source, start, path, from, plain, p.ignoreCase)) return false;
      if (plain === end - start) return path.length - from === plain;
      if (p.dependsOnGitVersion && !beforeFix)
        return (p.whole ??= compileWildmatch(source.subarray(start, end), { pathname: true, ignoreCase: p.ignoreCase }))(path, from);
      return (p.rest ??= compileWildmatch(source.subarray(start + plain, end), { pathname: true, ignoreCase: p.ignoreCase }))(path, from + plain);
    }
    case EVERY:
      return true;
    default:
      return false;
  }
}

/**
 * Whether the pattern matches a path, as git since its fix of late 2025 reads it (and as every git reads a pattern
 * that does not {@link PathPattern.dependsOnGitVersion}). `path`: the UTF-8 bytes of a path of the repository; `from`:
 * where the part of it starts that is relative to the folder of the pattern's file; `nameAt`: where its last name
 * starts. Whether the path is a folder ({@link PathPattern.mustBeDir}) is the caller's to check.
 */
export function matchesPathPattern(p: PathPattern, path: Uint8Array, from: number, nameAt: number): boolean {
  return !cannotMatch(p, path, from, nameAt) && matches(p, path, from, nameAt, false);
}

/**
 * The same as git before that fix read it, git 2.43 among them: the plain start is compared, and what follows is
 * matched on its own, so a `**` right after it counts as "any folders".
 */
export function matchedBeforeGitFix(p: PathPattern, path: Uint8Array, from: number, nameAt: number): boolean {
  return !cannotMatch(p, path, from, nameAt) && matches(p, path, from, nameAt, true);
}

/**
 * The last of `rules` that matches a path, or null: what decides in an ignore file (git's
 * `last_matching_pattern_from_list`), with the reading of {@link matchesPathPattern}. `isDir`: the path is a folder
 * (a pattern for folders only matches no file).
 */
export function lastMatchingPattern(rules: readonly PathPattern[], path: Uint8Array, from: number, nameAt: number, isDir: boolean): PathPattern | null {
  const nameLength = path.length - nameAt;
  const lastByte = nameLength > 0 ? path[path.length - 1]! : -1;
  for (let i = rules.length - 1; i >= 0; i--) {
    const p = rules[i]!;
    // The checks of `cannotMatch`, written out: this loop is where the time of a long ignore file goes.
    const kind = p.kind;
    if (kind === NAME) {
      if (nameLength !== p.end - p.start) continue;
    } else if (kind === NAME_END) {
      const probe = p.probe;
      if (probe !== -1 && lastByte !== probe && !(p.ignoreCase && lastByte >= 0x41 && lastByte <= 0x5a && lastByte + 0x20 === probe)) continue;
    } else if (kind === PATH) {
      const probe = p.probe;
      if (probe !== -1) {
        const at = from + p.plain - 1;
        if (at >= path.length) continue;
        const c = path[at]!;
        if (c !== probe && !(p.ignoreCase && c >= 0x41 && c <= 0x5a && c + 0x20 === probe)) continue;
      }
    }
    if (p.mustBeDir && !isDir) continue;
    if (matches(p, path, from, nameAt, false)) return p;
  }
  return null;
}
