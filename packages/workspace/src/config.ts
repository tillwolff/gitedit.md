import { compileGlobs, GitEditError, GLOB_OVER_BUDGET, globBudget, globWarning, type RelPath } from '@gitedit/platform';
import { LineCounter, stringify, isMap, isScalar, isSeq, type Document } from 'yaml';
import {
  configFileTooLarge,
  MAX_CONFIG_FILE_BYTES,
  MAX_CONFIG_LIST_ENTRIES,
  MAX_CONFIG_NOTES,
  MAX_CONFIG_QUOTED,
  MAX_CONFIG_SAID,
  MAX_CONFIG_YAML_ERRORS,
} from './config/limits';
import { docsRootLabel, normalizeRoot } from './config/roots';
import { configYamlValue, pairWithKey, parseConfigYaml } from './config/yaml';

export {
  configFileTooLarge,
  docsRootLabel,
  MAX_CONFIG_FILE_BYTES,
  MAX_CONFIG_LIST_ENTRIES,
  MAX_CONFIG_NOTES,
  MAX_CONFIG_QUOTED,
  MAX_CONFIG_SAID,
  MAX_CONFIG_YAML_ERRORS,
  normalizeRoot,
};

/**
 * Repository configuration `.gitedit/config.yml` (REQUIREMENTS §12) and the user override layer.
 *
 * Rules:
 * - Missing keys fall back to {@link DEFAULT_REPO_CONFIG}; the app works with no config file at all.
 * - User settings override the repo config only for UI preferences (`pages.treeLabel`) and the docs root/space.
 *   Content conventions (assets, markdown style, git conventions) always come from the repo.
 * - The file is parsed with `yaml` (never evaluated); unknown keys are kept and reported as `info` diagnostics.
 * - Invalid values never crash: each one becomes a `warning` diagnostic (with its line when known) and the default
 *   stays. A file that is not valid YAML gives an `error` diagnostic and the defaults.
 * - Writes splice the source text (yaml node ranges) so unrelated lines stay byte-identical (IMPLEMENTATION 3.8).
 * - Validation is hand-written (no Ajv/`new Function`, CSP); it covers every key of REQUIREMENTS §12.
 * - The file is the repository's own and is read without being asked, so what it can cost has limits (P4 of the review
 *   of the round 3 fixes): a file of more than a megabyte is not used at all ({@link MAX_CONFIG_FILE_BYTES}), a list
 *   has at most {@link MAX_CONFIG_LIST_ENTRIES} entries, and the patterns of `include` and `exclude` together have
 *   the `MAX_GLOB_CHARACTERS` of `@gitedit/platform`. Each of them is a diagnostic.
 */

export type TreeLabelMode = 'title' | 'filename';
export type OrderMode = 'alphabetical' | 'frontmatter' | 'orderFile';
export type TitleSource = 'frontmatter-h1-filename' | 'h1-filename' | 'filename';
export type AssetStrategy = 'same-folder' | 'page-assets-folder' | 'folder-assets' | 'root-assets' | 'root-assets-mirrored' | 'custom';
export type DiagramFormat = 'drawio' | 'drawio.svg' | 'drawio.png';
export type LineWrap = 'preserve' | 'none' | number;

export interface SpaceConfig {
  readonly name: string;
  /** Docs root relative to the repo root, without trailing slash; `''` is the repo root. */
  readonly root: RelPath;
}

export interface RepoConfig {
  readonly version: 1;
  readonly spaces: readonly SpaceConfig[];
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly pages: {
    /** Checked in order, case-insensitively; the first match wins (README.md over index.md). */
    readonly folderPageFiles: readonly string[];
    readonly titleSource: TitleSource;
    readonly treeLabel: TreeLabelMode;
    readonly order: OrderMode;
    readonly orderFile: string;
    /** Front matter key for `order: frontmatter` (Q-15: configurable, e.g. `sidebar_position`). */
    readonly orderKey: string;
    readonly templatesDir: RelPath;
  };
  readonly assets: {
    readonly strategy: AssetStrategy;
    readonly pageAssetsDir: string;
    readonly rootAssetsDir: string;
    readonly customPath: string;
    readonly fileName: string;
    readonly pasteImageFormat: 'png' | 'webp' | 'keep';
    readonly maxImageWidth: number;
    readonly warnSizeKB: number;
  };
  readonly diagrams: {
    readonly defaultFormat: DiagramFormat;
    readonly exportPage: number;
    /** Images of `.drawio.svg` / `.drawio.png` without a background, not even the page's own colour (FR-DIO-09). */
    readonly transparent: boolean;
    /**
     * Colours of `.drawio.svg` images (FR-DIO-09, Q-36): `light`, `dark`, or `auto` (draw.io's adaptive colours, which
     * follow the reader's colour scheme, e.g. GitHub's dark mode). Never follows the app's theme. PNGs are always light.
     */
    readonly svgTheme: 'light' | 'dark' | 'auto';
    /** Empty space around the drawing in images, in px (FR-DIO-09). */
    readonly border: number;
  };
  readonly markdown: {
    readonly bullet: '-' | '*' | '+';
    readonly emphasis: '_' | '*';
    readonly strong: '**' | '__';
    readonly headingStyle: 'atx' | 'setext';
    readonly lineWrap: LineWrap;
    readonly frontMatterSchema: RelPath;
  };
  readonly git: {
    readonly protectedBranches: readonly string[];
    readonly branchPrefix: string;
    readonly commitTemplate: string;
    /** Default when the user's git config sets no `pull.rebase` (Q-18). */
    readonly pullStrategy: 'merge' | 'rebase' | 'ff-only';
  };
  readonly ai: {
    readonly llmsTxt: { readonly enabled: boolean; readonly path: RelPath; readonly full: boolean };
  };
}

/** Defaults exactly as in REQUIREMENTS §12 (with `spaces` defaulting to the repo root). */
export const DEFAULT_REPO_CONFIG: RepoConfig = deepFreeze({
  version: 1,
  spaces: [{ name: 'Docs', root: '' }],
  include: ['**/*.md', '**/*.drawio*'],
  exclude: ['**/node_modules/**'],
  pages: {
    folderPageFiles: ['README.md', 'index.md'],
    titleSource: 'frontmatter-h1-filename',
    treeLabel: 'title',
    order: 'alphabetical',
    orderFile: '.order',
    orderKey: 'order',
    templatesDir: '.gitedit/templates',
  },
  assets: {
    strategy: 'page-assets-folder',
    pageAssetsDir: '{pageName}.assets',
    rootAssetsDir: 'assets',
    customPath: '{docsRoot}/_media/{pagePath}',
    fileName: '{slug}.{ext}',
    pasteImageFormat: 'png',
    maxImageWidth: 2000,
    warnSizeKB: 1024,
  },
  diagrams: { defaultFormat: 'drawio.png', exportPage: 0, transparent: false, svgTheme: 'light', border: 0 },
  markdown: { bullet: '-', emphasis: '_', strong: '**', headingStyle: 'atx', lineWrap: 'preserve', frontMatterSchema: '.gitedit/frontmatter.schema.json' },
  git: { protectedBranches: ['main'], branchPrefix: 'docs/', commitTemplate: 'docs: {summary}', pullStrategy: 'rebase' },
  ai: { llmsTxt: { enabled: true, path: 'llms.txt', full: false } },
});

export const REPO_CONFIG_PATH: RelPath = '.gitedit/config.yml';

/** What the diagnostics say about a file of more than {@link MAX_CONFIG_FILE_BYTES}. */
export const CONFIG_FILE_TOO_LARGE = 'The config file is larger than 1 MB, so it is not used; the defaults are used.';

/** Per-user overrides stored in app data (never in the repo). */
export interface UserRepoOverrides {
  /** Docs root chosen with "Only for me" on Setup (FR-REPO-06). */
  readonly docsRoot?: RelPath;
  /** Active space name (FR-REPO-07). */
  readonly space?: string;
  readonly treeLabel?: TreeLabelMode;
}

/** A partial config as read from YAML. */
export type RepoConfigInput = DeepPartial<RepoConfig> & Record<string, unknown>;

export interface ConfigDiagnostic {
  readonly severity: 'info' | 'warning' | 'error';
  /** JSON pointer into the config, e.g. `/assets/strategy`. */
  readonly pointer: string;
  readonly message: string;
  /** 1-based line in `.gitedit/config.yml`, when known. */
  readonly line?: number;
}

export interface ResolvedConfig {
  readonly repo: RepoConfig;
  readonly overrides: UserRepoOverrides;
  /** The effective space (after overrides). */
  readonly space: SpaceConfig;
  readonly treeLabel: TreeLabelMode;
  /** Whether `.gitedit/config.yml` exists. */
  readonly fileExists: boolean;
  readonly diagnostics: readonly ConfigDiagnostic[];
  /**
   * Where the effective docs root comes from (FR-REPO-06): a user override (`local`), `spaces` in the repo config
   * (`shared`), or nothing configured (`default`: the repo root; Setup asks).
   */
  readonly docsRootSource?: 'shared' | 'local' | 'default';
}

// --- validation ----------------------------------------------------------------------------------------------

type Check = (value: unknown, pointer: string, diagnostics: ConfigDiagnostic[]) => { ok: true; value: unknown } | { ok: false };

const oneOf =
  (...allowed: readonly (string | number)[]): Check =>
  (value, pointer, diagnostics) => {
    if (allowed.includes(value as string)) return { ok: true, value };
    diagnostics.push({ severity: 'warning', pointer, message: `Expected one of ${allowed.map((a) => JSON.stringify(a)).join(', ')}; using the default.` });
    return { ok: false };
  };

const nonNegativeInt: Check = (value, pointer, diagnostics) => {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return { ok: true, value };
  diagnostics.push({ severity: 'warning', pointer, message: 'Expected a whole number of 0 or more; using the default.' });
  return { ok: false };
};

const positiveInt: Check = (value, pointer, diagnostics) => {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return { ok: true, value };
  diagnostics.push({ severity: 'warning', pointer, message: 'Expected a whole number greater than 0; using the default.' });
  return { ok: false };
};

const nonEmptyString: Check = (value, pointer, diagnostics) => {
  if (typeof value === 'string' && value.trim() !== '') return { ok: true, value };
  diagnostics.push({ severity: 'warning', pointer, message: 'Expected a non-empty text; using the default.' });
  return { ok: false };
};

/** `text` whole up to `max` characters, else its first `max` and `…` (never half of a pair of surrogates). */
function startOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
}

/**
 * A value of the file as a message names it: a text by its first {@link MAX_CONFIG_QUOTED} characters in quotes, a
 * list or a mapping by what it is, anything else as written. Never the whole of a long value.
 */
function named(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(startOf(value, MAX_CONFIG_QUOTED));
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object' && value !== null) return 'a mapping';
  return String(value);
}

/** `d` with a pointer of at most {@link MAX_CONFIG_SAID} characters: one that ends in a long key of the file ends in `…`. */
function withShortPointer(d: ConfigDiagnostic): ConfigDiagnostic {
  return d.pointer.length <= MAX_CONFIG_SAID ? d : { ...d, pointer: startOf(d.pointer, MAX_CONFIG_SAID) };
}

const relPathValue: Check = (value, pointer, diagnostics) => {
  if (typeof value !== 'string') {
    diagnostics.push({ severity: 'warning', pointer, message: 'Expected a repository-relative path; using the default.' });
    return { ok: false };
  }
  const p = normalizeRoot(value);
  if (p === null) {
    diagnostics.push({
      severity: 'warning',
      pointer,
      message: `"${startOf(value, MAX_CONFIG_QUOTED)}" is not a path inside the repository; using the default.`,
    });
    return { ok: false };
  }
  return { ok: true, value: p };
};

/** What is said at the first entry of a list that is over {@link MAX_CONFIG_LIST_ENTRIES}. */
const LIST_TOO_LONG = `Only the first ${MAX_CONFIG_LIST_ENTRIES.toLocaleString('en-US')} entries of this list are used; this one and those after it are left out.`;

/** A list of texts, the first {@link MAX_CONFIG_LIST_ENTRIES} of them; `entry` is called for each one that is used. */
const stringListOf =
  (entry?: (value: string, pointer: string, diagnostics: ConfigDiagnostic[]) => void): Check =>
  (value, pointer, diagnostics) => {
    if (!Array.isArray(value)) {
      diagnostics.push({ severity: 'warning', pointer, message: 'Expected a list; using the default.' });
      return { ok: false };
    }
    const out: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const v: unknown = value[i];
      if (i >= MAX_CONFIG_LIST_ENTRIES) {
        diagnostics.push({ severity: 'warning', pointer: `${pointer}/${i}`, message: LIST_TOO_LONG });
        break;
      }
      if (typeof v === 'string' && v !== '') {
        out.push(v);
        entry?.(v, `${pointer}/${i}`, diagnostics);
      } else diagnostics.push({ severity: 'warning', pointer: `${pointer}/${i}`, message: 'Expected a text entry; it is ignored.' });
    }
    return { ok: true, value: out };
  };

const stringList = stringListOf();

/**
 * A list of globs (`include`, `exclude`; `compileGlob` of `@gitedit/platform` has the rules). One that is not read the
 * way its writer may expect (too long, round brackets as a group, a `\` before a letter) stays in the list and is said
 * to be one.
 */
const globList = stringListOf((glob, pointer, diagnostics) => {
  const warning = globWarning(glob);
  if (warning) diagnostics.push({ severity: 'warning', pointer, message: warning });
});

const lineWrap: Check = (value, pointer, diagnostics) => {
  if (value === 'preserve' || value === 'none') return { ok: true, value };
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return { ok: true, value };
  if (typeof value === 'string' && /^\d+$/.test(value) && Number(value) > 0) return { ok: true, value: Number(value) };
  diagnostics.push({ severity: 'warning', pointer, message: 'Expected "preserve", "none" or a column number; using the default.' });
  return { ok: false };
};

const spacesCheck: Check = (value, pointer, diagnostics) => {
  if (!Array.isArray(value)) {
    diagnostics.push({ severity: 'warning', pointer, message: 'Expected a list of spaces ({ name, root }); using the repository root.' });
    return { ok: false };
  }
  const out: SpaceConfig[] = [];
  const names = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const entry: unknown = value[i];
    const p = `${pointer}/${i}`;
    if (i >= MAX_CONFIG_LIST_ENTRIES) {
      diagnostics.push({ severity: 'warning', pointer: p, message: LIST_TOO_LONG });
      break;
    }
    // `- docs` is accepted as a shorthand for `{ name: docs, root: docs }`.
    const raw = typeof entry === 'string' ? { root: entry } : entry;
    if (!isPlainObject(raw)) {
      diagnostics.push({ severity: 'warning', pointer: p, message: 'Expected a space with "name" and "root"; it is ignored.' });
      continue;
    }
    const rootIn = raw['root'] ?? '';
    const root = typeof rootIn === 'string' ? normalizeRoot(rootIn) : null;
    if (root === null) {
      diagnostics.push({
        severity: 'warning',
        pointer: `${p}/root`,
        message: `The docs root ${named(rootIn)} is not a folder inside the repository; the space is ignored.`,
      });
      continue;
    }
    let name = raw['name'];
    if (typeof name !== 'string' || name.trim() === '') {
      if (name !== undefined) diagnostics.push({ severity: 'warning', pointer: `${p}/name`, message: 'Expected a space name; using the folder name.' });
      name = root === '' ? 'Docs' : (root.split('/').pop() ?? root);
    }
    const n = (name as string).trim();
    if (names.has(n)) {
      diagnostics.push({
        severity: 'warning',
        pointer: `${p}/name`,
        message: `Space "${startOf(n, MAX_CONFIG_QUOTED)}" is defined twice; the second one is ignored.`,
      });
      continue;
    }
    names.add(n);
    for (const k of Object.keys(raw)) {
      if (k !== 'name' && k !== 'root') diagnostics.push({ severity: 'info', pointer: `${p}/${k}`, message: 'Unknown key (ignored).' });
    }
    out.push({ name: n, root });
  }
  if (out.length === 0) {
    diagnostics.push({ severity: 'warning', pointer, message: 'No valid space is defined; using the repository root.' });
    return { ok: false };
  }
  return { ok: true, value: out };
};

const versionCheck: Check = (value, pointer, diagnostics) => {
  if (value === 1) return { ok: true, value: 1 };
  diagnostics.push({ severity: 'warning', pointer, message: `Unsupported config version ${named(value)}; reading it as version 1.` });
  return { ok: true, value: 1 };
};

/** Value checks by JSON pointer (every key of REQUIREMENTS §12). Keys without an entry are type-checked only. */
const CHECKS: Readonly<Record<string, Check>> = {
  '/version': versionCheck,
  '/spaces': spacesCheck,
  '/include': globList,
  '/exclude': globList,
  '/pages/folderPageFiles': stringList,
  '/pages/titleSource': oneOf('frontmatter-h1-filename', 'h1-filename', 'filename'),
  '/pages/treeLabel': oneOf('title', 'filename'),
  '/pages/order': oneOf('alphabetical', 'frontmatter', 'orderFile'),
  '/pages/orderFile': nonEmptyString,
  '/pages/orderKey': nonEmptyString,
  '/pages/templatesDir': relPathValue,
  '/assets/strategy': oneOf('same-folder', 'page-assets-folder', 'folder-assets', 'root-assets', 'root-assets-mirrored', 'custom'),
  '/assets/pageAssetsDir': nonEmptyString,
  '/assets/rootAssetsDir': nonEmptyString,
  '/assets/customPath': nonEmptyString,
  '/assets/fileName': nonEmptyString,
  '/assets/pasteImageFormat': oneOf('png', 'webp', 'keep'),
  '/assets/maxImageWidth': positiveInt,
  '/assets/warnSizeKB': nonNegativeInt,
  '/diagrams/defaultFormat': oneOf('drawio', 'drawio.svg', 'drawio.png'),
  '/diagrams/exportPage': nonNegativeInt,
  '/diagrams/svgTheme': oneOf('light', 'dark', 'auto'),
  '/diagrams/border': nonNegativeInt,
  '/markdown/bullet': oneOf('-', '*', '+'),
  '/markdown/emphasis': oneOf('_', '*'),
  '/markdown/strong': oneOf('**', '__'),
  '/markdown/headingStyle': oneOf('atx', 'setext'),
  '/markdown/lineWrap': lineWrap,
  '/markdown/frontMatterSchema': relPathValue,
  '/git/protectedBranches': stringList,
  '/git/pullStrategy': oneOf('merge', 'rebase', 'ff-only'),
  '/ai/llmsTxt/path': relPathValue,
};

/**
 * Merges a partial config over the defaults. Objects merge key by key; arrays and scalars replace. Invalid values
 * are dropped with a `warning` diagnostic (the default stays); unknown keys are kept with an `info` diagnostic: the
 * first {@link MAX_CONFIG_NOTES} of them, then one that says how many are not listed. A diagnostic repeats at most
 * {@link MAX_CONFIG_QUOTED} characters of a value in its message and {@link MAX_CONFIG_SAID} of a key in its pointer.
 */
export function mergeWithDefaults(input: RepoConfigInput | null | undefined): { config: RepoConfig; diagnostics: ConfigDiagnostic[] } {
  const { config, diagnostics } = merged(input);
  return { config, diagnostics: diagnostics.map(withShortPointer) };
}

/** {@link mergeWithDefaults} with every pointer whole: {@link withLine} finds the line of a key by it. */
function merged(input: RepoConfigInput | null | undefined): { config: RepoConfig; diagnostics: ConfigDiagnostic[] } {
  const diagnostics: ConfigDiagnostic[] = [];
  const merge = (base: unknown, over: unknown, pointer: string): unknown => {
    if (over === undefined) return base;
    const check = CHECKS[pointer];
    if (check) {
      const r = check(over, pointer, diagnostics);
      return r.ok ? r.value : base;
    }
    if (isPlainObject(base)) {
      if (over === null) return base; // `pages:` with nothing below it
      if (!isPlainObject(over)) {
        diagnostics.push({ severity: 'warning', pointer, message: 'Expected a mapping; using the default.' });
        return base;
      }
      const out: Record<string, unknown> = { ...base };
      for (const [k, v] of Object.entries(over)) {
        if (!(k in base)) {
          out[k] = v;
          diagnostics.push({ severity: 'info', pointer: `${pointer}/${k}`, message: 'Unknown key (kept).' });
        } else out[k] = merge((base as Record<string, unknown>)[k], v, `${pointer}/${k}`);
      }
      return out;
    }
    if (Array.isArray(base)) {
      if (!Array.isArray(over)) {
        diagnostics.push({ severity: 'warning', pointer, message: 'Expected a list; using the default.' });
        return base;
      }
      return over;
    }
    if (over === null) {
      diagnostics.push({ severity: 'warning', pointer, message: 'No value given; using the default.' });
      return base;
    }
    if (typeof base !== typeof over) {
      diagnostics.push({ severity: 'warning', pointer, message: `Expected a ${typeof base}; using the default.` });
      return base;
    }
    return over;
  };
  const config = merge(DEFAULT_REPO_CONFIG, input ?? {}, '') as RepoConfig;
  // The patterns of `include` and `exclude` together, in the order the file filter compiles them: the first one that
  // is over the limit is said, with the ones after it.
  const budget = globBudget();
  for (const key of ['include', 'exclude'] as const) {
    const over = compileGlobs(config[key], budget).overBudget[0];
    if (over === undefined) continue;
    diagnostics.push({ severity: 'warning', pointer: `/${key}/${writtenIndex(input?.[key], over)}`, message: GLOB_OVER_BUDGET });
    break;
  }
  return { config, diagnostics: listed(diagnostics) };
}

/**
 * `diagnostics` with the first {@link MAX_CONFIG_NOTES} of its notes (`info`: a key that no setting has) and one more
 * that says how many are left out; the same list when none is. Errors and warnings all stay: the settings and the
 * limits of their lists bound their number, while a file can have a key for every ten of its bytes.
 */
function listed(diagnostics: ConfigDiagnostic[]): ConfigDiagnostic[] {
  if (diagnostics.length <= MAX_CONFIG_NOTES) return diagnostics;
  const out: ConfigDiagnostic[] = [];
  let notes = 0;
  for (const d of diagnostics) {
    if (d.severity !== 'info' || ++notes <= MAX_CONFIG_NOTES) out.push(d);
  }
  const more = notes - MAX_CONFIG_NOTES;
  if (more > 0) {
    const message = `${more.toLocaleString('en-US')} more ${more === 1 ? 'note' : 'notes'} of this file ${more === 1 ? 'is' : 'are'} not listed.`;
    out.push({ severity: 'info', pointer: '', message });
  }
  return out;
}

/** Where the entry `used` of a list of texts stands in the list as written: the entries that are no texts are not used. */
function writtenIndex(written: unknown, used: number): number {
  if (!Array.isArray(written)) return used;
  let seen = 0;
  for (let i = 0; i < written.length; i++) {
    const v: unknown = written[i];
    if (typeof v === 'string' && v !== '' && seen++ === used) return i;
  }
  return used;
}

/** Resolves repo config + user overrides into the effective config (REQUIREMENTS §12 layering). */
export function resolveConfig(input: RepoConfigInput | null | undefined, overrides: UserRepoOverrides = {}, fileExists = input != null): ResolvedConfig {
  const { config, diagnostics } = mergeWithDefaults(input);
  return layer(config, overrides, fileExists, diagnostics, hasSpaces(input));
}

function layer(
  config: RepoConfig,
  overrides: UserRepoOverrides,
  fileExists: boolean,
  diagnostics: readonly ConfigDiagnostic[],
  sharedSpaces: boolean,
): ResolvedConfig {
  let space = config.spaces.find((s) => s.name === overrides.space) ?? config.spaces[0] ?? { name: 'Docs', root: '' };
  let docsRootSource: 'shared' | 'local' | 'default' = sharedSpaces ? 'shared' : 'default';
  if (overrides.docsRoot !== undefined) {
    const root = normalizeRoot(overrides.docsRoot);
    if (root !== null) {
      space = { name: space.name, root };
      docsRootSource = 'local';
    }
  }
  return { repo: config, overrides, space, treeLabel: overrides.treeLabel ?? config.pages.treeLabel, fileExists, diagnostics, docsRootSource };
}

function hasSpaces(input: RepoConfigInput | null | undefined): boolean {
  return isPlainObject(input) && Array.isArray(input['spaces']) && input['spaces'].length > 0;
}

/**
 * Parses `.gitedit/config.yml` text (yaml, never evaluated) and validates it. Syntax errors give an `error`
 * diagnostic each (the first {@link MAX_CONFIG_YAML_ERRORS}, then one line for the rest) and `input: null` (the
 * defaults apply); invalid values give `warning`s with line numbers. A text of more than
 * {@link MAX_CONFIG_FILE_BYTES} is not parsed: one `error` diagnostic and `input: null`.
 *
 * How much the file can make be said is bounded (R3-16), in number and in length. In number: the reader ends at the
 * YAML error after its hundredth with one that says so (`The file has more than 100 YAML errors and is not read to
 * its end`), it makes a hundred YAML warnings and one that says there are more, {@link mergeWithDefaults} hands out
 * a hundred notes, and the settings and {@link MAX_CONFIG_LIST_ENTRIES} bound the warnings about values. In length:
 * a message quotes the first {@link MAX_CONFIG_QUOTED} characters of a value and names a list or a mapping by what
 * it is, and a line of the YAML reader and a pointer have at most {@link MAX_CONFIG_SAID} characters. (The config
 * itself keeps the value of a key that no setting has, and a value that the file names in a hundred places goes to
 * the window once for each: up to a hundred times the file, which `MAX_YAML_ALIASES` bounds. A key that is a list
 * or a mapping is kept under the text the YAML library prints for it: up to about ten times the key in the file
 * (four levels of keys, 10 million characters for a megabyte), to which the reader's count of the directives lets a
 * `%TAG` line add about a million more. Without that count the handle was written out for every tag in such a key,
 * 508 MB for a megabyte, R3-17.)
 */
export function parseRepoConfig(text: string): { input: RepoConfigInput | null; diagnostics: ConfigDiagnostic[] } {
  if (configFileTooLarge(text)) return { input: null, diagnostics: [{ severity: 'error', pointer: '', message: CONFIG_FILE_TOO_LARGE }] };
  const lineCounter = new LineCounter();
  let doc: Document.Parsed;
  try {
    doc = parseConfigYaml(text, { lineCounter, prettyErrors: false });
  } catch (cause) {
    // A guard that no text is known to reach: the reader hands every problem of a text out as an error of the document.
    return {
      input: null,
      diagnostics: [{ severity: 'error', pointer: '', message: `The config file could not be read: ${startOf(String(cause), MAX_CONFIG_SAID)}` }],
    };
  }
  const diagnostics: ConfigDiagnostic[] = [];
  // One error over the limit is listed itself and not counted in a line of its own: it is the reader's last one, which
  // says that the file was not read to its end. (More than one over it are keys written twice next to other errors.)
  const all = doc.errors.length <= MAX_CONFIG_YAML_ERRORS + 1;
  for (const e of all ? doc.errors : doc.errors.slice(0, MAX_CONFIG_YAML_ERRORS)) {
    diagnostics.push({
      severity: 'error',
      pointer: '',
      message: `YAML error: ${firstLine(e.message)} The defaults are used.`,
      line: lineCounter.linePos(e.pos[0]).line,
    });
  }
  if (!all) {
    const more = doc.errors.length - MAX_CONFIG_YAML_ERRORS;
    diagnostics.push({
      severity: 'error',
      pointer: '',
      message: `${more.toLocaleString('en-US')} more YAML errors of this file are not listed.`,
    });
  }
  if (doc.errors.length) return { input: null, diagnostics };
  for (const w of doc.warnings) {
    diagnostics.push({ severity: 'warning', pointer: '', message: `YAML warning: ${firstLine(w.message)}`, line: lineCounter.linePos(w.pos[0]).line });
  }
  const made = configYamlValue(doc);
  if (!made.ok) {
    const { message, pos } = made.problem;
    const at = pos ? { line: lineCounter.linePos(pos[0]).line } : {};
    diagnostics.push({ severity: 'error', pointer: '', message: `The config file could not be read: ${firstLine(message)} The defaults are used.`, ...at });
    return { input: null, diagnostics };
  }
  const value: unknown = made.value;
  if (value === null || value === undefined) return { input: {}, diagnostics };
  if (!isPlainObject(value)) {
    diagnostics.push({ severity: 'error', pointer: '', message: 'The config file must be a mapping of settings; the defaults are used.', line: 1 });
    return { input: null, diagnostics };
  }
  const input = value as RepoConfigInput;
  for (const d of merged(input).diagnostics) diagnostics.push(withShortPointer(withLine(d, doc, lineCounter)));
  return { input, diagnostics };
}

/**
 * Reads the effective config from the file text (`null` when `.gitedit/config.yml` does not exist) and the user
 * overrides. Diagnostics carry line numbers. This is what the workspace uses on open and on reload.
 */
export function resolveConfigText(text: string | null, overrides: UserRepoOverrides = {}): ResolvedConfig {
  if (text === null) return resolveConfig(null, overrides, false);
  const { input, diagnostics } = parseRepoConfig(text);
  const { config } = merged(input);
  return layer(config, overrides, true, diagnostics, hasSpaces(input));
}

/**
 * The effective config for a `.gitedit/config.yml` of more than {@link MAX_CONFIG_FILE_BYTES}, which was not read:
 * the defaults and the user overrides, with the diagnostic that says so.
 */
export function resolveOversizedConfig(overrides: UserRepoOverrides = {}): ResolvedConfig {
  return layer(DEFAULT_REPO_CONFIG, overrides, true, [{ severity: 'error', pointer: '', message: CONFIG_FILE_TOO_LARGE }], false);
}

/** `CONFIG_INVALID` for a change to a config of more than {@link MAX_CONFIG_FILE_BYTES}: nothing is overwritten. */
export function configTooLargeToChange(): GitEditError {
  return new GitEditError('CONFIG_INVALID', `${REPO_CONFIG_PATH} is larger than 1 MB, so it is not used; make it smaller before changing this setting.`, {
    details: { path: REPO_CONFIG_PATH },
  });
}

/**
 * Minimal edit that sets `spaces` in an existing config text (or creates the file content when `text` is
 * `null`), keeping every other byte. Used by Setup "For everyone" (FR-REPO-06). Throws `CONFIG_INVALID` when the
 * existing text is not a valid YAML mapping or is too large to be used (the user has to fix it first; nothing is
 * overwritten).
 */
export function setSpacesInConfigText(text: string | null, spaces: readonly SpaceConfig[]): string {
  const clean = spaces.map((s) => {
    const root = normalizeRoot(s.root);
    if (root === null) throw new GitEditError('INVALID_ARGUMENT', `"${s.root}" is not a folder inside the repository.`, { details: { root: s.root } });
    return { name: s.name, root };
  });
  if (clean.length === 0) throw new GitEditError('INVALID_ARGUMENT', 'At least one space is needed.');
  const blockLines = (indent: string) => {
    const lines: string[] = [];
    clean.forEach((s, i) => {
      lines.push(`${i === 0 ? '' : indent}- name: ${scalar(s.name)}`);
      lines.push(`${indent}  root: ${scalar(s.root)}`);
    });
    return lines;
  };
  if (text === null || text.trim() === '') {
    const prefix = text ?? '';
    return `${prefix}version: 1\n\nspaces:\n  ${blockLines('  ').join('\n')}\n`;
  }
  if (configFileTooLarge(text)) throw configTooLargeToChange();
  const doc = parseConfigYaml(text, { keepSourceTokens: true });
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) {
    throw new GitEditError('CONFIG_INVALID', `${REPO_CONFIG_PATH} is not valid YAML; fix it before changing the docs root.`, {
      details: { path: REPO_CONFIG_PATH },
    });
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const map = doc.contents;
  const pair = map ? pairWithKey(map, 'spaces') : undefined;
  if (pair && pair.value && (isSeq(pair.value) || isScalar(pair.value) || isMap(pair.value)) && pair.value.range) {
    const [start, end] = pair.value.range;
    const isBlockSeq = isSeq(pair.value) && !pair.value.flow;
    let replacement: string;
    if (isBlockSeq) {
      const col = start - (text.lastIndexOf('\n', start - 1) + 1);
      const indent = ' '.repeat(Math.max(col, 0));
      const original = text.slice(start, end);
      replacement = blockLines(indent).join(eol) + (/\r?\n$/.test(original) ? eol : '');
    } else {
      replacement = `[${clean.map((s) => `{ name: ${scalar(s.name)}, root: ${scalar(s.root)} }`).join(', ')}]`;
    }
    return text.slice(0, start) + replacement + text.slice(end);
  }
  if (pair && pair.key && isScalar(pair.key) && pair.key.range) {
    // `spaces:` with no value: insert the block after the key's line.
    const lineEnd = lineEndAt(text, pair.key.range[1]);
    return `${text.slice(0, lineEnd)}${eol}  ${blockLines('  ').join(eol)}${text.slice(lineEnd)}`;
  }
  const block = `spaces:${eol}  ${blockLines('  ').join(eol)}${eol}`;
  const version = map ? pairWithKey(map, 'version') : undefined;
  const versionEnd = version?.value && isScalar(version.value) && version.value.range ? version.value.range[1] : null;
  if (versionEnd !== null) {
    const lineEnd = lineEndAt(text, versionEnd);
    const nlLen = text.startsWith('\r\n', lineEnd) ? 2 : text.startsWith('\n', lineEnd) ? 1 : 0;
    const insertAt = lineEnd + nlLen;
    const after = text.slice(insertAt);
    return `${text.slice(0, insertAt)}${nlLen ? '' : eol}${eol}${block}${after.length && !after.startsWith(eol) ? eol : ''}${after}`;
  }
  // No `version` key: insert before the first top-level key (after leading comments).
  const firstKey = map?.items[0]?.key;
  const at = firstKey && isScalar(firstKey) && firstKey.range ? text.lastIndexOf('\n', firstKey.range[0] - 1) + 1 : text.length;
  const needsNl = at === text.length && !text.endsWith('\n');
  return `${text.slice(0, at)}${needsNl ? eol : ''}${block}${at < text.length ? eol : ''}${text.slice(at)}`;
}

// --- helpers ---------------------------------------------------------------------------------------------------

function scalar(v: string): string {
  return stringify(v).trimEnd();
}

function lineEndAt(text: string, offset: number): number {
  const i = text.indexOf('\n', offset);
  if (i < 0) return text.length;
  return i > 0 && text[i - 1] === '\r' ? i - 1 : i;
}

/** `d` with the line of the node it is about: its key, or the nearest node above it that the file has. */
function withLine(d: ConfigDiagnostic, doc: Document.Parsed, lc: LineCounter): ConfigDiagnostic {
  const path = d.pointer
    .split('/')
    .slice(1)
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
  for (let n = path.length; n > 0; n--) {
    const node = nodeAt(doc, path, n) as { range?: readonly number[] | null } | undefined;
    const pair = n === path.length ? findPairKey(doc, path) : null;
    const offset = pair ?? node?.range?.[0];
    if (offset !== undefined) return { ...d, line: lc.linePos(offset).line };
  }
  return d;
}

/**
 * The node at the first `length` steps of `path`, as `doc.getIn` finds it, but with the index of each mapping's keys
 * (`pairWithKey`): one step costs the same in a mapping of a hundred thousand keys as in one of ten.
 */
function nodeAt(doc: Document.Parsed, path: readonly (string | number)[], length: number): unknown {
  let node: unknown = doc.contents;
  for (let i = 0; i < length; i++) {
    const step = path[i]!;
    if (isMap(node)) node = pairWithKey(node, step)?.value;
    else if (isSeq(node)) node = typeof step === 'number' ? node.items[step] : undefined;
    else return undefined;
  }
  return node ?? undefined;
}

function findPairKey(doc: Document.Parsed, path: readonly (string | number)[]): number | null {
  const parent = nodeAt(doc, path, path.length - 1);
  if (!isMap(parent)) return null;
  const pair = pairWithKey(parent, path[path.length - 1]);
  return pair && isScalar(pair.key) && pair.key.range ? pair.key.range[0] : null;
}

/** The first line of what the YAML reader says, as a sentence: its first {@link MAX_CONFIG_SAID} characters. */
function firstLine(s: string): string {
  const end = s.indexOf('\n');
  const line = startOf(end < 0 ? s : s.slice(0, end), MAX_CONFIG_SAID);
  return /[.!?…]$/.test(line) ? line : `${line}.`;
}

type DeepPartial<T> = { -readonly [K in keyof T]?: T[K] extends readonly (infer U)[] ? readonly U[] : T[K] extends object ? DeepPartial<T[K]> : T[K] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepFreeze<T>(o: T): T {
  if (typeof o === 'object' && o !== null) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}
