/**
 * `.dic` parser and word store (FR-CHECK-12, D-33). Homonyms (the same word on several lines) stay separate entries
 * with their own flags, in file order, chained through `next` — merging them would, for example, put NEEDAFFIX onto
 * a real German noun. Like Hunspell's `add_hidden_capitalized_word`, mixed-case words (and flagged all-caps words) get
 * a hidden capitalised homonym marked ONLYUPCASE, so `IPHONE` is accepted for `iPhone` but `Iphone` is not.
 */
import type { AffData } from './aff';
import { ALLCAP, HUHCAP, HUHINITCAP, type Casing } from './casing';
import { EMPTY_FLAGS, hasFlag, ONLYUPCASE, type FlagSet } from './flags';

/** One dictionary entry (one homonym). `flags` is replaced (never mutated) by runtime changes. */
export class Entry {
  constructor(
    public flags: FlagSet,
    public next: Entry | null = null,
  ) {}
}

/** Flagless single entries share one object (large flagless dictionaries such as el have 800k of them). */
const PLAIN = new Entry(EMPTY_FLAGS);

interface Snapshot {
  readonly entries: readonly Entry[];
  readonly flags: readonly FlagSet[];
}

/** `ph:` fields of the `.dic` (pronunciation / typical misspellings), kept for suggestions. */
export interface PhoneticField {
  readonly word: string;
  readonly ph: string;
}

export class WordStore {
  readonly words = new Map<string, Entry>();
  /**
   * Some entry contains a space (enables Hunspell's compound word-pair check, which makes every compound check several
   * times slower). {@link restoreRuntime} restores it with the chains, so a removed multi-word runtime word leaves no
   * trace.
   */
  hasSpace = false;
  private snapshots: Map<string, Snapshot | null> | null = null;
  /** {@link hasSpace} before the first runtime change. */
  private loadedHasSpace = false;

  lookup(word: string): Entry | null {
    return this.words.get(word) ?? null;
  }

  /** All homonyms of `word`, in order. */
  homonyms(word: string): Entry[] {
    const out: Entry[] = [];
    for (let e: Entry | null = this.lookup(word); e; e = e.next) out.push(e);
    return out;
  }

  /**
   * Hunspell `add_word`: appends a homonym. A real word replaces a hidden ONLYUPCASE homonym of the same spelling, and
   * a hidden homonym is dropped when the spelling exists already.
   */
  addWord(word: string, flags: FlagSet, onlyUpcase: boolean): void {
    if (word === '') return;
    const head = this.words.get(word);
    if (!head) {
      if (!this.hasSpace && word.includes(' ')) this.hasSpace = true;
      this.words.set(word, flags === EMPTY_FLAGS && !onlyUpcase ? PLAIN : new Entry(flags));
      return;
    }
    if (onlyUpcase) return;
    let last = head;
    while (last.next) last = last.next;
    if (last.flags.has(ONLYUPCASE)) {
      last.flags = flags;
      return;
    }
    if (last === PLAIN) {
      last = new Entry(EMPTY_FLAGS);
      this.words.set(word, last);
    }
    last.next = new Entry(flags);
  }

  /** Records the chain of `word` before the first runtime change, so {@link restoreRuntime} can undo every change. */
  touch(word: string): void {
    if (!this.snapshots) {
      this.snapshots = new Map();
      this.loadedHasSpace = this.hasSpace;
    }
    if (this.snapshots.has(word)) return;
    const entries = this.homonyms(word);
    this.snapshots.set(word, entries.length === 0 ? null : { entries, flags: entries.map((e) => e.flags) });
  }

  /** Puts every chain changed since the first {@link touch} back as it was loaded, and {@link hasSpace} too. */
  restoreRuntime(): void {
    if (!this.snapshots) return;
    this.hasSpace = this.loadedHasSpace;
    for (const [word, snap] of this.snapshots) {
      if (snap === null) {
        this.words.delete(word);
        continue;
      }
      for (let i = 0; i < snap.entries.length; i++) {
        const e = snap.entries[i]!;
        if (e === PLAIN) continue;
        e.flags = snap.flags[i]!;
        e.next = snap.entries[i + 1] ?? null;
      }
      this.words.set(word, snap.entries[0]!);
    }
    this.snapshots = null;
  }
}

/** The hidden homonym rule of Hunspell's `add_hidden_capitalized_word`. */
export function needsHiddenCapitalized(capType: number, flags: FlagSet, forbidden: number | undefined): boolean {
  return (capType === HUHCAP || capType === HUHINITCAP || (capType === ALLCAP && flags.size > 0)) && !hasFlag(flags, forbidden);
}

export interface DicStats {
  readonly entries: number;
  readonly phonetic: readonly PhoneticField[];
}

const IS_COUNT = /^\s*\d+\s*(?:#.*)?$/;

/** Parses `.dic` text into `store`. The count line is only a size hint (some dictionaries have a wrong one). */
export function loadDic(store: WordStore, text: string, aff: AffData, casing: Casing): DicStats {
  const { interner, aliasFlags, ignore } = aff;
  const forbidden = aff.flags.forbidden;
  const phonetic: PhoneticField[] = [];
  let entries = 0;
  let start = 0;
  if (text.charCodeAt(0) === 0xfeff) start = 1;
  let first = true;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = len;
    let line = text.slice(start, end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end);
    start = end + 1;
    if (first) {
      first = false;
      if (IS_COUNT.test(line)) continue;
    }
    if (line === '') continue;

    // Morphological fields: after a tab, or after blanks before an `xx:` field.
    let morphAt = -1;
    if (line.includes(':')) {
      for (let p = line.indexOf(':'); p >= 0; p = line.indexOf(':', p + 1)) {
        if (p > 3 && (line[p - 3] === ' ' || line[p - 3] === '\t')) {
          let q = p - 3;
          while (q > 0 && (line[q - 1] === ' ' || line[q - 1] === '\t')) q--;
          morphAt = q === 0 ? -1 : q;
          break;
        }
      }
    }
    const tab = line.indexOf('\t');
    if (tab >= 0 && (morphAt < 0 || tab < morphAt)) morphAt = tab;
    let morph = '';
    if (morphAt >= 0) {
      morph = line.slice(morphAt);
      line = line.slice(0, morphAt);
    }
    line = line.replace(/[ \t]+$/, '');
    if (line === '') continue;

    // Flags after the first unescaped slash (a slash at position 0 belongs to the word); `\/` is a literal slash.
    let slash = line.indexOf('/', 1);
    while (slash >= 0 && line[slash - 1] === '\\') {
      line = line.slice(0, slash - 1) + line.slice(slash);
      slash = line.indexOf('/', slash);
    }
    let word = slash >= 0 ? line.slice(0, slash) : line;
    const rawFlags = slash >= 0 ? line.slice(slash + 1) : '';
    if (ignore !== '') word = Array.from(word, (c) => (ignore.includes(c) ? '' : c)).join('');
    if (word === '') continue;

    let flags: FlagSet;
    let hiddenFlags: () => FlagSet;
    if (aliasFlags.length > 0 && rawFlags !== '') {
      flags = aliasFlags[Number.parseInt(rawFlags, 10) - 1] ?? EMPTY_FLAGS;
      const base = flags;
      hiddenFlags = () => interner.of([...base, ONLYUPCASE]);
    } else {
      flags = interner.get(rawFlags);
      hiddenFlags = () => interner.get(rawFlags, ONLYUPCASE);
    }
    store.addWord(word, flags, false);
    entries++;
    const capType = casing.capType(word);
    if (capType >= ALLCAP && needsHiddenCapitalized(capType, flags, forbidden)) {
      store.addWord(casing.initCap(casing.lower(word)), hiddenFlags(), true);
    }
    if (morph.includes('ph:')) {
      for (const field of morph.split(/[ \t]+/)) if (field.startsWith('ph:') && field.length > 3) phonetic.push({ word, ph: field.slice(3) });
    }
  }
  return { entries, phonetic };
}
