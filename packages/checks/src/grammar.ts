import type { LintKind } from 'harper.js';
import type { ProseBlock, ProseRun } from './prose';

/**
 * Grammar and style checks (FR-CHECK-22, D-56): the part of the grammar layer that is independent of the checker. Harper
 * (`@gitedit/checks/harper`) lints plain English text asynchronously, so a run works in two steps, like the opt-in
 * external link check: the caller lists the texts of a page with {@link grammarInputsOf}, lints them, and passes the
 * results to `checkPage` as `CheckContext.grammar`; the `grammar/*` rules map them back to the page.
 *
 * A grammar text is one prose block (paragraph, heading, table cell, front matter value) with its runs joined: a gap
 * that is only whitespace or a hard break becomes one space, anything else between two runs (inline code, math, HTML,
 * an image, an autolink) becomes the placeholder {@link GRAMMAR_PLACEHOLDER}, so the sentence still reads as one. A
 * lint that touches a placeholder, or is separated from one only by spaces, is dropped: its text is not what the
 * author wrote (`a `npm` command` must not ask for "an").
 */

/** English dialects Harper knows; a page's first English language tag picks one (`en` and other regions: `en-US`). */
export type GrammarDialect = 'en-US' | 'en-GB' | 'en-AU' | 'en-CA' | 'en-IN';

export interface GrammarSuggestion {
  /** `replace`: put `text` in place of the lint's text; `remove`: delete it; `insert-after`: add `text` after it. */
  readonly kind: 'replace' | 'remove' | 'insert-after';
  readonly text: string;
}

/** One finding of the grammar checker in a {@link GrammarInput}'s text (UTF-16 offsets into `text`). */
export interface GrammarLint {
  readonly from: number;
  readonly to: number;
  /** The checker's own rule name (`AnA`, `PronounVerbAgreement`); kept for tests and diagnostics. */
  readonly name: string;
  /** The checker's kind of finding (`Agreement`, `Punctuation`, `Style`, …), which picks the `grammar/*` rule. */
  readonly kind: string;
  /** One or two plain sentences; inline code in backticks (`they're`). */
  readonly message: string;
  readonly suggestions: readonly GrammarSuggestion[];
}

/** A text to lint: one prose block in a dialect. */
export interface GrammarInput {
  readonly text: string;
  readonly dialect: GrammarDialect;
  /**
   * The page has other languages than English too (a German and English page, or default languages `en-US,de-DE`):
   * lint the text only when it looks English, so German paragraphs get no English grammar findings.
   */
  readonly onlyIfEnglish: boolean;
}

/**
 * Lints of the texts {@link grammarInputsOf} listed, looked up synchronously by `checkPage` (`CheckContext.grammar`).
 * A text without results is not reported (it was not linted, e.g. it did not look English).
 */
export interface GrammarResults {
  /** Languages used when a page and the repository set none (the user's Settings languages, as for spelling). */
  readonly defaultLanguages: readonly string[];
  lints(input: GrammarInput): readonly GrammarLint[] | undefined;
}

/**
 * The asynchronous grammar checker (`createHarperGrammar` of `@gitedit/checks/harper` in the checks worker): lints of
 * each input, keyed by {@link grammarKey}. An input with `onlyIfEnglish` that does not look English gets `[]`.
 * Throws `CANCELLED` when `signal` aborts.
 */
export interface GrammarChecker {
  lint(inputs: readonly GrammarInput[], signal?: AbortSignal): Promise<Map<string, readonly GrammarLint[]>>;
  dispose(): Promise<void>;
}

/** Key of a {@link GrammarInput} in result maps: dialect, the English check and the text. */
export function grammarKey(input: GrammarInput): string {
  return `${input.dialect}\u0000${input.onlyIfEnglish ? 1 : 0}\u0000${input.text}`;
}

/** {@link GrammarResults} over a map from {@link grammarKey} to lints. */
export function grammarResults(defaultLanguages: readonly string[], map: ReadonlyMap<string, readonly GrammarLint[]>): GrammarResults {
  return { defaultLanguages, lints: (input) => map.get(grammarKey(input)) };
}

const DIALECTS: Readonly<Record<string, GrammarDialect>> = { GB: 'en-GB', UK: 'en-GB', IE: 'en-GB', NZ: 'en-AU', AU: 'en-AU', CA: 'en-CA', IN: 'en-IN' };

/**
 * The grammar dialect of a page's languages (normalized tags, `resolvePageLanguages`): the first English one, `null`
 * when the page has no English language (grammar is English only). `onlyIfEnglish` when other languages are listed.
 */
export function grammarDialect(languages: readonly string[]): { readonly dialect: GrammarDialect; readonly onlyIfEnglish: boolean } | null {
  const english = languages.find((l) => /^en(?:-|$)/i.test(l));
  if (english === undefined) return null;
  const region = english.split('-').find((p, i) => i > 0 && /^[A-Za-z]{2}$/.test(p));
  return { dialect: DIALECTS[region?.toUpperCase() ?? ''] ?? 'en-US', onlyIfEnglish: languages.some((l) => !/^en(?:-|$)/i.test(l)) };
}

/** Stands in for inline code, math, HTML and other atoms between two runs of a block. */
export const GRAMMAR_PLACEHOLDER = 'x';

/** Prose blocks that are linted (image alt text is left out: it is usually a fragment). */
const GRAMMAR_BLOCKS: ReadonlySet<ProseBlock['kind']> = new Set(['paragraph', 'heading', 'table-cell', 'front-matter']);

/** Longest block text that is linted; longer ones (a generated table cell, a pasted log) are skipped. */
export const MAX_GRAMMAR_TEXT = 20_000;

/** A run's place in a {@link GrammarText}. */
interface Piece {
  readonly run: ProseRun;
  /** Offset of `run.text[0]` in the joined text. */
  readonly at: number;
}

/** One block's grammar text: the joined runs, where each run sits, and the placeholders between them. */
export interface GrammarText {
  readonly text: string;
  readonly pieces: readonly Piece[];
  /** `[from, to)` of each placeholder in `text`. */
  readonly holes: readonly (readonly [number, number])[];
}

/**
 * Markup between two runs that a reader does not see: emphasis markers, link and footnote brackets with a link's
 * destination, `<br>` tags. What is left after removing it decides how the gap reads.
 */
const INVISIBLE_MARKUP = /<br\s*\/?>|\]\([^)\n]*\)|\]\[[^\]\n]*\]|\[\^[^\]\s]+\]|[*_~[\]]/gi;
/** A gap that reads as one space: whitespace, hard-break backslashes, block quote markers and `<br>` tags. */
const SPACE_GAP = /^[ \t\n\\>]*$/;
const BREAK = /[ \t\n\\]|<br/i;
const WORD_CHAR = /[\p{L}\p{N}]/u;

/** How the gap between two runs reads: as a space, as nothing (a footnote reference) or as a placeholder (code, an image). */
function gapKind(gap: string): 'space' | 'none' | 'hole' {
  if (gap === '') return 'none';
  if (!SPACE_GAP.test(gap.replace(INVISIBLE_MARKUP, ''))) return 'hole';
  return BREAK.test(gap) ? 'space' : 'none';
}

/** The grammar text of one prose block, or `null` when the block is not linted. */
export function grammarText(source: string, block: ProseBlock): GrammarText | null {
  if (!GRAMMAR_BLOCKS.has(block.kind) || block.runs.length === 0) return null;
  let text = '';
  const pieces: Piece[] = [];
  const holes: [number, number][] = [];
  let prevEnd = -1;
  for (const run of block.runs) {
    if (prevEnd >= 0) {
      const kind = gapKind(source.slice(prevEnd, run.map[0]!));
      if (kind === 'space') {
        if (!/\s$/.test(text) && !/^\s/.test(run.text)) text += ' ';
      } else if (kind === 'hole') {
        // A placeholder never glues onto a word: `one<img>and` reads `one x and`, not `onexand`.
        if (WORD_CHAR.test(text.at(-1) ?? '')) text += ' ';
        holes.push([text.length, text.length + GRAMMAR_PLACEHOLDER.length]);
        text += GRAMMAR_PLACEHOLDER;
        if (WORD_CHAR.test(run.text[0] ?? '')) text += ' ';
      }
    }
    pieces.push({ run, at: text.length });
    text += run.text;
    prevEnd = run.ends[run.ends.length - 1]!;
  }
  if (text.trim() === '' || text.length > MAX_GRAMMAR_TEXT) return null;
  return { text, pieces, holes };
}

/** The grammar texts of a page's prose blocks, in document order (`null` entries for blocks that are not linted). */
export function grammarTexts(source: string, blocks: readonly ProseBlock[]): (GrammarText | null)[] {
  return blocks.map((b) => grammarText(source, b));
}

/** Source range of `[from, to)` of a grammar text, or `null` when it touches a placeholder or lies between runs. */
export function grammarSourceRange(g: GrammarText, from: number, to: number): { readonly from: number; readonly to: number } | null {
  if (to <= from) return null;
  // Widen over neighbouring spaces: a lint next to a placeholder is about the placeholder too (`a x flag`).
  let a = from;
  let b = to;
  while (a > 0 && g.text[a - 1] === ' ') a--;
  while (b < g.text.length && g.text[b] === ' ') b++;
  if (g.holes.some(([hf, ht]) => hf <= b && a <= ht)) return null;
  const at = (i: number): { run: ProseRun; i: number } | null => {
    for (let k = g.pieces.length - 1; k >= 0; k--) {
      const p = g.pieces[k]!;
      if (i >= p.at) return i - p.at < p.run.text.length ? { run: p.run, i: i - p.at } : null;
    }
    return null;
  };
  const first = at(from);
  const last = at(to - 1);
  if (!first || !last) return null;
  return { from: first.run.map[first.i]!, to: Math.max(first.run.map[first.i]!, last.run.ends[last.i]!) };
}

export const GRAMMAR_RULE_IDS = ['grammar/grammar', 'grammar/word-choice', 'grammar/punctuation', 'grammar/style'] as const;
export type GrammarRuleId = (typeof GRAMMAR_RULE_IDS)[number];

/**
 * The `grammar/*` rule of a checker finding's kind (Harper's `LintKind`); `null` for kinds that are not reported
 * (`Spelling`: the app's own spelling engine checks words). Exhaustive over Harper's kinds, so a kind a Harper update
 * adds fails the typecheck; at run time an unknown kind is not reported.
 */
export function grammarRuleOf(kind: string): GrammarRuleId | null {
  const k = kind as LintKind;
  switch (k) {
    case 'Agreement':
    case 'BoundaryError':
    case 'Grammar':
    case 'Miscellaneous':
    case 'WordOrder':
      return 'grammar/grammar';
    case 'Eggcorn':
    case 'Malapropism':
    case 'Nonstandard':
    case 'Regionalism':
    case 'Typo':
    case 'Usage':
    case 'WordChoice':
      return 'grammar/word-choice';
    case 'Capitalization':
    case 'Formatting':
    case 'Punctuation':
      return 'grammar/punctuation';
    case 'Enhancement':
    case 'Readability':
    case 'Redundancy':
    case 'Repetition':
    case 'Style':
      return 'grammar/style';
    case 'Spelling':
      return null;
    default: {
      const unknown: never = k;
      void unknown;
      return null;
    }
  }
}
