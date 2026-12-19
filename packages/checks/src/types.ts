import type { RelPath } from '@gitedit/platform';
import type { TextEdit } from '@gitedit/text';
import type { RULES } from './rules/catalogue';

/**
 * The problem model of the Checks feature (FR-CHECK-02, D-33). Every rule produces problems of this one shape; the
 * app, the editor underlines and the Problems panel consume it. All ranges are UTF-16 offsets into the canonical
 * (LF, no BOM) page text that was checked.
 */

export type Severity = 'error' | 'warning' | 'info';

export type Category = 'links' | 'spelling' | 'grammar' | 'structure' | 'accessibility' | 'leftovers' | 'safety';

/** One of the rule ids of the {@link RULES} catalogue, e.g. `link/broken-internal`. */
export type RuleId = (typeof RULES)[number]['id'];

/**
 * Text-quote anchor (W3C Web Annotation style): the problem's text plus up to 32 UTF-16 units of context on each
 * side. Used to re-anchor problems after edits (`reanchor`) and to verify a fix before applying it (`planFix`).
 */
export interface TextQuote {
  readonly prefix: string;
  readonly exact: string;
  readonly suffix: string;
}

export interface Fix {
  /** Button label in the app's words: "Change to GitHub", "Remove link", "Remove the second “the”"; spelling
   *  suggestions are the suggested word itself ("pipeline"). */
  readonly label: string;
  /**
   * Edits in the offsets of the page text the problem refers to (non-overlapping). They lie inside the problem's
   * range or within its quote context (at most 32 units before `from` / after `to`), so `planFix` can verify every
   * character they touch. `reanchor` moves them together with the problem.
   */
  readonly edits: readonly TextEdit[];
  /** Safe and unambiguous: applied by "Autofix". At most one fix per problem has `autofix: true`. */
  readonly autofix: boolean;
}

/**
 * Actions offered next to the fixes (FR-CHECK-08), in the order the card shows them. `apply-all-on-page` is "Change
 * all N on this page" (an action, not a fix; N = `data.count`): the app applies the autofix of every problem on the
 * page with the same `rule` and the same `message` (terminology: every avoided spelling of one preferred term).
 * `install-dictionary` installs `data.lang`.
 */
export type ProblemAction =
  | 'ignore-once'
  | 'ignore-rule-page'
  | 'disable-rule'
  | 'add-word-project'
  | 'add-word-personal'
  | 'install-dictionary'
  | 'apply-all-on-page';

export interface ProblemData {
  /** Spelling and terminology: the word as written. */
  readonly word?: string;
  /** Spelling: the language tag(s) checked (`en-US`, or `en-US,de-DE` for several); dictionary-missing: the tag. */
  readonly lang?: string;
  /** Links: the href as the renderer sees it. */
  readonly href?: string;
  /** Links: the resolved repository path (or the URL for external links). */
  readonly target?: string;
  /** Terminology: how many problems on this page the "Change all N on this page" action would fix. */
  readonly count?: number;
}

export interface RelatedLocation {
  readonly page: RelPath;
  readonly from: number;
  readonly to: number;
  readonly message: string;
}

export interface Problem {
  /** Stable: hash of (rule, page, quote.exact, occurrence index of that quote for this rule on this page). */
  readonly id: string;
  readonly rule: RuleId;
  readonly category: Category;
  readonly severity: Severity;
  readonly page: RelPath;
  /** UTF-16 offsets in the canonical text at run time; `from < to`, except page-level problems (`0, 0`). */
  readonly from: number;
  readonly to: number;
  /** 1-based, at run time. */
  readonly line: number;
  readonly column: number;
  readonly quote: TextQuote;
  /** One plain English sentence in the app's words, no rule or requirement ids. */
  readonly message: string;
  /** May be empty; spelling: quick suggestions (at most 3). */
  readonly fixes: readonly Fix[];
  readonly actions: readonly ProblemAction[];
  readonly data?: ProblemData;
  readonly related?: readonly RelatedLocation[];
}

/** Catalogue entry of a rule (Settings, docs, the Problems panel's category filter). */
export interface RuleInfo {
  readonly id: string;
  readonly category: Category;
  /** Default severity (`checks.json` `rules` and `overrides` change it). */
  readonly severity: Severity;
  /** Some problems of this rule carry a safe fix that "Autofix" applies. */
  readonly autofix: boolean;
  /** Short name for Settings and the docs ("Broken link"). */
  readonly title: string;
  /** One or two sentences: what the rule finds and why it matters. */
  readonly description: string;
  /** Runs only in some runs: `all-pages` (needs every page), `network` (opt-in external link check). */
  readonly needs?: 'all-pages' | 'network';
}

/** Category labels in the app's words (Problems panel category select). */
export const CATEGORY_LABELS: Readonly<Record<Category, string>> = {
  links: 'Links',
  spelling: 'Spelling',
  grammar: 'Grammar',
  structure: 'Structure',
  accessibility: 'Accessibility',
  leftovers: 'Leftovers',
  safety: 'Safety',
};
