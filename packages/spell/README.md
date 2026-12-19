# @gitedit/spell

Our own Hunspell-compatible spell checker (D-33): it reads Hunspell `.aff` / `.dic` files and implements the Hunspell
1.7 `spell()` algorithm in TypeScript (affixes at lookup time, compounds, case classes, BREAK, ICONV), plus word
segmentation and the pinned catalogue of 30 dictionaries. No third-party dependency. **Status: checking, suggestions
(Hunspell 1.7's algorithm plus a final ranking), tokenizer, catalogue, runtime words and fetch script implemented and
tested against the real en-US / en-GB / de-DE / de-AT / de-CH dictionaries.**

## Responsibilities

| Export | Contract |
| --- | --- |
| `decodeDictionary(aff, dic)` | Bytes -> `HunspellData` text using the `.aff` `SET` (UTF-8, ISO8859-1..15, KOI8-R, KOI8-U, microsoft-cp1251); a UTF-8 BOM wins, no `SET` means ISO8859-1 (Hunspell's default). Other sets throw `ENCODING_UNSUPPORTED` |
| `createSpeller(data, { lang, foldDiacritics? })` | One dictionary. `check(word)` (Hunspell `spell()`, plus [diacritic folding](#diacritic-folding-english) for the English dictionaries), `suggest(word, { max = 8, timeBudgetMs = 80, ngram = true })` (see [Suggestions](#suggestions)), `add(word, { model })` / `remove(word)` (user and project words; see [Runtime words](#runtime-words)), `isForbidden(word)`, `forcedCase(word)` (the one correct case variant that is a dictionary word: `github` -> `GitHub`, German `haus` -> `Haus`; never a compound), `wordChars`, `breakPatterns` |
| `createSpellerSet(spellers)` | Several dictionaries: correct when any accepts (then nothing is suggested); suggestions merged rank by rank (round-robin, duplicates removed), suggestions that differ from the word only by case first; `add` / `remove` apply to all; `forcedCase` only when all agree |
| `QUICK_SUGGEST_OPTIONS`, `DEFAULT_MAX_SUGGESTIONS`, `DEFAULT_NGRAM_BUDGET_MS` | `{ ngram: false }`: the quick mode for whole-repository runs (edit phases only); 8; 80 ms |
| `tokenize(text, { wordChars })` | Words of prose (Markdown already stripped): letters, marks, digits; inner `'` `’` and soft hyphen; WORDCHARS punctuation only between word characters; one trailing `.` / `-` and a leading `-` when WORDCHARS has them (`usw.`, `z.B.`, `Haus-`, `-laken`). UTF-16 offsets, `text.slice(from, to) === word`, surrogate pairs never split |
| `DICTIONARY_CATALOGUE`, `dictionaryFor(lang)`, `normalizeLang(lang)`, `BUNDLED_LANG` | 30 pinned dictionaries (`src/catalogue.json`: URL, bytes, SHA-256 of both files, licence, `foldDiacritics`); lookup by BCP-47 with fallbacks (`de-LI` -> de-CH, `en` -> en-US, `pt` -> pt-BR, `no` -> nb), the one lookup every caller uses. Also `@gitedit/spell/catalogue` |
| `@gitedit/spell/dictionaries` (`scripts/dictionaries.mjs`, Node) | `ensureDictionaries({ langs })` downloads into `vendor/<lang>/index.{aff,dic}`, verifies size + SHA-256 before an atomic rename, skips verified files; `readDictionary`, `dictionaryPaths`, `verifyFile`, `vendorDir`, `FETCH_COMMAND`, `TEST_LANGS` |

| File | What it holds |
| --- | --- |
| `src/aff.ts` | `.aff` parser: every Hunspell 1.7 spelling directive, counted tables, AF/AM, REP/MAP/KEY/TRY/PHONE for suggestions, lenient with malformed lines (`warnings`) |
| `src/dic.ts` | `.dic` parser and `WordStore` (homonyms chained in file order, hidden ONLYUPCASE homonyms, runtime snapshots for `remove`, also of `hasSpace`) |
| `src/flags.ts` | Flags as numbers: code points (`char`, `UTF-8`), code point pairs (`long`), decimals (`num`); interned flag sets |
| `src/condition.ts` | Affix conditions by code point |
| `src/affix.ts` | `prefix_check`, `suffix_check`, twofold suffixes, cross products, continuation classes; Hunspell's search order |
| `src/compound.ts` | `compound_check` and COMPOUNDRULE; memoised splits and a step budget |
| `src/casing.ts` | Hunspell case classes and one-to-one case mappings (`ß` stays `ß`; Turkic `İ`/`ı`) |
| `src/checker.ts` | `spell()` and `checkword()` |
| `src/conv.ts` | ICONV / OCONV tables |
| `src/suggest.ts` | `suggest()`: case fixes, Hunspell's case variants and edit phases, dashes, n-gram, output case, verification, ranking (`SuggestData`: per-speller lazy data) |
| `src/suggest-edits.ts` | Candidate generators of the edit phases (swap, long swap, KEY, extra, forgotten, moved, wrong, doubled pair, MAP) in Hunspell's order |
| `src/suggest-check.ts` | Candidate checks (Hunspell `checkword`); `CompoundFilter`, a cheap superset of the compound check for thousands of candidates, and the forgotten-pair candidates at part boundaries |
| `src/suggest-span.ts` | `PartIndex`: an upper bound of the length of a dictionary form that starts like a string (sorted entries, binary search), so most candidates of a long misspelled compound are rejected without a lookup |
| `src/suggest-ngram.ts` | The n-gram phase (`ngsuggest`, `expand_rootword`) and its scoring functions |
| `src/suggest-rank.ts` | The final ranking: weighted Damerau-Levenshtein distance (keyboard, REP rules, German confusions, first letter) |
| `src/suggest-phonetic.ts` | Metaphone (English) and Kölner Phonetik (German) keys, a tie-breaker of the ranking |
| `src/fold.ts` | `foldLatinDiacritics()`: NFD, combining marks U+0300–U+036F of ASCII letters removed, NFC |
| `src/speller.ts`, `src/set.ts`, `src/tokenize.ts`, `src/decode.ts`, `src/catalogue.ts` | Public API |

## Invariants

- **Faithful to Hunspell 1.7 `spell()`** for every directive the catalogue uses: case classes (lowercase input never
  matches a capitalised entry; INITCAP -> lowercase; ALLCAP -> Initcap -> lowercase; the all-caps apostrophe rule;
  hidden all-caps homonyms so `IPHONE` passes and `Iphone` does not), KEEPCASE, CHECKSHARPS (`STRASSE`, `STRAßE`
  pass, `Strasse` does not), FORBIDDENWORD stops everything (the word, affixed forms of a forbidden root, BREAK, a
  compound part with compound flags, and a forbidden three-part compound inside a longer one), NEEDAFFIX,
  ONLYINCOMPOUND, CIRCUMFIX, COMPOUNDPERMITFLAG, compound flags carried by affix continuation classes (igerman98),
  COMPOUNDFLAG / BEGIN / MIDDLE / END, COMPOUNDRULE (`*`, `?`, parentheses), CHECKCOMPOUND{DUP,REP,CASE,TRIPLE,PATTERN},
  SIMPLIFIEDTRIPLE, FORCEUCASE, COMPOUNDFORBIDFLAG, COMPOUNDROOT, COMPOUNDWORDMAX, COMPOUNDMIN, FULLSTRIP, IGNORE,
  ICONV (longest match, anchors), BREAK (defaults `-`, `^-`, `-$`; `BREAK 0`; anchors; at most 9 break points),
  trailing dots, numbers, WARN / FORBIDWARN, LANG tr/az/crh.
- Homonyms stay separate entries with their own flags; flags are code points (dictionaries converted to UTF-8 without
  `FLAG UTF-8` keep distinct flags); affixes are stripped at lookup time, never pre-expanded.
- Hunspell's own quirks are kept, e.g. an all-caps word is split at BREAK points after it was recased to `Initcap`
  (`US-WIRTSCHAFT` fails although `US-Wirtschaft` passes), and the first affix analysis decides.
- Additions on top of Hunspell, all on the input side of `Speller.check`: NFC normalisation (unless the dictionary uses
  IGNORE), soft hyphens removed, `’` retried as `'` when ICONV does not map it, words longer than 100 code points
  rejected (Hunspell MAXWORDLEN). `add()` also accepts a word whose only entries are compound-only or pseudo-roots,
  and its model is the first standalone homonym; `remove()` only undoes `add()`.
- Diacritic folding for English (below) is the one change of a verdict: it only ever accepts more words, and only
  for dictionaries whose catalogue entry sets `foldDiacritics`.
- Not supported (no catalogue dictionary needs them for spelling): COMPLEXPREFIXES, the CHECKCOMPOUNDPATTERN
  replacement form, Hungarian syllable rules (COMPOUNDSYLLABLE, SYLLABLENUM), `.` as a wildcard in affix strings, the
  ISCII-DEVANAGARI charset.

## Runtime words

`add(word, { model })` applies the word at once (Hunspell `add` / `add_with_affix`, hidden homonyms included).
`remove(word)` only marks the word: the next read (`check`, `suggest`, `isForbidden`, `forcedCase`) restores the
loaded entries and re-applies the remaining runtime words in their `add` order, once. Removing a whole project
dictionary word by word (a repository switch, a dictionary that is forgotten or disposed) is therefore linear: 3,000
words take a few milliseconds instead of seconds, and a speller that is thrown away is never rebuilt. After any
sequence of `add` / `remove` a speller behaves exactly like a fresh one with the remaining words added in order (a
fast-check property). A multi-word entry (`Open Source`) turns on Hunspell's compound word-pair check, which makes
every compound check several times slower; it is off again once no such entry is left.

## Diacritic folding (English)

The SCOWL-based English dictionaries (en-US, en-GB, en-AU, en-CA) are ASCII-only: they list `cafe`, `naive`,
`resume`, `fiancee`, `facade`, `Zoe`, so the accented spellings writers use (`café`, `naïve`, `résumé`, `fiancée`,
`façade`, `Zoë`) would all be reported. Their catalogue entries set `foldDiacritics`, which is the default of
`createSpeller`'s option of the same name (the option overrides it). With it on, `check(word)`:

1. checks the word as Hunspell does; a correct word is correct;
2. otherwise, when the word has at least one Latin letter with a diacritic, folds it (`foldLatinDiacritics`: NFD,
   every combining mark U+0300–U+036F on an ASCII letter removed, NFC) and accepts it when the folded word passes the
   same check, case rules included (`Café`, `CAFÉ` pass; `zoë` does not, like `zoe`). `ß`, `æ`, `ø`, `œ` and other
   letters without a canonical decomposition never fold (`œuvre` stays wrong although `oeuvre` is a word), nor do
   marks on non-Latin letters.

So a word is accepted exactly when its folded form is a dictionary word. Words whose folded form is not one stay
reported: `déjà` (`deja` is not in SCOWL; add it to the project dictionary), `recéve`. A misplaced accent on a
correct word (`recéive`) is accepted: the dictionaries cannot tell which accented spellings are English, accents typed
by mistake are rare, and reporting every `café` is not. German and every other language never fold: their accents
and umlauts are spelling (`Haustür` is correct, `Haustuer` and `Hàus` are not). **Suggestions are unaffected**: the
suggestion phases verify candidates with `checkExact` (no folding), so they are the dictionary's own spellings; a word
that folding accepts gets none, like any correct word.

## Suggestions

`suggest(word)` follows Hunspell 1.7 (`hunspell.cxx` `suggest`, `suggestmgr.cxx`) and then ranks:

1. **Case fixes** first: dictionary words that differ only by case (`github` -> `GitHub`, `haus` -> `Haus`). A variant
   that is correct only as a compound (`wiederrum` -> `Wiederrum`) is ranked like an edit and is never `forcedCase`.
2. **Hunspell's case variants** (capitalised input: the word and its lowercase form, results capitalised; all caps:
   lowercase and capitalised forms, results in capitals, `ß` -> `SS` with CHECKSHARPS; mixed case: several, with
   `aNew` -> `a New` and `something.The` -> `something. The`), each through the **edit phases** in Hunspell's order:
   uppercase, REP (anchors `^`/`$`, multi-word replacements checked word by word: `alot` -> `a lot`), MAP, swapped
   neighbours (two swaps for 4-5 letters), long swaps (2-4 apart), KEY neighbours and uppercase letters, extra letter,
   missing TRY letter, moved letter, wrong TRY letter, doubled pair, two words (dictionary word pairs win alone; with a
   dash when TRY has `a` or `-`; not with NOSPLITSUGS). In the compound pass, a last phase that is not Hunspell's
   inserts two letters at a part boundary (see the deviations). Candidates are checked like Hunspell's `checkword`:
   case-sensitive, never NOSUGGEST, FORBIDDENWORD, SUBSTANDARD, ONLYINCOMPOUND, NEEDAFFIX roots or hidden all-caps
   homonyms. A **second pass accepts compounds** unless REP, MAP or a case change found something. `ph:` fields of the
   `.dic` become REP rules (and n-gram alternatives), as in Hunspell. No KEY in a German `.aff` means QWERTZ.
3. **Dashes**: a word with `-` (or another one-character BREAK pattern, German `.`) gets suggestions for its first
   misspelled part (`US-Wirtschft` -> `US-Wirtschaft`, `Lkw-fahrer` -> `Lkw-Fahrer`, `E-mail` -> `E-Mail`), unless the
   edit phases found a dashed suggestion that is kept (a truncated form such as `-mail` does not count). The
   suggestions for the parts share the time limits of the whole call.
4. **n-gram** (`ngram` not `false`) when the edit phases found fewer than `max` (at least 8): the 100 best roots by
   3-gram similarity plus common start, expanded with the affixes the misspelling shows, the 200 best forms rescored
   (LCS, weighted 2-grams, 4-grams, equal positions, swaps), MAXNGRAMSUGS (default 4), MAXDIFF / ONLYMAXDIFF. The root
   scan stops at `timeBudgetMs` (default 80 ms); building the index (on the first call, and after runtime word
   changes) is not part of that budget.
5. **Output**: input case and trailing dots kept, OCONV, the input's typographic apostrophe kept, every suggestion
   verified with `check()` (every word of a multi-word suggestion), duplicates removed, at most `max` (default 8).
   Forms that BREAK and the German truncation affixes accept but nobody means are never candidates unless the input
   has them: a word starting or ending with `-` (`-laken`, `Haus-`, also inside a two-word suggestion: `Lkw -fahrer`)
   and two separators in a row (`Lkw--fahrer`).
6. **Ranking**: a frequency-free cost (weighted Damerau-Levenshtein: transposition 0.55, missing/extra doubled letter
   0.5, silent `h` 0.7, vowel 0.7-0.8, neighbouring key 0.75, diacritic 0.4, sound-alike consonants 0.7, REP rule 0.5
   (0.25 for rules of three or more letters), missing letter 0.95, extra letter 1, space 1 (+0.3 per single-letter
   word), German `ck`/`k`, `tz`/`z`, `dt`/`t`, … 0.5 and linking `s` 0.7, +0.5 for changing the first letter, +0.15
   for a word that is only a compound, +0.1 / +0.6 for a capitalised / all-caps word for lowercase input, -0.1 when the
   Metaphone / Kölner Phonetik key is the misspelling's); ties keep Hunspell's order.

Quick mode (`QUICK_SUGGEST_OPTIONS`, `{ ngram: false }`) runs everything except the n-gram phase; whole-repository runs
use it, "More suggestions" uses the full mode. A smaller `max` (up to 8) returns a prefix of the default list.

**Deviations from Hunspell** (all in favour of better suggestions; the checks stay Hunspell's):

- Compound suggestions have any number of parts (Hunspell: two), so typos in long German compounds are fixed
  (`Bundesverfasungsgericht`); Hunspell's limit of three compound suggestions applies only when the `.aff` sets
  MAXCPDSUGS. `CompoundFilter` keeps this fast: a superset of the compound check that reuses the base word's part
  boundaries before the edit and its compound rests after it, so only parts that overlap the edit are looked up, and
  only a handful of candidates run the real check (a fast-check property asserts that it never changes a verdict).
  `PartIndex` bounds every lookup: a form is at most a prefix's append, a stretch of an entry (its longest common
  prefix with the sorted entries) and two suffix appends, so `Lebensversicherungsgesellscha…` as one word or one part
  is rejected by one binary search (another property asserts that no dictionary form is rejected). The bound only
  applies to strings of 10 or more UTF-16 code units in dictionaries that join words freely (COMPOUNDFLAG, COMPOUNDBEGIN):
  shorter strings almost always pass, and elsewhere (English has COMPOUNDRULE ordinals only) it costs more than it
  saves.
- Two letters forgotten at a compound joint (`Geburtag` -> `Geburtstag`, `Hochzeitag` -> `Hochzeitstag`,
  `Autobahnrastätte` -> `Autobahnraststätte`, `Kunstoff` -> `Kunststoff`): after the one-edit phases of the compound
  pass, pairs of the 12 most common TRY letters are inserted where a part can end, keeping only candidates whose parts
  around the joint pass the filter (a boundary before the pair, after its first letter: the linking `s`, or after
  both). They may add up to 4 candidates to a full list; the German ranking treats `t` -> `tst` and `st` -> `stst` as
  specific confusions (0.25), so the joint fix beats one-letter edits that make other compounds (`Gebertag`).
- Additional candidates: two REP replacements when one finds nothing (`Groesse` -> `Größe`); the capitalised form of a
  lowercase word with the dictionary's capitalisation kept (`strasse` -> `Straße`, `amercia` -> `America`); roots are
  also n-gram-scored with a prefix the misspelling starts with (`dissapear` -> `dis` + `appear`); n-gram guesses that
  Hunspell's MAXDIFF rule drops are offered within two edits (not with ONLYMAXDIFF); after the first misspelled part
  of a dashed word, the next one is tried; n-gram results far from the word (cost > max(2.5, 0.3 per letter)),
  truncated-compound forms (`-laken`, `Lkw -fahrer`) and doubled separators (`Lkw--fahrer`) for input without them are
  dropped (two-word splits next to a separator are not tried).
- The edit phases collect at least 16 candidates (Hunspell stops at 15 suggestions), then the ranking decides; the
  n-gram phase runs when fewer than `max` were found (Hunspell: only when none). Trailing dots are always kept
  (Hunspell: SUGSWITHDOTS); `prefix_check_twosfx` runs as in `spell()`; the "same letters, other case" n-gram bonus
  does not end the rescoring loop.
- Time limits, per `suggest()` call (the suggestions for the parts of a dashed word share them): the n-gram root
  scans stop when `timeBudgetMs` is used up; the edit phases stop 250 ms after the call started (a safety net that only
  pathological words of 70+ letters reach; a 99-letter token with four separators takes about 260 ms, not 1.5 s); MAP
  combinations are bounded (2,000) instead of timed.
- Not supported: the PHONE table (no catalogue dictionary has one); Hungarian-specific suggestion code.

**Quality** (`test/suggest-real.test.ts`, corpus `test/fixtures/suggestions.json`, written for this project: 271
English and 222 German realistic misspellings, the last 50 / 40 of each added as a held-out check after tuning):

| | top-1 | top-3 | target |
| --- | --- | --- | --- |
| en-US full | 95.2 % (258/271) | 99.3 % | 80 % / 92 % |
| en-US quick | 90.8 % | 93.4 % | – |
| de-DE full | 96.4 % (214/222) | 99.1 % | 70 % / 88 % |
| de-DE quick | 95.5 % | 98.2 % | – |

Held-out sets before they joined the corpus: en-US 92 % / 98 %, de-DE 92.5 % / 100 % (95 % after the one change they
prompted: a smaller cost for capitalising a lowercase word). Remaining misses are mostly
ambiguous without word frequencies (`refered`: `refereed` / `referred`, `definatly`: `defiantly` / `definitely`),
junk-looking but valid splits (`public ally`) and typos inside long German compounds that make another valid compound
(`Krankenversicherungskate`: `-akte` first).

## Layering

Depends on `@gitedit/platform` only (`GitEditError`). DOM-free, Node-free (uses `TextDecoder`); runs in the checks
worker. `scripts/*.mjs` are Node build helpers (desktop build, root postinstall, tests) and are not part of the runtime.

## Requirements

FR-CHECK-12 (engine, English and German first-class), FR-CHECK-13 (catalogue, pinned downloads), FR-CHECK-14 (several
languages), FR-CHECK-15 (user and project words), FR-EDIT-17. Decision D-33.

## Data

`src/catalogue.json` is the single source of truth (wooorm/dictionaries on npm via jsDelivr, all from git commit
a7c018c; hashes verified against jsDelivr's own). `pnpm --filter @gitedit/spell run fetch [lang …|--all]` fills the
git-ignored `vendor/` (default: en-US plus the test set en-GB, de-DE, de-AT, de-CH); the root `postinstall` runs
`scripts/ensure-dictionaries.mjs`, which does the same and only warns when offline (`GITEDIT_SKIP_DICTIONARIES=1`
skips it). The German dictionaries are GPL, the English ones MIT/BSD; only en-US ships with the desktop app. Each
entry also pins its licence file (`licenseFile`); `--all` fetches the licences too, and the web app's build
(`apps/web/hosted-dictionaries-build.ts`) fetches every language with its licence and serves them from its own origin.
Both builds check the en-US files they bundle against the catalogue first (the desktop's `scripts/build.mjs`, the web
app's `ensureBundledDictionaries`), so a build ships the pinned word list whatever lay in `vendor/` before.

## Performance

Measured by `test/bench.test.ts` on a shared Windows laptop (Node 22): loading (decode + parse) en-US median 19 ms,
de-DE 32-39 ms (targets 300 / 600 ms); `check` of dictionary words median 0.4-0.5 µs (target 20 µs); German compounds
of 3-5 parts median 40-50 µs, p90 < 70 µs (target 300 µs); unknown 38-40 character German words median 0.2-0.3 ms,
max 0.5 ms (target 20 ms; 2,000 random 40-character concatenations of compound tails: max 1.4 ms, mean 0.1 ms); case
suggestions 0.02 ms (the first call builds the case index: about 16 ms for de-DE). Without memoisation a long unknown
word costs exponential time; with it a word is O(n²) part checks, and a 50,000-step budget bounds COMPOUNDRULE.

Suggestions (half of the quality corpus each; Node 24): en-US quick median 1.1-1.3 ms (p95 3 ms), full median
7-8 ms (p95 12 ms); de-DE quick median 6-7.5 ms (p95 31-36 ms), full median 16-18 ms (p95 40-44 ms) (targets:
quick median < 15 ms, de-DE full median < 120 ms, p95 < 250 ms). The first n-gram run of a speller builds its root
index (de-DE with the case index: about 60 ms) and its `PartIndex` (the entries sorted once). Misspelled
compounds of 20+ letters took up to about 90 ms on that laptop; the length bound and the base-aware compound filter
(B11) halved them: on a Linux cloud container about 2x slower than the laptop, quick suggestions for six 23-31 letter
compounds went from 130-195 ms to 60-95 ms, the de-DE quick max of the corpus from 133 to 65 ms and the full p95 from
123 to 68 ms (`test/bench.test.ts` asserts < 50 ms for the six, with the usual slack). Typical words pay a little for
it: the de-DE quick median of the corpus rose by about 1.5 ms (16 -> 17.5 ms in the container), en-US by about 0.5 ms.

## TODO

- [x] `.aff` / `.dic` parser (all flag types, AF, counted tables, BOM, morphology, escapes, homonyms)
- [x] `spell()`: affixes, compounds, case classes, CHECKSHARPS, KEEPCASE, FORBIDDENWORD, BREAK, ICONV, IGNORE
- [x] `tokenize()`, `createSpellerSet()`, runtime words, `decodeDictionary()`
- [x] Catalogue (30 dictionaries), `scripts/fetch.mjs`, `scripts/dictionaries.mjs`, root postinstall
- [x] Diacritic folding for the English dictionaries (`foldDiacritics`; `test/fold.test.ts`)
- [x] Golden verdicts (`test/fixtures/testwords.json`, 215), unmunch property, mutation sanity, per-directive fixtures,
      benchmark
- [x] Suggestions: REP, MAP, KEY neighbours (QWERTZ for German), swaps, extra/missing/wrong/doubled characters,
      two-word splits, compounds of any length, n-gram within `timeBudgetMs`, `ph:`, OCONV, input case kept, final
      ranking; quick mode; golden tests `recieve`, `seperate`, `Rythmus`, `Addresse`, `Strasse`, `Wohnungschlüssel`,
      `definately`, `alot`; quality corpus (493 pairs) and benchmark
- [x] Suggestions for German compounds with two letters forgotten at a joint (`Geburtag` -> `Geburtstag`, F35)
- [x] Faster compound pass for misspelled compounds of 20+ letters (`PartIndex` and the base-aware `CompoundFilter`,
      B11)
- [ ] PHONE table (`phonet`) if a catalogue dictionary ever ships one
- [ ] Compact word store for the largest dictionaries (el 830k entries, tr 370k) if memory becomes a problem
- [x] Swiss mode (`ss` for `ß` in de-CH and de-LI): built on top of this package, in `@gitedit/checks`'
      `createSpellingEngine` (Q-45)

## Tests

`pnpm --filter @gitedit/spell test` or `pnpm vitest run --project spell` (`--silent=false` prints the unmunch,
mutation, suggestion quality (with every miss) and benchmark numbers; `GITEDIT_BENCH_STRICT=1` asserts the targets
instead of 3x the targets). `test/suggest.test.ts` covers every suggestion phase and directive on hand-written mini
dictionaries. Tests that
need the real dictionaries call `ensureDictionaries()` and fail with the fetch command when the files are missing and
the network is unavailable.
