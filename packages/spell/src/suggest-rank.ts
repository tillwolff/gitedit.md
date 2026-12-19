/**
 * Final ordering of suggestions (FR-CHECK-12, D-33). Hunspell lists suggestions in the order its phases find them; we
 * keep that order for ties but sort by a frequency-free cost of turning the misspelling into the suggestion, so the
 * obvious correction comes first: a weighted Damerau-Levenshtein distance where swapped neighbours, missing or extra
 * doubled letters, a silent `h`, vowels, neighbouring keys, letters that differ by a diacritic only, sound-alike
 * consonants and the dictionary's own REP rules (`ß` <-> `ss`, `ae` -> `ä`, `shun` -> `tion`, …) cost less than an
 * arbitrary edit; a missing letter costs a little less than an extra one; changing the first letter costs extra
 * (people rarely get it wrong); splitting into two words costs more when a part is a single letter. German adds the
 * common `ck`/`k`, `tz`/`z`, `dt`/`t`, … confusions and a cheaper linking `s` (Fugen-s). The caller subtracts a bonus
 * when the suggestion sounds like the misspelling (`suggest-phonetic.ts`).
 */
import type { RepEntry } from './aff';

/** Costs of the weighted edit distance (an arbitrary insertion, deletion or substitution costs 1). */
export const COST = {
  substitute: 1,
  substituteDiacritic: 0.4,
  substituteNearKey: 0.75,
  substituteVowel: 0.7,
  substituteSoundAlike: 0.7,
  /** Deleting a letter the misspelling has too much. */
  indel: 1,
  /** Inserting a letter the misspelling lacks (omissions are more common than extra letters). */
  insert: 0.95,
  indelDoubled: 0.5,
  indelH: 0.7,
  indelVowel: 0.8,
  /** German linking `s` (`Arbeitplatz` -> `Arbeitsplatz`). */
  indelLinkingS: 0.7,
  insertApostrophe: 0.3,
  insertSpace: 1,
  insertHyphen: 1.1,
  /** Added for each single-letter word a split creates (`h append`). */
  singleLetterWord: 0.3,
  transpose: 0.55,
  confusion: 0.5,
  /** A REP rule of three or more letters (`alot` -> `a lot`, `shun` -> `tion`) is a specific, deliberate hint. */
  confusionSpecific: 0.25,
  firstLetter: 0.5,
} as const;

/** Keyboard rows used when a dictionary has no KEY (Hunspell's QWERTY default; QWERTZ for German). */
export const QWERTY_KEY = 'qwertyuiop|asdfghjkl|zxcvbnm';
export const QWERTZ_KEY = 'qwertzuiopü|asdfghjklöä|yxcvbnm';

const VOWELS = new Set(Array.from('aeiouyäöüàáâãåæèéêëìíîïòóôõøùúûýÿœ', (c) => c.codePointAt(0)!));

/** Consonant pairs that sound alike in many languages (both directions). */
const SOUND_ALIKE: readonly (readonly [string, string])[] = [
  ['c', 'k'],
  ['c', 's'],
  ['s', 'z'],
  ['k', 'q'],
  ['d', 't'],
  ['b', 'p'],
  ['g', 'k'],
  ['f', 'v'],
  ['v', 'w'],
  ['i', 'y'],
  ['j', 'g'],
  ['m', 'n'],
  ['ß', 's'],
];

/** Common German spelling confusions (both directions are added). */
const GERMAN_CONFUSIONS: readonly (readonly [string, string])[] = [
  ['ck', 'k'],
  ['tz', 'z'],
  ['dt', 't'],
  ['dt', 'd'],
  ['äu', 'eu'],
  ['ai', 'ei'],
  ['x', 'chs'],
  ['x', 'ks'],
  ['v', 'f'],
  ['ph', 'f'],
  ['th', 't'],
  ['ß', 'ss'],
];

/**
 * German compounds whose joint is written once although it is spoken (nearly) twice, misspelled -> correct: the
 * linking `s` between two `t` (`Geburtag` -> `Geburtstag`, `Hochzeitag`, `Arbeiteilung`) and a part ending in `st`
 * before one starting with `st` (`Autobahnrastätte` -> `Autobahnraststätte`, `Kunstoff` -> `Kunststoff`). Specific
 * hints, so they cost like a REP rule of three or more letters.
 */
const GERMAN_DROPPED_JOINTS: readonly (readonly [string, string])[] = [
  ['t', 'tst'],
  ['st', 'stst'],
];

const SPACE = 0x20;
const HYPHEN = 0x2d;
const APOSTROPHES = new Set([0x27, 0x2019]);
const H = 0x68;
const S = 0x73;

export interface RankModel {
  /** Keyboard neighbours (lowercase code points). */
  readonly near: ReadonlyMap<number, ReadonlySet<number>>;
  /** Multi-character confusions by the first code point of the misspelled side: [misspelled, correct, cost]. */
  readonly confusions: ReadonlyMap<number, readonly (readonly [readonly number[], readonly number[], number])[]>;
  readonly soundAlike: ReadonlySet<number>;
  /** Base letter of a code point without diacritics (`ä` -> `a`), cached. */
  readonly base: (cp: number) => number;
  /** German rules (linking `s`). */
  readonly german: boolean;
}

function pairKey(a: number, b: number): number {
  return a < b ? a * 0x110000 + b : b * 0x110000 + a;
}

/**
 * The model for one dictionary. `key` are the KEY rows; `staggered` adds the vertical neighbours of a standard
 * three-row keyboard (only for the built-in default rows). `rep` are the REP rules (and `ph:` rules), `lower` the
 * dictionary's lowercasing; `german` adds {@link GERMAN_CONFUSIONS} and the cheaper linking `s`.
 */
export function buildRankModel(key: string, staggered: boolean, rep: readonly RepEntry[], lower: (s: string) => string, german = false): RankModel {
  const near = new Map<number, Set<number>>();
  const link = (a: number, b: number) => {
    if (a === b) return;
    let s = near.get(a);
    if (!s) near.set(a, (s = new Set()));
    s.add(b);
    let t = near.get(b);
    if (!t) near.set(b, (t = new Set()));
    t.add(a);
  };
  const rows = lower(key)
    .split('|')
    .map((r) => Array.from(r, (c) => c.codePointAt(0)!));
  for (const row of rows) for (let i = 1; i < row.length; i++) link(row[i - 1]!, row[i]!);
  if (staggered) {
    for (let r = 1; r < Math.min(rows.length, 3); r++) {
      const up = rows[r - 1]!;
      const down = rows[r]!;
      for (let i = 0; i < down.length; i++) {
        if (up[i] !== undefined) link(down[i]!, up[i]!);
        if (up[i + 1] !== undefined) link(down[i]!, up[i + 1]!);
      }
    }
  }

  const confusions = new Map<number, [number[], number[], number][]>();
  const seen = new Set<string>();
  const confuse = (pattern: string, out: string, cost: number) => {
    const from = Array.from(lower(pattern), (c) => c.codePointAt(0)!);
    if (out === '' || from.length === 0) return;
    const to = Array.from(lower(out), (c) => c.codePointAt(0)!);
    const k = `${from.join(',')}>${to.join(',')}`;
    if (seen.has(k)) return;
    seen.add(k);
    let list = confusions.get(from[0]!);
    if (!list) confusions.set(from[0]!, (list = []));
    list.push([from, to, cost]);
  };
  for (const r of rep) {
    const cost = Array.from(r.pattern).length >= 3 ? COST.confusionSpecific : COST.confusion;
    for (const out of r.out) confuse(r.pattern, out, cost);
  }
  if (german) {
    for (const [a, b] of GERMAN_CONFUSIONS) {
      confuse(a, b, COST.confusion);
      confuse(b, a, COST.confusion);
    }
    for (const [a, b] of GERMAN_DROPPED_JOINTS) confuse(a, b, COST.confusionSpecific);
  }

  const soundAlike = new Set<number>();
  for (const [a, b] of SOUND_ALIKE) soundAlike.add(pairKey(a.codePointAt(0)!, b.codePointAt(0)!));

  const baseCache = new Map<number, number>();
  const base = (cp: number): number => {
    if (cp < 0x80) return cp;
    let b = baseCache.get(cp);
    if (b === undefined) {
      b = String.fromCodePoint(cp).normalize('NFD').codePointAt(0)!;
      baseCache.set(cp, b);
    }
    return b;
  };
  return { near, confusions, soundAlike, base, german };
}

function substituteCost(m: RankModel, a: number, b: number): number {
  if (a === b) return 0;
  if (m.base(a) === m.base(b)) return COST.substituteDiacritic;
  if (m.near.get(a)?.has(b)) return COST.substituteNearKey;
  if (VOWELS.has(a) && VOWELS.has(b)) return COST.substituteVowel;
  if (m.soundAlike.has(pairKey(m.base(a), m.base(b)))) return COST.substituteSoundAlike;
  return COST.substitute;
}

/** Cost of the character `s[i]` being missing (`inserted`: the suggestion has it) or extra (the misspelling has it). */
function indelCost(m: RankModel, s: readonly number[], i: number, inserted: boolean): number {
  const c = s[i]!;
  if (inserted && APOSTROPHES.has(c)) return COST.insertApostrophe;
  if (c === SPACE || c === HYPHEN) {
    let cost = c === SPACE ? COST.insertSpace : COST.insertHyphen;
    if (!inserted) return cost;
    // a single-letter word on either side of the new separator
    const isSep = (x: number | undefined) => x === undefined || x === SPACE || x === HYPHEN;
    if (isSep(s[i - 2])) cost += COST.singleLetterWord;
    if (isSep(s[i + 2])) cost += COST.singleLetterWord;
    return cost;
  }
  if (s[i - 1] === c || s[i + 1] === c) return COST.indelDoubled;
  if (c === H) return COST.indelH;
  if (VOWELS.has(c)) return COST.indelVowel;
  if (c === S && m.german) return COST.indelLinkingS;
  return inserted ? COST.insert : COST.indel;
}

function startsAt(s: readonly number[], at: number, p: readonly number[]): boolean {
  if (at + p.length > s.length) return false;
  for (let k = 0; k < p.length; k++) if (s[at + k] !== p[k]) return false;
  return true;
}

/**
 * Weighted distance from the misspelling `a` to the suggestion `b` (both lowercase code points): Damerau-Levenshtein
 * (optimal string alignment) with the costs of {@link COST} and the model's confusions as one-step replacements.
 */
export function weightedDistance(m: RankModel, a: readonly number[], b: readonly number[]): number {
  const n = a.length;
  const w = b.length;
  const cols = w + 1;
  const d = new Float64Array((n + 1) * cols).fill(Infinity);
  d[0] = 0;
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= w; j++) {
      const cur = d[i * cols + j]!;
      if (cur === Infinity) continue;
      const relax = (ii: number, jj: number, c: number) => {
        const k = ii * cols + jj;
        if (cur + c < d[k]!) d[k] = cur + c;
      };
      if (i < n) relax(i + 1, j, indelCost(m, a, i, false));
      if (j < w) relax(i, j + 1, indelCost(m, b, j, true));
      if (i < n && j < w) relax(i + 1, j + 1, substituteCost(m, a[i]!, b[j]!));
      if (i + 1 < n && j + 1 < w && a[i] === b[j + 1] && a[i + 1] === b[j] && a[i] !== a[i + 1]) relax(i + 2, j + 2, COST.transpose);
      if (i < n) {
        const list = m.confusions.get(a[i]!);
        if (list) for (const [p, r, c] of list) if (startsAt(a, i, p) && startsAt(b, j, r)) relax(i + p.length, j + r.length, c);
      }
    }
  }
  return d[n * cols + w]!;
}

/** Extra cost when the suggestion changes the first letter (not for swaps, diacritics, sound-alikes or confusions). */
export function firstLetterCost(m: RankModel, a: readonly number[], b: readonly number[]): number {
  const a0 = a[0];
  const b0 = b[0];
  if (a0 === undefined || b0 === undefined || a0 === b0) return 0;
  if (m.base(a0) === m.base(b0) || m.soundAlike.has(pairKey(m.base(a0), m.base(b0)))) return 0;
  if (a[1] === b0 && b[1] === a0) return 0; // swapped first two letters
  const list = m.confusions.get(a0);
  if (list) for (const [p, r] of list) if (startsAt(a, 0, p) && startsAt(b, 0, r)) return 0;
  return COST.firstLetter;
}

/** Total cost used for the final order: weighted distance plus the first-letter cost. */
export function suggestionCost(m: RankModel, a: readonly number[], b: readonly number[]): number {
  return weightedDistance(m, a, b) + firstLetterCost(m, a, b);
}
