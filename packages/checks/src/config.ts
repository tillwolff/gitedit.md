import { compileGlobs, GitEditError, GLOB_OVER_BUDGET, globBudget, globWarning, type ErrorCode, type GlobList, type RelPath } from '@gitedit/platform';
import { applyEdits, LineIndex, type TextEdit } from '@gitedit/text';
import { jsonPointer, parseJsonc, type JsonMember, type JsonNode, type JsonValue } from './jsonc';
import { RULES } from './rules/catalogue';
import type { Category, RuleId, Severity } from './types';

/**
 * Checks configuration (FR-CHECK-15, FR-CHECK-19; CONTRACTS 3.4).
 *
 * - `.gitedit/checks.json` (committed, every key optional). Parsing never throws: invalid values become
 *   `CONFIG_INVALID` diagnostics with JSON pointers (and lines) and the default stays; unknown keys become `info`
 *   diagnostics. Comments and trailing commas are accepted (reported as `info`). The file is data only.
 * - Page overrides in front matter: `checks: false` (no checks), `checks: { spelling: false, rules: { … } }`,
 *   `lang` / `language`.
 * - `.gitedit/dictionary.txt`: the project dictionary, one word per line, `#` comments, `[de-DE]` sections.
 * - Writers ({@link disableRule}, {@link addRuleOverride}, {@link addToWordList}, {@link removeFromWordList}) splice
 *   the source text: everything they do not need to change stays byte-identical (comments, order, formatting).
 *   New JSON is formatted like `JSON.stringify(value, null, 2)` with the file's indentation and ends with `\n`.
 */

/** The repository's checks settings (a literal type, so shells can allow exactly this file). */
export const CHECKS_CONFIG_PATH = '.gitedit/checks.json';
/** The project dictionary (a literal type, like {@link CHECKS_CONFIG_PATH}). */
export const PROJECT_DICTIONARY_PATH = '.gitedit/dictionary.txt';

/**
 * Neither checks file is used beyond this size (review R3-9): they are the repository's own files and are read before
 * every check, the checks while typing included. A megabyte holds some hundred thousand words.
 */
export const MAX_CHECKS_FILE_BYTES = 1024 * 1024;

/**
 * `true` when a checks file with this text is over {@link MAX_CHECKS_FILE_BYTES} as UTF-8: what Settings → Checks
 * says about a file the checks did not use. (The checks measure the file itself, so a byte order mark or Windows
 * line ends can make a file of almost exactly that size count differently here.)
 */
export function checksFileTooLarge(text: string): boolean {
  // A UTF-16 unit is one to three bytes of UTF-8.
  if (text.length > MAX_CHECKS_FILE_BYTES) return true;
  if (text.length * 3 <= MAX_CHECKS_FILE_BYTES) return false;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    // (the two halves of a pair are four bytes together: counted as 3 + 3, corrected here)
    if (c >= 0xdc00 && c <= 0xdfff && i > 0 && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800) bytes -= 2;
  }
  return bytes > MAX_CHECKS_FILE_BYTES;
}

/**
 * How many entries of the lists of `.gitedit/checks.json` are used (P3 of the review of the round 3 fixes). The file
 * is the repository's own, and every entry is looked at for every page: the megabyte alone allowed 30,000 overrides
 * and 36,000 spellings, which cost seconds per page. Real files stay far below; what is over a limit is left out, and
 * Settings → Checks says so. An entry counts by its place in the list, whether it is used or not: a list cannot have
 * more entries that are said to be wrong than its limit either. The patterns of the file together have a limit of their own: `MAX_GLOB_CHARACTERS` of
 * `@gitedit/platform`.
 */
export const MAX_IGNORE_ENTRIES = 10_000;
/** The most `overrides` entries, and the most `files` of one of them. */
export const MAX_OVERRIDES = 1000;
export const MAX_OVERRIDE_FILES = 100;
/** The most `terminology` entries, the most `avoid` spellings of one of them, and the most characters of a spelling. */
export const MAX_TERMINOLOGY_ENTRIES = 2000;
export const MAX_AVOID_SPELLINGS = 100;
export const MAX_AVOID_LENGTH = 100;

/** A rule's setting in `rules` maps: `off` or a severity. */
export type RuleSetting = Severity | 'off';

export interface TerminologyEntry {
  /** The preferred spelling ("GitHub"). */
  readonly use: string;
  /** Spellings to replace. All-lowercase entries match in any letter case, others exactly. */
  readonly avoid: readonly string[];
}

export interface ChecksOverride {
  /** Globs, repository-relative (`compileGlob` of `@gitedit/platform` has the rules). */
  readonly files: readonly string[];
  readonly rules: Readonly<Record<string, RuleSetting>>;
}

/** The resolved configuration (defaults filled). Plain data: safe to clone to workers. */
export interface ChecksConfig {
  readonly version: 1;
  /** `.gitedit/checks.json` exists. */
  readonly exists: boolean;
  /** Default page language (BCP-47, normalized like `en-US`); `null`: the user's Settings languages. */
  readonly language: string | null;
  /** Keys: rule ids, rule-id prefixes (`link`) or categories (`spelling`). */
  readonly rules: Readonly<Record<string, RuleSetting>>;
  /** Pages never checked (globs, repository-relative; `compileGlob` of `@gitedit/platform` has the rules). */
  readonly ignore: readonly string[];
  /** Applied in order; a later matching entry wins. */
  readonly overrides: readonly ChecksOverride[];
  readonly terminology: readonly TerminologyEntry[];
  readonly spelling: {
    /** Skip all-caps words of 2-6 letters (acronyms). */
    readonly ignoreAllCaps: boolean;
    /** Skip identifiers: camelCase, snake_case, dotted.paths, kebab-case with digits. */
    readonly ignoreIdentifiers: boolean;
    /** Front matter keys whose string values are spell-checked. */
    readonly frontMatterKeys: readonly string[];
  };
  readonly frontMatter: { readonly required: readonly string[] };
  readonly externalLinks: { readonly ignoreDomains: readonly string[]; readonly cacheHours: number; readonly timeoutSeconds: number };
  /**
   * The summary before a commit (F32, Q-49, D-55). `block`: rule keys (ids, id prefixes such as `safety`, or
   * categories) whose problems stop a commit of the pages they are on; empty (the default): the summary only warns.
   */
  readonly commit: { readonly block: readonly string[] };
}

export interface ConfigDiagnostic {
  readonly severity: 'info' | 'warning' | 'error';
  /** `CONFIG_INVALID` for values that were rejected; absent for notes (unknown keys, comments). */
  readonly code?: ErrorCode;
  /** JSON pointer into the file, e.g. `/rules/a11y~1link-text`. */
  readonly pointer: string;
  readonly message: string;
  /** 1-based line in `.gitedit/checks.json`, when known. */
  readonly line?: number;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export const DEFAULT_CHECKS_CONFIG: ChecksConfig = deepFreeze({
  version: 1,
  exists: false,
  language: null,
  rules: {},
  ignore: [],
  overrides: [],
  terminology: [],
  spelling: { ignoreAllCaps: true, ignoreIdentifiers: true, frontMatterKeys: ['title', 'description', 'summary'] },
  frontMatter: { required: [] },
  externalLinks: { ignoreDomains: ['localhost', '127.0.0.1', 'example.com', 'example.org', 'example.net'], cacheHours: 24, timeoutSeconds: 10 },
  commit: { block: [] },
});

const RULE_IDS: ReadonlySet<string> = new Set(RULES.map((r) => r.id));
const CATEGORIES: ReadonlySet<string> = new Set(RULES.map((r) => r.category));
const PREFIXES: ReadonlySet<string> = new Set(RULES.map((r) => r.id.slice(0, r.id.indexOf('/'))));
const SETTINGS: ReadonlySet<string> = new Set(['off', 'error', 'warning', 'info']);

/** `true` for keys a `rules` map may use: rule ids, rule-id prefixes and categories. */
export function isRuleKey(key: string): boolean {
  return RULE_IDS.has(key) || CATEGORIES.has(key) || PREFIXES.has(key);
}

export function ruleInfo(rule: RuleId): (typeof RULES)[number] {
  return RULES.find((r) => r.id === rule)!;
}

/** Normalizes a BCP-47 tag (`de_de` → `de-DE`, `EN` → `en`); `null` when it does not look like one. */
export function normalizeLangTag(tag: string): string | null {
  const parts = tag.trim().replace(/_/g, '-').split('-');
  if (parts.length === 0 || !/^[A-Za-z]{2,3}$/.test(parts[0]!)) return null;
  const out = [parts[0]!.toLowerCase()];
  for (const p of parts.slice(1)) {
    if (/^[A-Za-z]{4}$/.test(p)) out.push(p[0]!.toUpperCase() + p.slice(1).toLowerCase());
    else if (/^(?:[A-Za-z]{2}|[0-9]{3})$/.test(p)) out.push(p.toUpperCase());
    else if (/^[A-Za-z0-9]{1,8}$/.test(p)) out.push(p.toLowerCase());
    else return null;
  }
  return out.join('-');
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing

/**
 * The most problems (errors and warnings) and the most notes that are said about one `.gitedit/checks.json`; one more
 * line then says how many were left out. The file is the repository's own: under its megabyte it can hold a hundred
 * thousand unknown keys or wrong entries, and each thing said about them is handed from the checks worker to the
 * window, compared there and listed in Settings → Checks.
 */
export const MAX_CONFIG_DIAGNOSTICS = 100;

interface Reader {
  readonly lines: LineIndex | null;
  readonly diagnostics: ConfigDiagnostic[];
  /** How many problems and notes there were, said or not. */
  readonly counts: { problems: number; notes: number };
}

function report(r: Reader, severity: ConfigDiagnostic['severity'], pointer: string, message: string, at?: number): void {
  if (++r.counts[severity === 'info' ? 'notes' : 'problems'] > MAX_CONFIG_DIAGNOSTICS) return;
  const line = at !== undefined && r.lines ? r.lines.positionAt(at).line : undefined;
  const d: ConfigDiagnostic = {
    severity,
    pointer,
    message,
    ...(severity === 'info' ? {} : { code: 'CONFIG_INVALID' as const }),
    ...(line !== undefined ? { line } : {}),
  };
  r.diagnostics.push(d);
}

/** What was left out of the list for {@link MAX_CONFIG_DIAGNOSTICS}, said in one line each. */
function reportLeftOut(r: Reader): void {
  const more = (n: number, what: string) => `${count(n)} more ${what}${n === 1 ? '' : 's'} of this file ${n === 1 ? 'is' : 'are'} not listed.`;
  const problems = r.counts.problems - MAX_CONFIG_DIAGNOSTICS;
  const notes = r.counts.notes - MAX_CONFIG_DIAGNOSTICS;
  if (problems > 0) r.diagnostics.push({ severity: 'warning', pointer: '', message: more(problems, 'problem'), code: 'CONFIG_INVALID' });
  if (notes > 0) r.diagnostics.push({ severity: 'info', pointer: '', message: more(notes, 'note') });
}

const lastMember = (node: JsonNode, key: string): JsonMember | undefined => {
  const ms = node.members ?? [];
  for (let i = ms.length - 1; i >= 0; i--) if (ms[i]!.key === key) return ms[i];
  return undefined;
};

function unknownKeys(r: Reader, node: JsonNode, known: readonly string[], base: readonly (string | number)[]): void {
  for (const m of node.members ?? []) {
    if (!known.includes(m.key)) report(r, 'info', jsonPointer(...base, m.key), `Unknown key “${m.key}”; it is ignored.`, m.keyFrom);
  }
}

function readBoolean(r: Reader, node: JsonNode | undefined, pointer: string, fallback: boolean): boolean {
  if (!node) return fallback;
  if (node.type === 'boolean') return node.value as boolean;
  report(r, 'warning', pointer, 'Expected true or false; using the default.', node.from);
  return fallback;
}

/** Where an entry of a list stands in the file: for what is said about it after the list was read. */
interface Origin {
  readonly pointer: string;
  readonly from: number;
}

const count = (n: number) => n.toLocaleString('en-US');

function readStringList(
  r: Reader,
  node: JsonNode | undefined,
  pointer: string,
  fallback: readonly string[],
  o: { allowSingle?: boolean; globs?: boolean; max?: number; origins?: Origin[] } = {},
): readonly string[] {
  if (!node) return fallback;
  // A glob that is not read the way its writer may expect (too long, round brackets as a group, a `\` before a
  // letter) stays in the list and is said to be one.
  const glob = (value: string, at: string, from: number) => {
    const warning = o.globs ? globWarning(value) : null;
    if (warning) report(r, 'warning', at, warning, from);
    o.origins?.push({ pointer: at, from });
  };
  if (node.type === 'string' && o.allowSingle) {
    if ((node.value as string).trim() === '') return fallback;
    glob(node.value as string, pointer, node.from);
    return [node.value as string];
  }
  if (node.type !== 'array') {
    report(r, 'warning', pointer, 'Expected a list of texts; using the default.', node.from);
    return fallback;
  }
  const out: string[] = [];
  const items = node.items ?? [];
  const max = o.max ?? Infinity;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (i >= max) {
      report(
        r,
        'warning',
        `${pointer}/${i}`,
        `Only the first ${count(max)} entries of this list are used; this one and those after it are left out.`,
        item.from,
      );
      break;
    }
    if (item.type === 'string' && (item.value as string).trim() !== '') {
      glob(item.value as string, `${pointer}/${i}`, item.from);
      out.push(item.value as string);
    } else report(r, 'warning', `${pointer}/${i}`, 'Expected a non-empty text; this entry is ignored.', item.from);
  }
  return out;
}

function readNumber(r: Reader, node: JsonNode | undefined, pointer: string, fallback: number, min: number, max: number): number {
  if (!node) return fallback;
  if (node.type === 'number' && (node.value as number) >= min && (node.value as number) <= max) return node.value as number;
  report(r, 'warning', pointer, `Expected a number from ${min} to ${max}; using the default.`, node.from);
  return fallback;
}

function readRules(r: Reader, node: JsonNode | undefined, base: readonly (string | number)[]): Record<string, RuleSetting> {
  const out: Record<string, RuleSetting> = {};
  if (!node) return out;
  if (node.type !== 'object') {
    report(r, 'warning', jsonPointer(...base), 'Expected an object of rule settings; it is ignored.', node.from);
    return out;
  }
  for (const m of node.members ?? []) {
    const pointer = jsonPointer(...base, m.key);
    if (!isRuleKey(m.key)) {
      report(r, 'warning', pointer, `Unknown rule “${m.key}”; it is ignored.`, m.keyFrom);
      continue;
    }
    const v = m.value;
    if (v.type === 'string' && SETTINGS.has(v.value as string)) out[m.key] = v.value as RuleSetting;
    else if (v.type === 'boolean' && v.value === false) out[m.key] = 'off';
    else report(r, 'warning', pointer, 'Expected "off", "error", "warning" or "info"; this setting is ignored.', v.from);
  }
  return out;
}

/**
 * Parses `.gitedit/checks.json` (`null` = no file). Never throws. `'\u0000'` (the workspace's "undecodable" marker)
 * gives an error diagnostic and the defaults.
 */
export function parseChecksConfig(text: string | null): { readonly config: ChecksConfig; readonly diagnostics: readonly ConfigDiagnostic[] } {
  if (text === null) return { config: DEFAULT_CHECKS_CONFIG, diagnostics: [] };
  const diagnostics: ConfigDiagnostic[] = [];
  const base = { ...DEFAULT_CHECKS_CONFIG, exists: true };
  if (text === '\u0000') {
    diagnostics.push({ severity: 'error', code: 'CONFIG_INVALID', pointer: '', message: 'The file is not readable text; using the defaults.' });
    return { config: deepFreeze(base), diagnostics };
  }
  if (text.trim() === '') return { config: deepFreeze(base), diagnostics };
  const lines = new LineIndex(text);
  const r: Reader = { lines, diagnostics, counts: { problems: 0, notes: 0 } };
  const parsed = parseJsonc(text);
  if (!parsed.root) {
    const e = parsed.error!;
    report(r, 'error', '', `The file is not valid JSON: ${e.message} Using the defaults.`, e.offset);
    return { config: deepFreeze(base), diagnostics };
  }
  for (const l of parsed.lenient) report(r, 'info', '', l.message, l.offset);
  const root = parsed.root;
  if (root.type !== 'object') {
    report(r, 'error', '', 'Expected an object ({ … }) at the top level; using the defaults.', root.from);
    reportLeftOut(r);
    return { config: deepFreeze(base), diagnostics };
  }
  unknownKeys(
    r,
    root,
    ['$schema', 'version', 'language', 'rules', 'ignore', 'overrides', 'terminology', 'spelling', 'frontMatter', 'externalLinks', 'commit'],
    [],
  );

  const version = lastMember(root, 'version')?.value;
  if (version && !(version.type === 'number' && version.value === 1))
    report(r, 'warning', '/version', 'Only version 1 is supported; reading the file as version 1.', version.from);

  let language: string | null = null;
  const lang = lastMember(root, 'language')?.value;
  if (lang) {
    const norm = lang.type === 'string' ? normalizeLangTag(lang.value as string) : null;
    if (norm) language = norm;
    else report(r, 'warning', '/language', 'Expected a language tag such as "en-US" or "de-DE"; using the default.', lang.from);
  }

  const rules = readRules(r, lastMember(root, 'rules')?.value, ['rules']);
  /** Where each glob stands, list by list in the order they are compiled: `ignore`, then each override. */
  const origins: Origin[][] = [[]];
  const ignore = readStringList(r, lastMember(root, 'ignore')?.value, '/ignore', [], { globs: true, max: MAX_IGNORE_ENTRIES, origins: origins[0]! });

  const overrides: ChecksOverride[] = [];
  const ov = lastMember(root, 'overrides')?.value;
  if (ov && ov.type !== 'array') report(r, 'warning', '/overrides', 'Expected a list of overrides; it is ignored.', ov.from);
  else if (ov) {
    const items = ov.items ?? [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (i >= MAX_OVERRIDES) {
        report(
          r,
          'warning',
          `/overrides/${i}`,
          `Only the first ${count(MAX_OVERRIDES)} overrides are used; this one and those after it are left out.`,
          item.from,
        );
        break;
      }
      if (item.type !== 'object') {
        report(r, 'warning', `/overrides/${i}`, 'Expected an object with "files" and "rules"; it is ignored.', item.from);
        continue;
      }
      unknownKeys(r, item, ['files', 'rules'], ['overrides', i]);
      const from: Origin[] = [];
      const files = readStringList(r, lastMember(item, 'files')?.value, `/overrides/${i}/files`, [], {
        allowSingle: true,
        globs: true,
        max: MAX_OVERRIDE_FILES,
        origins: from,
      });
      if (files.length === 0) {
        report(r, 'warning', `/overrides/${i}/files`, 'An override needs "files" (a list of globs); it is ignored.', item.from);
        continue;
      }
      origins.push(from);
      overrides.push({ files, rules: readRules(r, lastMember(item, 'rules')?.value, ['overrides', i, 'rules']) });
    }
  }

  const terminology: TerminologyEntry[] = [];
  const terms = lastMember(root, 'terminology')?.value;
  if (terms && terms.type !== 'array') report(r, 'warning', '/terminology', 'Expected a list of terms; it is ignored.', terms.from);
  else if (terms) {
    const items = terms.items ?? [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const pointer = `/terminology/${i}`;
      if (i >= MAX_TERMINOLOGY_ENTRIES) {
        report(r, 'warning', pointer, `Only the first ${count(MAX_TERMINOLOGY_ENTRIES)} terms are used; this one and those after it are left out.`, item.from);
        break;
      }
      if (item.type !== 'object') {
        report(r, 'warning', pointer, 'Expected an object with "use" and "avoid"; it is ignored.', item.from);
        continue;
      }
      unknownKeys(r, item, ['use', 'avoid'], ['terminology', i]);
      const use = lastMember(item, 'use')?.value;
      if (!use || use.type !== 'string' || (use.value as string).trim() === '') {
        report(r, 'warning', `${pointer}/use`, 'A term needs "use" (the preferred spelling); it is ignored.', (use ?? item).from);
        continue;
      }
      const from: Origin[] = [];
      const avoid = readStringList(r, lastMember(item, 'avoid')?.value, `${pointer}/avoid`, [], { allowSingle: true, max: MAX_AVOID_SPELLINGS, origins: from })
        .map((a) => a.trim())
        .filter((a, k) => {
          if (a.length <= MAX_AVOID_LENGTH) return a !== (use.value as string).trim();
          report(r, 'warning', from[k]!.pointer, `A spelling to avoid has at most ${MAX_AVOID_LENGTH} characters; this one is left out.`, from[k]!.from);
          return false;
        });
      if (avoid.length === 0) {
        report(r, 'warning', `${pointer}/avoid`, 'A term needs "avoid" (spellings to replace); it is ignored.', item.from);
        continue;
      }
      terminology.push({ use: (use.value as string).trim(), avoid });
    }
  }

  let spelling = DEFAULT_CHECKS_CONFIG.spelling;
  const sp = lastMember(root, 'spelling')?.value;
  if (sp && sp.type !== 'object') report(r, 'warning', '/spelling', 'Expected an object; using the defaults.', sp.from);
  else if (sp) {
    unknownKeys(r, sp, ['ignoreAllCaps', 'ignoreIdentifiers', 'frontMatterKeys'], ['spelling']);
    spelling = {
      ignoreAllCaps: readBoolean(r, lastMember(sp, 'ignoreAllCaps')?.value, '/spelling/ignoreAllCaps', spelling.ignoreAllCaps),
      ignoreIdentifiers: readBoolean(r, lastMember(sp, 'ignoreIdentifiers')?.value, '/spelling/ignoreIdentifiers', spelling.ignoreIdentifiers),
      frontMatterKeys: readStringList(r, lastMember(sp, 'frontMatterKeys')?.value, '/spelling/frontMatterKeys', spelling.frontMatterKeys),
    };
  }

  let frontMatter = DEFAULT_CHECKS_CONFIG.frontMatter;
  const fm = lastMember(root, 'frontMatter')?.value;
  if (fm && fm.type !== 'object') report(r, 'warning', '/frontMatter', 'Expected an object; using the defaults.', fm.from);
  else if (fm) {
    unknownKeys(r, fm, ['required'], ['frontMatter']);
    frontMatter = { required: readStringList(r, lastMember(fm, 'required')?.value, '/frontMatter/required', []) };
  }

  let externalLinks = DEFAULT_CHECKS_CONFIG.externalLinks;
  const ex = lastMember(root, 'externalLinks')?.value;
  if (ex && ex.type !== 'object') report(r, 'warning', '/externalLinks', 'Expected an object; using the defaults.', ex.from);
  else if (ex) {
    unknownKeys(r, ex, ['ignoreDomains', 'cacheHours', 'timeoutSeconds'], ['externalLinks']);
    externalLinks = {
      ignoreDomains: readStringList(r, lastMember(ex, 'ignoreDomains')?.value, '/externalLinks/ignoreDomains', externalLinks.ignoreDomains).map((d) =>
        d
          .trim()
          .toLowerCase()
          .replace(/^\*?\.+/, '')
          .replace(/\.+$/, ''),
      ),
      cacheHours: readNumber(r, lastMember(ex, 'cacheHours')?.value, '/externalLinks/cacheHours', externalLinks.cacheHours, 0, 24 * 365),
      timeoutSeconds: readNumber(r, lastMember(ex, 'timeoutSeconds')?.value, '/externalLinks/timeoutSeconds', externalLinks.timeoutSeconds, 1, 120),
    };
  }

  let commit = DEFAULT_CHECKS_CONFIG.commit;
  const cm = lastMember(root, 'commit')?.value;
  if (cm && cm.type !== 'object') report(r, 'warning', '/commit', 'Expected an object; using the defaults.', cm.from);
  else if (cm) {
    unknownKeys(r, cm, ['block'], ['commit']);
    const node = lastMember(cm, 'block')?.value;
    const items = node?.type === 'array' ? (node.items ?? []) : node?.type === 'string' ? [node] : [];
    if (node && items.length === 0 && node.type !== 'array') report(r, 'warning', '/commit/block', 'Expected a list of rules; using the default.', node.from);
    const block: string[] = [];
    items.forEach((item, i) => {
      const pointer = node?.type === 'array' ? `/commit/block/${i}` : '/commit/block';
      if (item.type !== 'string') report(r, 'warning', pointer, 'Expected a rule, such as "safety"; this entry is ignored.', item.from);
      else if (!isRuleKey(item.value as string)) report(r, 'warning', pointer, `Unknown rule “${item.value as string}”; it is ignored.`, item.from);
      else if (!block.includes(item.value as string)) block.push(item.value as string);
    });
    commit = { block };
  }

  const config: ChecksConfig = deepFreeze({
    version: 1,
    exists: true,
    language,
    rules,
    ignore,
    overrides,
    terminology,
    spelling,
    frontMatter,
    externalLinks,
    commit,
  });
  // The patterns of the file together: the first one that is over the limit is said, with the ones after it.
  const { lists } = globsOf(config);
  const list = lists.findIndex((l) => l.overBudget.length > 0);
  const over = list < 0 ? undefined : origins[list]?.[lists[list]!.overBudget[0]!];
  if (over) report(r, 'warning', over.pointer, GLOB_OVER_BUDGET, over.from);
  reportLeftOut(r);
  return { config, diagnostics };
}

// ---------------------------------------------------------------------------------------------------------------
// Severity resolution

/**
 * The globs of a config, compiled once for the config (P3 of the review of the round 3 fixes; they were compiled again
 * for every page once a file had more than 256 lists). The globs are the repository's text: `@gitedit/platform`'s own
 * matcher reads them in bounded time, and all lists of one file share one budget of pattern characters, used up in the
 * order `ignore`, then the `overrides` from first to last.
 */
interface CompiledGlobs {
  /** `ignore`, then the `files` of each override. */
  readonly lists: readonly GlobList[];
  /** The page that was asked about last, with its answers: one page is asked about once per rule. */
  page: string | null;
  ignored: boolean;
  /** The overrides that match `page`, the last one first; `null` until they are needed. */
  matching: readonly number[] | null;
}

const compiledGlobs = new WeakMap<ChecksConfig, CompiledGlobs>();

function globsOf(config: ChecksConfig): CompiledGlobs {
  let compiled = compiledGlobs.get(config);
  if (!compiled) {
    const budget = globBudget();
    const lists = [compileGlobs(config.ignore, budget), ...config.overrides.map((o) => compileGlobs(o.files, budget))];
    compiled = { lists, page: null, ignored: false, matching: null };
    compiledGlobs.set(config, compiled);
  }
  return compiled;
}

/** The compiled globs of `config`, with the answers for `page` in them. */
function globsFor(config: ChecksConfig, page: RelPath): CompiledGlobs {
  const compiled = globsOf(config);
  if (compiled.page !== page) {
    compiled.page = page;
    compiled.ignored = compiled.lists[0]!.matches(page);
    compiled.matching = null;
  }
  return compiled;
}

/** The overrides of `config` whose `files` match `page`, as indices into `config.overrides`, the last one first. */
function matchingOverrides(config: ChecksConfig, page: RelPath): readonly number[] {
  const compiled = globsFor(config, page);
  if (!compiled.matching) {
    const matching: number[] = [];
    for (let i = config.overrides.length - 1; i >= 0; i--) if (compiled.lists[i + 1]!.matches(page)) matching.push(i);
    compiled.matching = matching;
  }
  return compiled.matching;
}

/** Whether `page` matches the `ignore` globs of the config (such pages are not checked at all). */
export function isIgnoredPage(config: ChecksConfig, page: RelPath): boolean {
  return config.ignore.length > 0 && globsFor(config, page).ignored;
}

/** Escapes glob characters so a path matches only itself. */
export function escapeGlob(path: string): string {
  return path.replace(/[\\*?[\]{}()!+@]/g, (c) => `\\${c}`);
}

const prefixOf = (rule: string) => rule.slice(0, rule.indexOf('/'));

function settingOf(value: unknown): RuleSetting | undefined {
  if (value === false) return 'off';
  return typeof value === 'string' && SETTINGS.has(value) ? (value as RuleSetting) : undefined;
}

/** The setting a `rules` map gives `rule`: exact id, then the id prefix, then the category. */
function lookup(map: Readonly<Record<string, unknown>> | undefined, rule: string, category: Category): RuleSetting | undefined {
  if (!map || typeof map !== 'object') return undefined;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(map, k);
  if (has(rule)) return settingOf(map[rule]);
  const prefix = prefixOf(rule);
  if (has(prefix)) return settingOf(map[prefix]);
  if (has(category)) return settingOf(map[category]);
  return undefined;
}

/**
 * The severity of `rule` on `page`, or `'off'`. Precedence (most specific first): `ignore` globs (off), front
 * matter `checks: false`, front matter `checks.rules`, front matter `checks.<category or prefix>: false`, the last
 * matching `overrides` entry, `rules`, the rule's default.
 */
export function effectiveSeverity(config: ChecksConfig, rule: RuleId, page: RelPath, frontMatter?: unknown): Severity | 'off' {
  if (isIgnoredPage(config, page)) return 'off';
  const info = ruleInfo(rule);
  if (!info) return 'off';
  const fm = frontMatter !== null && typeof frontMatter === 'object' ? (frontMatter as Record<string, unknown>) : undefined;
  const checks = fm?.['checks'];
  if (checks === false) return 'off';
  if (checks !== null && typeof checks === 'object' && !Array.isArray(checks)) {
    const c = checks as Record<string, unknown>;
    const fromRules = lookup(c['rules'] as Record<string, unknown> | undefined, rule, info.category);
    if (fromRules) return fromRules;
    const prefix = prefixOf(rule);
    if (c[info.category] === false || c[prefix] === false) return 'off';
  }
  for (const i of matchingOverrides(config, page)) {
    const s = lookup(config.overrides[i]!.rules, rule, info.category);
    if (s) return s;
  }
  return lookup(config.rules, rule, info.category) ?? info.severity;
}

/** Whether a `rules`-style key (rule id, id prefix such as `safety`, or category) covers `rule`. */
export function ruleMatchesKey(rule: RuleId, key: string): boolean {
  if (rule === key || prefixOf(rule) === key) return true;
  return RULE_IDS.has(rule) && ruleInfo(rule).category === key;
}

/** Whether a problem of `rule` stops a commit of its page (`commit.block` in `.gitedit/checks.json`; F32, D-55). */
export function blocksCommit(config: Pick<ChecksConfig, 'commit'>, rule: RuleId): boolean {
  return config.commit.block.some((key) => ruleMatchesKey(rule, key));
}

// ---------------------------------------------------------------------------------------------------------------
// checks.json writers

function configError(message: string): GitEditError {
  return new GitEditError('CONFIG_INVALID', message, { details: { path: CHECKS_CONFIG_PATH } });
}

function parseForWrite(text: string): JsonNode {
  const parsed = parseJsonc(text);
  if (!parsed.root) throw configError(`${CHECKS_CONFIG_PATH} is not valid JSON (${parsed.error!.message}) Fix the file first.`);
  if (parsed.root.type !== 'object') throw configError(`${CHECKS_CONFIG_PATH} must contain an object ({ … }). Fix the file first.`);
  return parsed.root;
}

const lineStartOf = (text: string, offset: number) => text.lastIndexOf('\n', offset - 1) + 1;

/** Leading whitespace of the line containing `offset`. */
function lineIndent(text: string, offset: number): string {
  const start = lineStartOf(text, offset);
  return /^[ \t]*/.exec(text.slice(start, offset))![0];
}

/** The file's indentation unit (from the first member of the root object), default two spaces. */
function indentUnit(text: string, root: JsonNode): string {
  for (const m of root.members ?? []) {
    if (text.slice(root.from, m.keyFrom).includes('\n')) {
      const ind = lineIndent(text, m.keyFrom);
      if (ind !== '') return ind;
    }
  }
  return '  ';
}

/** `JSON.stringify(value, null, unit)` with continuation lines indented by `indent`. */
function renderJson(value: JsonValue, indent: string, unit: string): string {
  return JSON.stringify(value, null, unit).replace(/\n/g, `\n${indent}`);
}

/** Compact one-line JSON: `{ "a": "off" }`, `["x", "y"]`. */
function renderCompact(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(renderCompact).join(', ')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    return entries.length === 0 ? '{}' : `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${renderCompact(v)}`).join(', ')} }`;
  }
  return JSON.stringify(value);
}

/** Next offset after `from` that is not whitespace or a comment. */
function skipTrivia(text: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    return i;
  }
}

/**
 * Edits that append `entry` (a rendered member `"key": value` or an array item) to the container `node`, keeping
 * the container's layout: multi-line containers get a new line before the closing bracket, one-line containers a
 * `, entry`, empty containers are expanded over several lines. Comments are kept, also in an empty container (the
 * entry goes after them).
 */
function appendEdits(text: string, node: JsonNode, render: (indent: string, multiLine: boolean) => string, unit: string): TextEdit[] {
  const children: readonly { readonly from: number; readonly to: number }[] =
    node.type === 'object' ? (node.members ?? []).map((m) => ({ from: m.keyFrom, to: m.value.to })) : (node.items ?? []);
  const close = node.to - 1; // the `}` / `]`
  const containerIndent = lineIndent(text, node.from);
  if (children.length === 0) {
    const childIndent = containerIndent + unit;
    const entry = render(childIndent, true);
    if (text.slice(node.from + 1, close).trim() === '') return [{ from: node.from + 1, to: close, insert: `\n${childIndent}${entry}\n${containerIndent}` }];
    // Only comments inside: a closing bracket on its own line gets the entry on a line before it, else the entry
    // follows the last comment (replacing only the spaces between it and the bracket).
    const closeLineStart = lineStartOf(text, close);
    if (closeLineStart > node.from + 1 && text.slice(closeLineStart, close).trim() === '') {
      return [{ from: closeLineStart, to: closeLineStart, insert: `${childIndent}${entry}\n` }];
    }
    let end = close;
    while (end > node.from + 1 && /[ \t]/.test(text[end - 1]!)) end--;
    return [{ from: end, to: close, insert: `\n${childIndent}${entry}\n${containerIndent}` }];
  }
  const last = children[children.length - 1]!;
  const afterLast = skipTrivia(text, last.to);
  const trailingComma = text[afterLast] === ',';
  const multiLine = text.slice(node.from, node.to).includes('\n');
  if (!multiLine) {
    const at = trailingComma ? afterLast + 1 : last.to;
    return [{ from: at, to: at, insert: `${trailingComma ? ' ' : ', '}${render('', false)}${trailingComma ? ',' : ''}` }];
  }
  const childIndent = lineIndent(text, last.from);
  const closeLineStart = lineStartOf(text, close);
  const closeOnOwnLine = text.slice(closeLineStart, close).trim() === '';
  const edits: TextEdit[] = [];
  if (!trailingComma) edits.push({ from: last.to, to: last.to, insert: ',' });
  const entry = `${childIndent}${render(childIndent, true)}${trailingComma ? ',' : ''}`;
  if (closeOnOwnLine && closeLineStart > last.to) edits.push({ from: closeLineStart, to: closeLineStart, insert: `${entry}\n` });
  else edits.push({ from: close, to: close, insert: `\n${entry}\n${containerIndent}` });
  return edits;
}

function memberEdits(text: string, obj: JsonNode, key: string, value: JsonValue, unit: string): TextEdit[] {
  return appendEdits(text, obj, (indent, multi) => `${JSON.stringify(key)}: ${multi ? renderJson(value, indent, unit) : renderCompact(value)}`, unit);
}

function itemEdits(text: string, arr: JsonNode, value: JsonValue, unit: string): TextEdit[] {
  return appendEdits(text, arr, (indent, multi) => (multi ? renderJson(value, indent, unit) : renderCompact(value)), unit);
}

/** Sets `obj[key] = "off"` (edits; empty when it already is). */
function setOffEdits(text: string, obj: JsonNode, key: string, unit: string): TextEdit[] {
  const m = lastMember(obj, key);
  if (m) return m.value.type === 'string' && m.value.value === 'off' ? [] : [{ from: m.value.from, to: m.value.to, insert: '"off"' }];
  return memberEdits(text, obj, key, 'off', unit);
}

function newFile(value: JsonValue): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * A new `.gitedit/checks.json` (Settings → Checks "Create file", FR-CHECK-19): only `"version": 1`, formatted like the
 * files the writers create, so later edits ({@link disableRule}, {@link addRuleOverride}) extend it in the same style.
 */
export const CHECKS_CONFIG_STARTER: string = newFile({ version: 1 });

/** A new `.gitedit/dictionary.txt` (Settings → Checks "Create file", FR-CHECK-15): one comment line, no words. */
export const PROJECT_DICTIONARY_STARTER = '# Project words for spelling checks, one per line\n';

function assertRule(rule: string): void {
  if (!RULE_IDS.has(rule)) throw new GitEditError('INVALID_ARGUMENT', `Unknown rule "${rule}".`, { details: { rule } });
}

const filesOf = (item: JsonNode): readonly string[] | null => {
  const f = lastMember(item, 'files')?.value;
  if (!f) return null;
  if (f.type === 'string') return [f.value as string];
  if (f.type === 'array' && (f.items ?? []).every((i) => i.type === 'string')) return (f.items ?? []).map((i) => i.value as string);
  return null;
};

/** An `overrides` entry for every page (`"files": ["**"]`). */
const EVERY_PAGE = '**';

/**
 * Whether some `overrides` entry may still give `rule` a severity on some page although `rules` turns it off: an entry
 * that sets the rule, its id prefix or its category to anything but `"off"`, unless a later entry for every page turns
 * the rule off (overrides win over `rules`, the last matching entry first).
 */
function overridesTurnOn(config: ChecksConfig, rule: RuleId): boolean {
  const category = ruleInfo(rule).category;
  for (let i = config.overrides.length - 1; i >= 0; i--) {
    const o = config.overrides[i]!;
    const s = lookup(o.rules, rule, category);
    if (s === undefined) continue;
    if (s !== 'off') return true;
    if (o.files.includes(EVERY_PAGE)) return false;
  }
  return false;
}

/**
 * `{ "files": [files], "rules": { rule: "off" } }` as the last `overrides` entry: the last entry, when it is exactly
 * for `files`, is extended instead of adding another one.
 */
function lastOverrideEdits(text: string, root: JsonNode, files: string, rule: RuleId, unit: string): TextEdit[] {
  const entry = { files: [files], rules: { [rule]: 'off' } };
  const overrides = lastMember(root, 'overrides');
  if (!overrides) return memberEdits(text, root, 'overrides', [entry], unit);
  if (overrides.value.type !== 'array') throw configError(`"overrides" in ${CHECKS_CONFIG_PATH} must be a list. Fix the file first.`);
  const last = overrides.value.items?.at(-1);
  if (last?.type === 'object') {
    const f = filesOf(last);
    const rules = lastMember(last, 'rules');
    if (f !== null && f.length === 1 && f[0] === files && rules?.value.type === 'object') return setOffEdits(text, rules.value, rule, unit);
  }
  return itemEdits(text, overrides.value, entry, unit);
}

/**
 * "Turn rule off for the repository" (FR-CHECK-08): `rules[rule] = "off"` in `.gitedit/checks.json`. When an
 * `overrides` entry sets the rule, its id prefix or its category for some pages (overrides win over `rules`), a last
 * entry for every page, `{ "files": ["**"], "rules": { rule: "off" } }`, turns it off there too. Only front matter
 * can turn the rule on again.
 */
export function disableRule(text: string | null, rule: RuleId): string {
  assertRule(rule);
  if (text === null || text.trim() === '') return newFile({ version: 1, rules: { [rule]: 'off' } });
  const root = parseForWrite(text);
  const unit = indentUnit(text, root);
  const rules = lastMember(root, 'rules');
  let edits: TextEdit[];
  if (!rules) edits = memberEdits(text, root, 'rules', { [rule]: 'off' }, unit);
  else if (rules.value.type !== 'object') {
    const indent = lineIndent(text, rules.keyFrom);
    edits = [{ from: rules.value.from, to: rules.value.to, insert: renderJson({ [rule]: 'off' }, indent, unit) }];
  } else edits = setOffEdits(text, rules.value, rule, unit);
  const out = edits.length === 0 ? text : applyEdits(text, edits);
  if (!overridesTurnOn(parseChecksConfig(out).config, rule)) return out;
  const more = lastOverrideEdits(out, parseForWrite(out), EVERY_PAGE, rule, unit);
  return more.length === 0 ? out : applyEdits(out, more);
}

/**
 * "Ignore rule on this page" (FR-CHECK-08): an `overrides` entry `{ "files": [page], "rules": { rule: "off" } }`
 * in `.gitedit/checks.json`. The last existing entry for exactly this page is extended, unless a later entry would
 * still turn the rule on for the page (overrides apply in order, the last match wins): then a new last entry is
 * added. Glob characters in the path are escaped so the entry matches only this page.
 */
export function addRuleOverride(text: string | null, page: RelPath, rule: RuleId): string {
  assertRule(rule);
  const pattern = escapeGlob(page);
  const entry = { files: [pattern], rules: { [rule]: 'off' } };
  if (text === null || text.trim() === '') return newFile({ version: 1, overrides: [entry] });
  const root = parseForWrite(text);
  const unit = indentUnit(text, root);
  const overrides = lastMember(root, 'overrides');
  if (!overrides) return applyEdits(text, memberEdits(text, root, 'overrides', [entry], unit));
  if (overrides.value.type !== 'array') throw configError(`"overrides" in ${CHECKS_CONFIG_PATH} must be a list. Fix the file first.`);
  const existing = (overrides.value.items ?? []).findLast((item) => {
    if (item.type !== 'object') return false;
    const files = filesOf(item);
    const rules = lastMember(item, 'rules')?.value;
    return files !== null && files.length === 1 && (files[0] === pattern || files[0] === page) && (!rules || rules.type === 'object');
  });
  if (existing) {
    const rules = lastMember(existing, 'rules');
    const edits = rules ? setOffEdits(text, rules.value, rule, unit) : memberEdits(text, existing, 'rules', { [rule]: 'off' }, unit);
    const out = edits.length === 0 ? text : applyEdits(text, edits);
    if (effectiveSeverity(parseChecksConfig(out).config, rule, page) === 'off') return out;
  }
  return applyEdits(text, itemEdits(text, overrides.value, entry, unit));
}

/**
 * Settings → Checks "Stop commits with a possible secret" (F32, D-55): `commit.block` in `.gitedit/checks.json` set to
 * `keys` (`["safety"]` to stop commits, `[]` to only warn). The list replaces the old value in place; a missing
 * `commit` object or `block` key is added. Clearing a list the file does not have changes nothing (a missing file
 * stays missing: `null`). Throws `CONFIG_INVALID` for files it cannot edit.
 */
export function setCommitBlock(text: string | null, keys: readonly string[]): string | null {
  for (const key of keys) if (!isRuleKey(key)) throw new GitEditError('INVALID_ARGUMENT', `Unknown rule "${key}".`, { details: { rule: key } });
  const list = [...new Set(keys)];
  if (text === null || text.trim() === '') return list.length === 0 ? text : newFile({ version: 1, commit: { block: list } });
  const root = parseForWrite(text);
  const unit = indentUnit(text, root);
  const commit = lastMember(root, 'commit');
  let edits: TextEdit[];
  if (!commit) {
    if (list.length === 0) return text;
    edits = memberEdits(text, root, 'commit', { block: list }, unit);
  } else if (commit.value.type !== 'object') {
    edits = [{ from: commit.value.from, to: commit.value.to, insert: renderJson({ block: list }, lineIndent(text, commit.keyFrom), unit) }];
  } else {
    const block = lastMember(commit.value, 'block');
    if (!block) {
      if (list.length === 0) return text;
      edits = memberEdits(text, commit.value, 'block', list, unit);
    } else {
      const old = block.value;
      const same =
        old.type === 'array' && (old.items ?? []).length === list.length && (old.items ?? []).every((it, i) => it.type === 'string' && it.value === list[i]);
      if (same) return text;
      edits = [{ from: old.from, to: old.to, insert: renderCompact(list) }];
    }
  }
  return applyEdits(text, edits);
}

// ---------------------------------------------------------------------------------------------------------------
// Project dictionary (.gitedit/dictionary.txt)

const SECTION_RE = /^\[([^\]\s]+)\]$/;

interface WordLine {
  readonly word: string;
  readonly from: number;
  /** End of the line including its `\n` (if any). */
  readonly to: number;
}

interface Section {
  /** `'*'` before the first header. */
  readonly lang: string;
  /** Offset of the header line (or 0 for `'*'`). */
  readonly headerFrom: number;
  /** End of the header line including `\n` (0 for `'*'`). */
  readonly headerTo: number;
  readonly words: WordLine[];
  /** End of the section's last line (start of the next header). */
  end: number;
}

function sectionKey(lang: string | undefined): string {
  if (lang === undefined || lang === '*' || lang.trim() === '') return '*';
  return normalizeLangTag(lang) ?? lang.trim();
}

function scanWordList(text: string): Section[] {
  const sections: Section[] = [{ lang: '*', headerFrom: 0, headerTo: 0, words: [], end: 0 }];
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl < 0 ? text.length : nl;
    const next = nl < 0 ? text.length : nl + 1;
    const line = text.slice(pos, lineEnd).trim();
    const header = SECTION_RE.exec(line);
    if (header) {
      sections[sections.length - 1]!.end = pos;
      sections.push({ lang: sectionKey(header[1]), headerFrom: pos, headerTo: next, words: [], end: next });
    } else if (line !== '' && !line.startsWith('#')) sections[sections.length - 1]!.words.push({ word: line, from: pos, to: next });
    pos = next;
  }
  sections[sections.length - 1]!.end = text.length;
  return sections;
}

/**
 * The project dictionary: language (`'*'` for words before the first `[lang]` header, valid for every language)
 * → words in file order, without duplicates. `#` lines are comments; headers are normalized (`[de_de]` → `de-DE`).
 */
export function parseWordList(text: string | null): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  if (!text) return out;
  // Seen words per section: a Set keeps large lists linear (an `includes` per word was quadratic).
  const seen = new Map<string, Set<string>>();
  for (const s of scanWordList(text)) {
    if (s.words.length === 0 && s.lang === '*') continue;
    const list = out.get(s.lang) ?? [];
    let known = seen.get(s.lang);
    if (!known) seen.set(s.lang, (known = new Set()));
    for (const w of s.words) {
      if (known.has(w.word)) continue;
      known.add(w.word);
      list.push(w.word);
    }
    out.set(s.lang, list);
  }
  return out;
}

/**
 * Number of words in a parsed project dictionary (Settings → Checks "128 words"): the words of every section, each
 * word once per section (the same word under `[de-DE]` and for every language counts twice).
 */
export function wordListSize(words: ReadonlyMap<string, readonly string[]>): number {
  let n = 0;
  for (const list of words.values()) n += list.length;
  return n;
}

/** Dictionary order: case-insensitive first, then by code point. */
export function compareWords(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertWord(word: string): string {
  const w = word.trim();
  if (w === '' || /\s/.test(w) || w.startsWith('#') || SECTION_RE.test(w)) {
    throw new GitEditError('INVALID_ARGUMENT', `"${word}" cannot be added to the dictionary.`, { details: { word } });
  }
  return w;
}

/**
 * Adds `word` to the section of `lang` (default: the section for every language), byte-minimal: one inserted line
 * at its sorted place (before the first word that sorts after it), comments and everything else untouched. A
 * missing section is appended at the end. Unchanged text when the word is already there.
 */
export function addToWordList(text: string | null, word: string, lang?: string): string {
  const w = assertWord(word);
  const key = sectionKey(lang);
  const src = text ?? '';
  const sections = scanWordList(src);
  const section = sections.find((s) => s.lang === key);
  if (section?.words.some((l) => l.word === w)) return src;
  if (!section) {
    const header = `[${key}]\n${w}\n`;
    if (key === '*') return `${w}\n${src}`;
    if (src === '') return header;
    const sep = src.endsWith('\n\n') ? '' : src.endsWith('\n') ? '\n' : '\n\n';
    return `${src}${sep}${header}`;
  }
  const after = section.words.find((l) => compareWords(l.word, w) > 0);
  if (after) return `${src.slice(0, after.from)}${w}\n${src.slice(after.from)}`;
  const last = section.words[section.words.length - 1];
  if (last) {
    const at = last.to;
    const needsNl = at === src.length && !src.endsWith('\n') && src.length > 0;
    return `${src.slice(0, at)}${needsNl ? '\n' : ''}${w}\n${src.slice(at)}`;
  }
  // Empty section: right after its header (or at the top of the file for '*', after leading comments).
  if (key === '*') {
    let at = 0;
    while (at < src.length) {
      const nl = src.indexOf('\n', at);
      const line = src.slice(at, nl < 0 ? src.length : nl).trim();
      if (!line.startsWith('#')) break;
      at = nl < 0 ? src.length : nl + 1;
    }
    const needsNl = at === src.length && src.length > 0 && !src.endsWith('\n');
    return `${src.slice(0, at)}${needsNl ? '\n' : ''}${w}\n${src.slice(at)}`;
  }
  const at = section.headerTo;
  const needsNl = at === src.length && !src.endsWith('\n');
  return `${src.slice(0, at)}${needsNl ? '\n' : ''}${w}\n${src.slice(at)}`;
}

/** Removes every line that is exactly `word` from the section of `lang` (default: every language). Byte-minimal. */
export function removeFromWordList(text: string | null, word: string, lang?: string): string {
  const src = text ?? '';
  const w = word.trim();
  const key = sectionKey(lang);
  const section = scanWordList(src).find((s) => s.lang === key);
  const lines = section?.words.filter((l) => l.word === w) ?? [];
  if (lines.length === 0) return src;
  let out = '';
  let pos = 0;
  for (const l of lines) {
    out += src.slice(pos, l.from);
    pos = l.to;
  }
  out += src.slice(pos);
  return out;
}
