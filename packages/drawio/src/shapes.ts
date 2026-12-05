/**
 * The shape search for AI (FR-AI-42): an index of the bundled draw.io's sidebar libraries (built in the hidden render
 * instance by the shim, `gitedit/shim.js` `shapeIndex`) and a ranking after draw.io's own sidebar search: every word
 * must match (else any word), exact words count most, then word starts, substrings and sound-alikes; some large icon
 * libraries rank a little lower, as in draw.io. DOM-free.
 */

/** One shape of a sidebar library. */
export interface ShapeIndexEntry {
  readonly title: string;
  /** Search words of the entry (space-separated). */
  readonly tags: string;
  /** The library (`aws4`, `general`, `uml`); `null` when unknown. */
  readonly lib: string | null;
  readonly type: 'vertex' | 'edge';
  /** The exact style of a one-cell shape. */
  readonly style?: string;
  /** The cells of a template made of several cells (`<mxGraphModel>` XML). */
  readonly xml?: string;
  readonly w: number;
  readonly h: number;
}

/** A search result (the `ShapeInfo` of `@gitedit/ai`). */
export interface ShapeMatch {
  readonly name: string;
  readonly library: string;
  readonly style: string;
  readonly width: number;
  readonly height: number;
  readonly xml?: string;
}

/** draw.io's library weights (`Sidebar.librarySearchWeights`): large icon sets rank a little lower. */
const LIBRARY_WEIGHTS: Readonly<Record<string, number>> = {
  aws3: -2,
  aws4b: -1,
  aws4r: -1,
  azure: -1,
  cisco: -1,
  citrix: -1,
  gcp2: -1,
  network: -1,
  veeam: -1,
  archimate: -1,
};

interface Prepared {
  readonly entry: ShapeIndexEntry;
  readonly words: readonly string[];
  readonly sounds: ReadonlySet<string>;
}

const prepared = new WeakMap<readonly ShapeIndexEntry[], readonly Prepared[]>();

/** Words of a text: lower case, split at non-letters and between letters and digits (`aws4` → `aws`, `4`). */
export function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2')
    .split(/[^a-z0-9À-ɏ]+/)
    .filter((w) => w.length > 0);
}

/** American Soundex of a word (`R163` for `Robert`); `''` for words without letters. */
export function soundex(word: string): string {
  const w = word.toUpperCase().replace(/[^A-Z]/g, '');
  if (!w) return '';
  const code = (c: string) =>
    'BFPV'.includes(c) ? '1' : 'CGJKQSXZ'.includes(c) ? '2' : 'DT'.includes(c) ? '3' : c === 'L' ? '4' : 'MN'.includes(c) ? '5' : c === 'R' ? '6' : '';
  let out = w[0]!;
  let last = code(w[0]!);
  for (let i = 1; i < w.length && out.length < 4; i++) {
    const c = w[i]!;
    const d = code(c);
    if (d && d !== last) out += d;
    if (c !== 'H' && c !== 'W') last = d;
  }
  return out.padEnd(4, '0');
}

function prepare(entries: readonly ShapeIndexEntry[]): readonly Prepared[] {
  let p = prepared.get(entries);
  if (!p) {
    p = entries.map((entry) => {
      const words = [...new Set(searchWords(`${entry.title} ${entry.tags}`))];
      return { entry, words, sounds: new Set(words.filter((w) => /^[a-z]/.test(w)).map(soundex)) };
    });
    prepared.set(entries, p);
  }
  return p;
}

function termScore(p: Prepared, term: string, sound: string): number {
  let best = 0;
  for (const w of p.words) {
    if (w === term) return 1;
    if (w.startsWith(term)) best = Math.max(best, 0.8);
    else if (term.length > 2 && w.includes(term)) best = Math.max(best, 0.6);
  }
  if (best === 0 && sound && term.length > 2 && p.sounds.has(sound)) best = 0.5;
  return best;
}

/** The best `limit` shapes for `query`. */
export function searchShapeIndex(entries: readonly ShapeIndexEntry[], query: string, limit: number): ShapeMatch[] {
  const terms = [...new Set(searchWords(query))];
  if (!terms.length) return [];
  const sounds = terms.map((t) => (/^[a-z]/.test(t) ? soundex(t) : ''));
  const scored: { p: Prepared; score: number; all: boolean }[] = [];
  for (const p of prepare(entries)) {
    let score = 0;
    let matched = 0;
    terms.forEach((t, i) => {
      const s = termScore(p, t, sounds[i]!);
      if (s > 0) matched++;
      score += s;
    });
    if (matched > 0) scored.push({ p, score: score + (LIBRARY_WEIGHTS[p.entry.lib ?? ''] ?? 0) * 0.1, all: matched === terms.length });
  }
  const anyAll = scored.some((s) => s.all);
  return scored
    .filter((s) => !anyAll || s.all)
    .sort((a, b) => b.score - a.score || a.p.entry.title.localeCompare(b.p.entry.title))
    .slice(0, Math.max(1, limit))
    .map(({ p: { entry } }) => ({
      name: entry.title || entry.tags.split(' ')[0] || 'Shape',
      library: entry.lib ?? 'general',
      style: entry.style ?? '',
      width: entry.w,
      height: entry.h,
      ...(entry.xml ? { xml: entry.xml } : {}),
    }));
}
