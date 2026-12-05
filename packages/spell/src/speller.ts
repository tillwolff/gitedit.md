/**
 * `createSpeller()`: one Hunspell dictionary (FR-CHECK-12, FR-CHECK-15, D-33). Wraps the `spell()` algorithm with input
 * normalisation, runtime words (user and project dictionaries) and the suggestion seam.
 */
import { parseAff, type AffData } from './aff';
import { isAscii } from './casing';
import { dictionaryFor } from './catalogue';
import { Checker } from './checker';
import { SPELL_FORBIDDEN } from './compound';
import { loadDic, needsHiddenCapitalized, type PhoneticField, WordStore } from './dic';
import { EMPTY_FLAGS, hasFlag, ONLYUPCASE, type Flag, type FlagSet } from './flags';
import { foldLatinDiacritics } from './fold';
import { caseFixes, suggest, SuggestData, type SuggestContext, type SuggestOptions } from './suggest';

/** Decoded `.aff` and `.dic` text (see `decodeDictionary`). */
export interface HunspellData {
  readonly aff: string;
  readonly dic: string;
}

export interface SpellerOptions {
  /** BCP-47 tag of this dictionary, e.g. 'en-US', 'de-DE'. Used for casing (tr/az dotted i) and messages. */
  readonly lang: string;
  /**
   * Also accept a word whose Latin diacritics fold to a correct word (`café` as `cafe`, `naïve`, `résumé`, `Zoë`,
   * `façade`; `foldLatinDiacritics`): for dictionaries that spell loanwords without accents. Only words with at least
   * one Latin letter with a diacritic are folded, and only when the exact word is not correct; `ß`, `æ`, `ø`, `œ` never
   * fold. Suggestions are unaffected (their candidates are checked without folding). Default: the catalogue's
   * `foldDiacritics` for `lang` (English only).
   */
  readonly foldDiacritics?: boolean;
}

export interface Speller {
  readonly lang: string;
  /** WORDCHARS of the .aff (letters, marks and digits are always word characters); the tokenizer uses it. */
  readonly wordChars: string;
  /** BREAK patterns (defaults '-', '^-', '-$' when the directive is missing). */
  readonly breakPatterns: readonly string[];
  /**
   * Hunspell `spell()` semantics: case classes, affixes, compounds, BREAK, ICONV, IGNORE, trailing dots, numbers; plus
   * diacritic folding when {@link foldDiacritics} is on.
   */
  check(word: string): boolean;
  /**
   * Ranked suggestions, best first (Hunspell 1.7's algorithm plus a final ranking, see `suggest.ts`): case fixes, REP,
   * MAP, KEY neighbours, swaps, extra / missing / wrong / doubled letters, two words, compounds, then n-gram (unless
   * `ngram: false`, the quick mode) within `timeBudgetMs`. Never NOSUGGEST or FORBIDDENWORD words; OCONV applied; the
   * input's case and trailing dots kept. Empty for correct words.
   */
  suggest(word: string, o?: SuggestOptions): string[];
  /**
   * Runtime word (user/project dictionary). `model`: an existing word whose flags the new word copies (Hunspell
   * add_with_affix); without a model the word is added as a plain entry with Hunspell casing rules ('Kubernetes'
   * accepts KUBERNETES but not 'kubernetes').
   */
  add(word: string, o?: { readonly model?: string }): void;
  /**
   * Removes the runtime words added with {@link add} for `word` (dictionary words are never removed). O(1): the next
   * read rebuilds the runtime words once, so removing a whole word list one word at a time stays linear.
   */
  remove(word: string): void;
  /** True when `word` is rejected because the dictionary marks it (or its root) FORBIDDENWORD. */
  isForbidden(word: string): boolean;
  /**
   * The one correctly spelled case variant of a misspelled `word` (`github` -> `GitHub`, German `haus` -> `Haus`), or
   * `null` when the word is correct, no variant is correct, or several are. Used for the spelling autofix.
   */
  forcedCase(word: string): string | null;
}

/** Words longer than this many code points are rejected without a lookup (Hunspell MAXWORDLEN). */
export const MAX_WORD_LENGTH = 100;

const SOFT_HYPHEN = '­';
const TYPOGRAPHIC_APOSTROPHE = '’';

/** One {@link Speller.add} call, in call order. */
interface RuntimeWord {
  readonly word: string;
  readonly model: string | undefined;
  /** Removed by {@link Speller.remove}; dropped from the list by the next rebuild. */
  removed: boolean;
}

export class HunspellSpeller implements Speller, SuggestContext {
  readonly wordChars: string;
  readonly breakPatterns: readonly string[];
  /** Runtime words in {@link add} order (removed ones until the next rebuild or compaction). */
  private runtime: RuntimeWord[] = [];
  /** The runtime words that are not removed, by normalised spelling (O(1) {@link remove}). */
  private readonly runtimeByWord = new Map<string, RuntimeWord[]>();
  private removedCount = 0;
  /**
   * {@link remove} only marks words; the store is rebuilt (restored, then every remaining runtime word re-applied in
   * order) once, on the next read. Removing a whole project dictionary word by word (a repository switch, `forget`,
   * `dispose`) is therefore linear instead of quadratic, and a speller that is thrown away is never rebuilt.
   */
  private dirty = false;
  private caseIndex: Map<string, string[]> | null = null;
  private readonly apostropheConverted: boolean;
  readonly suggestData: SuggestData = new SuggestData(this);

  constructor(
    readonly lang: string,
    readonly aff: AffData,
    private readonly wordStore: WordStore,
    private readonly spellChecker: Checker,
    readonly phonetic: readonly PhoneticField[],
    /** Number of `.dic` entries loaded. */
    readonly entries: number,
    /** Words with Latin diacritics are also correct when their folded form is ({@link SpellerOptions.foldDiacritics}). */
    readonly foldDiacritics = false,
  ) {
    this.wordChars = aff.wordChars;
    this.breakPatterns = aff.breakPatterns;
    this.apostropheConverted = aff.iconv.maps(TYPOGRAPHIC_APOSTROPHE);
  }

  /** The word store with every runtime change applied (pending removals are applied first). */
  get store(): WordStore {
    this.sync();
    return this.wordStore;
  }

  /** The checker over the current word store (pending removals are applied first). */
  get checker(): Checker {
    this.sync();
    return this.spellChecker;
  }

  /** Applies pending removals: restores the loaded chains and re-applies the remaining runtime words in order. */
  private sync(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.compact();
    this.wordStore.restoreRuntime();
    for (const r of this.runtime) this.apply(r.word, r.model);
    this.caseIndex = null;
  }

  private compact(): void {
    if (this.removedCount === 0) return;
    this.runtime = this.runtime.filter((r) => !r.removed);
    this.removedCount = 0;
  }

  /** Input normalisation before Hunspell sees the word: soft hyphens, NFC (unless the dictionary uses IGNORE). */
  private normalize(word: string): string {
    let w = word;
    if (w.includes(SOFT_HYPHEN) && !this.aff.wordChars.includes(SOFT_HYPHEN)) w = w.replaceAll(SOFT_HYPHEN, '');
    if (this.aff.ignore === '' && !isAscii(w)) w = w.normalize('NFC');
    return w;
  }

  check(word: string): boolean {
    if (typeof word !== 'string' || word === '') return false;
    this.sync();
    const w = this.normalize(word);
    if (w === '' || codePoints(w) > MAX_WORD_LENGTH) return false;
    if (this.spellNormalized(w)) return true;
    if (!this.foldDiacritics || isAscii(w)) return false;
    // `café` for `cafe`: the dictionary spells the loanword without its accents.
    const folded = foldLatinDiacritics(w);
    return folded !== null && this.spellNormalized(folded);
  }

  /**
   * {@link check} without diacritic folding: what the suggestion phases verify their candidates with, so suggestions
   * stay the dictionary's own spellings.
   */
  checkExact(word: string): boolean {
    if (typeof word !== 'string' || word === '') return false;
    this.sync();
    const w = this.normalize(word);
    if (w === '' || codePoints(w) > MAX_WORD_LENGTH) return false;
    return this.spellNormalized(w);
  }

  /** Hunspell `spell()` of a normalised word, retried with `'` for a typographic apostrophe. */
  private spellNormalized(w: string): boolean {
    if (this.spellChecker.spell(w)) return true;
    // Typographic apostrophes (smart quotes) for dictionaries without an ICONV rule for them.
    if (!this.apostropheConverted && w.includes(TYPOGRAPHIC_APOSTROPHE)) return this.spellChecker.spell(w.replaceAll(TYPOGRAPHIC_APOSTROPHE, "'"));
    return false;
  }

  isForbidden(word: string): boolean {
    if (typeof word !== 'string' || word === '') return false;
    this.sync();
    const w = this.normalize(word);
    if (w === '' || codePoints(w) > MAX_WORD_LENGTH) return false;
    const info = { v: 0 };
    return !this.spellChecker.spell(w, info) && (info.v & SPELL_FORBIDDEN) !== 0 && !this.check(word);
  }

  suggest(word: string, o?: SuggestOptions): string[] {
    if (typeof word !== 'string' || word === '') return [];
    this.sync();
    // Correct words get none, folded ones included (the phases themselves check without folding).
    if (this.foldDiacritics && this.check(word)) return [];
    return suggest(this, this.normalize(word), o);
  }

  forcedCase(word: string): string | null {
    if (typeof word !== 'string' || word === '') return null;
    this.sync();
    const fixes = caseFixes(this, this.normalize(word), { compounds: false });
    return fixes.length === 1 ? fixes[0]! : null;
  }

  caseVariants(lower: string): readonly string[] {
    this.sync();
    if (!this.caseIndex) this.caseIndex = this.buildCaseIndex();
    return this.caseIndex.get(lower) ?? [];
  }

  private suggestable(word: string): boolean {
    const f = this.aff.flags;
    for (let e = this.wordStore.lookup(word); e; e = e.next) {
      const fl = e.flags;
      if (fl.has(ONLYUPCASE) || hasFlag(fl, f.forbidden) || hasFlag(fl, f.needAffix) || hasFlag(fl, f.onlyInCompound) || hasFlag(fl, f.noSuggest)) continue;
      return true;
    }
    return false;
  }

  private buildCaseIndex(): Map<string, string[]> {
    const index = new Map<string, string[]>();
    const casing = this.spellChecker.casing;
    for (const word of this.wordStore.words.keys()) this.indexCase(index, word, casing.lower(word));
    return index;
  }

  private indexCase(index: Map<string, string[]>, word: string, lower: string): void {
    if (lower === word || !this.suggestable(word)) return;
    const list = index.get(lower);
    if (!list) index.set(lower, [word]);
    else if (!list.includes(word)) list.push(word);
  }

  add(word: string, o: { readonly model?: string } = {}): void {
    if (typeof word !== 'string') return;
    const w = this.normalize(word.trim());
    if (w === '') return;
    const model = o.model === undefined ? undefined : this.normalize(o.model.trim()) || undefined;
    const r: RuntimeWord = { word: w, model, removed: false };
    this.runtime.push(r);
    const same = this.runtimeByWord.get(w);
    if (same) same.push(r);
    else this.runtimeByWord.set(w, [r]);
    this.suggestData.wordsChanged();
    // with removals pending, the next rebuild applies it in order
    if (this.dirty) return;
    this.apply(w, model);
    if (this.caseIndex) this.indexCase(this.caseIndex, w, this.spellChecker.casing.lower(w));
  }

  remove(word: string): void {
    if (typeof word !== 'string') return;
    const w = this.normalize(word.trim());
    const same = this.runtimeByWord.get(w);
    if (!same) return;
    this.runtimeByWord.delete(w);
    for (const r of same) r.removed = true;
    this.removedCount += same.length;
    // keep the list short when removals pile up without reads (amortised O(1))
    if (this.removedCount > 64 && 2 * this.removedCount > this.runtime.length) this.compact();
    this.dirty = true;
    this.caseIndex = null;
    this.suggestData.wordsChanged();
  }

  /** The flags a runtime word copies from its model: the first standalone homonym of the model (else the first). */
  private modelFlags(model: string): FlagSet | undefined {
    const f = this.aff.flags;
    const homonyms = this.wordStore.homonyms(model).filter((e) => !e.flags.has(ONLYUPCASE));
    if (homonyms.length === 0) return undefined;
    const standalone = homonyms.find((e) => !hasFlag(e.flags, f.needAffix) && !hasFlag(e.flags, f.onlyInCompound) && !hasFlag(e.flags, f.forbidden));
    const flags = (standalone ?? homonyms[0]!).flags;
    if (!hasFlag(flags, f.forbidden)) return flags;
    return this.aff.interner.of([...flags].filter((x: Flag) => x !== f.forbidden));
  }

  private apply(word: string, model: string | undefined): void {
    const f = this.aff.flags;
    const store = this.wordStore;
    const flags = model === undefined ? undefined : this.modelFlags(model);
    store.touch(word);
    // Hunspell remove_forbidden_flag: a forbidden entry the user adds loses its flags (it becomes a plain word)
    for (const e of store.homonyms(word)) if (hasFlag(e.flags, f.forbidden)) e.flags = EMPTY_FLAGS;
    if (flags !== undefined) store.addWord(word, flags, false);
    else {
      const usable = store
        .homonyms(word)
        .some((e) => !e.flags.has(ONLYUPCASE) && !hasFlag(e.flags, f.needAffix) && !hasFlag(e.flags, f.onlyInCompound) && !hasFlag(e.flags, f.forbidden));
      if (!usable) store.addWord(word, EMPTY_FLAGS, false);
    }
    const effective = flags ?? EMPTY_FLAGS;
    const casing = this.spellChecker.casing;
    const capType = casing.capType(word);
    if (needsHiddenCapitalized(capType, effective, f.forbidden)) {
      const hidden = casing.initCap(casing.lower(word));
      store.touch(hidden);
      store.addWord(hidden, this.aff.interner.of([...effective, ONLYUPCASE]), true);
    }
  }
}

function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c > 0xdbff || i + 1 >= s.length) n++;
    else {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) i++;
      n++;
    }
  }
  return n;
}

/**
 * Parses one dictionary (decoded `.aff` + `.dic` text) into a speller. Affixes are applied at lookup time, so loading
 * costs one pass over the `.dic` (en-US about 50k entries, de-DE about 76k).
 */
export function createSpeller(data: HunspellData, o: SpellerOptions): Speller {
  const aff = parseAff(data.aff);
  const store = new WordStore();
  const checker = new Checker(aff, store, o.lang);
  const stats = loadDic(store, data.dic, aff, checker.casing);
  const fold = o.foldDiacritics ?? dictionaryFor(o.lang)?.foldDiacritics === true;
  return new HunspellSpeller(o.lang, aff, store, checker, stats.phonetic, stats.entries, fold);
}
