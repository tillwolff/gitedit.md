/**
 * `.aff` parser (FR-CHECK-12, D-33): Hunspell 1.7 directives, read line by line in file order (so `FLAG`, `IGNORE`
 * and `AF` apply to the lines after them, as in Hunspell). The parser is lenient where Hunspell is strict: blank and
 * comment lines inside counted tables are skipped, a count that does not match the number of lines is tolerated, and
 * malformed lines are reported in `warnings` instead of failing the whole dictionary.
 */
import { parseCondition, type Condition } from './condition';
import { ConvTable } from './conv';
import { decodeFlag, decodeFlags, EMPTY_FLAGS, FlagInterner, parseFlagMode, type Flag, type FlagMode, type FlagSet } from './flags';

export interface AffixEntry {
  readonly kind: 'P' | 'S';
  readonly flag: Flag;
  /** Cross product with the other affix kind allowed (`Y` in the class header). */
  readonly cross: boolean;
  readonly strip: string;
  readonly append: string;
  readonly condition: Condition;
  readonly conditionSource: string;
  /** Continuation flags (`/flags` after the append); empty when none. */
  readonly cont: FlagSet;
  /** Morphological fields after the condition (unused by spelling). */
  readonly morph: string;
  /** Definition order over all prefixes and suffixes. */
  readonly order: number;
}

/** REP entry: `out[0]` anywhere, `out[1]` at the word start (`^`), `out[2]` at the end (`$`), `out[3]` whole word. */
export interface RepEntry {
  readonly pattern: string;
  readonly out: readonly [string, string, string, string];
}

/** COMPOUNDRULE element: a flag with an optional `*` or `?` quantifier. */
interface CompoundRuleItem {
  readonly flag: Flag;
  readonly q: '' | '*' | '?';
}
export type CompoundRule = readonly CompoundRuleItem[];

/** CHECKCOMPOUNDPATTERN `end[/flag] begin[/flag] [replacement]`. */
export interface CompoundPattern {
  readonly pattern: string;
  readonly cond: Flag | undefined;
  readonly pattern2: string;
  readonly cond2: Flag | undefined;
  /** The "simplified compound" replacement (third field); parsed, not applied (no catalogue dictionary uses it). */
  readonly replacement: string | undefined;
}

interface AffFlags {
  readonly forbidden: Flag | undefined;
  readonly needAffix: Flag | undefined;
  readonly onlyInCompound: Flag | undefined;
  readonly keepCase: Flag | undefined;
  readonly circumfix: Flag | undefined;
  readonly noSuggest: Flag | undefined;
  /** NONGRAMSUGGEST: the word is suggested by the edit phases but never by the n-gram phase. */
  readonly noNgramSuggest: Flag | undefined;
  readonly warn: Flag | undefined;
  readonly substandard: Flag | undefined;
  readonly compoundFlag: Flag | undefined;
  readonly compoundBegin: Flag | undefined;
  readonly compoundMiddle: Flag | undefined;
  readonly compoundEnd: Flag | undefined;
  readonly compoundPermit: Flag | undefined;
  readonly compoundForbid: Flag | undefined;
  readonly compoundRoot: Flag | undefined;
  readonly forceUcase: Flag | undefined;
}

export interface AffData {
  /** `SET` value as written, or `undefined`. */
  readonly encoding: string | undefined;
  readonly flagMode: FlagMode;
  /** `LANG` value as written, or `undefined`. */
  readonly lang: string | undefined;
  readonly tryChars: string;
  /** KEY rows separated by `|` (Hunspell's QWERTY default when missing). */
  readonly key: string;
  /** The `.aff` has a KEY line (otherwise {@link key} is the default; suggestions use QWERTZ for German then). */
  readonly keyGiven: boolean;
  readonly wordChars: string;
  readonly ignore: string;
  readonly flags: AffFlags;
  /** COMPOUNDMIN in characters (default 3, at least 1). */
  readonly compoundMin: number;
  /** COMPOUNDWORDMAX, `-1` when unlimited. */
  readonly compoundWordMax: number;
  readonly checkCompoundDup: boolean;
  readonly checkCompoundRep: boolean;
  readonly checkCompoundCase: boolean;
  readonly checkCompoundTriple: boolean;
  readonly simplifiedTriple: boolean;
  readonly compoundMoreSuffixes: boolean;
  readonly checkSharps: boolean;
  readonly fullStrip: boolean;
  readonly forbidWarn: boolean;
  readonly complexPrefixes: boolean;
  readonly maxCpdSugs: number;
  readonly maxNgramSugs: number;
  readonly maxDiff: number;
  readonly onlyMaxDiff: boolean;
  readonly noSplitSugs: boolean;
  readonly sugsWithDots: boolean;
  readonly rep: readonly RepEntry[];
  /** MAP groups: each group lists characters (or parenthesised strings) that are related. */
  readonly map: readonly (readonly string[])[];
  readonly phone: readonly (readonly [string, string])[];
  readonly iconv: ConvTable;
  readonly oconv: ConvTable;
  /** BREAK patterns; Hunspell's default `-`, `^-`, `-$` when the directive is missing; `BREAK 0` turns breaking off. */
  readonly breakPatterns: readonly string[];
  readonly compoundRules: readonly CompoundRule[];
  readonly compoundPatterns: readonly CompoundPattern[];
  readonly prefixes: readonly AffixEntry[];
  readonly suffixes: readonly AffixEntry[];
  /** AF aliases (`.dic` flag field `5` means `aliasFlags[4]`). */
  readonly aliasFlags: readonly FlagSet[];
  readonly aliasMorph: readonly string[];
  readonly interner: FlagInterner;
  /** Problems found while parsing (malformed lines); the dictionary still loads. */
  readonly warnings: readonly string[];
}

const DEFAULT_KEY = 'qwertyuiop|asdfghjkl|zxcvbnm';
const DEFAULT_BREAK: readonly string[] = ['-', '^-', '-$'];

const TABLES = new Set(['REP', 'MAP', 'PHONE', 'BREAK', 'ICONV', 'OCONV', 'COMPOUNDRULE', 'CHECKCOMPOUNDPATTERN', 'AF', 'AM']);

/** Splits a line at spaces and tabs only (Hunspell `mystrsep`), never at other Unicode spaces. */
/**
 * `line` without the spaces and tabs at its ends: what `line.replace(/^[ \t]+|[ \t]+$/g, '')` gave, in one pass. That
 * expression is tried at every position of the line, and from every blank of a run that does not reach the end it
 * walks to the end of the run, which takes the square of the run's length (CodeQL js/polynomial-redos). Not `trim()`,
 * which also takes no-break spaces and the other white space of Unicode that an affix file may hold as a character.
 */
export function trimBlanks(line: string): string {
  const blank = (c: number): boolean => c === 0x20 || c === 0x09;
  let from = 0;
  let to = line.length;
  while (from < to && blank(line.charCodeAt(from))) from++;
  while (to > from && blank(line.charCodeAt(to - 1))) to--;
  return from === 0 && to === line.length ? line : line.slice(from, to);
}

function fields(line: string): string[] {
  return line.split(/[ \t]+/).filter((f) => f !== '');
}

function removeChars(s: string, chars: string): string {
  if (chars === '' || s === '') return s;
  let out = '';
  for (const ch of s) if (!chars.includes(ch)) out += ch;
  return out;
}

/** MAP entry `aáâ(ss)ß` -> `['a', 'á', 'â', 'ss', 'ß']`. */
function parseMapEntry(s: string): string[] {
  const out: string[] = [];
  const cps = Array.from(s);
  for (let i = 0; i < cps.length; i++) {
    if (cps[i] === '(') {
      const end = cps.indexOf(')', i + 1);
      if (end > i) {
        out.push(cps.slice(i + 1, end).join(''));
        i = end;
        continue;
      }
    }
    out.push(cps[i]!);
  }
  return out;
}

export function parseAff(text: string): AffData {
  const warnings: string[] = [];
  let flagMode: FlagMode = 'char';
  let interner = new FlagInterner(flagMode);
  let encoding: string | undefined;
  let lang: string | undefined;
  let tryChars = '';
  let key = '';
  let wordChars = '';
  let ignore = '';
  const flags: { -readonly [K in keyof AffFlags]: AffFlags[K] } = {
    forbidden: undefined,
    needAffix: undefined,
    onlyInCompound: undefined,
    keepCase: undefined,
    circumfix: undefined,
    noSuggest: undefined,
    noNgramSuggest: undefined,
    warn: undefined,
    substandard: undefined,
    compoundFlag: undefined,
    compoundBegin: undefined,
    compoundMiddle: undefined,
    compoundEnd: undefined,
    compoundPermit: undefined,
    compoundForbid: undefined,
    compoundRoot: undefined,
    forceUcase: undefined,
  };
  let compoundMin = -1;
  let compoundWordMax = -1;
  const bool = {
    checkCompoundDup: false,
    checkCompoundRep: false,
    checkCompoundCase: false,
    checkCompoundTriple: false,
    simplifiedTriple: false,
    compoundMoreSuffixes: false,
    checkSharps: false,
    fullStrip: false,
    forbidWarn: false,
    complexPrefixes: false,
    onlyMaxDiff: false,
    noSplitSugs: false,
    sugsWithDots: false,
  };
  let maxCpdSugs = -1;
  let maxNgramSugs = -1;
  let maxDiff = -1;
  const rep: RepEntry[] = [];
  const map: string[][] = [];
  const phone: [string, string][] = [];
  const iconv = new ConvTable();
  const oconv = new ConvTable();
  let breakPatterns: string[] | null = null;
  const compoundRules: CompoundRule[] = [];
  const compoundPatterns: CompoundPattern[] = [];
  const prefixes: AffixEntry[] = [];
  const suffixes: AffixEntry[] = [];
  const aliasFlags: FlagSet[] = [];
  const aliasMorph: string[] = [];
  const tableLeft = new Map<string, number>();
  const affixLeft = new Map<string, { left: number; cross: boolean }>();
  let order = 0;

  const flagValue = (raw: string | undefined) => decodeFlag(raw, flagMode);
  const contFlags = (raw: string): FlagSet => {
    if (raw === '') return EMPTY_FLAGS;
    if (aliasFlags.length > 0 && /^\d+$/.test(raw)) return aliasFlags[Number(raw) - 1] ?? EMPTY_FLAGS;
    return interner.get(raw);
  };

  const lines = text.split(/\r?\n|\r/);
  if (lines.length > 0 && lines[0]!.charCodeAt(0) === 0xfeff) lines[0] = lines[0]!.slice(1);
  for (let n = 0; n < lines.length; n++) {
    const line = trimBlanks(lines[n]!);
    if (line === '' || line.startsWith('#')) continue;
    const t = fields(line);
    const d = t[0]!;
    const where = `line ${n + 1}`;

    if (d === 'PFX' || d === 'SFX') {
      if (t.length < 4) {
        warnings.push(`${where}: affix line is too short`);
        continue;
      }
      const flag = flagValue(t[1]);
      if (flag === undefined) {
        warnings.push(`${where}: affix flag is missing`);
        continue;
      }
      const k = `${d}${flag}`;
      const state = affixLeft.get(k);
      if (!state || state.left <= 0) {
        const count = /^\d+$/.test(t[3]!) ? Number(t[3]) : NaN;
        if (Number.isNaN(count)) {
          warnings.push(`${where}: affix header has no entry count`);
          continue;
        }
        affixLeft.set(k, { left: count, cross: t[2] === 'Y' });
        continue;
      }
      state.left--;
      const strip = t[2] === '0' ? '' : t[2]!;
      const field = t[3]!;
      const slash = field.indexOf('/');
      let append = slash >= 0 ? field.slice(0, slash) : field;
      const contRaw = slash >= 0 ? field.slice(slash + 1) : '';
      if (append === '0') append = '';
      append = removeChars(append, ignore);
      const conditionSource = t[4] ?? '.';
      const entry: AffixEntry = {
        kind: d === 'PFX' ? 'P' : 'S',
        flag,
        cross: state.cross,
        strip,
        append,
        condition: parseCondition(conditionSource),
        conditionSource,
        cont: contFlags(contRaw),
        morph: t.slice(5).join(' '),
        order: order++,
      };
      (d === 'PFX' ? prefixes : suffixes).push(entry);
      continue;
    }

    if (TABLES.has(d)) {
      const left = tableLeft.get(d) ?? 0;
      if (left <= 0 && t.length >= 2 && /^\d+$/.test(t[1]!)) {
        const count = Number(t[1]);
        tableLeft.set(d, count);
        if (d === 'BREAK') breakPatterns = [];
        continue;
      }
      if (left > 0) tableLeft.set(d, left - 1);
      const a = t[1];
      const b = t[2];
      if (a === undefined) {
        warnings.push(`${where}: ${d} entry is empty`);
        continue;
      }
      switch (d) {
        case 'REP': {
          if (b === undefined) {
            warnings.push(`${where}: REP entry needs a replacement`);
            break;
          }
          let pattern = a;
          let type = 0;
          if (pattern.startsWith('^')) {
            pattern = pattern.slice(1);
            type = 1;
          }
          if (pattern.endsWith('$')) {
            pattern = pattern.slice(0, -1);
            type += 2;
          }
          pattern = pattern.replaceAll('_', ' ');
          if (pattern === '') break;
          const out: [string, string, string, string] = ['', '', '', ''];
          out[type] = b.replaceAll('_', ' ');
          rep.push({ pattern, out });
          break;
        }
        case 'MAP':
          map.push(parseMapEntry(a));
          break;
        case 'PHONE':
          if (b !== undefined) phone.push([a, b]);
          break;
        case 'BREAK':
          (breakPatterns ??= []).push(a);
          break;
        case 'ICONV':
          if (b !== undefined) iconv.add(a, b);
          break;
        case 'OCONV':
          if (b !== undefined) oconv.add(a, b);
          break;
        case 'COMPOUNDRULE':
          compoundRules.push(parseCompoundRule(a, flagMode));
          break;
        case 'CHECKCOMPOUNDPATTERN': {
          if (b === undefined) {
            warnings.push(`${where}: CHECKCOMPOUNDPATTERN needs two patterns`);
            break;
          }
          const split = (s: string): [string, Flag | undefined] => {
            const i = s.indexOf('/');
            return i >= 0 ? [s.slice(0, i), flagValue(s.slice(i + 1))] : [s, undefined];
          };
          const [pattern, cond] = split(a);
          const [pattern2, cond2] = split(b);
          const r = t[3];
          compoundPatterns.push({ pattern, cond, pattern2, cond2, replacement: r !== undefined && !r.startsWith('#') ? r : undefined });
          break;
        }
        case 'AF':
          aliasFlags.push(interner.get(a));
          break;
        case 'AM':
          aliasMorph.push(t.slice(1).join(' '));
          break;
      }
      continue;
    }

    const v = t[1];
    switch (d) {
      case 'SET':
        encoding = v;
        break;
      case 'FLAG':
        flagMode = parseFlagMode(v);
        interner = new FlagInterner(flagMode);
        break;
      case 'LANG':
        lang = v;
        break;
      case 'TRY':
        tryChars = v ?? '';
        break;
      case 'KEY':
        key = v ?? '';
        break;
      case 'WORDCHARS':
        wordChars = v ?? '';
        break;
      case 'IGNORE':
        ignore = v ?? '';
        break;
      case 'FORBIDDENWORD':
        flags.forbidden = flagValue(v);
        break;
      case 'NEEDAFFIX':
      case 'PSEUDOROOT':
        flags.needAffix = flagValue(v);
        break;
      case 'ONLYINCOMPOUND':
        flags.onlyInCompound = flagValue(v);
        break;
      case 'KEEPCASE':
        flags.keepCase = flagValue(v);
        break;
      case 'CIRCUMFIX':
        flags.circumfix = flagValue(v);
        break;
      case 'NOSUGGEST':
        flags.noSuggest = flagValue(v);
        break;
      case 'NONGRAMSUGGEST':
        flags.noNgramSuggest = flagValue(v);
        break;
      case 'WARN':
        flags.warn = flagValue(v);
        break;
      case 'SUBSTANDARD':
        flags.substandard = flagValue(v);
        break;
      case 'COMPOUNDFLAG':
        flags.compoundFlag = flagValue(v);
        break;
      case 'COMPOUNDBEGIN':
      case 'COMPOUNDFIRST':
        flags.compoundBegin = flagValue(v);
        break;
      case 'COMPOUNDMIDDLE':
        flags.compoundMiddle = flagValue(v);
        break;
      case 'COMPOUNDEND':
      case 'COMPOUNDLAST':
        flags.compoundEnd = flagValue(v);
        break;
      case 'COMPOUNDPERMITFLAG':
        flags.compoundPermit = flagValue(v);
        break;
      case 'COMPOUNDFORBIDFLAG':
        flags.compoundForbid = flagValue(v);
        break;
      case 'COMPOUNDROOT':
        flags.compoundRoot = flagValue(v);
        break;
      case 'FORCEUCASE':
        flags.forceUcase = flagValue(v);
        break;
      case 'COMPOUNDMIN':
        compoundMin = Math.max(1, Number.parseInt(v ?? '', 10) || 1);
        break;
      case 'COMPOUNDWORDMAX':
        compoundWordMax = Number.parseInt(v ?? '', 10) || -1;
        break;
      case 'MAXCPDSUGS':
        maxCpdSugs = Number.parseInt(v ?? '', 10);
        break;
      case 'MAXNGRAMSUGS':
        maxNgramSugs = Number.parseInt(v ?? '', 10);
        break;
      case 'MAXDIFF':
        maxDiff = Number.parseInt(v ?? '', 10);
        break;
      case 'CHECKCOMPOUNDDUP':
        bool.checkCompoundDup = true;
        break;
      case 'CHECKCOMPOUNDREP':
        bool.checkCompoundRep = true;
        break;
      case 'CHECKCOMPOUNDCASE':
        bool.checkCompoundCase = true;
        break;
      case 'CHECKCOMPOUNDTRIPLE':
        bool.checkCompoundTriple = true;
        break;
      case 'SIMPLIFIEDTRIPLE':
        bool.simplifiedTriple = true;
        break;
      case 'COMPOUNDMORESUFFIXES':
        bool.compoundMoreSuffixes = true;
        break;
      case 'CHECKSHARPS':
        bool.checkSharps = true;
        break;
      case 'FULLSTRIP':
        bool.fullStrip = true;
        break;
      case 'FORBIDWARN':
        bool.forbidWarn = true;
        break;
      case 'COMPLEXPREFIXES':
        bool.complexPrefixes = true;
        warnings.push(`${where}: COMPLEXPREFIXES is not supported; prefixes are checked like in other dictionaries`);
        break;
      case 'ONLYMAXDIFF':
        bool.onlyMaxDiff = true;
        break;
      case 'NOSPLITSUGS':
        bool.noSplitSugs = true;
        break;
      case 'SUGSWITHDOTS':
        bool.sugsWithDots = true;
        break;
      default:
        break; // metadata (NAME, VERSION, HOME, …) and Hungarian-only directives
    }
  }

  for (const [k, s] of affixLeft) if (s.left > 0) warnings.push(`${k}: ${s.left} affix entr${s.left === 1 ? 'y is' : 'ies are'} missing`);

  return {
    encoding,
    flagMode,
    lang,
    tryChars,
    key: key || DEFAULT_KEY,
    keyGiven: key !== '',
    wordChars,
    ignore,
    flags,
    compoundMin: compoundMin < 1 ? 3 : compoundMin,
    compoundWordMax,
    ...bool,
    maxCpdSugs,
    maxNgramSugs,
    maxDiff,
    rep,
    map,
    phone,
    iconv,
    oconv,
    breakPatterns: breakPatterns ?? [...DEFAULT_BREAK],
    compoundRules,
    compoundPatterns,
    prefixes,
    suffixes,
    aliasFlags,
    aliasMorph,
    interner,
    warnings,
  };
}

/** `n*1t` (char flags), `(N1)(n2)*` (long/num flags in parentheses). */
export function parseCompoundRule(source: string, mode: FlagMode): CompoundRule {
  const items: { flag: Flag; q: '' | '*' | '?' }[] = [];
  const cps = Array.from(source);
  const hasParens = source.includes('(');
  if (!hasParens && (mode === 'long' || mode === 'num')) {
    for (const flag of decodeFlags(source, mode)) items.push({ flag, q: '' });
    return items;
  }
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i]!;
    if (c === '*' || c === '?') {
      const last = items[items.length - 1];
      if (last) last.q = c;
      continue;
    }
    let part = c;
    if (c === '(') {
      const end = cps.indexOf(')', i + 1);
      if (end > i) {
        part = cps.slice(i + 1, end).join('');
        i = end;
      }
    }
    for (const flag of decodeFlags(part, mode)) items.push({ flag, q: '' });
  }
  return items;
}
