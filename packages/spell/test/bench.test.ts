import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpeller, decodeDictionary, QUICK_SUGGEST_OPTIONS } from '../src/index';
import type { HunspellSpeller } from '../src/speller';
import { readDictionary } from '../scripts/dictionaries.mjs';
import { realSpeller, requireDictionaries, stats } from './helpers';

/**
 * Performance (D-33, IMPLEMENTATION 3.12): load times and `check` / `suggest` costs with the real dictionaries. Run with
 * `--silent=false` to see the numbers. The asserted bounds are generous (3x the targets) because a shared machine adds
 * noise; `GITEDIT_BENCH_STRICT=1` asserts the targets themselves: load en-US < 300 ms, de-DE < 600 ms; check median
 * < 20 µs for dictionary words, < 300 µs for 4-part German compounds; a 40-character unknown German word < 20 ms;
 * quick suggestions < 15 ms median; full suggestions < 120 ms median (de-DE).
 */

const STRICT = process.env.GITEDIT_BENCH_STRICT === '1';
const slack = STRICT ? 1 : 3;

let en: HunspellSpeller;
let de: HunspellSpeller;
let deAff: Uint8Array;
let deDic: Uint8Array;
beforeAll(async () => {
  await requireDictionaries(['en-US', 'de-DE']);
  en = await realSpeller('en-US');
  de = await realSpeller('de-DE');
  ({ aff: deAff, dic: deDic } = await readDictionary('de-DE'));
}, 120_000);

/** Mean time per call in µs, as the median over `rounds` rounds of `fn` applied to every input. */
function perCallMicros(inputs: readonly string[], fn: (w: string) => unknown, rounds = 7): { median: number; p90: number; max: number } {
  for (const w of inputs) fn(w); // warm up
  const per: number[] = [];
  for (let r = 0; r < rounds; r++) {
    const t = performance.now();
    for (const w of inputs) fn(w);
    per.push(((performance.now() - t) * 1000) / inputs.length);
  }
  return stats(per);
}

const fmtUs = (s: { median: number; p90: number; max: number }) => `median ${s.median.toFixed(1)} µs · p90 ${s.p90.toFixed(1)} µs · max ${s.max.toFixed(1)} µs`;

describe('spell performance (real dictionaries)', () => {
  it('loads en-US and de-DE', async () => {
    const results: string[] = [];
    for (const [lang, target] of [
      ['en-US', 300],
      ['de-DE', 600],
    ] as const) {
      const { aff, dic } = await readDictionary(lang);
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t = performance.now();
        const sp = createSpeller(decodeDictionary(aff, dic), { lang });
        times.push(performance.now() - t);
        expect(sp.check(lang === 'en-US' ? 'receive' : 'Haustür')).toBe(true);
      }
      const s = stats(times);
      results.push(`${lang}: median ${s.median.toFixed(1)} ms, max ${s.max.toFixed(1)} ms (target < ${target} ms)`);
      expect(s.median).toBeLessThan(target * slack);
    }
    console.log(`[bench] load (decode + parse): ${results.join('; ')}`);
  }, 60_000);

  it('checks dictionary words', () => {
    for (const [lang, sp] of [
      ['en-US', en],
      ['de-DE', de],
    ] as const) {
      const words = [...sp.store.words.keys()].filter((_, i) => i % 37 === 0).filter((w) => sp.check(w));
      const s = perCallMicros(words, (w) => sp.check(w));
      console.log(`[bench] ${lang} check, ${words.length} dictionary words: ${fmtUs(s)} (target < 20 µs)`);
      expect(s.median).toBeLessThan(20 * slack);
    }
  });

  it('checks German compounds of four and more parts', () => {
    const words = [
      'Datenschutzgrundverordnung',
      'Autobahnraststätte',
      'Fußballweltmeisterschaft',
      'Sonnenblumenkerne',
      'Haustürschlüsselbund',
      'Bundesverfassungsgerichtsurteil',
      'Weltmeisterschaftsqualifikation',
      'Lebensversicherungsgesellschaft',
    ];
    expect(words.filter((w) => !de.check(w))).toEqual([]);
    const s = perCallMicros(words, (w) => de.check(w), 21);
    console.log(`[bench] de-DE check, ${words.length} compounds of 3-5 parts: ${fmtUs(s)} (target < 300 µs)`);
    expect(s.median).toBeLessThan(300 * slack);
  });

  it('rejects long unknown German words quickly (memoised compound splits)', () => {
    const adversarial = [
      'Fußballweltmeisterschaftsqualifikationx',
      'Haushaushaushaushaushaushaushaushaushax',
      'Kinderkinderkinderkinderkinderkinderkiz',
      'Arbeitsarbeitsarbeitsarbeitsarbeitsxyzq',
      'Bundesbundesbundesbundesbundesbundesbuq',
      'Xyzqwertzuiopasdfghjklyxcvbnmqwertzuiop',
      'Ganzganzganzganzganzganzganzganzganzgaq',
      'Erberberberberberberberberberberberberbx',
    ];
    const times: number[] = [];
    for (const w of adversarial) {
      expect(w.length).toBeGreaterThanOrEqual(38);
      const t = performance.now();
      const ok = de.check(w);
      times.push(performance.now() - t);
      expect({ w, ok }).toEqual({ w, ok: false });
      expect({ w, exhausted: de.checker.compounder.lastExhausted }).toEqual({ w, exhausted: false });
    }
    const s = stats(times);
    console.log(
      `[bench] de-DE ${adversarial.length} unknown 38-40 character words: median ${s.median.toFixed(2)} ms, max ${s.max.toFixed(2)} ms (target < 20 ms)`,
    );
    expect(s.max).toBeLessThan(20 * slack);
  });

  it('suggests for misspelled compounds of 20 and more letters (B11)', () => {
    const long = [
      'Lebensversicherungsgesellschfat',
      'Fußballweltmeisterschft',
      'Bundesverfasungsgericht',
      'Kundendienstmitarbieter',
      'Krankenversicherungskate',
      'Datenschutzgrundverordung',
    ];
    for (const w of long) de.suggest(w, QUICK_SUGGEST_OPTIONS); // warm up
    const times: number[] = [];
    for (const w of long) {
      const t = performance.now();
      de.suggest(w, QUICK_SUGGEST_OPTIONS);
      times.push(performance.now() - t);
    }
    const s = stats(times);
    console.log(
      `[bench] de-DE quick suggestions, ${long.length} misspelled compounds of 23-31 letters: median ${s.median.toFixed(1)} ms, max ${s.max.toFixed(1)} ms (target < 50 ms)`,
    );
    expect(s.max).toBeLessThan(50 * slack);
  }, 60_000);

  it('suggests: quick (no n-gram) and full, on the realistic misspellings of the quality corpus', () => {
    const corpus = JSON.parse(readFileSync(new URL('./fixtures/suggestions.json', import.meta.url), 'utf8')) as Record<string, [string, string, string][]>;
    const lines: string[] = [];
    const measured = new Map<string, { median: number; p95: number }>();
    for (const [lang, sp] of [
      ['en-US', en],
      ['de-DE', de],
    ] as const) {
      const words = corpus[lang]!.filter((_, i) => i % 2 === 0).map(([w]) => w);
      for (const w of words.slice(0, 10)) sp.suggest(w); // warm up (JIT, n-gram index, case index)
      for (const [mode, o] of [
        ['quick', QUICK_SUGGEST_OPTIONS],
        ['full', {}],
      ] as const) {
        const times: number[] = [];
        for (const w of words) {
          const t = performance.now();
          sp.suggest(w, o);
          times.push(performance.now() - t);
        }
        const s = stats(times);
        const p95 = [...times].sort((a, b) => a - b)[Math.floor(0.95 * times.length)]!;
        measured.set(`${lang} ${mode}`, { median: s.median, p95 });
        lines.push(`${lang} ${mode}, ${words.length} words: median ${s.median.toFixed(2)} ms, p95 ${p95.toFixed(1)} ms, max ${s.max.toFixed(1)} ms`);
      }
    }
    // the first n-gram run of a fresh speller builds its root index
    const fresh = createSpeller(decodeDictionary(deAff, deDic), { lang: 'de-DE' });
    const t = performance.now();
    fresh.suggest('Hobbies');
    lines.push(`de-DE first full suggestion of a fresh speller (builds the n-gram and case indexes): ${(performance.now() - t).toFixed(1)} ms`);
    console.log(`[bench] suggest (targets: quick median < 15 ms; de-DE full median < 120 ms, p95 < 250 ms)\n  ${lines.join('\n  ')}`);
    expect(measured.get('en-US quick')!.median).toBeLessThan(15 * slack);
    expect(measured.get('de-DE quick')!.median).toBeLessThan(15 * slack);
    expect(measured.get('de-DE full')!.median).toBeLessThan(120 * slack);
    expect(measured.get('de-DE full')!.p95).toBeLessThan(250 * slack);
  }, 120_000);
});
