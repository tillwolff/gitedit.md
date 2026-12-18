/**
 * `.gitattributes` and line endings for the web engine's writes in a local folder (the local folder mode's write phase,
 * F59, D-61): desktop git checked the folder out with its line-ending rules, so a file the browser writes back into it
 * (discard, restore, switching branches) has to get the same line endings git would give it, and a file it compares
 * with the index has to be read the way git reads it. Only what that needs is here:
 *
 * - {@link createAttributeReader}: the attributes of a path from `.gitattributes` in its folder and every folder above
 *   it, and `.git/info/attributes`, in git's order (`attr.c`: `info/attributes` first, then the deeper file before the
 *   one above it, in a file the later line first; what a line sets stays, and a macro that is set brings its
 *   attributes in at that point). Lines are read as `parse_attr_line` reads them ({@link parseAttributes}) and
 *   patterns matched as git matches them, in a time a pattern cannot stretch (`path-pattern.ts`, `wildmatch.ts`,
 *   review R3-8).
 * - {@link toWorktreeEol} and {@link fromWorktreeEol}: git's `convert.c` rules for `text`, `eol`, `core.autocrlf` and
 *   `core.eol` on checkout and on add.
 * - {@link needsFilter}: what the browser cannot convert at all (`filter` drivers such as Git LFS or git-crypt,
 *   `working-tree-encoding`, `ident`), so it neither stages nor writes such files.
 * - {@link lfsPointerMatches}: whether a file is the one a Git LFS pointer names (desktop git checks out the large file
 *   itself, the index holds the pointer).
 *
 * **The reader never answers "no filter" where it does not know** (the review of the round 3 fixes, P1, P5, P6): a file
 * that git encrypts or keeps in Git LFS and the browser takes for an ordinary one is staged as it lies in the folder,
 * the secret in clear. So where it cannot say what git does with a path, the path's attributes carry
 * {@link PathAttributes.unknown}, {@link needsFilter} answers `'unknown'`, and the local folder mode refuses to stage
 * or write the file, as it does for a filtered one. That is the answer
 * - for every path below the folder of an attributes file that is larger than {@link MAX_ATTRIBUTES_FILE_BYTES} or
 *   that could not be read (git uses a file of up to 100 MB);
 * - for a path that a line matches in one reading of git and not in the other, where git versions read the line's
 *   pattern differently (`**` right after a plain start such as `/secrets**`, `path-pattern.ts`: git before its fix
 *   of late 2025, 2.43 among them, matches more paths), and the line sets or unsets an attribute read here or a macro;
 * - for a path matched by such a line that names an attribute starting with `builtin_`: git 2.43 uses the line, git
 *   since 2.44 keeps those names for itself and drops the whole line.
 *
 * A line of 2,048 bytes or more is not such a case: git ignores it too (`ATTR_MAX_LINE_LENGTH`).
 */
import { matchedBeforeGitFix, matchesNothing, matchesPathPattern, parsePathPattern, type PathPattern } from './path-pattern';

/** What git's line-ending rules and LFS read from the attributes of one path. */
export interface PathAttributes {
  /**
   * `text` set (`true`), unset (`-text`, `binary`: `false`), `text=auto` (`'auto'`), `text=input` (`'input'`: text
   * kept LF); absent: unspecified. The old `crlf` attribute counts only where `text` is unspecified, as in git.
   */
  readonly text?: boolean | 'auto' | 'input';
  /** `eol=lf` or `eol=crlf`; absent: unspecified. */
  readonly eol?: 'lf' | 'crlf';
  /** The `filter` attribute (`'lfs'` for Git LFS, `'git-crypt'`, …); `false` when unset. */
  readonly filter?: string | false;
  /** `working-tree-encoding`: git converts the file from this encoding to UTF-8. */
  readonly encoding?: string;
  /** `ident`: git expands `$Id$` in the working tree. */
  readonly ident?: boolean;
  /**
   * What git does with this path could not be read (see the module comment: an attributes file too large or not
   * readable, a line git versions read differently). The other fields are then one possible reading and not to be
   * relied on: {@link needsFilter} answers `'unknown'`, and the file is neither staged nor written.
   */
  readonly unknown?: true;
}

/** The text values git's `text` and `crlf` attributes may have (`git_path_check_crlf`). */
const textValue = (v: string | boolean | null | undefined): PathAttributes['text'] | undefined =>
  v === true || v === false ? v : v === 'auto' || v === 'input' ? v : undefined;

/** An attribute a line gives a path: set (`true`), unset (`-name`: `false`), a value, or unspecified (`!name`: `null`). */
type Attr = readonly [string, string | boolean | null];

/** One line of an attributes file with a pattern. */
export interface AttributeRule {
  /** The pattern, for a path relative to the folder of the file. */
  readonly pattern: PathPattern;
  /** The attributes of the line, in its order. */
  readonly attrs: readonly Attr[];
  /** The line names an attribute that starts with `builtin_`: git since 2.44 drops such a line, git 2.43 uses it. */
  readonly reserved: boolean;
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** git ignores a line of an attributes file from this many bytes on (`ATTR_MAX_LINE_LENGTH`, since git 2.39). */
const MAX_LINE_BYTES = 2048;

/**
 * The largest attributes file the reader uses: a megabyte, as for `.gitignore` (`ignore.ts`). git uses one of up to
 * 100 MB (`ATTR_MAX_FILE_SIZE`), so a larger file here is not "no rules" but {@link AttributesFile.unusable}.
 */
export const MAX_ATTRIBUTES_FILE_BYTES = 1024 * 1024;

/** The rules of one attributes file and the macros (`[attr]name …`) it defines. */
export interface AttributesFile {
  readonly rules: readonly AttributeRule[];
  readonly macros: ReadonlyMap<string, readonly Attr[]>;
  /** The macros whose line git since 2.44 drops (the macro or one of its attributes starts with `builtin_`). */
  readonly reservedMacros: ReadonlySet<string>;
  /** The file is too large or could not be read: what git reads from it is not known. */
  readonly unusable?: true;
}

const EMPTY: AttributesFile = { rules: [], macros: new Map(), reservedMacros: new Set() };
const UNUSABLE: AttributesFile = { ...EMPTY, unusable: true };

/** git's built-in macro: `binary` is `-diff -merge -text`. */
const BUILTIN_MACROS: ReadonlyMap<string, readonly Attr[]> = new Map([
  [
    'binary',
    [
      ['diff', false],
      ['merge', false],
      ['text', false],
    ],
  ],
]);

const LF = 0x0a;
const CR = 0x0d;
const HASH = 0x23;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const DASH = 0x2d;
const BANG = 0x21;
const EQUALS = 0x3d;
const SLASH = 0x2f;

/** git's `blank` of `attr.c`: what stands between the parts of a line. Nothing else does (no form feed, no no-break space). */
const isBlank = (c: number | undefined) => c === 0x20 || c === 0x09 || c === CR || c === LF;

/** git's `attr_name_valid`: letters, digits, `-`, `.` and `_`, not starting with `-`. */
function validName(b: Uint8Array, start: number, end: number): boolean {
  if (end <= start || b[start] === DASH) return false;
  for (let i = start; i < end; i++) {
    const c = b[i]!;
    if (!(c === DASH || c === 0x2e || c === 0x5f || (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a))) return false;
  }
  return true;
}

/** The escapes of git's `unquote_c_style` that stand for one byte. */
const C_ESCAPES: ReadonlyMap<number, number> = new Map([
  [0x61, 7],
  [0x62, 8],
  [0x66, 12],
  [0x6e, 10],
  [0x72, 13],
  [0x74, 9],
  [0x76, 11],
  [BACKSLASH, BACKSLASH],
  [QUOTE, QUOTE],
]);

/**
 * git's `unquote_c_style` for the text in double quotes that opens at `b[start]`: its bytes and where the line goes on
 * after the closing quote; `null` where git gives up (no closing quote, an escape it does not know, an octal number
 * above `\377`), and then reads the line as if it had no quotes.
 */
function unquote(b: Uint8Array, start: number, end: number): { readonly bytes: Uint8Array; readonly next: number } | null {
  const out: number[] = [];
  const octal = (c: number | undefined) => (c !== undefined && c >= 0x30 && c <= 0x37 ? c - 0x30 : -1);
  for (let i = start + 1; i < end;) {
    const c = b[i++]!;
    if (c === QUOTE) return { bytes: Uint8Array.from(out), next: i };
    if (c !== BACKSLASH) {
      out.push(c);
      continue;
    }
    if (i >= end) return null;
    const escaped = b[i++]!;
    const one = C_ESCAPES.get(escaped);
    if (one !== undefined) out.push(one);
    else {
      // Three octal digits, the first at most 3.
      const [high, middle, low] = [octal(escaped), i < end ? octal(b[i]) : -1, i + 1 < end ? octal(b[i + 1]) : -1];
      if (high < 0 || high > 3 || middle < 0 || low < 0) return null;
      out.push((high << 6) | (middle << 3) | low);
      i += 2;
    }
  }
  return null;
}

const MACRO_PREFIX = utf8.encode('[attr]');

/** One line `b[start..end]` as git's `parse_attr_line` reads it, added to the rules or the macros; a line git drops adds nothing. */
function parseLine(
  b: Uint8Array,
  start: number,
  end: number,
  into: { rules: AttributeRule[]; macros: Map<string, readonly Attr[]>; reservedMacros: Set<string> },
  ignoreCase: boolean,
): void {
  let at = start;
  while (at < end && isBlank(b[at])) at++;
  if (at === end || b[at] === HASH) return;
  if (end - start >= MAX_LINE_BYTES) return;
  // The pattern: in double quotes with C escapes (the way to write a name with a space), or up to the next blank.
  let source = b;
  let from = at;
  let to = at;
  let states: number;
  const quoted = b[at] === QUOTE ? unquote(b, at, end) : null;
  if (quoted) {
    source = quoted.bytes;
    from = 0;
    to = source.length;
    states = quoted.next;
  } else {
    while (to < end && !isBlank(b[to])) to++;
    states = to;
  }
  let macro: string | null = null;
  if (to - from > MACRO_PREFIX.length && MACRO_PREFIX.every((c, i) => source[from + i] === c)) {
    // `[attr]name`: a macro. (`[attr]` and a blank is a pattern, a set of four letters.)
    from += MACRO_PREFIX.length;
    while (from < to && isBlank(source[from])) from++;
    let nameEnd = from;
    while (nameEnd < to && !isBlank(source[nameEnd]) && source[nameEnd] !== 0) nameEnd++;
    if (!validName(source, from, nameEnd)) return;
    macro = fromUtf8.decode(source.subarray(from, nameEnd));
  }
  // The attributes. One name git does not take drops the whole line.
  const attrs: Attr[] = [];
  let reserved = macro !== null && macro.startsWith('builtin_');
  for (let i = states; ;) {
    while (i < end && isBlank(b[i])) i++;
    if (i >= end) break;
    const first = b[i]!;
    let tokenEnd = i;
    let equals = -1;
    for (; tokenEnd < end && !isBlank(b[tokenEnd]); tokenEnd++) if (equals === -1 && b[tokenEnd] === EQUALS) equals = tokenEnd;
    const nameStart = first === DASH || first === BANG ? i + 1 : i;
    const nameEnd = equals === -1 ? tokenEnd : equals;
    if (!validName(b, nameStart, nameEnd)) return;
    const name = fromUtf8.decode(b.subarray(nameStart, nameEnd));
    if (name.startsWith('builtin_')) reserved = true;
    // `-name=x` unsets and `!name=x` leaves unspecified, whatever follows the `=`.
    attrs.push([name, first === DASH ? false : first === BANG ? null : equals === -1 ? true : fromUtf8.decode(b.subarray(equals + 1, tokenEnd))]);
    i = tokenEnd;
  }
  if (macro !== null) {
    into.macros.set(macro, attrs);
    if (reserved) into.reservedMacros.add(macro);
    else into.reservedMacros.delete(macro);
    return;
  }
  // A NUL ends a pattern in git (a C string); only a quoted one can hold one.
  const nul = quoted ? source.indexOf(0) : -1;
  const pattern = parsePathPattern(source, from, nul === -1 ? to : nul, { ignoreCase });
  // Negative patterns are forbidden; a trailing slash matches folders, never files (git warns and skips both).
  if (pattern.negative || pattern.mustBeDir || matchesNothing(pattern) || attrs.length === 0) return;
  into.rules.push({ pattern, attrs, reserved });
}

/**
 * The rules of one attributes file (its folder's paths are relative to it), read line by line as git's `attr.c` reads
 * them: a byte order mark at the start is skipped; only space, tab and carriage return stand between the parts of a
 * line (a carriage return alone does not end one); a pattern in double quotes is unquoted (`\\`, `\"`, `\a`, `\b`,
 * `\f`, `\n`, `\r`, `\t`, `\v`, three octal digits); a line with an attribute name git does not take (anything but
 * letters, digits, `-`, `.` and `_`) is dropped whole, as is one with `!` before its pattern, and a line of 2,048 bytes
 * or more. A file over {@link MAX_ATTRIBUTES_FILE_BYTES} comes back {@link AttributesFile.unusable}.
 * `ignoreCase`: patterns match whatever the case (`core.ignorecase`, Windows and macOS).
 */
export function parseAttributes(text: string, o: { readonly ignoreCase?: boolean } = {}): AttributesFile {
  // A UTF-16 unit is at least one byte of UTF-8, so a text this long is not measured.
  if (text.length > MAX_ATTRIBUTES_FILE_BYTES) return UNUSABLE;
  const b = utf8.encode(text);
  if (b.length > MAX_ATTRIBUTES_FILE_BYTES) return UNUSABLE;
  const into = { rules: [] as AttributeRule[], macros: new Map<string, readonly Attr[]>(), reservedMacros: new Set<string>() };
  let nul = b.indexOf(0);
  let at = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  while (at < b.length) {
    const start = at;
    let lf = b.indexOf(LF, at);
    if (lf === -1) lf = b.length;
    at = lf + 1;
    // A carriage return goes with the line feed after it; at the very end of the file it stays (a blank).
    let end = lf < b.length && lf > start && b[lf - 1] === CR ? lf - 1 : lf;
    // A NUL ends a line in git (a C string).
    if (nul !== -1 && nul < start) nul = b.indexOf(0, start);
    if (nul !== -1 && nul < end) end = nul;
    parseLine(b, start, end, into, o.ignoreCase === true);
  }
  return into;
}

/** The attributes this reader answers with; a line that sets none of them (and no macro) changes no answer. */
const READ: ReadonlySet<string> = new Set(['text', 'eol', 'filter', 'crlf', 'working-tree-encoding', 'ident']);

/**
 * git's `fill_one`: the attributes of a line that matches, from its last to its first, each only where nothing with
 * more say has set, unset or unspecified it already. A macro that is set here brings its own attributes in at that
 * point (`macroexpand_one`); unset or unspecified it brings nothing, and keeps a line with less say from setting it.
 */
function fill(found: Map<string, string | boolean | null>, attrs: readonly Attr[], macros: ReadonlyMap<string, readonly Attr[]>): void {
  // A list of the lines being read and not a call for each macro: a macro may name a macro, thousands deep.
  const open: { readonly attrs: readonly Attr[]; next: number }[] = [{ attrs, next: attrs.length - 1 }];
  while (open.length > 0) {
    const line = open[open.length - 1]!;
    if (line.next < 0) {
      open.pop();
      continue;
    }
    const [name, value] = line.attrs[line.next--]!;
    if (found.has(name)) continue;
    found.set(name, value);
    const macro = value === true ? macros.get(name) : undefined;
    if (macro) open.push({ attrs: macro, next: macro.length - 1 });
  }
}

/**
 * The attributes of repository paths, read through `read` (a file's text or `null`), each attributes file once per
 * reader. Make one for each write: the files may change between writes. Where git's answer is not known the attributes
 * carry {@link PathAttributes.unknown} (see the module comment); a `read` that fails counts as a file that is there
 * and could not be read.
 */
export function createAttributeReader(
  read: (path: string) => Promise<string | null>,
  o: { readonly ignoreCase?: boolean } = {},
): (path: string) => Promise<PathAttributes> {
  const files = new Map<string, Promise<AttributesFile>>();
  const rulesOf = (file: string) => {
    let p = files.get(file);
    if (!p) {
      p = read(file).then(
        (t) => (t ? parseAttributes(t, o) : EMPTY),
        () => UNUSABLE,
      );
      files.set(file, p);
    }
    return p;
  };
  // Macros count only from the root's file and info/attributes (git ignores them in nested files); the same for every path.
  let macrosOnce: Promise<{ readonly macros: ReadonlyMap<string, readonly Attr[]>; readonly reserved: ReadonlySet<string> }> | null = null;
  const macrosOf = () =>
    (macrosOnce ??= Promise.all([rulesOf('.gitattributes'), rulesOf('.git/info/attributes')]).then(([root, info]) => ({
      macros: new Map([...BUILTIN_MACROS, ...root.macros, ...info.macros]),
      reserved: new Set([...root.reservedMacros, ...info.reservedMacros]),
    })));
  return async (path) => {
    const bytes = utf8.encode(path);
    const nameAt = bytes.lastIndexOf(SLASH) + 1;
    // The root's file, then each folder's down to the path's own, each with where the path relative to it starts.
    const sources: { file: AttributesFile; from: number }[] = [];
    for (let chars = -1, from = 0; ;) {
      sources.push({ file: await rulesOf(chars === -1 ? '.gitattributes' : `${path.slice(0, chars)}/.gitattributes`), from });
      chars = path.indexOf('/', chars + 1);
      if (chars === -1) break;
      from = bytes.indexOf(SLASH, from) + 1;
    }
    sources.push({ file: await rulesOf('.git/info/attributes'), from: 0 });
    const { macros, reserved } = await macrosOf();
    const found = new Map<string, string | boolean | null>();
    let unknown = false;
    // git's order (`fill`): the one with most say first, `info/attributes`, then the deepest folder up to the root.
    for (let s = sources.length - 1; s >= 0; s--) {
      const { file, from } = sources[s]!;
      if (file.unusable) unknown = true;
      for (let i = file.rules.length - 1; i >= 0; i--) {
        const rule = file.rules[i]!;
        const now = matchesPathPattern(rule.pattern, bytes, from, nameAt);
        const before = rule.pattern.dependsOnGitVersion ? matchedBeforeGitFix(rule.pattern, bytes, from, nameAt) : now;
        // A line git versions read differently for this path: one of them would answer otherwise.
        const versions = before !== now || (now && (rule.reserved || rule.attrs.some(([name]) => reserved.has(name))));
        if (versions && rule.attrs.some(([name]) => READ.has(name) || macros.has(name))) unknown = true;
        if (now) fill(found, rule.attrs, macros);
      }
    }
    const text = textValue(found.get('text')) ?? textValue(found.get('crlf'));
    const eol = found.get('eol');
    const filter = found.get('filter');
    const encoding = found.get('working-tree-encoding');
    return {
      ...(text !== undefined ? { text } : {}),
      ...(eol === 'lf' || eol === 'crlf' ? { eol } : {}),
      ...(typeof filter === 'string' ? { filter } : filter === false ? { filter: false as const } : {}),
      ...(typeof encoding === 'string' ? { encoding } : {}),
      ...(found.get('ident') === true ? { ident: true } : {}),
      ...(unknown ? { unknown: true as const } : {}),
    };
  };
}

/** git's statistics of a buffer (`gather_stats` in convert.c). */
interface TextStats {
  readonly nul: number;
  readonly loneCr: number;
  readonly loneLf: number;
  readonly crlf: number;
  readonly printable: number;
  readonly nonPrintable: number;
}

function gatherStats(b: Uint8Array): TextStats {
  let nul = 0;
  let loneCr = 0;
  let loneLf = 0;
  let crlf = 0;
  let printable = 0;
  let nonPrintable = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    if (c === 13) {
      if (b[i + 1] === 10) {
        crlf++;
        i++;
      } else loneCr++;
      continue;
    }
    if (c === 10) {
      loneLf++;
      continue;
    }
    if (c === 127) nonPrintable++;
    else if (c < 32) {
      // Backspace, tab, escape and form feed count as text, as in git.
      if (c === 8 || c === 9 || c === 27 || c === 12) printable++;
      else if (c === 0) {
        nul++;
        nonPrintable++;
      } else nonPrintable++;
    } else printable++;
  }
  // A DOS end-of-file character at the very end is not counted.
  if (b.length > 0 && b[b.length - 1] === 26) nonPrintable--;
  return { nul, loneCr, loneLf, crlf, printable, nonPrintable };
}

/** git's guess that a buffer is binary (`convert_is_binary`). */
const isBinary = (s: TextStats) => s.loneCr > 0 || s.nul > 0 || s.printable >> 7 < s.nonPrintable;

/** How git converts a path (`crlf_action` in convert.c). */
type Action = 'binary' | 'text' | 'text-input' | 'text-crlf' | 'auto' | 'auto-input' | 'auto-crlf';

/** The line-ending settings that apply besides the path's attributes. */
export interface EolSettings {
  /** `core.autocrlf` (`'true'`, `'input'`, `'false'`), or `null` when not set. */
  readonly autocrlf: string | null;
  /** `core.eol` (`'lf'`, `'crlf'`, `'native'`), or `null` when not set. */
  readonly coreEol: string | null;
  /** The line ending of the computer the folder is on (`core.eol=native`): CRLF on Windows. */
  readonly native: 'lf' | 'crlf';
}

const truthy = (v: string | null) => v !== null && /^(true|yes|on|1)$/i.test(v.trim());

function actionOf(a: PathAttributes, s: EolSettings): Action {
  // `eol` overrides `text=input` too (`convert_attrs`): `text=input eol=crlf` checks out CRLF.
  let action: Action | 'undefined' =
    a.text === true ? 'text' : a.text === false ? 'binary' : a.text === 'auto' ? 'auto' : a.text === 'input' ? 'text-input' : 'undefined';
  if (action !== 'binary' && a.eol) {
    if (a.eol === 'lf') action = action === 'auto' ? 'auto-input' : 'text-input';
    else action = action === 'auto' ? 'auto-crlf' : 'text-crlf';
  }
  if (action === 'undefined') {
    const auto = s.autocrlf?.trim().toLowerCase() === 'input' ? 'input' : truthy(s.autocrlf) ? 'true' : null;
    return auto === 'input' ? 'auto-input' : auto === 'true' ? 'auto-crlf' : 'binary';
  }
  return action;
}

/** The line ending `text` and `text=auto` files get on checkout without `eol` (`output_eol`). */
function outputEolOf(action: Action, s: EolSettings): 'lf' | 'crlf' {
  if (action === 'text-input' || action === 'auto-input') return 'lf';
  if (action === 'text-crlf' || action === 'auto-crlf') return 'crlf';
  const auto = s.autocrlf?.trim().toLowerCase();
  if (auto === 'input') return 'lf';
  if (truthy(s.autocrlf ?? null)) return 'crlf';
  const eol = s.coreEol?.trim().toLowerCase();
  return eol === 'lf' ? 'lf' : eol === 'crlf' ? 'crlf' : s.native;
}

/**
 * A blob as git writes it into the working tree (`crlf_to_worktree`): lone LFs become CRLF where the path's attributes
 * and the settings ask for CRLF; `text=auto` and `core.autocrlf` leave binary files and files with any CR alone. Other
 * files are returned as they are.
 */
export function toWorktreeEol(blob: Uint8Array, a: PathAttributes, s: EolSettings): Uint8Array {
  const action = actionOf(a, s);
  if (action === 'binary' || outputEolOf(action, s) !== 'crlf') return blob;
  const stats = gatherStats(blob);
  if (stats.loneLf === 0) return blob;
  if (action.startsWith('auto') && (stats.loneCr > 0 || stats.crlf > 0 || isBinary(stats))) return blob;
  const out = new Uint8Array(blob.length + stats.loneLf);
  let j = 0;
  for (let i = 0; i < blob.length; i++) {
    const c = blob[i]!;
    if (c === 10 && (i === 0 || blob[i - 1] !== 13)) out[j++] = 13;
    out[j++] = c;
  }
  return out;
}

/**
 * A working-tree file as git puts it into the repository (`crlf_to_git`): CRLF becomes LF where the path converts line
 * endings (`text=auto` and `core.autocrlf` only for files that look like text). With `indexHasCr` (the blob the index
 * holds for the path has a CR), `text=auto` and `core.autocrlf` leave the file alone, as git does
 * (`has_crlf_in_index`), so a file committed with CRLF does not show as changed for ever.
 */
export function fromWorktreeEol(file: Uint8Array, a: PathAttributes, s: EolSettings, o: { readonly indexHasCr?: boolean } = {}): Uint8Array {
  const action = actionOf(a, s);
  if (action === 'binary') return file;
  const stats = gatherStats(file);
  if (stats.crlf === 0) return file;
  if (action.startsWith('auto') && (isBinary(stats) || o.indexHasCr)) return file;
  const out = new Uint8Array(file.length - stats.crlf);
  let j = 0;
  for (let i = 0; i < file.length; i++) if (!(file[i] === 13 && file[i + 1] === 10)) out[j++] = file[i]!;
  return out;
}

/**
 * Whether `file` is the large file the Git LFS pointer `pointer` names (its SHA-256 and size). `false` for a pointer
 * that is not one (the file was committed as it is).
 */
export async function lfsPointerMatches(pointer: Uint8Array, file: Uint8Array): Promise<boolean> {
  if (pointer.length > 1024) return false;
  const text = new TextDecoder().decode(pointer);
  if (!text.startsWith('version https://git-lfs.github.com/spec/v1\n')) return false;
  const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(text)?.[1];
  const size = /^size (\d+)$/m.exec(text)?.[1];
  if (!oid || size === undefined || Number(size) !== file.length) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', file as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('') === oid;
}

/**
 * Why git would run something on this path the browser cannot (a `filter` driver such as Git LFS or git-crypt, a
 * `working-tree-encoding`, `ident`), or `null`: the browser neither stages nor writes such a file, since its bytes in
 * the working tree are not the blob's. `'unknown'`: the reader could not say what git does with the path
 * ({@link PathAttributes.unknown}), which counts the same.
 */
export function needsFilter(a: PathAttributes): 'lfs' | 'filter' | 'encoding' | 'ident' | 'unknown' | null {
  if (a.unknown) return 'unknown';
  if (a.filter === 'lfs') return 'lfs';
  if (typeof a.filter === 'string') return 'filter';
  if (a.encoding !== undefined && !/^utf-?8$/i.test(a.encoding)) return 'encoding';
  if (a.ident) return 'ident';
  return null;
}

/** Whether git converts line endings on this path at all (`text`, `eol`, `core.autocrlf`); `false` for binary ones. */
export function convertsEol(a: PathAttributes, s: EolSettings): boolean {
  return actionOf(a, s) !== 'binary';
}
