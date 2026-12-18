/**
 * `.gitattributes` and line endings for the web engine's writes in a local folder (the local folder mode's write phase,
 * F59, D-61): desktop git checked the folder out with its line-ending rules, so a file the browser writes back into it
 * (discard, restore, switching branches) has to get the same line endings git would give it, and a file it compares
 * with the index has to be read the way git reads it. Only what that needs is here:
 *
 * - {@link createAttributeReader}: the attributes of a path from `.gitattributes` in its folder and every folder above
 *   it, and `.git/info/attributes` (git's order: the deeper file wins, the later line wins, `info/attributes` above
 *   all). Patterns as in `.gitignore`, without negation, matched as git matches them and in a time a pattern cannot
 *   stretch (`path-pattern.ts`, `wildmatch.ts`, review R3-8).
 * - {@link toWorktreeEol} and {@link fromWorktreeEol}: git's `convert.c` rules for `text`, `eol`, `core.autocrlf` and
 *   `core.eol` on checkout and on add.
 * - {@link needsFilter}: what the browser cannot convert at all (`filter` drivers such as Git LFS or git-crypt,
 *   `working-tree-encoding`, `ident`), so it neither stages nor writes such files.
 * - {@link lfsPointerMatches}: whether a file is the one a Git LFS pointer names (desktop git checks out the large file
 *   itself, the index holds the pointer).
 *
 * **The reader never answers "no filter" where it does not know** (the review of the round 3 fixes, P1, P5): a file that
 * git encrypts or keeps in Git LFS and the browser takes for an ordinary one is staged as it lies in the folder, the
 * secret in clear. So where it cannot say what git does with a path, the path's attributes carry
 * {@link PathAttributes.unknown}, {@link needsFilter} answers `'unknown'`, and the local folder mode refuses to stage
 * or write the file, as it does for a filtered one. That is the answer
 * - for every path below the folder of an attributes file that is larger than {@link MAX_ATTRIBUTES_FILE_BYTES} or
 *   that could not be read (git uses a file of up to 100 MB);
 * - for a path that a line matches in one reading of git and not in the other, where git versions read the line's
 *   pattern differently (`**` right after a plain start such as `/secrets**`, `path-pattern.ts`: git before its fix
 *   of late 2025, 2.43 among them, matches more paths), and the line sets or unsets an attribute read here or a macro.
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

type Attr = readonly [string, string | boolean | null];

/** One line of an attributes file with a pattern. */
export interface AttributeRule {
  /** The pattern, for a path relative to the folder of the file. Its matcher is made when a path first gets that far. */
  readonly pattern: PathPattern;
  /** The attributes of the line, in its order. */
  readonly attrs: readonly Attr[];
}

const utf8 = new TextEncoder();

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
  /** The file is too large or could not be read: what git reads from it is not known. */
  readonly unusable?: true;
}

const EMPTY: AttributesFile = { rules: [], macros: new Map() };
const UNUSABLE: AttributesFile = { ...EMPTY, unusable: true };

const tokensToAttrs = (tokens: readonly string[]): Attr[] => {
  const attrs: Attr[] = [];
  for (const t of tokens) {
    if (t === '') continue;
    if (t.startsWith('-')) attrs.push([t.slice(1), false]);
    else if (t.startsWith('!')) attrs.push([t.slice(1), null]);
    else if (t.includes('=')) attrs.push([t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)]);
    else attrs.push([t, true]);
  }
  return attrs;
};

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

/**
 * The rules of one attributes file (its folder's paths are relative to it). Lines git would ignore are skipped. A
 * file over {@link MAX_ATTRIBUTES_FILE_BYTES} comes back {@link AttributesFile.unusable}.
 * `ignoreCase`: patterns match whatever the case (`core.ignorecase`, Windows and macOS).
 */
export function parseAttributes(text: string, o: { readonly ignoreCase?: boolean } = {}): AttributesFile {
  // A UTF-16 unit is at least one byte of UTF-8, so a text this long is not measured.
  if (text.length > MAX_ATTRIBUTES_FILE_BYTES || utf8.encode(text).length > MAX_ATTRIBUTES_FILE_BYTES) return UNUSABLE;
  const rules: AttributeRule[] = [];
  const macros = new Map<string, readonly Attr[]>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('"')) continue;
    // A UTF-16 unit is at most three bytes of UTF-8, so a short line is not measured.
    if (raw.length * 3 >= MAX_LINE_BYTES && utf8.encode(raw).length >= MAX_LINE_BYTES) continue;
    if (line.startsWith('[attr]')) {
      const [name, ...tokens] = line
        .slice('[attr]'.length)
        .trim()
        .split(/[ \t]+/);
      if (name && !name.startsWith('-') && !name.startsWith('!')) macros.set(name, tokensToAttrs(tokens));
      continue;
    }
    const [pattern, ...tokens] = line.split(/[ \t]+/);
    // Negative patterns are forbidden; a trailing slash matches folders, never files (git warns and skips both).
    if (!pattern || pattern.startsWith('!') || pattern.endsWith('/') || tokens.length === 0) continue;
    const attrs = tokensToAttrs(tokens);
    // A pattern with a slash is for the path from the file's folder (git drops one leading slash); another one is
    // for the file name alone (`path-pattern.ts`).
    const bytes = utf8.encode(pattern);
    const parsed = parsePathPattern(bytes, 0, bytes.length, { ignoreCase: o.ignoreCase === true });
    if (!matchesNothing(parsed)) rules.push({ pattern: parsed, attrs });
  }
  return { rules, macros };
}

/** The attributes this reader answers with; a line that sets none of them (and no macro) changes no answer. */
const READ: ReadonlySet<string> = new Set(['text', 'eol', 'filter', 'crlf', 'working-tree-encoding', 'ident']);

/**
 * Folds the attributes git reads for line endings and filters, the old `crlf` included. A macro set on a path sets its
 * attributes where it stands in the line (later ones win, as in git's `fill_one`); unset or unspecified, it expands
 * to nothing.
 */
function apply(into: Map<string, string | boolean | null>, attrs: readonly Attr[], macros: ReadonlyMap<string, readonly Attr[]>, depth = 0): void {
  for (const [name, value] of attrs) {
    const macro = macros.get(name);
    if (macro && value === true && depth < 8) apply(into, macro, macros, depth + 1);
    // The attribute git used before `text`, kept apart: it counts only where `text` is unspecified.
    if (READ.has(name)) into.set(name, value);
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
  return async (path) => {
    const parts = path.split('/');
    // Lowest precedence first: the root's file, each folder down to the path's own, then `.git/info/attributes`.
    const sources: { base: string; file: AttributesFile }[] = [];
    for (let i = 0; i < parts.length; i++) {
      const base = parts.slice(0, i).join('/');
      sources.push({ base, file: await rulesOf(base === '' ? '.gitattributes' : `${base}/.gitattributes`) });
    }
    const info = await rulesOf('.git/info/attributes');
    sources.push({ base: '', file: info });
    // Macros count only from the root's file and info/attributes (git ignores them in nested files).
    const macros = new Map([...BUILTIN_MACROS, ...sources[0]!.file.macros, ...info.macros]);
    const found = new Map<string, string | boolean | null>();
    let unknown = false;
    for (const { base, file } of sources) {
      if (file.unusable) unknown = true;
      if (file.rules.length === 0) continue;
      const rel = utf8.encode(base === '' ? path : path.slice(base.length + 1));
      const nameAt = rel.lastIndexOf(0x2f) + 1;
      for (const r of file.rules) {
        const now = matchesPathPattern(r.pattern, rel, 0, nameAt);
        // A line git versions read differently for this path: one of them would answer otherwise.
        if (
          r.pattern.dependsOnGitVersion &&
          matchedBeforeGitFix(r.pattern, rel, 0, nameAt) !== now &&
          r.attrs.some(([name]) => READ.has(name) || macros.has(name))
        )
          unknown = true;
        if (now) apply(found, r.attrs, macros);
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
