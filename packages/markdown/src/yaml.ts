import {
  YAMLParseError,
  isAlias,
  isCollection,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseAllDocuments,
  parseDocument,
  type Document,
  type DocumentOptions,
  type Pair,
  type ParseOptions,
  type SchemaOptions,
  type ToJSOptions,
  type YAMLError,
  type YAMLMap,
} from 'yaml';

/**
 * YAML of a repository's own files (a page's front matter, a `yaml` example in a page, `.gitedit/config.yml`), read
 * in time that grows with the size of the text and not with its square (R3-14; first written for the config file,
 * P4 of the review of the round 3 fixes). Such a text is somebody else's and is read without being asked: the page
 * tree reads the front matter of every page of a repository when it opens. Two things in the `yaml` library took
 * the square of what a text can hold:
 *
 * - The parser's check for a key written twice holds every key against all keys before it (`uniqueKeys`): the
 *   12,000 short keys that fit into 64 KB took a second, 30,000 keys 7 s, a megabyte of keys minutes. It is off
 *   here; {@link checkYamlDocument} makes the same check with one index per mapping and reports the same error
 *   (`DUPLICATE_KEY`, 'Map keys must be unique', at the key).
 * - Turning a document into values walks the list of anchors and aliases for every alias (`*name`): 35 s for a
 *   megabyte of them. A document with more than {@link MAX_YAML_ALIASES} aliases is an error (`RESOURCE_EXHAUSTION`).
 *
 * Looking a key up (`doc.getIn`) walks the keys of its mapping as well; {@link pairWithKey} reads the index.
 */

/** The most aliases (`*name`) one YAML document may have. Front matter and a config have no use for them; a few do no harm. */
export const MAX_YAML_ALIASES = 100;

/** The options of the `yaml` library's `parseDocument`. `uniqueKeys` is always off: the check is made here. */
export type YamlParseOptions = ParseOptions & DocumentOptions & SchemaOptions;

/** What {@link checkYamlDocument} checks beside the keys. */
export interface YamlCheckOptions {
  /** What the text is, for the message about too many aliases (`The front matter has more than 100 aliases (*name)`). */
  readonly subject?: string;
  /**
   * The most aliases the document may have (default {@link MAX_YAML_ALIASES}). `Infinity` for a document that is
   * never turned into values (`toJS`), where aliases cost nothing.
   */
  readonly maxAliases?: number;
}

/** The checks for a page's front matter: the message about too many aliases names it. */
export const FRONT_MATTER_YAML: YamlCheckOptions = { subject: 'The front matter' };

type KeyIndex = Map<unknown, Pair>;

const keyIndexes = new WeakMap<YAMLMap, KeyIndex>();
/** The errors {@link checkYamlDocument} added to a document, in the order of the text. */
const addedErrors = new WeakMap<object, readonly YAMLError[]>();
/**
 * For an added error about a key written twice: how far the parser has read when it raises that error, and whether
 * the key is one of a flow mapping (`{a: 1, a: 2}`). The parser raises it after the key in a block mapping and after
 * the key's value in a flow mapping.
 */
interface Raised {
  /** The parser's own errors that start behind this offset are raised later. */
  readonly read: number;
  readonly flow: boolean;
}
const raised = new WeakMap<YAMLError, Raised>();

/** The pairs of `map` by the value of their scalar key, the first pair for each value; the keys written twice. */
function indexKeys(map: YAMLMap): { readonly index: KeyIndex; readonly twice: readonly Pair[] } {
  const index: KeyIndex = new Map();
  const twice: Pair[] = [];
  for (const pair of map.items) {
    // The parser holds two keys to be the same when both are scalars with `===` values: a mapping or a sequence as
    // a key, or an alias, is never the same as another one.
    if (!isScalar(pair.key)) continue;
    const value: unknown = pair.key.value;
    // `===`, as in the parser: a `.nan` is never the same as another one (a `Map` would say it is).
    if (value !== value) continue;
    if (index.has(value)) twice.push(pair);
    else index.set(value, pair);
  }
  keyIndexes.set(map, index);
  return { index, twice };
}

/**
 * The pair of `map` whose scalar key has the value `key`: the first one, as `map.get(key)` finds it, in one step
 * however many keys the mapping has.
 */
export function pairWithKey(map: YAMLMap, key: unknown): Pair | undefined {
  return (keyIndexes.get(map) ?? indexKeys(map).index).get(key);
}

const rangeOf = (node: unknown): readonly number[] | null | undefined => (node as { range?: readonly number[] | null } | null)?.range;
const startOf = (node: unknown): number => rangeOf(node)?.[0] ?? 0;

/**
 * Makes the checks a document parsed with `uniqueKeys: false` still needs, in one walk: a key written twice in one
 * mapping is the parser's own error `DUPLICATE_KEY` at that key, and more aliases than `maxAliases` are an error
 * `RESOURCE_EXHAUSTION` at the first of them. Both are added to `doc.errors`, after the parser's own errors and in
 * the order of the text. {@link firstYamlError} gives the error the parser would have raised first. Returns `doc`.
 *
 * The place of a key written twice is the start of the key. The parser's own place is the same but for a key after
 * one without a value (`a:` and then `a: 1` on the next line), where it names the line break before the key.
 */
export function checkYamlDocument<T extends Document.Parsed>(doc: T, options: YamlCheckOptions = {}): T {
  const maxAliases = options.maxAliases ?? MAX_YAML_ALIASES;
  const twice: ({ readonly at: number } & Raised)[] = [];
  let aliases = 0;
  let firstAlias = Infinity;
  // Not recursive: the parser limits how deep a document goes, this walk does not depend on it.
  const todo: unknown[] = [doc.contents];
  while (todo.length > 0) {
    const node = todo.pop();
    if (isAlias(node)) {
      aliases++;
      firstAlias = Math.min(firstAlias, startOf(node));
    } else if (isPair(node)) {
      todo.push(node.key, node.value);
    } else if (isMap(node)) {
      const flow = node.flow === true;
      for (const pair of indexKeys(node).twice) {
        const at = startOf(pair.key);
        const keyEnd = rangeOf(pair.key)?.[1] ?? at;
        const valueEnd = flow ? rangeOf(pair.value)?.[1] : undefined;
        // An error at the very end of a flow mapping's value was raised inside the value when that is a collection
        // (its missing `]`), and after it when it is a scalar (the missing `}` of the mapping).
        const read = valueEnd === undefined ? keyEnd : isCollection(pair.value) ? valueEnd : Math.max(keyEnd, valueEnd - 1);
        twice.push({ at, read, flow });
      }
      for (const pair of node.items) todo.push(pair);
    } else if (isSeq(node)) {
      for (const item of node.items) todo.push(item);
    }
  }
  const added: YAMLError[] = [];
  for (const { at, read, flow } of twice.sort((a, b) => a.at - b.at)) {
    const error = new YAMLParseError([at, at + 1], 'DUPLICATE_KEY', 'Map keys must be unique');
    raised.set(error, { read, flow });
    added.push(error);
  }
  if (aliases > maxAliases) {
    const subject = options.subject ?? 'The YAML text';
    added.push(new YAMLParseError([firstAlias, firstAlias + 1], 'RESOURCE_EXHAUSTION', `${subject} has more than ${maxAliases} aliases (*name)`));
  }
  if (added.length > 0) {
    // One by one: a text can have more keys written twice than a call takes arguments.
    for (const error of added) doc.errors.push(error);
    addedErrors.set(doc, added);
  }
  return doc;
}

/** The parser's errors about a whole key or value, raised once it has read all of it: after an error about a key inside. */
const RAISED_AFTER_ITS_RANGE: ReadonlySet<string> = new Set(['MISSING_CHAR', 'KEY_OVER_1024_CHARS', 'BLOCK_IN_FLOW']);

/**
 * The error of a checked document that a reader is told about: the one `yaml.parse` would throw. That is the parser's
 * first error, or an error about a key written twice that the parser would have raised before it: the parser raises
 * that one once it has read the key (and, in a flow mapping, its value), so it comes first when the parser's own
 * first error stands behind that. Too many aliases are named when nothing else is wrong. `undefined` for a document
 * without errors.
 *
 * For a text whose only mistakes are keys written twice, and for a text without one, this is the parser's own
 * answer. With a doubled key next to another mistake it is the parser's answer nearly always: the parser raises a
 * few errors late about an earlier place, and then this may name the other one of the two. Either way the text is
 * refused.
 */
export function firstYamlError(doc: Document.Parsed): YAMLError | undefined {
  const added = addedErrors.get(doc) ?? [];
  const own = doc.errors.length > added.length ? doc.errors[0] : undefined;
  const late = own !== undefined && RAISED_AFTER_ITS_RANGE.has(own.code);
  let first: YAMLError | undefined;
  let firstRead = Infinity;
  for (const e of added) {
    const key = raised.get(e);
    if (!key) continue;
    const at = e.pos[0];
    // Of two doubled keys, the parser raises the one first that it has read first: `{a: 1, a: {b: 1, b: 2}}` names `b`.
    if (key.read >= firstRead) continue;
    if (own !== undefined) {
      const [from, to] = own.pos;
      // The same place for both: a missing comma before the key of a flow mapping comes first, a key of a block
      // mapping without its value comes after.
      const before = key.read < from || (late && ((from < at && at < to) || (from === at && !key.flow)));
      if (!before) continue;
    }
    first = e;
    firstRead = key.read;
  }
  return first ?? own ?? added[0];
}

/**
 * The library's `parseDocument` for a text of a repository, in time that grows with the text: `uniqueKeys` is off and
 * {@link checkYamlDocument} has run, so `errors` holds a key written twice and too many aliases as well. Pass
 * `prettyErrors: false` (the added errors are never rewritten with line and column).
 */
export function parseYamlDocument(text: string, options: YamlParseOptions = {}, check: YamlCheckOptions = {}): Document.Parsed {
  return checkYamlDocument(parseDocument(text, { ...options, uniqueKeys: false }), check);
}

/** The library's `parseAllDocuments` in the same way: every document of a stream, each checked. */
export function parseYamlDocuments(text: string, options: YamlParseOptions = {}, check: YamlCheckOptions = {}): Document.Parsed[] {
  const docs = parseAllDocuments(text, { ...options, uniqueKeys: false });
  const out: Document.Parsed[] = [];
  for (const doc of docs) out.push(checkYamlDocument(doc, check));
  return out;
}

/**
 * The library's `parse` for a text of a repository: the value of the one document, or throws its first error
 * ({@link firstYamlError}; a `YAMLParseError` without line and column in its message) or what `toJS` throws (an alias
 * used too often for `maxAliasCount`). Warnings are not logged.
 */
export function parseYamlValue(text: string, options: YamlParseOptions & ToJSOptions = {}, check: YamlCheckOptions = {}): unknown {
  const doc = parseYamlDocument(text, { prettyErrors: false, logLevel: 'error', ...options }, check);
  const error = firstYamlError(doc);
  if (error) throw error;
  return doc.toJS(options);
}
