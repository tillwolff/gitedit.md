/**
 * Stemmers for the full-text index (F36, FR-SRCH-01): the Snowball English ("Porter2") and German algorithms
 * (https://snowballstem.org/algorithms/, `algorithms/english.sbl` and `german.sbl` of Snowball 3), written out by hand
 * so the search package keeps no dependencies. Snowball is Copyright (c) 2001 Dr Martin Porter, (c) 2004, 2005 Richard
 * Boulton, (c) 2013 Yoshiki Shibukawa, (c) 2006-2025 Olly Betts, under the BSD-3-Clause licence (the full text is in
 * `apps/desktop/build/THIRD-PARTY-NOTICES-HEADER.txt`, which ships with the app). `test/stem.test.ts` checks them
 * against samples of the official Snowball vocabularies (`snowball-data`); the full lists (42,633 English and 35,031
 * German words) agreed word for word when they were written.
 *
 * Input is an index key (`foldKey`: lowercase, diacritics folded, so `Häuser` arrives as `hauser`); words with
 * anything but the letters a-z (and `ß` for German) are returned unchanged. The stems only group word forms
 * (`deploys`, `deployed`, `deploying` → `deploy`): they are never shown.
 */

// --- English (Porter2) -------------------------------------------------------------------------------------------

const EN_VOWEL = new Set('aeiouy');
const enV = (c: string | undefined) => c !== undefined && EN_VOWEL.has(c);
/** `v_WXY`: vowels plus `w`, `x` and the consonant `Y`. */
const enVWXY = (c: string | undefined) => c !== undefined && (EN_VOWEL.has(c) || c === 'w' || c === 'x' || c === 'Y');
const EN_WORD = /^[a-z]+$/;

const EN_EXCEPTIONS: Readonly<Record<string, string>> = {
  skis: 'ski',
  skies: 'sky',
  idly: 'idl',
  gently: 'gentl',
  ugly: 'ugli',
  early: 'earli',
  only: 'onli',
  singly: 'singl',
  sky: 'sky',
  news: 'news',
  howe: 'howe',
  atlas: 'atlas',
  cosmos: 'cosmos',
  bias: 'bias',
  andes: 'andes',
};
const EN_P1_PREFIXES = ['gener', 'commun', 'arsen', 'past', 'univers', 'later', 'emerg', 'organ', 'inter'];

/** The longest of `suffixes` that `w` ends with, or `null`. */
function longestSuffix(w: string, suffixes: readonly string[]): string | null {
  let best: string | null = null;
  for (const s of suffixes) if ((best === null || s.length > best.length) && w.endsWith(s)) best = s;
  return best;
}

/** Position after the first non-vowel that follows a vowel, from `from` on; `w.length` when there is none. */
function regionStart(w: string, from: number, vowel: (c: string | undefined) => boolean): number {
  let i = from;
  while (i < w.length && !vowel(w[i])) i++;
  while (i < w.length && vowel(w[i])) i++;
  return i < w.length ? i + 1 : w.length;
}

/** `shortv` before position `end` (read backwards): (non-v v non-v_WXY), or (v non-v) at the start, or `past`. */
function enShortV(w: string, end: number): boolean {
  const a = w[end - 3];
  const b = w[end - 2];
  const c = w[end - 1];
  if (end >= 3 && !enV(a) && enV(b) && c !== undefined && !enVWXY(c)) return true;
  if (end === 2 && enV(b) && c !== undefined && !enV(c)) return true;
  return end >= 4 && w.slice(end - 4, end) === 'past';
}

const STEP1B = ['eed', 'eedly', 'ed', 'edly', 'ing', 'ingly'];
const STEP2: Readonly<Record<string, string | null>> = {
  tional: 'tion',
  enci: 'ence',
  anci: 'ance',
  abli: 'able',
  entli: 'ent',
  izer: 'ize',
  ization: 'ize',
  ational: 'ate',
  ation: 'ate',
  ator: 'ate',
  alism: 'al',
  aliti: 'al',
  alli: 'al',
  fulness: 'ful',
  ousli: 'ous',
  ousness: 'ous',
  iveness: 'ive',
  iviti: 'ive',
  biliti: 'ble',
  bli: 'ble',
  ogist: 'og',
  ogi: null,
  fulli: 'ful',
  lessli: 'less',
  li: null,
};
const STEP2_KEYS = Object.keys(STEP2);
const STEP3: Readonly<Record<string, string | null>> = {
  tional: 'tion',
  ational: 'ate',
  alize: 'al',
  icate: 'ic',
  iciti: 'ic',
  ical: 'ic',
  ful: '',
  ness: '',
  ative: null,
};
const STEP3_KEYS = Object.keys(STEP3);
const STEP4 = ['al', 'ance', 'ence', 'er', 'ic', 'able', 'ible', 'ant', 'ement', 'ment', 'ent', 'ism', 'ate', 'iti', 'ous', 'ive', 'ize', 'ion'];
const VALID_LI = new Set('cdeghkmnrt');
const DOUBLES = new Set(['bb', 'dd', 'ff', 'gg', 'mm', 'nn', 'pp', 'rr', 'tt']);

/** Snowball English ("Porter2") stem of a lowercase word. */
export function stemEnglish(word: string): string {
  if (!EN_WORD.test(word)) return word;
  const exception = EN_EXCEPTIONS[word];
  if (exception !== undefined) return exception;
  if (word.length < 3) return word;

  // prelude: `y` at the start or after a vowel is a consonant (`Y`).
  let w = word[0] === 'y' ? `Y${word.slice(1)}` : word;
  let yFound = w[0] === 'Y';
  for (let i = 1; i < w.length; i++)
    if (w[i] === 'y' && enV(w[i - 1])) {
      w = `${w.slice(0, i)}Y${w.slice(i + 1)}`;
      yFound = true;
    }

  // mark_regions
  const prefix = EN_P1_PREFIXES.find((p) => w.startsWith(p));
  const p1 = prefix !== undefined ? prefix.length : regionStart(w, 0, enV);
  const p2 = regionStart(w, p1, enV);
  const r1 = (at: number) => at >= p1;
  const r2 = (at: number) => at >= p2;

  // Step 1a
  const s1a = longestSuffix(w, ['sses', 'ied', 'ies', 's', 'us', 'ss']);
  if (s1a === 'sses') w = `${w.slice(0, -4)}ss`;
  else if (s1a === 'ied' || s1a === 'ies') w = w.length - 3 >= 2 ? `${w.slice(0, -3)}i` : `${w.slice(0, -3)}ie`;
  else if (s1a === 's') {
    // The letter before the `s` is skipped; a vowel must come earlier still.
    const before = w.slice(0, -2);
    if (w.length >= 2 && [...before].some(enV)) w = w.slice(0, -1);
  }

  // Step 1b
  const s1b = longestSuffix(w, STEP1B);
  const stem1b = s1b === null ? '' : w.slice(0, w.length - s1b.length);
  let generic = false;
  if (s1b === 'eed' || s1b === 'eedly') {
    if (r1(stem1b.length) && !(stem1b === 'proc' || stem1b === 'exc' || stem1b === 'succ')) w = `${stem1b}ee`;
  } else if (s1b === 'ing') {
    if (stem1b.endsWith('y') && stem1b.length === 2 && !enV(stem1b[0])) w = `${stem1b[0]}ie`;
    else if (!['inn', 'out', 'cann', 'herr', 'earr', 'even'].includes(stem1b)) generic = true;
  } else if (s1b !== null) generic = true;
  if (generic && [...stem1b].some(enV)) {
    w = stem1b;
    const end2 = w.slice(-2);
    if (end2 === 'at' || end2 === 'bl' || end2 === 'iz') w += 'e';
    else if (DOUBLES.has(end2)) {
      if (!(w.length === 3 && (w[0] === 'a' || w[0] === 'e' || w[0] === 'o'))) w = w.slice(0, -1);
    } else if (w.length === p1 && enShortV(w, w.length)) w += 'e';
  }

  // Step 1c
  const last = w[w.length - 1];
  if ((last === 'y' || last === 'Y') && w.length > 2 && !enV(w[w.length - 2])) w = `${w.slice(0, -1)}i`;

  // Step 2
  const s2 = longestSuffix(w, STEP2_KEYS);
  if (s2 !== null && r1(w.length - s2.length)) {
    const stem = w.slice(0, w.length - s2.length);
    if (s2 === 'ogi') {
      if (stem.endsWith('l')) w = `${stem}og`;
    } else if (s2 === 'li') {
      if (VALID_LI.has(stem[stem.length - 1] ?? '')) w = stem;
    } else w = stem + STEP2[s2]!;
  }

  // Step 3
  const s3 = longestSuffix(w, STEP3_KEYS);
  if (s3 !== null && r1(w.length - s3.length)) {
    const stem = w.slice(0, w.length - s3.length);
    if (s3 === 'ative') {
      if (r2(stem.length)) w = stem;
    } else w = stem + STEP3[s3]!;
  }

  // Step 4
  const s4 = longestSuffix(w, STEP4);
  if (s4 !== null && r2(w.length - s4.length)) {
    const stem = w.slice(0, w.length - s4.length);
    if (s4 !== 'ion') w = stem;
    else if (stem.endsWith('s') || stem.endsWith('t')) w = stem;
  }

  // Step 5
  if (w.endsWith('e')) {
    const at = w.length - 1;
    if (r2(at) || (r1(at) && !enShortV(w, at))) w = w.slice(0, -1);
  } else if (w.endsWith('l')) {
    const at = w.length - 1;
    if (r2(at) && w[at - 1] === 'l') w = w.slice(0, -1);
  }

  return yFound ? w.replace(/Y/g, 'y') : w;
}

// --- German ------------------------------------------------------------------------------------------------------

const DE_VOWEL = new Set('aeiouyäöü');
const deV = (c: string | undefined) => c !== undefined && DE_VOWEL.has(c);
const S_ENDING = new Set('bdfghklmnrt');
const ST_ENDING = new Set('bdfghklmnt');
const ET_ENDING = new Set('dfgklmnrstUzä');
const DE_WORD = /^[a-zß]+$/;

/** Snowball German stem of a lowercase word (with or without umlauts; `ae`, `oe`, `ue` count as umlauts). */
export function stemGerman(word: string): string {
  if (!DE_WORD.test(word.normalize('NFC').replace(/[äöü]/g, 'a'))) return word;
  let w = word.normalize('NFC');

  // prelude: `u` and `y` between vowels are consonants (`U`, `Y`); `ß` → `ss`, `ae`/`oe`/`ue` → umlauts (not after `q`).
  const chars = [...w];
  for (let i = 1; i + 1 < chars.length; i++)
    if ((chars[i] === 'u' || chars[i] === 'y') && deV(chars[i - 1]) && deV(chars[i + 1])) chars[i] = chars[i] === 'u' ? 'U' : 'Y';
  let out = '';
  for (let i = 0; i < chars.length;) {
    const c = chars[i]!;
    const pair = c + (chars[i + 1] ?? '');
    if (c === 'ß') {
      out += 'ss';
      i++;
    } else if (pair === 'ae' || pair === 'oe' || pair === 'ue') {
      out += pair === 'ae' ? 'ä' : pair === 'oe' ? 'ö' : 'ü';
      i += 2;
    } else if (pair === 'qu') {
      out += pair;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  w = out;

  // mark_regions: R1 starts after the first non-vowel following a vowel, at least at 3.
  let p1 = w.length;
  let p2 = w.length;
  if (w.length >= 3) {
    const raw = regionStart(w, 0, deV);
    p1 = Math.max(raw, 3);
    p2 = regionStart(w, raw, deV);
  }
  const r1 = (at: number) => at >= p1;
  const r2 = (at: number) => at >= p2;

  // Step 1
  const s1 = longestSuffix(w, ['em', 'ern', 'er', 'erin', 'erinnen', 'e', 'en', 'es', 's', 'ln', 'lns']);
  if (s1 !== null && r1(w.length - s1.length)) {
    const stem = w.slice(0, w.length - s1.length);
    if (s1 === 'em') {
      if (!stem.endsWith('syst')) w = stem;
    } else if (s1 === 'ern' || s1 === 'er' || s1 === 'erin' || s1 === 'erinnen') w = stem;
    else if (s1 === 'e' || s1 === 'en' || s1 === 'es') {
      w = stem.endsWith('niss') ? stem.slice(0, -1) : stem;
    } else if (s1 === 's') {
      if (S_ENDING.has(stem[stem.length - 1] ?? '')) w = stem;
    } else w = `${stem}l`;
  }

  // Step 2
  const s2 = longestSuffix(w, ['en', 'er', 'est', 'st', 'et']);
  if (s2 !== null && r1(w.length - s2.length)) {
    const stem = w.slice(0, w.length - s2.length);
    if (s2 === 'st') {
      if (ST_ENDING.has(stem[stem.length - 1] ?? '') && stem.length - 1 >= 3) w = stem;
    } else if (s2 === 'et') {
      if (ET_ENDING.has(stem[stem.length - 1] ?? '') && !['geordn', 'intern', 'plan', 'tick', 'tr'].some((x) => stem.endsWith(x))) w = stem;
    } else w = stem;
  }

  // Step 3
  const s3 = longestSuffix(w, ['end', 'ung', 'ig', 'ik', 'isch', 'lich', 'heit', 'keit']);
  if (s3 !== null && r2(w.length - s3.length)) {
    const stem = w.slice(0, w.length - s3.length);
    if (s3 === 'end' || s3 === 'ung') {
      w = stem;
      if (w.endsWith('ig') && w[w.length - 3] !== 'e' && r2(w.length - 2)) w = w.slice(0, -2);
    } else if (s3 === 'ig' || s3 === 'ik' || s3 === 'isch') {
      if (!stem.endsWith('e')) w = stem;
    } else if (s3 === 'lich' || s3 === 'heit') {
      w = stem;
      if ((w.endsWith('er') || w.endsWith('en')) && r1(w.length - 2)) w = w.slice(0, -2);
    } else {
      w = stem;
      const s = longestSuffix(w, ['lich', 'ig']);
      if (s !== null && r2(w.length - s.length)) w = w.slice(0, w.length - s.length);
    }
  }

  // postlude
  return w.replace(/[YUäöü]/g, (c) => (c === 'Y' ? 'y' : c === 'U' ? 'u' : c === 'ä' ? 'a' : c === 'ö' ? 'o' : 'u'));
}
