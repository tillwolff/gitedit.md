import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { IN_CPD_NOT } from '../src/affix';
import { ALLCAP, INITCAP } from '../src/casing';
import { hasFlag } from '../src/flags';
import { createSpellerSet, DEFAULT_NGRAM_BUDGET_MS, QUICK_SUGGEST_OPTIONS } from '../src/index';
import type { HunspellSpeller } from '../src/speller';
import { EDIT_TIME_LIMIT_MS } from '../src/suggest';
import { CandidateChecker } from '../src/suggest-check';
import { realSpeller, requireDictionaries } from './helpers';

/**
 * Suggestion quality with the real dictionaries (FR-CHECK-12, D-33): the CONTRACTS 2.3 goldens come first, and on a
 * corpus of realistic misspellings (`fixtures/suggestions.json`) the expected word is first in at least 80 % (en-US) /
 * 70 % (de-DE) of the cases and among the first three in at least 92 % / 88 %. Run with `--silent=false` to see the
 * numbers and the misses.
 */

type Item = readonly [wrong: string, right: string, kind: string];
const corpus = JSON.parse(readFileSync(new URL('./fixtures/suggestions.json', import.meta.url), 'utf8')) as Record<'en-US' | 'de-DE', Item[]>;

const TARGETS = {
  'en-US': { top1: 0.8, top3: 0.92 },
  'de-DE': { top1: 0.7, top3: 0.88 },
} as const;

const spellers: Partial<Record<'en-US' | 'de-DE', HunspellSpeller>> = {};
/** Full and quick suggestions of every corpus word, computed once. */
const results = new Map<string, { full: string[]; quick: string[] }>();

beforeAll(async () => {
  await requireDictionaries(['en-US', 'de-DE']);
  for (const lang of ['en-US', 'de-DE'] as const) {
    const sp = await realSpeller(lang);
    spellers[lang] = sp;
    for (const [wrong] of corpus[lang]) results.set(`${lang}:${wrong}`, { full: sp.suggest(wrong), quick: sp.suggest(wrong, QUICK_SUGGEST_OPTIONS) });
  }
}, 300_000);

const sp = (lang: 'en-US' | 'de-DE') => spellers[lang]!;

describe('golden suggestions (CONTRACTS 2.3): the expected word first, in full and quick mode', () => {
  const golden: readonly (readonly ['en-US' | 'de-DE', string, string])[] = [
    ['en-US', 'recieve', 'receive'],
    ['en-US', 'seperate', 'separate'],
    ['en-US', 'definately', 'definitely'],
    ['en-US', 'alot', 'a lot'],
    ['de-DE', 'Rythmus', 'Rhythmus'],
    ['de-DE', 'Addresse', 'Adresse'],
    ['de-DE', 'Strasse', 'Straße'],
    ['de-DE', 'Wohnungschlüssel', 'Wohnungsschlüssel'],
    // two letters dropped at a compound joint (F35)
    ['de-DE', 'Geburtag', 'Geburtstag'],
    ['de-DE', 'geburtag', 'Geburtstag'],
    ['de-DE', 'Hochzeitag', 'Hochzeitstag'],
    ['de-DE', 'Autobahnrastätte', 'Autobahnraststätte'],
    ['de-DE', 'Kunstoff', 'Kunststoff'],
    ['de-DE', 'Gastätte', 'Gaststätte'],
    ['de-DE', 'Arbeiteilung', 'Arbeitsteilung'],
    ['de-DE', 'Abfahrtermin', 'Abfahrtstermin'],
  ];

  it.each(golden)('%s %s -> %s', (lang, wrong, right) => {
    expect(sp(lang).suggest(wrong)[0]).toBe(right);
    expect(sp(lang).suggest(wrong, QUICK_SUGGEST_OPTIONS)[0]).toBe(right);
  });
});

describe('suggestion quality on realistic misspellings', () => {
  it('the corpus is valid: misspellings are rejected, corrections accepted, no duplicates', () => {
    for (const lang of ['en-US', 'de-DE'] as const) {
      const wrong = corpus[lang].filter(([w]) => sp(lang).check(w)).map(([w]) => w);
      const right = corpus[lang].filter(([, r]) => !r.split(' ').every((x) => sp(lang).check(x))).map(([, r]) => r);
      expect({ lang, wrong, right }).toEqual({ lang, wrong: [], right: [] });
      expect(new Set(corpus[lang].map(([w]) => w)).size).toBe(corpus[lang].length);
    }
    expect(corpus['en-US'].length).toBeGreaterThanOrEqual(200);
    expect(corpus['de-DE'].length).toBeGreaterThanOrEqual(150);
  });

  for (const lang of ['en-US', 'de-DE'] as const) {
    it(`${lang}: top-1 >= ${TARGETS[lang].top1 * 100} %, top-3 >= ${TARGETS[lang].top3 * 100} % (full mode)`, () => {
      const rate = (mode: 'full' | 'quick') => {
        let top1 = 0;
        let top3 = 0;
        const misses: string[] = [];
        for (const [wrong, right, kind] of corpus[lang]) {
          const sugs = results.get(`${lang}:${wrong}`)![mode];
          const rank = sugs.indexOf(right);
          if (rank === 0) top1++;
          if (rank >= 0 && rank < 3) top3++;
          if (rank !== 0) misses.push(`${wrong} -> ${right} (${kind}): #${rank < 0 ? '-' : rank + 1} ${sugs.slice(0, 4).join(', ')}`);
        }
        const n = corpus[lang].length;
        return {
          top1: top1 / n,
          top3: top3 / n,
          line: `top-1 ${top1}/${n} (${((100 * top1) / n).toFixed(1)} %), top-3 ${top3}/${n} (${((100 * top3) / n).toFixed(1)} %)`,
          misses,
        };
      };
      const full = rate('full');
      const quick = rate('quick');
      console.log(`[quality] ${lang} full: ${full.line}; quick (no n-gram): ${quick.line}\n  misses (full): ${full.misses.join('\n  ')}`);
      expect(full.top1).toBeGreaterThanOrEqual(TARGETS[lang].top1);
      expect(full.top3).toBeGreaterThanOrEqual(TARGETS[lang].top3);
    });
  }
});

describe('invariants of every suggestion list', () => {
  it('correct words, no NOSUGGEST, not the input, no duplicates, at most max, the input case, deterministic', () => {
    for (const lang of ['en-US', 'de-DE'] as const) {
      const s = sp(lang);
      const casing = s.checker.casing;
      for (const [wrong] of corpus[lang]) {
        const { full, quick } = results.get(`${lang}:${wrong}`)!;
        for (const list of [full, quick]) {
          expect(list.length).toBeLessThanOrEqual(8);
          expect(new Set(list).size).toBe(list.length);
          expect(list).not.toContain(wrong);
          for (const sug of list) {
            const bad = sug.split(' ').filter((part) => !s.check(part) || s.isForbidden(part));
            expect({ wrong, sug, bad }).toEqual({ wrong, sug, bad: [] });
          }
        }
        const cap = casing.capType(wrong);
        const keepsCase = (sug: string) => (cap === INITCAP ? casing.initCap(sug) === sug : cap === ALLCAP ? casing.upper(sug) === sug : true);
        expect({ wrong, lostCase: full.filter((sug) => !keepsCase(sug)) }).toEqual({ wrong, lostCase: [] });
      }
      // quick suggestions are recomputed identically
      for (const [wrong] of corpus[lang].slice(0, 40)) expect(s.suggest(wrong, QUICK_SUGGEST_OPTIONS)).toEqual(results.get(`${lang}:${wrong}`)!.quick);
    }
  });

  it('max is honoured and the first suggestions do not depend on it', () => {
    for (const [lang, word] of [
      ['en-US', 'teh'],
      ['de-DE', 'Fussball'],
    ] as const) {
      const eight = sp(lang).suggest(word);
      expect(sp(lang).suggest(word, { max: 3 })).toEqual(eight.slice(0, 3));
      expect(sp(lang).suggest(word, { max: 1 })).toEqual(eight.slice(0, 1));
      expect(sp(lang).suggest(word, { max: 0 })).toEqual([]);
    }
  });
});

describe('English and German details', () => {
  it('trailing dots, typographic apostrophes, case', () => {
    expect(sp('de-DE').suggest('Strasse.')[0]).toBe('Straße.');
    expect(sp('en-US').suggest('dont')[0]).toBe("don't");
    expect(sp('en-US').suggest('dont’s')).toEqual(
      sp('en-US')
        .suggest("dont's")
        .map((s) => s.replaceAll("'", '’')),
    );
    expect(sp('en-US').suggest('Recieve')[0]).toBe('Receive');
    expect(sp('en-US').suggest('RECIEVE')[0]).toBe('RECEIVE');
  });

  it('German all caps use SS for ß; lowercase nouns get their capital; dashes; compounds of many parts', () => {
    const de = sp('de-DE');
    expect(de.suggest('WOHNUNGSCHLÜSSEL')[0]).toBe('WOHNUNGSSCHLÜSSEL');
    expect(de.suggest('STRASE')[0]).toBe('STRASSE');
    expect(de.suggest('strasse')[0]).toBe('Straße');
    expect(de.suggest('wohnungschlüssel')[0]).toBe('Wohnungsschlüssel');
    expect(de.suggest('US-Wirtschft')[0]).toBe('US-Wirtschaft');
    expect(de.suggest('Bundesverfasungsgerichtsurteil')[0]).toBe('Bundesverfassungsgerichtsurteil');
    expect(de.suggest('Haustürschlüsselbunt')[0]).toBe('Haustürschlüsselbund');
  });

  it('forbidden words are never suggested; a forbidden misspelling gets the right word', () => {
    const de = sp('de-DE');
    for (const w of ['Standart', 'Wiederspruch', 'Endgeld', 'Arbeitsgeber']) {
      const sugs = de.suggest(w);
      expect(sugs.filter((s) => de.isForbidden(s))).toEqual([]);
      expect(sugs.length).toBeGreaterThan(0);
    }
    expect(de.suggest('Standart')[0]).toBe('Standard');
    expect(de.suggest('Wiederspruch')[0]).toBe('Widerspruch');
  });

  it.each([
    ['E-mail', 'E-Mail'],
    ['Lkw-fahrer', 'Lkw-Fahrer'],
    ['US-wirtschaft', 'US-Wirtschaft'],
    ['Haus-tür', 'Haus-Tür'],
    ['E-auto', 'E-Auto'],
    ['A-team', 'A-Team'],
    ['H-milch', 'H-Milch'],
    ['D-zug', 'D-Zug'],
  ])('German dashed word %s -> %s first; no truncated-compound or doubled-dash forms (Lkw -fahrer, Lkw--fahrer)', (wrong, right) => {
    const stray = (s: string) => s.includes('--') || s.split(' ').some((w) => w.startsWith('-') || w.endsWith('-'));
    for (const o of [undefined, QUICK_SUGGEST_OPTIONS]) {
      const sugs = sp('de-DE').suggest(wrong, o);
      expect({ wrong, first: sugs[0], stray: sugs.filter(stray) }).toEqual({ wrong, first: right, stray: [] });
    }
  });

  it('a long token with several separators keeps the time limits: one deadline for the suggestions of all its parts', () => {
    const de = sp('de-DE');
    const words = [
      'Versicherungsbedingungn.Haftpflichtversicherng-Gerichtsentscheidng.Fahrzeugversicherng-Bescheinigng',
      'Kraftfahrzeughaftpflichtversicherng-Haftpflichtversicherungsbedingungn-Donaudampfschiffahrtskapitn',
    ];
    const modes = [
      ['quick', QUICK_SUGGEST_OPTIONS, 0],
      ['full', {}, DEFAULT_NGRAM_BUDGET_MS],
      ['full, 10 ms', { timeBudgetMs: 10 }, 10],
    ] as const;
    // the edit phases stop after EDIT_TIME_LIMIT_MS and the n-gram phases after timeBudgetMs, in total; the margin is
    // for ranking and verification on a shared machine (before the fix: 0.5-1.8 s, each part had its own deadlines)
    const MARGIN_MS = 200;
    const slow: string[] = [];
    for (const w of words) {
      for (const [name, o, budget] of modes) {
        let best = Infinity;
        for (let i = 0; i < 3; i++) {
          const t = performance.now();
          de.suggest(w, o);
          best = Math.min(best, performance.now() - t);
        }
        if (best > EDIT_TIME_LIMIT_MS + budget + MARGIN_MS) slow.push(`${name} ${w.slice(0, 20)}…: ${best.toFixed(0)} ms`);
      }
    }
    expect(slow).toEqual([]);
  }, 60_000);

  it('English and German together: round-robin by rank, case fixes first, nothing for a word either accepts', () => {
    const set = createSpellerSet([sp('en-US'), sp('de-DE')]);
    expect(set.suggest('strasse').slice(0, 2)).toContain('Straße'); // round-robin: English rank 1, German rank 1
    expect(set.suggest('recieve')[0]).toBe('receive');
    expect(set.suggest('haus')[0]).toBe('Haus');
    expect(set.suggest('house')).toEqual([]);
  });
});

describe('compound candidates (de-DE)', () => {
  const parts = [
    'Haus',
    'tür',
    'schlüssel',
    'bund',
    'Fußball',
    'welt',
    'meister',
    'schaft',
    'Wohnungs',
    'Arbeits',
    'platz',
    'versicherungs',
    'gesellschaft',
    'Kinder',
    'garten',
  ];
  const letters = Array.from('aeinrstsuhlcgmoßüä-');

  it('the compound filter never changes a verdict: filtered check = full compound check (property, random edits)', () => {
    const de = sp('de-DE');
    const f = de.aff.flags;
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...parts), { minLength: 2, maxLength: 4 }),
        fc.nat(),
        fc.integer({ min: 0, max: 5 }),
        fc.constantFrom(...letters),
        fc.constantFrom(...letters),
        (pieces, at, op, ch, ch2) => {
          const base = pieces.join('');
          const i = at % (base.length + 1);
          const cand = [
            base.slice(0, i) + ch + base.slice(i),
            base.slice(0, i) + base.slice(i + 1),
            base.slice(0, i) + ch + base.slice(i + 1),
            base,
            // two letters (the forgotten-pair phase, F35) and a two-letter deletion
            base.slice(0, i) + ch + ch2 + base.slice(i),
            base.slice(0, i) + base.slice(i + 2),
          ][op]!;
          const checker = new CandidateChecker(de);
          checker.filter!.setBase(base);
          const full = de.checker.compounder.check(cand, { v: 0 }, true) !== null;
          const head = de.store.lookup(cand);
          const expected = full && !(head && (hasFlag(head.flags, f.forbidden) || hasFlag(head.flags, f.noSuggest)));
          expect({ base, cand, verdict: checker.compound(cand) }).toEqual({ base, cand, verdict: expected });
        },
      ),
      { numRuns: 2500, seed: 31 },
    );
  });

  it('the length bound of the candidate checks never rejects a dictionary form (property, en-US and de-DE, B11)', () => {
    // (at least 10 code units: shorter strings are not bounded)
    const words = {
      'en-US': [
        'unhappiness',
        'reorganized',
        'misspelled',
        'understanding',
        'international',
        'responsibilities',
        'unbelievably',
        'reconsidering',
        'overwhelmingly',
        'acknowledgments',
      ],
      'de-DE': [
        'Versicherungen',
        'unverständlich',
        'Gesellschaften',
        'Arbeitslosigkeit',
        'Verantwortung',
        'Entwicklungen',
        'Möglichkeiten',
        'Zusammenarbeit',
        'Unterstützung',
        '-landwirtschaft',
      ],
    } as const;
    const wrong: string[] = [];
    let forms = 0;
    for (const lang of ['en-US', 'de-DE'] as const) {
      const s = sp(lang);
      const a = s.checker.affixes;
      const parts = s.suggestData.partIndex();
      fc.assert(
        fc.property(fc.constantFrom(...words[lang]), fc.nat(), fc.integer({ min: 0, max: 3 }), fc.constantFrom(...letters), (word, at, op, ch) => {
          const i = at % (word.length + 1);
          const c = [word, word.slice(0, i), word.slice(0, i) + ch + word.slice(i), word.slice(0, i) + word.slice(i + 1)][op]!;
          if (c === '') return;
          const form =
            s.store.lookup(c) !== null ||
            a.prefixCheck(c, IN_CPD_NOT, undefined) !== null ||
            a.suffixCheck(c, 0, null, undefined, undefined, IN_CPD_NOT) !== null ||
            a.suffixCheckTwoSfx(c, 0, null, undefined) !== null ||
            a.prefixCheckTwoSfx(c, IN_CPD_NOT, undefined) !== null;
          if (form) forms++;
          if (form && !parts.possible(c)) wrong.push(`${lang} ${c}: rejected`);
          // every entry that is a prefix of c fits in the span
          const span = parts.span(c);
          for (let k = span + 1; k <= c.length; k++) if (s.store.lookup(c.slice(0, k))) wrong.push(`${lang} ${c}: ${c.slice(0, k)} longer than ${span}`);
        }),
        { numRuns: 1500, seed: 47 },
      );
    }
    expect(forms).toBeGreaterThan(500);
    expect(wrong).toEqual([]);
  });
});
