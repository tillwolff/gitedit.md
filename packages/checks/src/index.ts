/**
 * @gitedit/checks — document checks: problem model, Markdown-aware prose extraction, rules, config, anchoring and
 * autofix planning (D-33). DOM-free, Node-free; runs in the checks worker (and in-thread in the mock services).
 *
 * Requirement IDs: FR-CHECK-01..23 (see docs/specs/REQUIREMENTS.md), FR-LINK-03, FR-LINK-04, FR-AI-05.
 */
export * from './types';
export { LIVE_RULES, RULES } from './rules/catalogue';
export {
  CHECKS_CONFIG_PATH,
  CHECKS_CONFIG_STARTER,
  DEFAULT_CHECKS_CONFIG,
  MAX_AVOID_LENGTH,
  MAX_AVOID_SPELLINGS,
  MAX_CHECKS_FILE_BYTES,
  MAX_CONFIG_DIAGNOSTICS,
  MAX_IGNORE_ENTRIES,
  MAX_OVERRIDE_FILES,
  MAX_OVERRIDES,
  MAX_TERMINOLOGY_ENTRIES,
  PROJECT_DICTIONARY_PATH,
  PROJECT_DICTIONARY_STARTER,
  addRuleOverride,
  addToWordList,
  blocksCommit,
  checksFileTooLarge,
  compareWords,
  disableRule,
  effectiveSeverity,
  escapeGlob,
  isIgnoredPage,
  isRuleKey,
  normalizeLangTag,
  parseChecksConfig,
  parseWordList,
  removeFromWordList,
  ruleInfo,
  ruleMatchesKey,
  setCommitBlock,
  wordListSize,
  type ChecksConfig,
  type ChecksOverride,
  type ConfigDiagnostic,
  type RuleSetting,
  type TerminologyEntry,
} from './config';
export {
  DEFAULT_FRONT_MATTER_KEYS,
  alignValue,
  extractProse,
  isVerbatim,
  runSourceRange,
  type ExtractOptions,
  type ProseBlock,
  type ProseBlockKind,
  type ProseRun,
} from './prose';
export { findIgnoreRegions, regionCovers, type IgnoreRegion } from './ignore';
export {
  checkPage,
  externalUrlsOf,
  grammarInputsOf,
  hash53,
  problemId,
  type CheckContext,
  type ExternalLinkResult,
  type PageInput,
  type SpellingDictionary,
  type SpellingEngine,
} from './run';
export { QUOTE_CONTEXT, REANCHOR_WINDOW, quoteAt, quoteHolds, reanchor } from './anchor';
export { planAutofix, planFix } from './autofix';
export { alternatePageLanguages, isCheckableWord, resolvePageLanguages, MAX_SUGGESTED_WORDS } from './rules/spelling';
export { createSpellingEngine, type EngineDictionary, type EngineSuggestOptions, type ManagedSpellingEngine, type SpellingEngineOptions } from './engine';
export { maskSecret, scanConflicts, type Conflict, type ScanOptions } from './rules/safety';
export { externalKey } from './rules/links';
export {
  GRAMMAR_PLACEHOLDER,
  GRAMMAR_RULE_IDS,
  MAX_GRAMMAR_TEXT,
  grammarDialect,
  grammarKey,
  grammarResults,
  grammarRuleOf,
  grammarSourceRange,
  grammarText,
  type GrammarChecker,
  type GrammarDialect,
  type GrammarInput,
  type GrammarLint,
  type GrammarResults,
  type GrammarRuleId,
  type GrammarSuggestion,
  type GrammarText,
} from './grammar';
