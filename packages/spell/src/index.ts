/**
 * @gitedit/spell — own Hunspell-compatible spell checker (D-33): `.aff`/`.dic` parsing, the Hunspell 1.7 `spell()`
 * algorithm (affixes at lookup time, compounds, case classes, BREAK, ICONV), word segmentation and the pinned
 * dictionary catalogue. DOM-free, Node-free; runs in the checks worker.
 *
 * Requirement IDs: FR-CHECK-12 (engine), FR-CHECK-13 (catalogue), FR-CHECK-14 (several languages), FR-CHECK-15
 * (runtime words), FR-EDIT-17.
 */
export { decodeDictionary } from './decode';
export { createSpeller, MAX_WORD_LENGTH, type HunspellData, type Speller, type SpellerOptions } from './speller';
export { createSpellerSet } from './set';
export { tokenize, type WordToken } from './tokenize';
export { DEFAULT_MAX_SUGGESTIONS, DEFAULT_NGRAM_BUDGET_MS, QUICK_SUGGEST_OPTIONS, type SuggestOptions } from './suggest';
export { BUNDLED_LANG, DICTIONARY_CATALOGUE, dictionaryFor, normalizeLang, type DictionaryFile, type DictionaryInfo } from './catalogue';
