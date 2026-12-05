/**
 * Hunspell flags (FR-CHECK-12, D-33). A flag is a number: one Unicode code point for `FLAG char` (the default) and
 * `FLAG UTF-8`, a pair of code points for `FLAG long`, a decimal number for `FLAG num`. Flags are read as code points,
 * not bytes, so dictionaries converted to UTF-8 without `FLAG UTF-8` (hu, cs) keep their flags apart.
 */

export type FlagMode = 'char' | 'long' | 'num' | 'utf8';
export type Flag = number;
export type FlagSet = ReadonlySet<Flag>;

/** The empty flag set (shared; never mutated). */
export const EMPTY_FLAGS: FlagSet = new Set<Flag>();

/** Marker of the hidden all-caps homonyms (Hunspell ONLYUPCASEFLAG); no dictionary flag can take this value. */
export const ONLYUPCASE: Flag = -1;

/** `FLAG` directive value -> mode. Unknown values fall back to single characters, as Hunspell does. */
export function parseFlagMode(value: string | undefined): FlagMode {
  switch ((value ?? '').toLowerCase()) {
    case 'long':
      return 'long';
    case 'num':
      return 'num';
    case 'utf-8':
    case 'utf8':
      return 'utf8';
    default:
      return 'char';
  }
}

const LONG_BASE = 0x110000;

/** Decodes a flag vector (`.dic` flags, affix continuation classes, COMPOUNDRULE parts). */
export function decodeFlags(raw: string, mode: FlagMode): Flag[] {
  const out: Flag[] = [];
  if (raw === '') return out;
  if (mode === 'num') {
    for (const part of raw.split(',')) {
      const t = part.trim();
      if (/^\d+$/.test(t)) out.push(Number(t));
    }
    return out;
  }
  if (mode === 'long') {
    let first = -1;
    for (const ch of raw) {
      const cp = ch.codePointAt(0)!;
      if (first < 0) first = cp;
      else {
        out.push(first * LONG_BASE + cp);
        first = -1;
      }
    }
    return out; // a dangling odd character is ignored, as in Hunspell
  }
  for (const ch of raw) out.push(ch.codePointAt(0)!);
  return out;
}

/** Decodes one flag (the value of FORBIDDENWORD, NEEDAFFIX, …); `undefined` when the value is empty. */
export function decodeFlag(raw: string | undefined, mode: FlagMode): Flag | undefined {
  if (raw === undefined) return undefined;
  return decodeFlags(raw, mode)[0];
}

/** Human-readable form of a flag (tests and diagnostics). */
export function flagToString(flag: Flag, mode: FlagMode): string {
  if (flag === ONLYUPCASE) return '<onlyupcase>';
  if (mode === 'num') return String(flag);
  if (mode === 'long') return String.fromCodePoint(Math.floor(flag / LONG_BASE), flag % LONG_BASE);
  return String.fromCodePoint(flag);
}

/** `true` when `flag` is defined and in `set`. */
export function hasFlag(set: FlagSet, flag: Flag | undefined): boolean {
  return flag !== undefined && set.has(flag);
}

/**
 * Interns flag sets: dictionaries repeat the same flag strings tens of thousands of times, so equal strings share one
 * immutable set.
 */
export class FlagInterner {
  private readonly sets = new Map<string, FlagSet>();

  constructor(private readonly mode: FlagMode) {}

  /** The set for a raw flag string, optionally with extra flags (e.g. the hidden-homonym marker). */
  get(raw: string, extra?: Flag): FlagSet {
    const key = extra === undefined ? raw : `${raw}\u0000${extra}`;
    let set = this.sets.get(key);
    if (!set) {
      const flags = decodeFlags(raw, this.mode);
      if (extra !== undefined) flags.push(extra);
      set = flags.length === 0 ? EMPTY_FLAGS : new Set(flags);
      this.sets.set(key, set);
    }
    return set;
  }

  /** The set for already decoded flags (AF aliases, runtime words). */
  of(flags: Iterable<Flag>): FlagSet {
    const list = [...new Set(flags)].sort((a, b) => a - b);
    if (list.length === 0) return EMPTY_FLAGS;
    const key = `\u0001${list.join(',')}`;
    let set = this.sets.get(key);
    if (!set) {
      set = new Set(list);
      this.sets.set(key, set);
    }
    return set;
  }
}
