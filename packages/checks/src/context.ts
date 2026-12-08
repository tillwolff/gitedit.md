import type { RelPath } from '@gitedit/platform';
import type { ParsedDocument } from '@gitedit/markdown';
import type { ChecksConfig } from './config';
import type { GrammarResults } from './grammar';
import type { Problem, RuleId } from './types';

/**
 * Inputs of a checks run (CONTRACTS 3.5, 3.6). Re-exported from `run.ts`; kept here so the rule modules can use
 * them without importing the runner.
 */

/** One page to check: its canonical text (from disk or the open editor buffer). */
export interface PageInput {
  readonly path: RelPath;
  readonly text: string;
  /**
   * The page already parsed with `parse(text)` (default raw-syntax detectors), when the caller has it (the worker
   * parses pages for their headings anyway). Ignored unless `doc.text === text`.
   */
  readonly doc?: ParsedDocument;
  /**
   * The length of the conflict markers git writes into this page (its `conflict-marker-size` attribute), when the
   * caller knows it (the checks worker asks the host, FR-GIT-07). Without it, conflicts are found in git's default
   * length, seven, and in longer ones when a whole conflict of that length is in the page (FR-CHECK-18).
   */
  readonly markerSize?: number;
}

/** One dictionary set for a language (implemented by the checks worker over `@gitedit/spell`). */
export interface SpellingDictionary {
  readonly lang: string;
  /** WORDCHARS of the dictionary (`-.` for German), used by the tokenizer. */
  readonly wordChars: string;
  check(word: string): boolean;
  /** Quick suggestions (no n-gram phase), best first, at most `max`. */
  suggest(word: string, max: number): readonly string[];
  /**
   * The dictionary's spelling when `word` differs from exactly one dictionary word by letter case only
   * (`github` → `GitHub`), else `null`.
   */
  forcedCase(word: string): string | null;
}

/** Spelling engine interface (CONTRACTS 3.6). Project and personal words are added to every dictionary by the worker. */
export interface SpellingEngine {
  /** Dictionaries for a page language; `null` when not installed (→ `spelling/dictionary-missing`). */
  forLanguage(lang: string): SpellingDictionary | null;
  /** Languages used when a page and the repository set none (the user's Settings languages). */
  readonly defaultLanguages: readonly string[];
  /**
   * Like {@link forLanguage}, but a language that is not installed is not reported missing: the dictionaries a
   * paragraph in another language may be checked with (F33). Without it, paragraphs are checked with the page's
   * languages only.
   */
  installed?(lang: string): SpellingDictionary | null;
}

/** Result of checking one external URL (host side, opt-in network, FR-CHECK-11). */
export interface ExternalLinkResult {
  readonly url: string;
  readonly status: 'ok' | 'broken' | 'redirect' | 'timeout' | 'error';
  /** HTTP status code, when there was a response. */
  readonly code?: number;
  /** Redirect target (absolute URL) for `redirect`. */
  readonly location?: string;
  /**
   * `error` only: the host did not request the link on purpose. `private-address`: it leads (directly or through a
   * redirect) to this computer or a private network; `ignored-domain`: it redirects to a domain on the ignore list.
   * Such links are not reported (they were not checked, and they are not broken).
   */
  readonly notChecked?: 'private-address' | 'ignored-domain';
  /** ISO time of the check. */
  readonly checkedAt: string;
}

export interface CheckContext {
  readonly config: ChecksConfig;
  /** Every repository file (from the workspace file list), for link existence and case-mismatch. */
  readonly files: readonly RelPath[];
  /** Docs root and the include/exclude filter that defines "pages". */
  readonly isPage: (p: RelPath) => boolean;
  /** Heading slugs of any page (parsed lazily by the caller, cached). Undefined = unknown → do not report. */
  readonly headings: (page: RelPath) => readonly string[] | undefined;
  /** `null`: spelling off. */
  readonly spelling: SpellingEngine | null;
  /**
   * Grammar (FR-CHECK-22): the checker's lints of the page's grammar texts (`grammarInputsOf`), computed before `checkPage`
   * because the checker is asynchronous. Undefined: grammar is off (the default; Settings "Check grammar").
   */
  readonly grammar?: GrammarResults;
  /** Project dictionary (`parseWordList` of `.gitedit/dictionary.txt`): language or `'*'` → words. */
  readonly projectWords: ReadonlyMap<string, readonly string[]>;
  /** Local "ignore once" store. */
  readonly ignored: (p: Problem) => boolean;
  /** Pre-fetched external link results (opt-in), keyed by URL (see `externalUrlsOf`). */
  readonly external?: ReadonlyMap<string, ExternalLinkResult>;
  /** Pages that link to each page (all-pages runs; for orphan detection). Undefined: skip the orphan rule. */
  readonly inbound?: (page: RelPath) => number;
  /** Page titles (tree titles), used in messages ("Deploy to production has no heading …"); else the path is shown. */
  readonly pageTitle?: (page: RelPath) => string | undefined;
  /**
   * Only these rules are checked (the others count as off and cost nothing): `LIVE_RULES` for the checks while typing
   * (F31, D-57). Undefined: every rule. The result is the full check's problems of these rules, ids included, as long as
   * the set holds `terms/glossary` whenever it holds `spelling/misspelled` (spelling skips the glossary's words).
   */
  readonly rules?: ReadonlySet<RuleId>;
}
