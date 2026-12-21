import { createSpeller, decodeDictionary, type Speller } from '../src/index';
import { ONLYUPCASE, type Flag, type FlagMode } from '../src/flags';
import { HunspellSpeller } from '../src/speller';
import { ensureDictionaries, FETCH_COMMAND, readDictionary } from '../scripts/dictionaries.mjs';

/** Human-readable form of a decoded flag (`long` flags are two code points, base 0x110000 as in `src/flags.ts`). */
export function flagToString(flag: Flag, mode: FlagMode): string {
  if (flag === ONLYUPCASE) return '<onlyupcase>';
  if (mode === 'num') return String(flag);
  if (mode === 'long') return String.fromCodePoint(Math.floor(flag / 0x110000), flag % 0x110000);
  return String.fromCodePoint(flag);
}

/**
 * Mini dictionary from inline text (our own fixtures, one per directive). `aff` lines may be indented (the indentation
 * is removed); `dic` lists the entries as written, the count line is added.
 */
export function mini(aff: string, dic: readonly string[], lang = 'en-US'): HunspellSpeller {
  const affText = aff.replace(/^[ \t]+/gm, '');
  return createSpeller({ aff: affText, dic: `${dic.length}\n${dic.join('\n')}\n` }, { lang }) as HunspellSpeller;
}

/** Words of `words` whose verdict differs from `expected` (empty when all match; readable failure output). */
export function wrongVerdicts(sp: Speller, expected: Readonly<Record<string, boolean>>): string[] {
  return Object.entries(expected)
    .filter(([w, v]) => sp.check(w) !== v)
    .map(([w, v]) => `${w}: expected ${String(v)}`);
}

/**
 * Makes sure the vendored dictionaries exist (downloads them when missing). Fails with a clear message naming the fetch
 * command when the network is unavailable and the vendor folder is empty — tests never skip silently.
 */
export async function requireDictionaries(langs: readonly string[]): Promise<void> {
  try {
    await ensureDictionaries({ langs, log: () => {} });
  } catch (err) {
    throw new Error(`The real dictionaries are missing and could not be downloaded. Run "${FETCH_COMMAND}" with network access.\n${String(err)}`, {
      cause: err,
    });
  }
}

const loaded = new Map<string, Promise<HunspellSpeller>>();

/** A speller over a vendored dictionary (loaded once per test file). */
export function realSpeller(lang: string): Promise<HunspellSpeller> {
  let p = loaded.get(lang);
  if (!p) {
    p = (async () => {
      await requireDictionaries([lang]);
      const { aff, dic } = await readDictionary(lang);
      return createSpeller(decodeDictionary(aff, dic), { lang }) as HunspellSpeller;
    })();
    loaded.set(lang, p);
  }
  return p;
}

export type { Speller };

/** Median and other statistics of timing samples (ms). */
export function stats(samples: readonly number[]): { median: number; p90: number; max: number } {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return { median: at(0.5), p90: at(0.9), max: s[s.length - 1]! };
}
