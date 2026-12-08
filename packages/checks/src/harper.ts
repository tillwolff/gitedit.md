import { GitEditError, throwIfAborted } from '@gitedit/platform';
import { createBinaryModuleFromUrl, Dialect, LocalLinter, SuggestionKind, type BinaryModule, type Lint, type LintConfig } from 'harper.js';
import { grammarKey, type GrammarChecker, type GrammarDialect, type GrammarLint, type GrammarSuggestion } from './grammar';

/**
 * The grammar checker of Checks (FR-CHECK-22, D-56): Harper (`harper.js`, Apache-2.0), an offline English grammar and style
 * checker compiled to WebAssembly. Its own entry (`@gitedit/checks/harper`), so only the checks worker loads it, and
 * only when grammar is on: the binary is about 20 MB, and building a linter takes about a second.
 *
 * The app's rules decide what is reported ({@link grammarRuleOf}); here Harper is configured: its spell checker and the
 * rules the app has itself are off, and so are rules that fight with how documentation is written.
 */

/**
 * Harper rules that are turned off, on top of Harper's own defaults. Measured on this repository's documentation
 * (about 500,000 characters of technical English): these gave almost only false findings there.
 * - The app checks it itself: `SpellCheck` (the spelling engine, with the project and personal dictionaries),
 *   `RepeatedWords` (`spelling/repeated-word`, with its German exceptions), `SplitWords`, `MergeWords` and
 *   `OrthographicConsistency` (word spelling and letter case: `commit's` → `comm it's`, `arm64` → `ARM64`).
 * - Fragments: `SentenceCapitalization` (list items, table cells and headings often start in lower case),
 *   `UseTitleCase` (headings in sentence case are common in documentation).
 * - Spaces are Markdown's (two at a line end are a hard break, and blocks are joined by the app): `Spaces`,
 *   `NoFrenchSpaces`.
 * - Opinions that technical writing does not share: `OxfordComma`, `LongSentences`, `CompoundNouns` (`file name` →
 *   `filename`), `PhrasalVerbAsCompoundNoun` (`cleanup`, `layout`), `RoadMap`, `ToDoHyphen` (`TODO`), `AWhile`,
 *   `UseEllipsisCharacter`, `NumericRangeEnDash`, and every `Expand…` rule (`ms` → `milliseconds`, `config`, `Ctrl`).
 * - Wrong more often than right in technical text: `MassNouns` (`a sync`), `MissingPreposition`, `MissingTo`
 *   (`a failed run`), `OutOfDate` (`may be out of date`), `Months` (`may`), `TransposedSpace` (`Ctrl S`).
 */
export const HARPER_RULES_OFF: readonly string[] = [
  'AWhile',
  'CompoundNouns',
  'LongSentences',
  'MassNouns',
  'MergeWords',
  'MissingPreposition',
  'MissingTo',
  'Months',
  'NoFrenchSpaces',
  'NumericRangeEnDash',
  'OrthographicConsistency',
  'OutOfDate',
  'OxfordComma',
  'PhrasalVerbAsCompoundNoun',
  'RepeatedWords',
  'RoadMap',
  'SentenceCapitalization',
  'Spaces',
  'SpellCheck',
  'SplitWords',
  'ToDoHyphen',
  'TransposedSpace',
  'UseEllipsisCharacter',
  'UseTitleCase',
];

/** Harper rules whose names start with one of these are off too (the `Expand…` family: `ExpandTimeShorthands`, …). */
export const HARPER_RULE_PREFIXES_OFF: readonly string[] = ['Expand'];

/** Whether Harper's rule `name` is turned off by the app. */
export function harperRuleOff(name: string): boolean {
  return HARPER_RULES_OFF.includes(name) || HARPER_RULE_PREFIXES_OFF.some((p) => name.startsWith(p));
}

const DIALECTS: Readonly<Record<GrammarDialect, Dialect>> = {
  'en-US': Dialect.American,
  'en-GB': Dialect.British,
  'en-AU': Dialect.Australian,
  'en-CA': Dialect.Canadian,
  'en-IN': Dialect.Indian,
};

export interface HarperGrammarOptions {
  /**
   * The Harper binary: a URL of `harper_wasm_slim_bg.wasm` (the shell's static asset), or a module. Default: the
   * slim binary next to `harper.js` (bundlers: emitted as an asset and fetched). In Node on Windows, harper.js cannot
   * read its own default (it opens `/C:/…`): pass a module over the file's bytes there (the tests do).
   */
  readonly binary?: string | BinaryModule;
}

/** Turns Harper's Markdown-ish message into the app's: inline code becomes curly quotes. */
export function harperMessage(message: string): string {
  return message
    .replace(/`([^`]*)`/g, '“$1”')
    .replace(/\s+/g, ' ')
    .trim();
}

function suggestionOf(s: { kind(): SuggestionKind; get_replacement_text(): string }): GrammarSuggestion {
  const kind = s.kind();
  return { kind: kind === SuggestionKind.Remove ? 'remove' : kind === SuggestionKind.InsertAfter ? 'insert-after' : 'replace', text: s.get_replacement_text() };
}

/** A plain-data copy of one lint; frees Harper's objects (WebAssembly memory). */
function lintOf(name: string, l: Lint): GrammarLint {
  try {
    const span = l.span();
    const from = span.start;
    const to = span.end;
    span.free();
    const suggestions = l.suggestions();
    const out = suggestions.map(suggestionOf);
    for (const s of suggestions) s.free();
    return { from, to, name, kind: l.lint_kind(), message: harperMessage(l.message()), suggestions: out };
  } finally {
    l.free();
  }
}

async function defaultBinary(): Promise<BinaryModule> {
  const { slimBinary } = await import('harper.js/slimBinary');
  return slimBinary;
}

/** Characters of text whose results are kept between runs (about 8 MB of strings). */
const CACHE_CHARS = 4_000_000;

/** Yields to the event loop (other worker calls, cancellation) between texts. */
const yieldNow = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** `err` as a {@link GitEditError}: one the checker threw itself (such as `CANCELLED`) as it is, anything else as `INTERNAL`. */
function grammarError(err: unknown, message: string): GitEditError {
  return err instanceof GitEditError ? err : new GitEditError('INTERNAL', message, { cause: err });
}

const LOAD_FAILED = 'The grammar checker could not be loaded.';
const LINT_FAILED = 'The grammar checker stopped working.';

/**
 * Loads Harper and returns the grammar checker: one linter per dialect, built on first use; yields between texts.
 * Rejects `INTERNAL` when the binary or a linter cannot be loaded (a broken build or an engine without WebAssembly),
 * and `lint` rejects `INTERNAL` when Harper fails on a text; after that the caller drops this checker and loads a new
 * one (a WebAssembly module that trapped is usually unusable).
 */
export async function createHarperGrammar(o: HarperGrammarOptions = {}): Promise<GrammarChecker> {
  let binary: BinaryModule;
  try {
    binary = typeof o.binary === 'string' ? createBinaryModuleFromUrl(o.binary, 'slim') : (o.binary ?? (await defaultBinary()));
    await binary.setup();
  } catch (err) {
    throw grammarError(err, LOAD_FAILED);
  }
  const linters = new Map<GrammarDialect, Promise<LocalLinter>>();
  const linter = (dialect: GrammarDialect): Promise<LocalLinter> => {
    let l = linters.get(dialect);
    if (!l) {
      l = (async () => {
        try {
          const created = new LocalLinter({ binary, dialect: DIALECTS[dialect] });
          const config: LintConfig = await created.getLintConfig();
          for (const rule of Object.keys(config)) if (harperRuleOff(rule)) config[rule] = false;
          await created.setLintConfig(config);
          return created;
        } catch (err) {
          throw grammarError(err, LOAD_FAILED);
        }
      })();
      // A linter that failed to build is not kept: the next run tries again.
      l.catch(() => {
        if (linters.get(dialect) === l) linters.delete(dialect);
      });
      linters.set(dialect, l);
    }
    return l;
  };

  // Results of earlier texts, most recently used last: a second run over the same pages lints only what changed.
  const cache = new Map<string, readonly GrammarLint[]>();
  let cachedChars = 0;
  const remember = (key: string, lints: readonly GrammarLint[]) => {
    cache.set(key, lints);
    cachedChars += key.length;
    for (const [k] of cache) {
      if (cachedChars <= CACHE_CHARS) break;
      cache.delete(k);
      cachedChars -= k.length;
    }
  };

  return {
    async lint(inputs, signal) {
      const out = new Map<string, readonly GrammarLint[]>();
      let last = Date.now();
      for (const input of inputs) {
        throwIfAborted(signal);
        const key = grammarKey(input);
        if (out.has(key)) continue;
        const hit = cache.get(key);
        if (hit) {
          cache.delete(key);
          cache.set(key, hit);
          out.set(key, hit);
          continue;
        }
        const l = await linter(input.dialect);
        const lints: GrammarLint[] = [];
        try {
          if (input.onlyIfEnglish && !(await l.isLikelyEnglish(input.text))) {
            out.set(key, []);
            remember(key, []);
            continue;
          }
          const organized = await l.organizedLints(input.text, { language: 'plaintext' });
          for (const [name, list] of Object.entries(organized)) for (const x of list) lints.push(lintOf(name, x));
        } catch (err) {
          throw grammarError(err, LINT_FAILED);
        }
        lints.sort((a, b) => a.from - b.from || a.to - b.to || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        out.set(key, lints);
        remember(key, lints);
        if (Date.now() - last > 20) {
          await yieldNow();
          last = Date.now();
        }
      }
      throwIfAborted(signal);
      return out;
    },
    async dispose() {
      cache.clear();
      cachedChars = 0;
      const all = [...linters.values()];
      linters.clear();
      // Every linter is disposed, also after one failed to build or to dispose.
      await Promise.allSettled(all.map(async (l) => (await l).dispose()));
    },
  };
}
