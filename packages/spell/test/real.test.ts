import { beforeAll, describe, expect, it } from 'vitest';
import type { AffixEntry } from '../src/aff';
import { testPrefixCondition, testSuffixCondition } from '../src/condition';
import type { Entry } from '../src/dic';
import { hasFlag, ONLYUPCASE } from '../src/flags';
import type { HunspellSpeller } from '../src/speller';
import { realSpeller, requireDictionaries, wrongVerdicts } from './helpers';

/**
 * FR-CHECK-12 with the real pinned dictionaries (en-US SCOWL, de-DE igerman98): an "unmunch" consistency property over
 * sampled stems, mutation sanity, and English / German behaviour beyond the golden list.
 */

let en: HunspellSpeller;
let de: HunspellSpeller;
beforeAll(async () => {
  await requireDictionaries(['en-US', 'de-DE']);
  en = await realSpeller('en-US');
  de = await realSpeller('de-DE');
}, 120_000);

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Form {
  readonly form: string;
  readonly how: string;
}

/**
 * Every word form Hunspell's affix rules generate from one dictionary entry: the root (unless NEEDAFFIX), root + suffix,
 * prefix + root, and prefix + root + suffix for cross products. Affixes that need another affix, that only occur in
 * compounds, or circumfixes without their partner are left out (those rules say the form is not a word on its own).
 */
function forms(sp: HunspellSpeller, word: string, e: Entry): Form[] {
  const f = sp.aff.flags;
  const full = sp.aff.fullStrip;
  const out: Form[] = [];
  if (!hasFlag(e.flags, f.needAffix)) out.push({ form: word, how: 'root' });
  const usable = (a: AffixEntry) => !hasFlag(a.cont, f.needAffix) && !hasFlag(a.cont, f.onlyInCompound);
  const circ = (a: AffixEntry) => hasFlag(a.cont, f.circumfix);
  const sfx = (w: string, se: AffixEntry): string | null => {
    if (!w.endsWith(se.strip) || !testSuffixCondition(se.condition, w)) return null;
    const keep = w.length - se.strip.length;
    if (keep === 0 && !full) return null;
    return w.slice(0, keep) + se.append;
  };
  const pfx = (w: string, pe: AffixEntry): string | null => {
    if (!w.startsWith(pe.strip) || !testPrefixCondition(pe.condition, w)) return null;
    const keep = w.length - pe.strip.length;
    if (keep === 0 && !full) return null;
    return pe.append + w.slice(pe.strip.length);
  };
  const suffixes: AffixEntry[] = [];
  const prefixes: AffixEntry[] = [];
  for (const flag of e.flags) {
    for (const se of sp.checker.affixes.suffixesByFlag.get(flag) ?? []) if (usable(se)) suffixes.push(se);
    for (const pe of sp.checker.affixes.prefixesByFlag.get(flag) ?? []) if (usable(pe)) prefixes.push(pe);
  }
  for (const se of suffixes) {
    if (circ(se)) continue;
    const s = sfx(word, se);
    if (s) out.push({ form: s, how: `SFX ${String.fromCodePoint(se.flag)} ${se.strip || 0} ${se.append || 0} ${se.conditionSource}` });
  }
  for (const pe of prefixes) {
    if (!circ(pe)) {
      const p = pfx(word, pe);
      if (p) out.push({ form: p, how: `PFX ${String.fromCodePoint(pe.flag)} ${pe.strip || 0} ${pe.append || 0}` });
    }
    if (!pe.cross) continue;
    for (const se of suffixes) {
      if (!se.cross || circ(se) !== circ(pe)) continue;
      const s = sfx(word, se);
      const ps = s === null ? null : pfx(s, pe);
      if (ps) out.push({ form: ps, how: `PFX ${String.fromCodePoint(pe.flag)} + SFX ${String.fromCodePoint(se.flag)}` });
    }
  }
  return out.filter((x) => x.form !== '');
}

function sampleEntries(sp: HunspellSpeller, every: number): { word: string; entry: Entry }[] {
  const f = sp.aff.flags;
  const out: { word: string; entry: Entry }[] = [];
  let i = 0;
  for (const [word, head] of sp.store.words) {
    for (let e: Entry | null = head; e; e = e.next) {
      if (e.flags.has(ONLYUPCASE) || hasFlag(e.flags, f.forbidden) || hasFlag(e.flags, f.onlyInCompound)) continue;
      if (i++ % every === 0) out.push({ word, entry: e });
    }
  }
  return out;
}

describe('unmunch consistency: every generated form of sampled stems is accepted', () => {
  for (const [lang, every] of [
    ['en-US', 7],
    ['de-DE', 11],
  ] as const) {
    it(`${lang}`, () => {
      const sp = lang === 'en-US' ? en : de;
      const sample = sampleEntries(sp, every);
      let total = 0;
      const rejected: string[] = [];
      for (const { word, entry } of sample) {
        for (const { form, how } of forms(sp, word, entry)) {
          total++;
          if (sp.check(form)) continue;
          if (sp.isForbidden(form)) continue; // a forbidden spelling wins over a generated one
          rejected.push(`${form} (${word}, ${how})`);
        }
      }
      console.log(`[unmunch] ${lang}: ${sample.length} stems, ${total} forms, ${rejected.length} rejected`);
      expect(total).toBeGreaterThan(lang === 'en-US' ? 10_000 : 10_000);
      expect(rejected.slice(0, 40)).toEqual([]);
    });
  }
});

describe('mutation sanity: random one-letter edits of accepted words are mostly rejected', () => {
  for (const [lang, letters, bound] of [
    ['en-US', 'abcdefghijklmnopqrstuvwxyz', 0.03],
    ['de-DE', 'abcdefghijklmnopqrstuvwxyzäöüß', 0.05],
  ] as const) {
    it(`${lang} (accepted mutants < ${bound * 100} %)`, () => {
      const sp = lang === 'en-US' ? en : de;
      const rand = rng(lang === 'en-US' ? 7 : 11);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
      const words = [...sp.store.words.keys()].filter((w) => w.length >= 5 && /^\p{L}+$/u.test(w) && sp.check(w));
      const letterList = Array.from(letters);
      let tried = 0;
      let accepted = 0;
      for (let n = 0; n < 3000; n++) {
        const w = Array.from(pick(words));
        const i = Math.floor(rand() * w.length);
        const op = Math.floor(rand() * 4);
        if (op === 0) w[i] = pick(letterList);
        else if (op === 1) w.splice(i, 1);
        else if (op === 2) w.splice(i, 0, pick(letterList));
        else if (i + 1 < w.length) [w[i], w[i + 1]] = [w[i + 1]!, w[i]!];
        const m = w.join('');
        if (sp.store.words.has(m)) continue; // the edit produced another dictionary word
        tried++;
        if (sp.check(m)) accepted++;
      }
      const rate = accepted / tried;
      console.log(`[mutation] ${lang}: ${accepted} of ${tried} mutants accepted (${(rate * 100).toFixed(1)} %)`);
      expect(tried).toBeGreaterThan(2500);
      expect(rate).toBeLessThan(bound);
    });
  }
});

describe('English (en-US) beyond the golden list', () => {
  it('ordinals, numbers, contractions, case', () => {
    expect(
      wrongVerdicts(en, {
        '1st': true,
        '2nd': true,
        '23rd': true,
        '101st': true,
        '111th': true,
        '12th': true,
        '13th': true,
        '22nd': true,
        '1th': false,
        '22th': false,
        '3th': false,
        "I've": true,
        'I’ve': true,
        "isn't": true,
        "ABC'S": true,
        "NASA's": true,
        "CIA'S": true,
        'e-mail': true,
        reorganizations: true,
        unorganized: true,
        colour: false,
        'well-known': true,
      }),
    ).toEqual([]);
  });

  it('NOSUGGEST words are still correct words, but never suggested', () => {
    expect(en.check('fuck')).toBe(true);
    const sugs = ['FUCk', 'fuk', 'fuckk', 'Fuckin', 'shitt', 'sht'].flatMap((w) => en.suggest(w));
    const vulgar = ['fuck', 'fucks', 'fucked', 'fucking', 'fucker', 'shit', 'shits'];
    expect(sugs.filter((s) => vulgar.includes(s.toLowerCase()))).toEqual([]);
  });
});

describe('German (de-DE) beyond the golden list', () => {
  it('compounds, Fugen-s, truncated compounds, -prefixed tails', () => {
    expect(
      wrongVerdicts(de, {
        Bundesverfassungsgerichtsurteil: true,
        Haustürschlüssel: true,
        Haustürschlüsselbund: true,
        'Haus- und Gartenarbeit': false, // the tokenizer splits at spaces; each word is checked
        Gartenarbeit: true,
        '-laken': true, // "Bettbezüge und -laken" (PFX m)
        '-Laken': false,
        'Arbeits-': true,
        Wohnungsschlüsselbund: true,
        Kindergartenkinder: true,
        Fußballweltmeisterschaftsqualifikation: true,
        Arbeitsgeberin: false,
        Arbeitsgebers: false, // affixed form of a forbidden root
        Gefahrenstoffe: false,
        Gefahrenstofflager: true, // Gefahren + stoff + lager is found before the forbidden Gefahrenstoff + lager split
        STRASSENBAHN: true,
        Straßenbahn: true,
        Strassenbahn: false,
        'z.B.': true,
        'usw.': true,
        'Dr.': true,
        'e-Mail': true,
        'E-Mail': true,
      }),
    ).toEqual([]);
    expect(['Arbeitsgebers', 'Gefahrenstoffe', 'STANDART'].filter((w) => !de.isForbidden(w))).toEqual([]);
  });

  it('lowercase nouns are wrong; their case fix is the forced case unless it is only a compound', () => {
    expect(wrongVerdicts(de, { haus: false, tür: false, straße: false, haustür: false, wiederrum: false })).toEqual([]);
    expect(de.forcedCase('haus')).toBe('Haus');
    expect(de.forcedCase('straße')).toBe('Straße');
    // compounds are not dictionary words: suggested first, but no autofix (`wiederrum` is `wiederum`, not `Wiederrum`)
    expect(de.forcedCase('haustür')).toBeNull();
    expect(de.suggest('haustür')[0]).toBe('Haustür');
    expect(de.forcedCase('wiederrum')).toBeNull();
    expect(de.suggest('wiederrum')[0]).toBe('wiederum');
    expect(de.suggest('haus')[0]).toBe('Haus');
  });
});
