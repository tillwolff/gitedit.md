/**
 * Full-text search (FR-SRCH-01, D-32): an in-memory inverted index with BM25 ranking, prefix and phrase queries,
 * highlighted snippets and path, tag and status filters. It replaces the SQLite FTS5 plan of D-19 because neither
 * `@sqlite.org/sqlite-wasm` nor the MiniSearch fallback is a dependency; the contract is small enough that either can
 * move in behind it later.
 *
 * Query syntax (`parseFullTextQuery`):
 * - Words are ANDed. Every unquoted word also matches as a prefix (`depl` finds `deployment`), ranked below exact
 *   matches.
 * - Every unquoted word also finds its other word forms (F36): `deployed` finds `deploys` and `deploying`, `Häuser`
 *   finds `Haus`. Keys are grouped by their Snowball stems (`./stem.ts`), English and German; a page uses the
 *   stemmers of its language (front matter `lang`), else of the query's `languages` (the user's languages).
 * - A word that occurs nowhere, not even as the start of a word or as another form, matches words one typo away
 *   (two from 8 letters on; `./fuzzy.ts`): `documnet` finds `document`, `deplyo` finds `deployment`.
 * - `"roll back"` is an exact phrase; a word that tokenizes into several tokens (`roll-back`, `v2.13`) is a phrase too.
 * - `-word` / `-"a phrase"` excludes pages containing it.
 * - Case and diacritics are ignored (`./tokenize.ts`).
 *
 * Ranking: BM25 (k1 1.2, b 0.75) over the body, plus the title with weight 3 and the headings with weight 1.5; a
 * prefix expansion counts 0.4-0.8 of an exact match (longer completions count less), and a term scores its best
 * expansion, not their sum. Pages whose title contains every term get a further boost; exact title matches rank first.
 *
 * Snippets: the window of about 160 characters covering the most distinct query terms, cut at word boundaries, with
 * `…` where text was cut and marks on every matching token. Each hit names the heading the snippet sits under, so the
 * UI can open the page at that section.
 *
 * DOM-free, Node-free; runs in the workspace worker. Text is the page's plain text (Markdown syntax stripped by the
 * caller); offsets are UTF-16.
 */
import { throwIfAborted } from '@gitedit/platform';
import { trimTrailing } from '@gitedit/text';
import { maxTypos, typoDistance } from './fuzzy';
import { stemEnglish, stemGerman } from './stem';
import { forEachToken, tokenBounds, tokenize } from './tokenize';

// --- public types ------------------------------------------------------------------------------------------------

export interface FullTextHeading {
  /** UTF-16 offset of the heading's text in {@link FullTextDocument.text}. */
  readonly offset: number;
  readonly text: string;
  /** github-slugger anchor (without `#`). */
  readonly anchor: string;
}

export interface FullTextDocument {
  /** Repo-relative page path; the document's identity. */
  readonly path: string;
  readonly title: string;
  /** Plain text of the page (no front matter, no Markdown syntax), blocks separated by `\n`. */
  readonly text: string;
  /** Headings in document order. */
  readonly headings?: readonly FullTextHeading[];
  /** Front matter `tags`, as written. */
  readonly tags?: readonly string[];
  /** Front matter `status`, as written. */
  readonly status?: string | null;
  /**
   * Front matter `lang` (a BCP 47 tag or a list): which stemmers group the page's word forms. Absent or `null`: the
   * query's `languages`. A language without a stemmer (only English and German have one) groups nothing.
   */
  readonly lang?: string | readonly string[] | null;
}

export interface SearchFilters {
  /** Folder (`docs/guides`, matches pages inside it) or page path; `''` or absent = everything. */
  readonly pathPrefix?: string;
  /** Pages with any of these tags (case-insensitive). */
  readonly tags?: readonly string[];
  /** Pages with any of these statuses (case-insensitive). */
  readonly status?: readonly string[];
}

export interface TextMark {
  readonly from: number;
  readonly to: number;
}

export interface SearchHit {
  readonly path: string;
  readonly title: string;
  /** Matched tokens in `title`. */
  readonly titleMarks: readonly TextMark[];
  /** Snippet of the body, single line (`\n` and tabs shown as spaces), `…` where cut. */
  readonly snippet: string;
  /** Matched tokens as offsets into `snippet`. */
  readonly marks: readonly TextMark[];
  /**
   * The section of the best match, `null` before the first heading or without a body match. `marks`: matched words in
   * `text` (the match is the heading itself; the snippet then shows the text below it).
   */
  readonly heading: { readonly text: string; readonly anchor: string; readonly marks: readonly TextMark[] } | null;
  /** Matching tokens in the body (the whole page, not just the snippet). */
  readonly matches: number;
  readonly score: number;
  readonly tags: readonly string[];
  readonly status: string | null;
}

export interface FullTextResults {
  readonly query: string;
  /** Best first, at most `limit`. */
  readonly hits: readonly SearchHit[];
  /** Every matching page (after filters), not only the returned hits. */
  readonly total: number;
  /** `false` for an empty query without filters (nothing to search for). */
  readonly searched: boolean;
}

export interface FacetValue {
  /** As first written in the corpus. */
  readonly value: string;
  /** Pages carrying it. */
  readonly count: number;
}

export interface FullTextFacets {
  /** Sorted by count, then name. */
  readonly tags: readonly FacetValue[];
  readonly statuses: readonly FacetValue[];
}

export interface FullTextQueryOptions {
  /** Hits to return (default 50). */
  readonly limit?: number;
  /** Languages of pages without a `lang` (BCP 47 tags; absent or empty: English): their stemmers group word forms. */
  readonly languages?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface FullTextIndex {
  /** Adds or replaces a page. */
  upsert(doc: FullTextDocument): void;
  remove(path: string): void;
  has(path: string): boolean;
  paths(): IterableIterator<string>;
  /** The page as it was upserted (for persisting the index between sessions), or `undefined`. */
  get(path: string): FullTextDocument | undefined;
  clear(): void;
  query(q: string, filters?: SearchFilters, o?: FullTextQueryOptions): FullTextResults;
  facets(): FullTextFacets;
  readonly size: number;
}

export interface QueryTerm {
  /** Folded tokens; more than one = phrase (adjacent, in order). */
  readonly keys: readonly string[];
  /** The last key also matches as a prefix. */
  readonly prefix: boolean;
  readonly exclude: boolean;
}

export interface ParsedFullTextQuery {
  readonly terms: readonly QueryTerm[];
}

export const FULL_TEXT_DEFAULTS = { limit: 50, snippetLength: 160, maxQueryLength: 256, maxExpansions: 64, maxTypoExpansions: 32, languages: ['en'] } as const;

// --- query parsing -------------------------------------------------------------------------------------------------

const GROUP = /(-?)"([^"]*)"?|(-?)(\S+)/g;

/** Splits a query into required terms, phrases and exclusions (see the module comment). */
export function parseFullTextQuery(raw: string): ParsedFullTextQuery {
  const q = raw.slice(0, FULL_TEXT_DEFAULTS.maxQueryLength);
  const terms: QueryTerm[] = [];
  GROUP.lastIndex = 0;
  for (let m = GROUP.exec(q); m !== null; m = GROUP.exec(q)) {
    const quoted = m[2] !== undefined;
    const exclude = (quoted ? m[1] : m[3]) === '-';
    const keys = tokenize(quoted ? m[2]! : m[4]!).map((t) => t.key);
    if (keys.length === 0) continue;
    terms.push({ keys, prefix: !quoted, exclude });
  }
  // A lone exclusion has nothing to subtract from: treat `-` as part of the word.
  if (terms.length > 0 && terms.every((t) => t.exclude)) return { terms: terms.map((t) => ({ ...t, exclude: false })) };
  return { terms };
}

// --- index -----------------------------------------------------------------------------------------------------------

const K1 = 1.2;
const B = 0.75;
const TITLE_WEIGHT = 3;
/** Heading text counts on top of its body occurrence. */
const HEADING_WEIGHT = 1.5;
const PHRASE_BOOST = 1.5;
const TITLE_ALL_BOOST = 1.25;
const TITLE_EXACT_BOOST = 2;
const REBUILD_DELTA = 1024;
/** Snippet window in tokens (about 160 characters of prose). */
const WINDOW_TOKENS = 24;
/** Another form of the word (same stem) counts this much of an exact match. */
const STEM_WEIGHT = 0.7;
/** A word one typo away; two typos count 0.6 of it, a word start half. */
const TYPO_WEIGHT = 0.35;

/** Language bits: which stemmer conflated a key. 0 = no language restriction. */
const EN = 1;
const DE = 2;
const STEMMERS: readonly { readonly bit: number; readonly stem: (k: string) => string }[] = [
  { bit: EN, stem: stemEnglish },
  { bit: DE, stem: stemGerman },
];
/** Languages → stemmer bits (primary subtags `en`, `de`; others have no stemmer). */
function languageMask(langs: readonly string[]): number {
  let mask = 0;
  for (const l of langs) {
    const primary = l.trim().split(/[-_]/)[0]!.toLowerCase();
    if (primary === 'en') mask |= EN;
    else if (primary === 'de') mask |= DE;
  }
  return mask;
}
/** A page's own language bits, or -1 when it sets none (the query's languages apply). */
function docLanguageMask(lang: FullTextDocument['lang']): number {
  if (lang === undefined || lang === null) return -1;
  const list = (typeof lang === 'string' ? [lang] : lang).filter((l) => typeof l === 'string' && l.trim() !== '');
  return list.length === 0 ? -1 : languageMask(list);
}

interface Doc {
  /** Dense slot (reused after removal), indexes the per-slot arrays. */
  readonly slot: number;
  readonly path: string;
  readonly title: string;
  /** Folded title tokens joined by spaces (exact title matches). */
  readonly titleKey: string;
  readonly text: string;
  readonly headings: readonly FullTextHeading[];
  readonly tags: readonly string[];
  readonly tagKeys: readonly string[];
  readonly status: string | null;
  readonly statusKey: string | null;
  readonly lang: FullTextDocument['lang'];
  /** Stemmer bits of the page's own language, -1 for the query's. */
  readonly langMask: number;
  /** Term ids of the body and title tokens in order (phrases and snippets without re-tokenizing for matching). */
  readonly seq: Uint32Array;
  readonly titleSeq: Uint32Array;
  readonly bodyKeys: readonly string[];
  readonly titleKeys: readonly string[];
  readonly headingKeys: readonly string[];
}

/** term -> slot -> term frequency */
type Postings = Map<string, Map<number, number>>;

interface Facet {
  count: number;
  /** Spelling -> pages; the first spelling still in use is shown. */
  readonly spellings: Map<string, number>;
}

/**
 * One query term resolved against the vocabulary: per position, the keys it accepts with their weights and language
 * bits (a key found through a stemmer counts only in pages of that stemmer's language; 0 = every page).
 */
interface Resolved {
  readonly term: QueryTerm;
  readonly positions: readonly Position[];
}
interface Position {
  readonly keys: readonly string[];
  readonly weights: readonly number[];
  readonly masks: readonly number[];
  /** Ids of the keys that count in every page. */
  readonly ids: ReadonlySet<number>;
  /** Ids that count only in pages of some languages → their language bits. */
  readonly langIds: ReadonlyMap<number, number>;
}

/** The ids a position accepts in a page with language bits `mask`. */
function idsIn(pos: Position, mask: number): ReadonlySet<number> {
  if (pos.langIds.size === 0) return pos.ids;
  const out = new Set(pos.ids);
  for (const [id, m] of pos.langIds) if ((m & mask) !== 0) out.add(id);
  return out;
}

/** Creates an empty index. Synchronous: callers run it off the main thread (the workspace worker). */
export function createFullTextIndex(): FullTextIndex {
  const slots: (Doc | undefined)[] = [];
  const free: number[] = [];
  const byPath = new Map<string, Doc>();
  let bodyLen = new Float64Array(64);
  let titleLen = new Float64Array(64);
  let headingLen = new Float64Array(64);
  const body: Postings = new Map();
  const title: Postings = new Map();
  const headingPostings: Postings = new Map();
  // Term ids for the per-document sequences; ids of vanished terms are not reused (the vocabulary only grows).
  const termIds = new Map<string, number>();
  // Stem -> keys, per stemmer, for every key that ever got an id (stale keys are skipped at query time).
  const stems = STEMMERS.map(() => new Map<string, string[]>());
  const tagFacets = new Map<string, Facet>();
  const statusFacets = new Map<string, Facet>();
  let count = 0;
  let bodyTotal = 0;
  let titleTotal = 0;
  let headingTotal = 0;
  // Prefix lookup: a sorted snapshot of the vocabulary plus the keys added since (stale keys are skipped).
  let sorted: string[] = [];
  let sortedLetters: Uint32Array | null = null;
  let added = new Set<string>();
  let stale = 0;
  /** Stemmer bits of pages without a language of their own, for the running query. */
  let defaultMask = languageMask(FULL_TEXT_DEFAULTS.languages);
  const maskOf = (d: Doc) => (d.langMask >= 0 ? d.langMask : defaultMask);

  const idOf = (k: string): number => {
    let id = termIds.get(k);
    if (id === undefined) {
      id = termIds.size;
      termIds.set(k, id);
      for (let i = 0; i < STEMMERS.length; i++) {
        const st = STEMMERS[i]!.stem(k);
        const m = stems[i]!;
        const list = m.get(st);
        if (list) list.push(k);
        else m.set(st, [k]);
      }
    }
    return id;
  };
  const addPostings = (p: Postings, slot: number, tf: Map<string, number>) => {
    for (const [k, n] of tf) {
      let m = p.get(k);
      if (!m) {
        m = new Map();
        p.set(k, m);
        // New to the vocabulary unless the other field already has it.
        if (!body.has(k) || !title.has(k)) added.add(k);
      }
      m.set(slot, n);
    }
  };
  const removePostings = (p: Postings, slot: number, keys: readonly string[]) => {
    for (const k of keys) {
      const m = p.get(k);
      if (!m) continue;
      m.delete(slot);
      if (m.size === 0) {
        p.delete(k);
        stale++;
      }
    }
  };
  const bump = (facets: Map<string, Facet>, key: string, value: string, by: 1 | -1) => {
    let f = facets.get(key);
    if (!f) {
      if (by < 0) return;
      f = { count: 0, spellings: new Map() };
      facets.set(key, f);
    }
    f.count += by;
    const n = (f.spellings.get(value) ?? 0) + by;
    if (n > 0) f.spellings.set(value, n);
    else f.spellings.delete(value);
    if (f.count <= 0) facets.delete(key);
  };

  const analyze = (text: string): { tf: Map<string, number>; seq: Uint32Array } => {
    const tf = new Map<string, number>();
    const ids: number[] = [];
    forEachToken(text, (k) => {
      tf.set(k, (tf.get(k) ?? 0) + 1);
      ids.push(idOf(k));
    });
    return { tf, seq: Uint32Array.from(ids) };
  };

  const remove = (path: string) => {
    const d = byPath.get(path);
    if (!d) return;
    removePostings(body, d.slot, d.bodyKeys);
    removePostings(title, d.slot, d.titleKeys);
    removePostings(headingPostings, d.slot, d.headingKeys);
    for (let i = 0; i < d.tags.length; i++) bump(tagFacets, d.tagKeys[i]!, d.tags[i]!, -1);
    if (d.statusKey !== null) bump(statusFacets, d.statusKey, d.status!, -1);
    bodyTotal -= d.seq.length;
    titleTotal -= d.titleSeq.length;
    headingTotal -= headingLen[d.slot]!;
    slots[d.slot] = undefined;
    free.push(d.slot);
    byPath.delete(path);
    count--;
  };

  const upsert = (doc: FullTextDocument) => {
    remove(doc.path);
    const slot = free.pop() ?? slots.length;
    const b = analyze(doc.text);
    const t = analyze(doc.title);
    const hd = analyze((doc.headings ?? []).map((x) => x.text).join('\n'));
    const tags = uniqueBy(
      (doc.tags ?? []).map((s) => s.trim()).filter((s) => s.length > 0),
      facetKey,
    );
    const status = doc.status?.trim() || null;
    const langMask = docLanguageMask(doc.lang);
    const d: Doc = {
      slot,
      path: doc.path,
      title: doc.title,
      titleKey: keysOf(doc.title).join(' '),
      text: doc.text,
      headings: doc.headings ?? [],
      tags,
      tagKeys: tags.map(facetKey),
      status,
      statusKey: status === null ? null : facetKey(status),
      lang: doc.lang ?? null,
      langMask,
      seq: b.seq,
      titleSeq: t.seq,
      bodyKeys: [...b.tf.keys()],
      titleKeys: [...t.tf.keys()],
      headingKeys: [...hd.tf.keys()],
    };
    slots[slot] = d;
    if (slot >= bodyLen.length) {
      const grow = (a: Float64Array) => {
        const next = new Float64Array(Math.max(slot + 1, a.length * 2));
        next.set(a);
        return next;
      };
      bodyLen = grow(bodyLen);
      titleLen = grow(titleLen);
      headingLen = grow(headingLen);
    }
    bodyLen[slot] = b.seq.length;
    titleLen[slot] = t.seq.length;
    headingLen[slot] = hd.seq.length;
    byPath.set(doc.path, d);
    addPostings(body, slot, b.tf);
    addPostings(title, slot, t.tf);
    addPostings(headingPostings, slot, hd.tf);
    for (let i = 0; i < d.tags.length; i++) bump(tagFacets, d.tagKeys[i]!, d.tags[i]!, 1);
    if (d.statusKey !== null) bump(statusFacets, d.statusKey, d.status!, 1);
    bodyTotal += b.seq.length;
    titleTotal += t.seq.length;
    headingTotal += hd.seq.length;
    count++;
  };

  const vocabulary = (): readonly string[] => {
    if (added.size > REBUILD_DELTA || stale > REBUILD_DELTA * 4 || (sorted.length === 0 && added.size > 0)) {
      const all = new Set<string>(body.keys());
      for (const k of title.keys()) all.add(k);
      sorted = [...all].sort();
      sortedLetters = null;
      added = new Set();
      stale = 0;
    }
    return sorted;
  };
  /** `letterMask` of every key in the sorted snapshot, made on the first typo search after a rebuild. */
  const snapshotLetters = (): Uint32Array => {
    if (sortedLetters === null || sortedLetters.length !== sorted.length) sortedLetters = Uint32Array.from(sorted, letterMask);
    return sortedLetters;
  };

  /** Keys starting with `prefix` (excluding `prefix` itself), most frequent first, at most `maxExpansions`. */
  const expansions = (prefix: string): string[] => {
    const v = vocabulary();
    const found = new Set<string>();
    const live = (k: string) => k !== prefix && k.startsWith(prefix) && (body.has(k) || title.has(k));
    for (let i = lowerBound(v, prefix); i < v.length && v[i]!.startsWith(prefix); i++) if (live(v[i]!)) found.add(v[i]!);
    for (const k of added) if (live(k)) found.add(k);
    const out = [...found];
    if (out.length <= FULL_TEXT_DEFAULTS.maxExpansions) return out;
    const df = (k: string) => (body.get(k)?.size ?? 0) + (title.get(k)?.size ?? 0);
    return out.sort((a, b) => df(b) - df(a) || a.length - b.length).slice(0, FULL_TEXT_DEFAULTS.maxExpansions);
  };

  const inVocabulary = (k: string) => body.has(k) || title.has(k);

  /** Other forms of `key` (same stem), with the bits of the stemmers that group them. */
  const wordForms = (key: string): Map<string, number> => {
    const out = new Map<string, number>();
    for (let i = 0; i < STEMMERS.length; i++) {
      const { bit, stem } = STEMMERS[i]!;
      for (const k of stems[i]!.get(stem(key)) ?? []) if (k !== key && inVocabulary(k)) out.set(k, (out.get(k) ?? 0) | bit);
    }
    return out;
  };

  /** Keys within the typos `key` may have (`maxTypos`), closest and most frequent first. Words with digits get none. */
  const typos = (key: string): { key: string; weight: number }[] => {
    const max = maxTypos(key.length);
    if (max === 0 || DIGIT.test(key)) return [];
    const found: { key: string; d: number; whole: boolean }[] = [];
    const seen = new Set<string>();
    const letters = letterMask(key);
    // Each letter of the query that the key lacks takes an edit: most keys are ruled out without a distance.
    const consider = (k: string, kLetters: number) => {
      if (popcount(letters & ~kLetters) > max || k.length < key.length - max || seen.has(k) || DIGIT.test(k) || !inVocabulary(k)) return;
      seen.add(k);
      const m = typoDistance(key, k, max);
      if (m.word >= 0) found.push({ key: k, d: m.word, whole: true });
      else if (m.start >= 0) found.push({ key: k, d: m.start, whole: false });
    };
    const v = vocabulary();
    const vl = snapshotLetters();
    for (let i = 0; i < v.length; i++) consider(v[i]!, vl[i]!);
    for (const k of added) consider(k, letterMask(k));
    const df = (k: string) => (body.get(k)?.size ?? 0) + (title.get(k)?.size ?? 0);
    found.sort((a, b) => a.d - b.d || Number(b.whole) - Number(a.whole) || df(b.key) - df(a.key) || (a.key < b.key ? -1 : 1));
    return found.slice(0, FULL_TEXT_DEFAULTS.maxTypoExpansions).map((f) => ({ key: f.key, weight: TYPO_WEIGHT * (f.d === 1 ? 1 : 0.6) * (f.whole ? 1 : 0.5) }));
  };

  /**
   * The keys a term accepts per position: the word itself; for the last word of an unquoted term its completions
   * (prefix); for a single unquoted word (not an exclusion) also its other forms, and when none of these occurs,
   * words a typo away.
   */
  const resolve = (t: QueryTerm): Resolved => ({
    term: t,
    positions: t.keys.map((key, i) => {
      const keys = [key];
      const weights = [1];
      const masks = [0];
      const add = (k: string, w: number, m: number) => {
        keys.push(k);
        weights.push(w);
        masks.push(m);
      };
      if (t.prefix && i === t.keys.length - 1) for (const k of expansions(key)) add(k, 0.4 + (0.4 * key.length) / k.length, 0);
      if (t.prefix && !t.exclude && t.keys.length === 1) {
        // Typos only when nothing matches: not the word, no completion, no form in the query's languages (forms in
        // other languages count only on pages in those languages, so they do not stand in for a typo elsewhere).
        let found = keys.length > 1 || inVocabulary(key);
        for (const [k, m] of wordForms(key)) {
          add(k, STEM_WEIGHT, m);
          if ((m & defaultMask) !== 0) found = true;
        }
        if (!found) for (const x of typos(key)) add(x.key, x.weight, 0);
      }
      const ids = new Set<number>();
      const langIds = new Map<number, number>();
      for (let ki = 0; ki < keys.length; ki++) {
        const id = termIds.get(keys[ki]!);
        if (id === undefined) continue;
        const m = masks[ki]!;
        if (m === 0) ids.add(id);
        else langIds.set(id, (langIds.get(id) ?? 0) | m);
      }
      for (const id of ids) langIds.delete(id);
      return { keys, weights, masks, ids, langIds };
    }),
  });

  /**
   * Scores one resolved term into `score` (by slot) and lists the slots it touched; `inTitle` marks slots whose
   * title has every position of the term. A position scores its best key; positions of a phrase add up.
   */
  const scoreTerm = (r: Resolved, signal: AbortSignal | undefined): { score: Float64Array; touched: number[]; inTitle: Uint8Array } => {
    const size = slots.length;
    const bodyAvg = bodyTotal / (count || 1) || 1;
    const titleAvg = titleTotal / (count || 1) || 1;
    const headingAvg = headingTotal / (count || 1) || 1;
    let score: Float64Array | null = null;
    let touched: number[] = [];
    let inTitle: Uint8Array | null = null;
    const tmp = new Float64Array(size);
    for (const pos of r.positions) {
      const best = new Float64Array(size);
      const titled = new Uint8Array(size);
      const hit: number[] = [];
      for (let ki = 0; ki < pos.keys.length; ki++) {
        const k = pos.keys[ki]!;
        const w = pos.weights[ki]!;
        const mask = pos.masks[ki]!;
        // A word form found through a stemmer counts only in pages of that stemmer's language.
        const skip = (slot: number) => mask !== 0 && (maskOf(slots[slot]!) & mask) === 0;
        const bp = body.get(k);
        const tp = title.get(k);
        const local: number[] = [];
        let i = 0;
        if (bp) {
          const idf = idfOf(bp.size, count);
          for (const [slot, tf] of bp) {
            if ((++i & 8191) === 0) throwIfAborted(signal);
            if (skip(slot)) continue;
            tmp[slot] = (w * idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * bodyLen[slot]!) / bodyAvg));
            local.push(slot);
          }
        }
        if (tp) {
          const idf = idfOf(tp.size, count);
          for (const [slot, tf] of tp) {
            if (skip(slot)) continue;
            if (tmp[slot] === 0) local.push(slot);
            tmp[slot] = tmp[slot]! + (w * TITLE_WEIGHT * idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * titleLen[slot]!) / titleAvg));
            titled[slot] = 1;
          }
        }
        const hp = headingPostings.get(k);
        if (hp) {
          const idf = idfOf(hp.size, count);
          for (const [slot, tf] of hp) {
            if (skip(slot)) continue;
            if (tmp[slot] === 0) local.push(slot);
            tmp[slot] = tmp[slot]! + (w * HEADING_WEIGHT * idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * headingLen[slot]!) / headingAvg));
          }
        }
        for (const slot of local) {
          const v = tmp[slot]!;
          tmp[slot] = 0;
          if (best[slot] === 0) hit.push(slot);
          if (v > best[slot]!) best[slot] = v;
        }
      }
      if (score === null) {
        score = best;
        touched = hit;
        inTitle = titled;
      } else {
        const prev: Float64Array = score;
        const next: number[] = [];
        for (const slot of touched) {
          if (best[slot] === 0) prev[slot] = 0;
          else {
            prev[slot] = prev[slot]! + best[slot]!;
            next.push(slot);
          }
          if (titled[slot] === 0) inTitle![slot] = 0;
        }
        touched = next;
      }
    }
    if (r.positions.length > 1) for (const slot of touched) score![slot] = score![slot]! * PHRASE_BOOST;
    return { score: score ?? new Float64Array(size), touched, inTitle: inTitle ?? new Uint8Array(size) };
  };

  const matchesFilters = (d: Doc, f: NormalizedFilters): boolean => {
    if (f.path !== '' && d.path !== f.path && !d.path.startsWith(`${f.path}/`)) return false;
    if (f.tags.size > 0 && !d.tagKeys.some((k) => f.tags.has(k))) return false;
    if (f.status.size > 0 && (d.statusKey === null || !f.status.has(d.statusKey))) return false;
    return true;
  };

  /** Slots containing a resolved term (in body or title): postings for words, a sequence check for phrases. */
  const containing = (r: Resolved): Set<number> => {
    const out = new Set<number>();
    if (r.positions.length === 1) {
      const pos = r.positions[0]!;
      pos.keys.forEach((k, ki) => {
        const mask = pos.masks[ki]!;
        for (const p of [body.get(k), title.get(k)]) for (const slot of p?.keys() ?? []) if (mask === 0 || (maskOf(slots[slot]!) & mask) !== 0) out.add(slot);
      });
      return out;
    }
    const { touched } = scoreTerm(r, undefined);
    for (const slot of touched) {
      const d = slots[slot]!;
      if (phraseAt(d.seq, r) >= 0 || phraseAt(d.titleSeq, r) >= 0) out.add(slot);
    }
    return out;
  };

  const query = (raw: string, filters: SearchFilters = {}, o: FullTextQueryOptions = {}): FullTextResults => {
    const limit = Math.max(0, o.limit ?? FULL_TEXT_DEFAULTS.limit);
    defaultMask = languageMask(o.languages?.length ? o.languages : FULL_TEXT_DEFAULTS.languages);
    const f = normalizeFilters(filters);
    const parsed = parseFullTextQuery(raw);
    const hasFilters = f.path !== '' || f.tags.size > 0 || f.status.size > 0;
    throwIfAborted(o.signal);
    const required = parsed.terms.filter((t) => !t.exclude).map(resolve);

    if (required.length === 0) {
      if (!hasFilters) return { query: raw, hits: [], total: 0, searched: false };
      // Filters alone list the matching pages by title (e.g. every draft).
      const all = [...byPath.values()].filter((d) => matchesFilters(d, f)).sort(byTitle);
      const hits = all.slice(0, limit).map((d) => makeHit(d, 0, null));
      return { query: raw, hits, total: all.length, searched: true };
    }

    // Score every term, then walk the rarest term's slots and keep those every other term has.
    const scored = required.map((r) => ({ r, ...scoreTerm(r, o.signal) })).sort((a, b) => a.touched.length - b.touched.length);
    const excluded = new Set<number>();
    for (const t of parsed.terms) if (t.exclude) for (const slot of containing(resolve(t))) excluded.add(slot);
    const qkey = required.map((r) => r.term.keys.join(' ')).join(' ');
    const ranked: { d: Doc; score: number }[] = [];
    let i = 0;
    for (const slot of scored[0]!.touched) {
      if ((++i & 1023) === 0) throwIfAborted(o.signal);
      if (excluded.has(slot)) continue;
      let score = 0;
      let titleAll = true;
      let ok = true;
      for (const s of scored) {
        const v = s.score[slot]!;
        if (v === 0) {
          ok = false;
          break;
        }
        score += v;
        if (s.inTitle[slot] === 0) titleAll = false;
      }
      if (!ok) continue;
      const d = slots[slot]!;
      if (!matchesFilters(d, f)) continue;
      // Phrases: every token occurring is not enough, they must be adjacent (in the body or the title).
      for (const s of scored) {
        if (s.r.positions.length === 1) continue;
        const inTitle = phraseAt(d.titleSeq, s.r) >= 0;
        if (!inTitle && phraseAt(d.seq, s.r) < 0) {
          ok = false;
          break;
        }
        if (!inTitle) titleAll = false;
      }
      if (!ok) continue;
      if (titleAll) {
        score *= TITLE_ALL_BOOST;
        if (d.titleKey === qkey) score *= TITLE_EXACT_BOOST;
      }
      ranked.push({ d, score });
    }
    ranked.sort((a, b) => b.score - a.score || byTitle(a.d, b.d));
    const matcher: Matcher = { terms: required, maskOf };
    const hits = ranked.slice(0, limit).map(({ d, score }) => {
      throwIfAborted(o.signal);
      return makeHit(d, score, matcher);
    });
    return { query: raw, hits, total: ranked.length, searched: true };
  };

  return {
    upsert,
    remove,
    has: (path) => byPath.has(path),
    paths: () => byPath.keys(),
    get(path) {
      const d = byPath.get(path);
      if (!d) return undefined;
      return { path: d.path, title: d.title, text: d.text, headings: d.headings, tags: d.tags, status: d.status, lang: d.lang };
    },
    clear() {
      slots.length = 0;
      free.length = 0;
      byPath.clear();
      body.clear();
      title.clear();
      headingPostings.clear();
      termIds.clear();
      for (const m of stems) m.clear();
      tagFacets.clear();
      statusFacets.clear();
      count = 0;
      bodyTotal = 0;
      titleTotal = 0;
      headingTotal = 0;
      sorted = [];
      sortedLetters = null;
      added = new Set();
      stale = 0;
    },
    query,
    facets: () => ({ tags: facetList(tagFacets), statuses: facetList(statusFacets) }),
    get size() {
      return count;
    },
  };
}

const idfOf = (df: number, n: number) => Math.log(1 + (n - df + 0.5) / (df + 0.5));

// --- matching, snippets ------------------------------------------------------------------------------------------

interface Matcher {
  /** The required (non-excluded) terms, resolved. */
  readonly terms: readonly Resolved[];
  /** A page's stemmer bits (its own language, or the query's). */
  readonly maskOf: (d: Doc) => number;
}

/** First index in `seq` where phrase `r` starts, or -1. */
function phraseAt(seq: Uint32Array, r: Resolved, from = 0): number {
  const n = r.positions.length;
  const first = r.positions[0]!.ids;
  outer: for (let i = from; i + n <= seq.length; i++) {
    if (!first.has(seq[i]!)) continue;
    for (let j = 1; j < n; j++) if (!r.positions[j]!.ids.has(seq[i + j]!)) continue outer;
    return i;
  }
  return -1;
}

/** Token indices matching the query: words anywhere, phrases only where the whole phrase occurs. */
function matchedTokens(seq: Uint32Array, m: Matcher, mask: number): { index: number; group: number }[] {
  const group = new Int32Array(seq.length).fill(-1);
  m.terms.forEach((r, g) => {
    if (r.positions.length === 1) {
      const ids = idsIn(r.positions[0]!, mask);
      for (let i = 0; i < seq.length; i++) if (group[i] === -1 && ids.has(seq[i]!)) group[i] = g;
    } else {
      for (let at = phraseAt(seq, r); at >= 0; at = phraseAt(seq, r, at + 1))
        for (let j = 0; j < r.positions.length; j++) if (group[at + j] === -1) group[at + j] = g;
    }
  });
  const out: { index: number; group: number }[] = [];
  for (let i = 0; i < seq.length; i++) if (group[i] !== -1) out.push({ index: i, group: group[i]! });
  return out;
}

function makeHit(d: Doc, score: number, m: Matcher | null): SearchHit {
  const len = FULL_TEXT_DEFAULTS.snippetLength;
  const base = { path: d.path, title: d.title, score, tags: d.tags, status: d.status };
  if (m === null) return { ...base, titleMarks: [], ...lead(d.text, len, d.title), heading: null, matches: 0 };
  const mask = m.maskOf(d);
  const titleMarks = mergeMarks(tokenMarks(d.title, matchedTokens(d.titleSeq, m, mask)));
  const matched = matchedTokens(d.seq, m, mask);
  if (matched.length === 0) return { ...base, titleMarks, ...lead(d.text, len, d.title), heading: null, matches: 0 };
  // Pick the window on token indices (the sequence), then compute character offsets only up to its end.
  let best = { at: 0, distinct: 0, span: Infinity, count: 0 };
  for (let a = 0, b = 0; a < matched.length; a++) {
    const start = matched[a]!.index;
    if (b < a) b = a;
    while (b + 1 < matched.length && matched[b + 1]!.index - start < WINDOW_TOKENS) b++;
    const groups = new Set<number>();
    let span = 0;
    for (let k = a; k <= b; k++) {
      const size = groups.size;
      groups.add(matched[k]!.group);
      if (groups.size > size) span = matched[k]!.index - start;
    }
    const count = b - a + 1;
    const better = groups.size > best.distinct || (groups.size === best.distinct && (span < best.span || (span === best.span && count > best.count)));
    if (better) best = { at: a, distinct: groups.size, span, count };
  }
  const firstIndex = matched[best.at]!.index;
  // Tokens past the window are needed only to know where the text may be cut; a margin covers the window's tail.
  const bounds = tokenBounds(d.text, firstIndex + WINDOW_TOKENS * 2);
  const fromOf = (i: number) => bounds[i * 2]!;
  const toOf = (i: number) => bounds[i * 2 + 1]!;
  const known = bounds.length / 2;
  const firstFrom = fromOf(firstIndex);
  let lastTo = toOf(firstIndex);
  for (let k = best.at; k < matched.length && matched[k]!.index < known && toOf(matched[k]!.index) - firstFrom <= len; k++) lastTo = toOf(matched[k]!.index);
  // The section the match is in. A match in the heading itself is marked there, and the snippet shows the section's
  // text below it. The snippet stays inside the section: never back into the previous one, never on into the next.
  const h = headingAt(d.headings, firstFrom);
  const headingEnd = h ? h.offset + h.text.length : 0;
  const inHeading = h !== null && firstFrom < headingEnd;
  const headingMarks: TextMark[] = [];
  if (inHeading)
    for (const { index } of matched) {
      if (index >= known || fromOf(index) >= headingEnd) break;
      if (fromOf(index) >= h.offset) headingMarks.push({ from: fromOf(index) - h.offset, to: toOf(index) - h.offset });
    }
  const heading = h ? { text: h.text, anchor: h.anchor, marks: mergeMarks(headingMarks) } : null;
  const sectionStart = h ? Math.min(d.text.length, headingEnd + 1) : 0;
  const next = d.headings.find((x) => x.offset > firstFrom);
  const sectionEnd = next ? Math.max(sectionStart, next.offset - 1) : d.text.length;
  if (inHeading && sectionStart >= sectionEnd) return { ...base, titleMarks, snippet: '', marks: [], heading, matches: matched.length };
  // Context: up to a quarter of the window before the first match, the rest after the last one.
  const anchorAt = inHeading ? sectionStart : firstFrom;
  const lead0 = inHeading ? 0 : Math.min(Math.floor(len / 4), Math.max(0, len - (lastTo - firstFrom)));
  let from = Math.max(sectionStart, anchorAt - lead0);
  // A few words short of the section's start: show them rather than "…".
  if (from - sectionStart <= lead0 / 2) from = sectionStart;
  let to = Math.min(sectionEnd, Math.max(lastTo, from + len));
  from = wordStart(d.text, from, anchorAt);
  to = wordEnd(d.text, to, Math.min(to, Math.max(lastTo, from)));
  const { snippet, shift } = cut(d.text, from, to, sectionStart, sectionEnd);
  const marks: TextMark[] = [];
  for (const { index } of matched) {
    if (index >= known) break;
    const f = fromOf(index);
    const t = toOf(index);
    if (f >= from && t <= to) marks.push({ from: f - from + shift, to: t - from + shift });
  }
  return { ...base, titleMarks, snippet, marks: mergeMarks(marks), heading, matches: matched.length };
}

function tokenMarks(text: string, matched: readonly { index: number }[]): TextMark[] {
  if (matched.length === 0) return [];
  const bounds = tokenBounds(text);
  return matched.map(({ index }) => ({ from: bounds[index * 2]!, to: bounds[index * 2 + 1]! }));
}

/** Start of the page, for title-only and filter-only hits; a first line repeating the title (the H1) is skipped. */
function lead(text: string, len: number, title: string): { snippet: string; marks: TextMark[] } {
  const nl = text.indexOf('\n');
  const first = nl < 0 ? text : text.slice(0, nl);
  const rest = first.trim() === title.trim() && nl >= 0 ? nl + 1 : 0;
  const found = text.slice(rest).search(/\S/);
  if (found < 0) return { snippet: '', marks: [] };
  const start = rest + found;
  return { snippet: cut(text, start, wordEnd(text, Math.min(text.length, start + len), start), start).snippet, marks: [] };
}

/**
 * `text[from, to)` on one line, with `…` where cut; `shift` = characters added before `from`. `start`: where the shown
 * part may begin (a section's first line) and `end` where it must stop: text outside them is not "cut".
 */
function cut(text: string, from: number, to: number, start = 0, end = text.length): { snippet: string; shift: number } {
  const body = text.slice(from, to).replace(/[\n\r\t\f\v]/g, ' ');
  const pre = from > start && text.slice(start, from).trim().length > 0 ? '…' : '';
  const post = to < end && text.slice(to, end).trim().length > 0 ? '…' : '';
  return { snippet: `${pre}${body}${post}`, shift: pre.length };
}

const SPACE = /\s/;
/** Moves `at` back to the start of its word (never past `limit`), skipping leading whitespace. */
function wordStart(text: string, at: number, limit: number): number {
  let i = at;
  if (i > 0 && !SPACE.test(text[i - 1]!)) {
    let j = i;
    while (j < limit && !SPACE.test(text[j]!)) j++;
    i = j < limit ? j : i;
  }
  while (i < limit && SPACE.test(text[i]!)) i++;
  return i;
}

/** Moves `at` back to the end of the previous word (never before `limit`), dropping trailing whitespace. */
function wordEnd(text: string, at: number, limit: number): number {
  let i = at;
  if (i < text.length && !SPACE.test(text[i]!)) {
    let j = i;
    while (j > limit && !SPACE.test(text[j - 1]!)) j--;
    i = j > limit ? j : i;
  }
  while (i > limit && SPACE.test(text[i - 1]!)) i--;
  return i;
}

function headingAt(headings: readonly FullTextHeading[], offset: number): FullTextHeading | null {
  let lo = 0;
  let hi = headings.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (headings[mid]!.offset <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? headings[lo - 1]! : null;
}

function mergeMarks(marks: readonly TextMark[]): TextMark[] {
  const out: TextMark[] = [];
  for (const m of [...marks].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && m.from <= last.to) out[out.length - 1] = { from: last.from, to: Math.max(last.to, m.to) };
    else out.push(m);
  }
  return out;
}

// --- helpers -------------------------------------------------------------------------------------------------------

interface NormalizedFilters {
  readonly path: string;
  readonly tags: ReadonlySet<string>;
  readonly status: ReadonlySet<string>;
}

function normalizeFilters(f: SearchFilters): NormalizedFilters {
  return {
    path: trimTrailing(f.pathPrefix ?? '', '/'),
    tags: new Set((f.tags ?? []).map(facetKey)),
    status: new Set((f.status ?? []).map(facetKey)),
  };
}

const facetKey = (s: string) => s.trim().toLocaleLowerCase();
const DIGIT = /\p{N}/u;

/** One bit per letter a-z, the other characters share six more bits (a lower bound for edit distances). */
function letterMask(s: string): number {
  let m = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    m |= 1 << (c >= 97 && c <= 122 ? c - 97 : 26 + (c % 6));
  }
  return m >>> 0;
}
function popcount(x: number): number {
  let n = x - ((x >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
const keysOf = (s: string) => tokenize(s).map((t) => t.key);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byTitle = (a: Doc, b: Doc) => collator.compare(a.title, b.title) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function facetList(m: Map<string, Facet>): FacetValue[] {
  return [...m.values()]
    .map((f) => ({ value: f.spellings.keys().next().value ?? '', count: f.count }))
    .sort((a, b) => b.count - a.count || collator.compare(a.value, b.value));
}

function uniqueBy<T>(xs: readonly T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function lowerBound(xs: readonly string[], x: string): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
