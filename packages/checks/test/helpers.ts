import type { RelPath } from '@gitedit/platform';
import { applyEdits } from '@gitedit/text';
import {
  checkPage,
  DEFAULT_CHECKS_CONFIG,
  parseChecksConfig,
  type CheckContext,
  type ChecksConfig,
  type ExternalLinkResult,
  type GrammarResults,
  type Problem,
  type RuleId,
  type SpellingDictionary,
  type SpellingEngine,
} from '../src/index';

/**
 * Test helpers: a fake spelling engine with Hunspell-like casing over small word lists (English and German), and a
 * check context builder.
 */

const lowerFirst = (w: string) => w[0]!.toLowerCase() + w.slice(1);
const upperFirst = (w: string) => w[0]!.toUpperCase() + w.slice(1);
const isAllCaps = (w: string) => w === w.toUpperCase() && w !== w.toLowerCase();

function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_row, i) => Array.from({ length: b.length + 1 }, (_col, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  return d[a.length]![b.length]!;
}

export interface FakeDictionary extends SpellingDictionary {
  readonly calls: { check: number; suggest: number };
  /** Every word passed to `check`, in order (what the tokenizer handed over). */
  readonly checked: string[];
}

/**
 * Hunspell-like casing: a lowercase entry accepts lowercase, Capitalized and ALL CAPS; a Capitalized entry
 * accepts Capitalized and ALL CAPS; a mixed-case entry (`GitHub`) accepts itself and ALL CAPS. `-` and `.` in
 * WORDCHARS (German) are kept inside tokens; a word with `-` is correct when every part is (BREAK).
 */
export function fakeDictionary(lang: string, words: readonly string[], wordChars = ''): FakeDictionary {
  const set = new Set(words);
  const calls = { check: 0, suggest: 0 };
  const checked: string[] = [];
  const accepts = (w: string): boolean => {
    if (set.has(w)) return true;
    if (w.length > 1 && set.has(lowerFirst(w)) && lowerFirst(w) === lowerFirst(w).toLowerCase()) return true;
    if (isAllCaps(w)) for (const e of set) if (e.toUpperCase() === w) return true;
    if (w.endsWith('.') && set.has(w)) return true;
    if (w.includes('-') && !w.startsWith('-') && !w.endsWith('-')) return w.split('-').every((p) => p.length > 0 && accepts(p));
    return false;
  };
  return {
    lang,
    wordChars,
    calls,
    checked,
    check(w) {
      calls.check++;
      checked.push(w);
      return accepts(w);
    },
    suggest(w, max) {
      calls.suggest++;
      const lower = w.toLowerCase();
      return [...set]
        .map((e) => ({ e, d: distance(e.toLowerCase(), lower) }))
        .filter((x) => x.d <= 2 && x.e.toLowerCase() !== lower)
        .sort((a, b) => a.d - b.d || (a.e < b.e ? -1 : 1))
        .slice(0, max)
        .map((x) => (/^\p{Lu}/u.test(w) ? upperFirst(x.e) : x.e));
    },
    forcedCase(w) {
      if (accepts(w)) return null;
      const hits = [...set].filter((e) => e.toLowerCase() === w.toLowerCase() && e !== w);
      return hits.length === 1 ? hits[0]! : null;
    },
  };
}

export const EN_WORDS = [
  'a',
  'about',
  'after',
  'all',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'build',
  'builds',
  'by',
  'can',
  'change',
  'check',
  'code',
  'deploy',
  'deploys',
  'did',
  'do',
  'docs',
  'does',
  'each',
  'email',
  'every',
  'example',
  'file',
  'files',
  'for',
  'from',
  'guide',
  'had',
  'has',
  'have',
  'here',
  'how',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'job',
  'jobs',
  'kept',
  'link',
  'links',
  'logs',
  'more',
  'must',
  'no',
  'not',
  'notes',
  'of',
  'on',
  'one',
  'or',
  'page',
  'pages',
  'pass',
  'pipeline',
  'pipelines',
  'piping',
  'process',
  'production',
  'read',
  'release',
  'runs',
  'same',
  'see',
  'ship',
  'smoke',
  'so',
  'staging',
  'tag',
  'test',
  'tests',
  'text',
  'that',
  'the',
  'them',
  'then',
  'this',
  'through',
  'to',
  'updated',
  'use',
  'uses',
  'walks',
  'was',
  'we',
  'with',
  'word',
  'words',
  'write',
  'you',
  'your',
  'days',
  'actions',
  'before',
  'is',
  'every',
  'hotfix',
  'instead',
  'image',
  'alt',
  'heading',
  'title',
  'description',
  'summary',
  'house',
  'door',
  'well',
  'known',
  'GitHub',
  'Kubernetes',
  'JavaScript',
  'English',
  'German',
  'note',
  'warning',
  'body',
  'quote',
  'table',
  'cell',
  'list',
  'item',
  'footnote',
  'docs',
  'café',
  "don't",
  "it's",
  'users',
  'second',
  'first',
  'end',
  'line',
  'lines',
  'step',
  'steps',
  'run',
  'push',
  'now',
  'edit',
  'call',
  'repo',
  'true',
  'know',
  'he',
  'enough',
  'again',
  'start',
  'ends',
  'next',
  'my',
  'some',
  'real',
  'other',
  'skipped',
  'plain',
  'wrong',
  'quoted',
  'ignored',
  'after',
  'before',
  'still',
  'prose',
  'two',
  'node',
  'door',
  'deep',
  'goes',
  'commit',
  'hooks',
  'Grey',
  'etc.',
  'name',
  'names',
  'like',
  'cluster',
  'install',
  'open',
  'takes',
];

export const DE_WORDS = [
  'Haus',
  'Tür',
  'Haustür',
  'die',
  'der',
  'das',
  'und',
  'ist',
  'Frau',
  'öffnet',
  'usw.',
  'z.B.',
  'Wirtschaft',
  'US',
  'groß',
  'Straße',
  'Seite',
  'bzw.',
  'Dr.',
  'Müller',
  'Garten',
  'Arbeit',
  'Gartenarbeit',
  'Bettdecken',
  'Laken',
  'macht',
  'seine',
  'wie',
  'geht',
  'gibt',
  'es',
  'so',
  'ein',
  'Rasen',
  'mähen',
  'Spaß',
  'heute',
  'Wohnung',
  'Wohnungs-',
  'Mitarbeiter',
  'innen',
];

export interface FakeEngineOptions {
  readonly en?: readonly string[];
  readonly de?: readonly string[];
  readonly defaultLanguages?: readonly string[];
  readonly installed?: readonly string[];
}

export function fakeEngine(o: FakeEngineOptions = {}): SpellingEngine & { dicts: Map<string, FakeDictionary> } {
  const dicts = new Map<string, FakeDictionary>();
  dicts.set('en-US', fakeDictionary('en-US', o.en ?? EN_WORDS, "0123456789'"));
  dicts.set('de-DE', fakeDictionary('de-DE', o.de ?? DE_WORDS, 'ß-.'));
  const installed = new Set(o.installed ?? ['en-US', 'de-DE']);
  return {
    dicts,
    defaultLanguages: o.defaultLanguages ?? ['en-US'],
    forLanguage(lang) {
      // Like the worker: exact tag, then the first installed dictionary of the same language ('de' → de-DE).
      if (installed.has(lang)) return dicts.get(lang) ?? null;
      const base = lang.split('-')[0]!.toLowerCase();
      for (const l of installed) if (l.split('-')[0]!.toLowerCase() === base) return dicts.get(l) ?? null;
      return null;
    },
  };
}

export interface CtxOptions {
  readonly files?: readonly RelPath[];
  readonly headings?: Record<string, readonly string[]>;
  readonly config?: ChecksConfig | string;
  readonly spelling?: SpellingEngine | null;
  readonly grammar?: GrammarResults;
  readonly projectWords?: ReadonlyMap<string, readonly string[]>;
  readonly ignored?: (p: Problem) => boolean;
  readonly external?: ReadonlyMap<string, ExternalLinkResult>;
  readonly inbound?: (page: RelPath) => number;
  readonly pageTitle?: (page: RelPath) => string | undefined;
  readonly rules?: ReadonlySet<RuleId>;
}

export function ctxOf(o: CtxOptions = {}): CheckContext {
  const config = typeof o.config === 'string' ? parseChecksConfig(o.config).config : (o.config ?? DEFAULT_CHECKS_CONFIG);
  return {
    config,
    files: o.files ?? [],
    isPage: (p) => p.endsWith('.md'),
    headings: (p) => o.headings?.[p],
    spelling: o.spelling === undefined ? null : o.spelling,
    ...(o.grammar ? { grammar: o.grammar } : {}),
    projectWords: o.projectWords ?? new Map(),
    ignored: o.ignored ?? (() => false),
    ...(o.external ? { external: o.external } : {}),
    ...(o.inbound ? { inbound: o.inbound } : {}),
    ...(o.pageTitle ? { pageTitle: o.pageTitle } : {}),
    ...(o.rules ? { rules: o.rules } : {}),
  };
}

/** Problems of one rule (sorted as returned). */
export function only(problems: readonly Problem[], rule: RuleId): Problem[] {
  return problems.filter((p) => p.rule === rule);
}

/** Checks `text` as `page` and returns the problems of `rule`. */
export function check(text: string, rule: RuleId, o: CtxOptions & { page?: RelPath; markerSize?: number } = {}): Problem[] {
  return only(checkPage({ path: o.page ?? 'docs/page.md', text, ...(o.markerSize !== undefined ? { markerSize: o.markerSize } : {}) }, ctxOf(o)), rule);
}

/** The source text a problem covers. */
export const covered = (text: string, p: Problem) => text.slice(p.from, p.to);

/** Applies fix `i` of a problem to `text`. */
export function applyFix(text: string, p: Problem, i = 0): string {
  return applyEdits(text, p.fixes[i]!.edits);
}

/** Config text with only the given rules on (everything else off), for focused tests. */
export function onlyRules(...rules: RuleId[]): string {
  return JSON.stringify({
    rules: Object.fromEntries([
      ['links', 'off'],
      ['spelling', 'off'],
      ['grammar', 'off'],
      ['structure', 'off'],
      ['accessibility', 'off'],
      ['leftovers', 'off'],
      ['safety', 'off'],
      ...rules.map((r) => [r, 'warning']),
    ]),
  });
}
