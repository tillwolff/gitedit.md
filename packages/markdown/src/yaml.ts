import {
  Composer,
  Lexer,
  Parser,
  YAMLParseError,
  isAlias,
  isCollection,
  isMap,
  isPair,
  isScalar,
  isSeq,
  type CST,
  type Document,
  type DocumentOptions,
  type ErrorCode,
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
 * tree reads the front matter of every page of a repository when it opens. Eight things in the `yaml` library took
 * the square of what a text can hold, or more, or ended the program:
 *
 * - The parser's check for a key written twice holds every key against all keys before it (`uniqueKeys`): the
 *   12,000 short keys that fit into 64 KB took a second, 30,000 keys 7 s, a megabyte of keys minutes. It is off
 *   here; {@link checkYamlDocument} makes the same check with one index per mapping and reports the same error
 *   (`DUPLICATE_KEY`, 'Map keys must be unique', at the key).
 * - Turning a document into values walks the list of anchors and aliases for every alias (`*name`): 35 s for a
 *   megabyte of them. A document with more than {@link MAX_YAML_ALIASES} aliases is an error (`RESOURCE_EXHAUSTION`).
 * - Its guard against aliases that multiply (`maxAliasCount`) walks the whole document for every alias inside an
 *   anchored value: 100 aliases, half of them inside 50 nested anchored sequences, took 6 s for 64 KB. The values are
 *   made with that guard off; {@link yamlDocumentValue} makes the same count in one walk before, and refuses an
 *   alias inside the value it stands for (a value that contains itself), which the library hands out.
 * - The tags `!!omap`, `!!set` and `!!pairs` are resolved in every schema, `!!omap` by holding every key against
 *   all keys before it again (256 KB: 2.6 s), and a `%YAML 1.1` line selects the schema in which `<<` copies a
 *   mapping for every alias. Every text is read as plain YAML 1.2 ({@link REPOSITORY_YAML}): such a tag is a warning
 *   and its value the sequence or mapping as written.
 * - A key that is itself a mapping or a sequence (`? [a, b]`, `{a: 1}: x`) becomes the name of a property, for
 *   which the library prints it as YAML text: the whole key, again for every such key inside it, and with a list of
 *   every anchor (`&name`) before it. Keys inside keys 300 deep (`? ? ? … a`, 600 characters) took 2 s, 500 deep
 *   17 s and a kilobyte more than a minute; a quarter megabyte of `&a [b]: 1` lines 3 s. When values are made, such
 *   a key may have {@link MAX_YAML_KEY_LEVELS} levels of mappings and sequences and {@link MAX_YAML_ALIASES} anchors
 *   before it; more is an error (`RESOURCE_EXHAUSTION`).
 * - The library builds a document by calling itself for every mapping or sequence inside another one, and so does
 *   its token parser when it closes them. Thousands of levels (`[[[[…`, 2 KB) use up the stack: an exception in the
 *   best case, and in Node the end of the process without one when a regular expression is first run that deep.
 *   A text may have {@link MAX_YAML_DEPTH} levels; {@link parseYamlDocument} counts them on the tokens, which it
 *   makes itself without ever letting the token parser hold more open, and builds no document of a deeper text.
 *
 * - The library makes an object for every mistake it finds, with the call stack of the place that found it, and a
 *   text can be made of mistakes alone: three in every two characters of `k: [-,-,-,…`. A megabyte of that took 13 s
 *   and more than 2 GB of memory, which ends a worker (R3-16), and the same text took six times as long to read as
 *   one without a mistake. One text gets {@link MAX_YAML_ERRORS} error objects and as many warnings: at the next
 *   error the reading ends ({@link parseYamlDocument}), and further warnings are not made.
 * - A `%TAG` line gives a handle a prefix (`%TAG !e! tag:example.com,2000:`), and the library makes a name for every
 *   tag written with the handle (`!e!x`): the whole prefix and what follows the handle, a text of its own for every
 *   value. So a few characters of text become a name as long as that line, and no mistake is needed for it. A
 *   megabyte with a prefix of 16,000 characters took 11 s and more than 2 GB, and names of more than 16,383
 *   characters are looked up in time that grows with the square of their number (the engine tells such names apart
 *   by their length alone): 64 KB with a third of it as the prefix took one to two minutes, 96 KB seven (R3-17).
 *   The handles cost as well, each one: where the library prints a key that is a mapping or a sequence, it looks
 *   through all handles for every tagged value in the key (6,000 `%TAG` lines before a key of 6,000 tagged values,
 *   104 KB: 9 s) and writes the handle out for each: behind one handle of 1,010 characters, a megabyte of `[!,!,…]`
 *   as a key became a name of 533 million characters (6 to 14 s and 2.6 to 5.5 GB), and keys printed to one length
 *   of more than 16,383 characters were held against each other (256 KB: one minute, a megabyte: 20 minutes). And
 *   every document of a stream gets its own copy of the handles in force, which stay in force for all documents
 *   that follow after a `%YAML 1.1` line: 6,000 `%TAG` lines before 6,000 documents (98 KB) took 15 s and 2.3 GB.
 *   So the directives (lines that start with `%`) are counted for what they apply to. Those in force for one
 *   document may have {@link MAX_YAML_DIRECTIVES} characters together, and counted once for every document and
 *   once for every tag they are in force for, the directives of a text may have {@link MAX_YAML_DIRECTIVES_IN_FORCE}
 *   characters: past either the reading ends.
 *
 * What is left is the library's own time and memory, which grow with the text and not faster. For the texts
 * measured that is 0.5 to 11 ms per KB, with mistakes or without: 0.5 to 11 s and up to 1.1 GB for a megabyte. The
 * slowest and largest text found has no mistake and no directive: a key of tagged values inside three more keys
 * (`{{{{[!,!,…]: 1}: 1}: 1}: 1}`, 8 to 11 s), which the library prints once for every key it stands in; without a
 * key it is `k: [:,:,:,…]` (4.5 s and 0.9 GB). The readers that are not asked for therefore bound the text they
 * hand over (the page tree 8 KB of front matter, the config file a megabyte); the full parse of a page hands over
 * its front matter whole, and what one page may cost it is R3-15.
 *
 * Looking a key up (`doc.getIn`) walks the keys of its mapping as well; {@link pairWithKey} reads the index.
 */

/** The most aliases (`*name`) one YAML document may have. Front matter and a config have no use for them; a few do no harm. */
export const MAX_YAML_ALIASES = 100;

/**
 * The most errors of one text that the library makes an object for, and the most warnings: the first ones it raises.
 * A text with more errors is not read to its end and has no values: its one document is empty and has those errors
 * and one more (`RESOURCE_EXHAUSTION`) at the place of the error that was one too many. Of more warnings the others
 * are left out, and one more warning at the place of the first of them says so. No reader lists more: a page with
 * such front matter and a config with such a file are refused for the first error.
 */
export const MAX_YAML_ERRORS = 100;

/**
 * The most characters that the directives in force for one document may have together. A directive is a line that
 * starts with `%` (`%YAML 1.2`, `%TAG !e! tag:example.com,2000:`), counted without the comment behind it; a real
 * document has one or two, of a few dozen characters. In force for a document are the directives before it, and
 * after a `%YAML 1.1` line those of the document before when it has none of its own. A text with more is not read
 * past the directive that is one too many and has no values: its one document is empty and has the errors up to
 * there and one more (`RESOURCE_EXHAUSTION`) at that directive.
 */
export const MAX_YAML_DIRECTIVES = 1024;

/**
 * What the directives of one text may cost: the characters of the directives in force for a document, counted once
 * for that document and once for every tag in it (`!!str`, `!e!x`, `!`), added up over the documents of the text.
 * Each of those characters is paid for that often by the library:
 *
 * - Every document gets a copy of the `%TAG` handles in force, and after a `%YAML 1.1` line they stay in force for
 *   every document up to the next directive (92 `%TAG` lines, 1,021 characters with the `%YAML 1.1` line, before
 *   a megabyte of `---` lines: 7 s and 1.9 GB).
 * - The name of a tag is the prefix of its handle and what follows the handle, a text of its own for every tag.
 * - Where a key that is a mapping or a sequence is printed, every tag in it is held against every handle and its
 *   prefix, and the handle is written out for it: once for every key it stands in.
 *
 * Counted is what the library keeps at most: a directive is in force for the documents behind it up to the first
 * document that another directive follows, also where the library drops it at the next document (YAML 1.2), and
 * every tag counts, also outside a key. Nothing a person writes comes near it: behind `%YAML 1.2` alone a document
 * may have 111,110 tags, behind a `%TAG` line of 30 characters 33,000, and one `%YAML 1.2` line may stand before
 * 111,111 documents without a tag; behind the {@link MAX_YAML_DIRECTIVES} characters that one document may have,
 * it is 975 tags. A text without a directive is not counted at all. Inside the limit the directives add up to
 * 0.1 s to a text of any length (128 `%TAG` lines of 8 characters before 975 tags in a key inside three more keys,
 * where every tag is held against every handle four times). A text over the limit is not read past the document
 * that takes it there and has no values: its one document is empty and has the errors up to there and one more
 * (`RESOURCE_EXHAUSTION`) at that document.
 */
export const MAX_YAML_DIRECTIVES_IN_FORCE = 1_000_000;

/**
 * The most errors about a key written twice that {@link checkYamlDocument} adds to a document: the first ones in the
 * text. An error object costs more than the check, and a reader needs the first ({@link firstYamlError}, which is
 * right whatever the number).
 */
export const MAX_DUPLICATE_KEY_ERRORS = 100;

/**
 * The most levels of mappings and sequences inside one another that a YAML text may have. Front matter and a config
 * have three or four, an example of a deployment file in a page a dozen. A deeper text is not read at all: its one
 * error (`RESOURCE_EXHAUSTION`) names the place where it passes the limit.
 */
export const MAX_YAML_DEPTH = 64;

/**
 * The most levels of mappings and sequences that a key may have, itself included, in a document that is turned into
 * values: `[[[[a]]]]: 1` and `{{ title }}: x` are read as before, a fifth level is an error. Texts that are only
 * parsed (a `yaml` example in a page) may have any key.
 */
export const MAX_YAML_KEY_LEVELS = 4;

/**
 * How the library reads every YAML text of a repository, whatever else the caller asks for: without its own check
 * for a key written twice, and as plain YAML 1.2 (the `core` schema, also after a `%YAML 1.1` line, and without the
 * tags of YAML 1.1 it otherwise knows in every schema). The version is said as well: with the library's `next` a
 * handle of a `%TAG` line is never dropped, which the count of the directives in force does not expect.
 */
export const REPOSITORY_YAML = { uniqueKeys: false, resolveKnownTags: false, schema: 'core', version: '1.2' } as const;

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

/**
 * A key written twice: where it starts, how far the parser has read when it raises the error about it, and whether
 * the key is one of a flow mapping (`{a: 1, a: 2}`). The parser raises the error after the key in a block mapping
 * and after the key's value in a flow mapping.
 */
interface Twice {
  readonly at: number;
  /** The parser's own errors that start behind this offset are raised later. */
  readonly read: number;
  readonly flow: boolean;
  /** The error added to the document for it, for the first {@link MAX_DUPLICATE_KEY_ERRORS}. */
  error?: YAMLError;
}

/** What {@link checkYamlDocument} found in a document: every key written twice and the errors it added, both in the order of the text. */
interface Checked {
  readonly twice: readonly Twice[];
  readonly added: readonly YAMLError[];
}
const checkedDocuments = new WeakMap<object, Checked>();

const duplicateKeyError = (key: Twice): YAMLError => new YAMLParseError([key.at, key.at + 1], 'DUPLICATE_KEY', 'Map keys must be unique');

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
  const twice: Twice[] = [];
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
  twice.sort((a, b) => a.at - b.at);
  const added: YAMLError[] = [];
  // An error object for the first ones only: a text of 64 KB holds 32,000 keys written twice, and making an error
  // for each took longer than reading the text.
  for (let i = 0; i < twice.length && i < MAX_DUPLICATE_KEY_ERRORS; i++) {
    const key = twice[i]!;
    key.error = duplicateKeyError(key);
    added.push(key.error);
  }
  if (aliases > maxAliases) added.push(tooManyAliases(firstAlias, maxAliases, options));
  // One by one: a text can have more errors than a call takes arguments.
  for (const error of added) doc.errors.push(error);
  if (twice.length > 0 || added.length > 0) checkedDocuments.set(doc, { twice, added });
  return doc;
}

const subjectOf = (options: YamlCheckOptions): string => options.subject ?? 'The YAML text';

const tooManyAliases = (at: number, maxAliases: number, options: YamlCheckOptions): YAMLError =>
  new YAMLParseError([at, at + 1], 'RESOURCE_EXHAUSTION', `${subjectOf(options)} has more than ${maxAliases} aliases (*name)`);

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
 * refused. A text with more than {@link MAX_YAML_ERRORS} errors is not read to its end and keys written twice are not
 * looked for in it: this is the first error the parser raised.
 */
export function firstYamlError(doc: Document.Parsed): YAMLError | undefined {
  const checked = checkedDocuments.get(doc);
  const added = checked?.added ?? [];
  const own = doc.errors.length > added.length ? doc.errors[0] : undefined;
  const late = own !== undefined && RAISED_AFTER_ITS_RANGE.has(own.code);
  let first: Twice | undefined;
  // Every key written twice is looked at, also those past the ones that got an error object.
  for (const key of checked?.twice ?? []) {
    // Of two doubled keys, the parser raises the one first that it has read first: `{a: 1, a: {b: 1, b: 2}}` names `b`.
    if (first !== undefined && key.read >= first.read) continue;
    if (own !== undefined) {
      const [from, to] = own.pos;
      // The same place for both: a missing comma before the key of a flow mapping comes first, a key of a block
      // mapping without its value comes after.
      const before = key.read < from || (late && ((from < key.at && key.at < to) || (from === key.at && !key.flow)));
      if (!before) continue;
    }
    first = key;
  }
  if (first !== undefined) return first.error ?? duplicateKeyError(first);
  return own ?? added[0];
}

/** What the token parser holds open beside mappings and sequences (the document, a scalar it is reading), with room. */
const OPEN_TOKENS_ROOM = 8;

const isCollectionToken = (token: CST.Token): token is CST.BlockMap | CST.BlockSequence | CST.FlowCollection =>
  token.type === 'block-map' || token.type === 'block-seq' || token.type === 'flow-collection';

/**
 * Where tokens nest deeper than {@link MAX_YAML_DEPTH}: the start of the first mapping or sequence in the text that
 * stands one level too deep, or -1. `todo` holds tokens and `levels` the level each stands on (1 for the value of a
 * document); both are used up. Not recursive.
 */
function tooDeepAt(todo: CST.Token[], levels: number[]): number {
  let at = -1;
  while (todo.length > 0) {
    const token = todo.pop()!;
    const level = levels.pop()!;
    if (!isCollectionToken(token)) continue;
    if (level > MAX_YAML_DEPTH) {
      if (at < 0 || token.offset < at) at = token.offset;
      continue;
    }
    for (const item of token.items) {
      if (item.key) {
        todo.push(item.key);
        levels.push(level + 1);
      }
      if (item.value) {
        todo.push(item.value);
        levels.push(level + 1);
      }
    }
  }
  return at;
}

/**
 * The tags of a document, as its tokens have them: before the document's value, and before the key and the value of
 * every item of a mapping or sequence. Never less than the tags the composer gives a value (of two tags in one
 * place it takes one and raises an error). One walk over the tokens, not recursive.
 */
function tagsOf(doc: CST.Document): number {
  let tags = 0;
  const count = (tokens: readonly CST.SourceToken[] | undefined): void => {
    if (tokens) for (const token of tokens) if (token.type === 'tag') tags++;
  };
  count(doc.start);
  const todo: CST.Token[] = doc.value ? [doc.value] : [];
  while (todo.length > 0) {
    const token = todo.pop()!;
    if (!isCollectionToken(token)) continue;
    for (const item of token.items) {
      count(item.start);
      count(item.sep);
      if (item.key) todo.push(item.key);
      if (item.value) todo.push(item.value);
    }
  }
  return tags;
}

/**
 * The tokens of a YAML text as the library's `new Parser(onNewLine).parse(text)` makes them, or the place (an
 * offset) where the text first nests deeper than {@link MAX_YAML_DEPTH}.
 *
 * The token parser calls itself for every mapping or sequence it closes, so it gets the text token by token (the
 * lexer is a loop) and is stopped as soon as it holds more open than a text may have: it is never as deep in its own
 * calls as a text is nested. Which text is too deep is decided by the count on the tokens alone.
 */
function tokensOf(text: string, onNewLine: ((offset: number) => void) | undefined): CST.Token[] | number {
  const parser = new Parser(onNewLine);
  // As the library's `parse()` does: the first line starts at 0.
  onNewLine?.(0);
  const tokens: CST.Token[] = [];
  const todo: CST.Token[] = [];
  const levels: number[] = [];
  const finished = (from: number): void => {
    for (let i = from; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.type !== 'document' || !token.value) continue;
      todo.push(token.value);
      levels.push(1);
    }
  };
  for (const lexeme of new Lexer().lex(text)) {
    const before = parser.offset;
    for (const token of parser.next(lexeme)) tokens.push(token);
    if (parser.stack.length <= MAX_YAML_DEPTH + OPEN_TOKENS_ROOM) continue;
    // Stopped. The place is that of the count on finished tokens: what is finished, and what the parser holds open,
    // each open mapping or sequence on the level it stands on with what it has got so far.
    finished(0);
    let level = 0;
    for (const open of parser.stack) {
      if (open.type === 'document' && open.value) {
        todo.push(open.value);
        levels.push(1);
      } else if (isCollectionToken(open)) {
        todo.push(open);
        levels.push(++level);
      }
    }
    const at = tooDeepAt(todo, levels);
    return at < 0 ? before : at;
  }
  for (const token of parser.end()) tokens.push(token);
  finished(0);
  const at = tooDeepAt(todo, levels);
  return at < 0 ? tokens : at;
}

/**
 * What the library's composer calls for every error and warning it raises (its `ComposeErrorHandler`): the place as
 * an offset, a range or a token, and `warning` for a warning.
 */
type OnYamlError = (source: number | readonly number[] | { readonly offset: number }, code: ErrorCode, message: string, warning?: boolean) => void;

/**
 * The composer's handler, which makes the object for every error and warning and which it reads anew for every
 * token: the one place where all of them pass. The library declares it private (`test/yaml.test.ts` holds that a
 * text of mistakes gets {@link MAX_YAML_ERRORS} objects, so a library that stops reading it here is noticed).
 */
const handlerOf = (composer: Composer): { onError: OnYamlError } => composer as unknown as { onError: OnYamlError };

const startOfSource = (source: Parameters<OnYamlError>[0]): number =>
  typeof source === 'number' ? source : 'offset' in source ? source.offset : (source[0] ?? 0);

/** The library's document for an empty text of this length ("always a document"): what stands for a text that is not read, with its errors. */
function unreadDocument(text: string, options: YamlParseOptions, errors: readonly YAMLError[], warnings: readonly YAMLError[] = []): Document.Parsed {
  const doc = [...new Composer(options).compose([], true, text.length)][0]!;
  // One by one: a list can be longer than a call takes arguments.
  for (const error of errors) doc.errors.push(error);
  for (const warning of warnings) doc.warnings.push(warning);
  return doc;
}

/**
 * The documents of a text: the one document `parseDocument` gives (`one`), or every document of the stream as
 * `parseAllDocuments` gives them. Each is checked. A text nested too deep is one empty document with that error, and
 * so is a text with more than {@link MAX_YAML_ERRORS} errors, with more than {@link MAX_YAML_DIRECTIVES} characters
 * of directives for one document or with more than {@link MAX_YAML_DIRECTIVES_IN_FORCE} over its documents and their
 * tags, with the errors up to there and one more that says so.
 */
function documentsOf(text: string, options: YamlParseOptions, check: YamlCheckOptions, one: boolean): Document.Parsed[] {
  // Errors are never rewritten with line and column: the library's function for that is not one this package can call.
  const composed: YamlParseOptions = { ...options, prettyErrors: false, ...REPOSITORY_YAML };
  const tokens = tokensOf(text, options.lineCounter?.addNewLine);
  if (typeof tokens === 'number') {
    const message = `${subjectOf(check)} has more than ${MAX_YAML_DEPTH} levels of mappings and sequences inside one another`;
    return [unreadDocument(text, composed, [new YAMLParseError([tokens, tokens + 1], 'RESOURCE_EXHAUSTION', message)])];
  }
  const composer = new Composer(composed);
  let errors = 0;
  let warnings = 0;
  /** The error that ends the reading, once the library has raised one error too many. */
  let stop: YAMLError | undefined;
  /**
   * The second document of a text that may have one is read for its place alone: no object is made for what is
   * wrong in it. Its errors still count.
   */
  let unsaid = false;
  /** Ends the reading at `at`, for the reason `why` unless it has ended before: then for that one again. */
  const end = (at: number, why: string): never => {
    // Thrown through the library, which catches what is thrown inside a mapping or sequence and raises it as an
    // error of its own, once for every level: each of those calls ends here again, with the same error.
    stop ??= new YAMLParseError([at, at + 1], 'RESOURCE_EXHAUSTION', `${subjectOf(check)} ${why}`);
    throw stop;
  };
  /** Counts an error at `at`, or ends the reading there. */
  const count = (at: number): void => {
    if (errors >= MAX_YAML_ERRORS) end(at, `has more than ${MAX_YAML_ERRORS} YAML errors and is not read to its end`);
    errors++;
  };
  const handler = handlerOf(composer);
  const make = handler.onError;
  handler.onError = (source, code, message, warning) => {
    if (!warning) {
      count(startOfSource(source));
      if (!unsaid) make(source, code, message);
    } else if (unsaid) {
      // Not said.
    } else if (warnings < MAX_YAML_ERRORS) {
      warnings++;
      make(source, code, message, true);
    } else if (warnings === MAX_YAML_ERRORS) {
      // One more in the place of the next, made by the composer as that one would be: it belongs to the same document.
      warnings++;
      make(source, 'RESOURCE_EXHAUSTION', `${subjectOf(check)} has more than ${MAX_YAML_ERRORS} YAML warnings; the others are not listed`, true);
    }
  };
  /** The tokens as the composer gets them: it makes an error itself, without the handler, for each one it has no use for. */
  function* counted(all: readonly CST.Token[]): Generator<CST.Token> {
    let documents = 0;
    /** The characters of the directives the next document gets: those since the last document that a directive followed. */
    let inForce = 0;
    /** No directive has followed the last document yet. */
    let behindDocument = false;
    /** The characters of the directives in force, counted for every document so far and for every tag in it. */
    let counts = 0;
    for (const token of all) {
      switch (token.type) {
        case 'document':
          // The library's `parseDocument`: a second document is an error of the first, and nothing behind it is read.
          if (++documents === 2 && one) unsaid = true;
          // Before the composer has it: it gives the document a copy of every handle in force, makes the name of
          // every tag from a prefix, and holds every tag in a key that is printed against every handle.
          if (inForce > 0) counts += inForce * (1 + tagsOf(token));
          if (counts > MAX_YAML_DIRECTIVES_IN_FORCE) {
            end(
              token.offset,
              `has directives (lines that start with %) of more than ${MAX_YAML_DIRECTIVES_IN_FORCE.toLocaleString('en-US')} characters, counted for every document and every tag they apply to, and is not read to its end`,
            );
          }
          behindDocument = true;
          break;
        case 'directive':
          // The library starts anew at the first directive behind a document (in YAML 1.2 already at the document).
          if (behindDocument) inForce = 0;
          behindDocument = false;
          inForce += token.source.length;
          if (inForce > MAX_YAML_DIRECTIVES) {
            end(
              token.offset,
              `has directives (lines that start with %) of more than ${MAX_YAML_DIRECTIVES.toLocaleString('en-US')} characters for one document and is not read past them`,
            );
          }
          break;
        case 'byte-order-mark':
        case 'space':
        case 'comment':
        case 'newline':
          break;
        case 'doc-end':
          // The end of a document before the first document.
          if (documents === 0) count(token.offset);
          break;
        default:
          // What the lexer could not read (`error`), and any other token.
          count(token.offset);
      }
      yield token;
      if (unsaid) return;
    }
  }
  const docs: Document.Parsed[] = [];
  try {
    for (const doc of composer.compose(counted(tokens), one, one ? text.length : -1)) {
      const first = docs[0];
      if (!one || first === undefined) {
        docs.push(doc);
      } else if (first.options.logLevel !== 'silent') {
        const [from, to] = doc.range;
        first.errors.push(new YAMLParseError([from, to], 'MULTIPLE_DOCS', 'Source contains multiple documents; please use YAML.parseAllDocuments()'));
        break;
      }
    }
  } catch (thrown) {
    if (stop === undefined || thrown !== stop) throw thrown;
    // The errors so far, in the order they were raised: those of the documents that are finished, of the one the
    // composer still holds (it hands it out with what was raised since), and what was raised before the first one.
    for (const doc of composer.end()) docs.push(doc);
    const raised = composer.streamInfo();
    const said: YAMLError[] = [];
    const warned: YAMLError[] = [];
    for (const doc of docs) {
      for (const error of doc.errors) said.push(error);
      for (const warning of doc.warnings) warned.push(warning);
    }
    for (const error of raised.errors) said.push(error);
    for (const warning of raised.warnings) warned.push(warning);
    said.push(stop);
    return [unreadDocument(text, composed, said, warned)];
  }
  for (const doc of docs) checkYamlDocument(doc, check);
  return docs;
}

/**
 * The library's `parseDocument` for a text of a repository, in time that grows with the text: read as
 * {@link REPOSITORY_YAML} says, not deeper than {@link MAX_YAML_DEPTH} levels, and {@link checkYamlDocument} has run,
 * so `errors` holds a key written twice and too many aliases as well. The messages of errors and warnings are the
 * library's without line and column (`prettyErrors` is always off; `pos` and a `lineCounter` give the place).
 *
 * It is the library's document, with its errors and warnings in the library's order, for every text with up to
 * {@link MAX_YAML_ERRORS} errors and as many warnings. Beyond that:
 *
 * - At one error more the reading ends. The document is empty and has the errors up to there and one more
 *   (`RESOURCE_EXHAUSTION`, `… has more than 100 YAML errors and is not read to its end`) at the place of the error
 *   that was one too many.
 * - The errors of a second document count as well, without an object for any of them: the library reads a second
 *   document for the error about it (`MULTIPLE_DOCS`) and drops what it found in it. Nothing behind the second
 *   document is read.
 * - In the place of one warning more stands a warning that there are more (`RESOURCE_EXHAUSTION`, `… has more than
 *   100 YAML warnings; the others are not listed`); the text is read as before.
 *
 * And at the directive that takes the directives of one document over {@link MAX_YAML_DIRECTIVES} characters the
 * reading ends in the same way: an empty document with the errors up to there and one more at that directive (`…
 * has directives (lines that start with %) of more than 1,024 characters for one document and is not read past
 * them`). A directive behind a second document is not read at all. And at the document that takes the count of the
 * directives in force over {@link MAX_YAML_DIRECTIVES_IN_FORCE}, which for a text that may have one document is a
 * document with too many tags behind its directives (`… has directives (lines that start with %) of more than
 * 1,000,000 characters, counted for every document and every tag they apply to, and is not read to its end`).
 */
export function parseYamlDocument(text: string, options: YamlParseOptions = {}, check: YamlCheckOptions = {}): Document.Parsed {
  // Always one: "always a document" gives an empty one for an empty text.
  return documentsOf(text, options, check, true)[0]!;
}

/**
 * The library's `parseAllDocuments` in the same way: every document of a stream, each checked. A stream that is
 * nested too deep anywhere is one empty document with that error. The errors and the warnings of all its documents
 * are counted together: a stream with more than {@link MAX_YAML_ERRORS} errors is one empty document with the first
 * of them and the one that says so, and the warning about more warnings stands in the document that has them. A
 * stream in which the directives of one document have more than {@link MAX_YAML_DIRECTIVES} characters is one empty
 * document as well, with that error at the directive that is one too many. So is one whose directives in force count
 * more than {@link MAX_YAML_DIRECTIVES_IN_FORCE} characters over its documents and their tags (`… has directives
 * (lines that start with %) of more than 1,000,000 characters, counted for every document and every tag they apply
 * to, and is not read to its end`, at the document that takes them over it).
 */
export function parseYamlDocuments(text: string, options: YamlParseOptions = {}, check: YamlCheckOptions = {}): Document.Parsed[] {
  return documentsOf(text, options, check, false);
}

// --- values ----------------------------------------------------------------------------------------------------

/** The library's message for aliases that multiply, kept: it is what a reader of such front matter was told before. */
const EXCESSIVE_ALIAS_COUNT = 'Excessive alias count indicates a resource exhaustion attack';

/**
 * An anchored value (`&name`) while {@link valueProblem} walks a document: the two numbers the library keeps for it
 * when it makes values, and what they are made from.
 */
class AnchorUse {
  /** The library's `count`: 1 for the value itself and 1 for every alias of it so far. */
  count = 1;
  /** The library's `aliasCount`, made when the first alias of the value is read; -1 before. */
  weight = -1;
  /** A scalar, or a key or value left empty, stands inside the value: each counts 1 for the library. */
  ones = false;
  /** The walk is inside the value: an alias of it here is the value inside itself. */
  open = false;
  /** How many such scalars the walk had seen when it entered the value. */
  seenAtOpen = 0;
  /** The anchored values that the aliases inside this value stand for. */
  readonly inside: AnchorUse[] = [];
}

/** The library's `getAliasCount` of an anchored value, from what the walk has noted about it. */
function weightOf(use: AnchorUse): number {
  let weight = use.ones ? 1 : 0;
  for (const inner of use.inside) weight = Math.max(weight, inner.count * inner.weight);
  return weight;
}

/**
 * Whether a mapping or sequence has more than `max` levels of mappings and sequences, itself included. Stops at the
 * first that deep. Not recursive.
 */
function hasMoreLevelsThan(root: unknown, max: number): boolean {
  const todo: unknown[] = [root];
  const levels: number[] = [1];
  while (todo.length > 0) {
    const node = todo.pop();
    const level = levels.pop()!;
    if (isPair(node)) {
      todo.push(node.key, node.value);
      levels.push(level, level);
    } else if (isCollection(node)) {
      if (level > max) return true;
      for (const item of node.items) {
        todo.push(item);
        levels.push(level + 1);
      }
    }
  }
  return false;
}

const exhausting = (at: number, message: string): YAMLError => new YAMLParseError([at, at + 1], 'RESOURCE_EXHAUSTION', message);

/**
 * What stops a document from being turned into values, or `undefined`. One walk in the order of the text, which is
 * the order the library makes values in, up to the first of:
 *
 * - An alias without an anchor before it. The library's message, and the place, which the library does not name.
 * - The library's own guard (`maxAliasCount`, 100 unless set): for every alias, the number of uses of its anchored
 *   value times the largest such product of an alias inside that value must not pass the limit. The library finds
 *   the aliases inside a value by walking the whole document for each of them; here every alias is noted once at
 *   each anchored value it stands in. The answer is the library's (`test/yaml.test.ts` holds them together).
 * - An alias inside the value it stands for (`a: &a [*a]`). The library makes a value that contains itself of it,
 *   which no reader of front matter or a config can use and some cannot survive.
 * - More than {@link MAX_YAML_ALIASES} aliases, for a document that was checked with a larger limit: making values
 *   looks through every anchor for every alias.
 * - A key that is a mapping or a sequence with more than {@link MAX_YAML_KEY_LEVELS} levels, or with more than
 *   {@link MAX_YAML_ALIASES} anchors before it: the library prints such a key, with all that is in it and a list of
 *   those anchors, to name the property. With the two limits every value is printed a few times at most (once for
 *   each such key it stands in), and the list is short. A key that is an alias of a mapping or a sequence (`? *a`)
 *   is under neither: the library prints the alias for it, two characters and its name, with a list of all anchors
 *   before it, and the {@link MAX_YAML_ALIASES} aliases of a document bound how often.
 */
function valueProblem(doc: Document.Parsed, maxAliasCount: number, check: YamlCheckOptions): YAMLError | undefined {
  const latest = new Map<string, AnchorUse>();
  const open: AnchorUse[] = [];
  let seen = 0;
  let aliases = 0;
  let anchors = 0;
  // Not recursive, and in the order of the text: what is pushed last is read first. An `AnchorUse` on the list
  // marks the end of its value.
  const todo: unknown[] = [doc.contents];
  while (todo.length > 0) {
    const node = todo.pop();
    if (node instanceof AnchorUse) {
      node.ones = seen > node.seenAtOpen;
      node.open = false;
      open.pop();
    } else if (isAlias(node)) {
      const at = startOf(node);
      if (++aliases > MAX_YAML_ALIASES) return tooManyAliases(at, MAX_YAML_ALIASES, check);
      const target = latest.get(node.source);
      // Without its anchor: what the library says when it makes the values (it reads no alias behind this one), with the place.
      if (target === undefined)
        return new YAMLParseError([at, at + 1], 'BAD_ALIAS', `Unresolved alias (the anchor must be set before the alias): ${node.source}`);
      for (const outer of open) outer.inside.push(target);
      if (target.open) return exhausting(at, `${subjectOf(check)} has an alias (*name) inside the value it stands for`);
      target.count++;
      if (target.weight < 0) target.weight = weightOf(target);
      if (maxAliasCount >= 0 && target.count * target.weight > maxAliasCount) return exhausting(at, EXCESSIVE_ALIAS_COUNT);
    } else if (isPair(node)) {
      if (isCollection(node.key)) {
        const at = startOf(node.key);
        if (anchors > MAX_YAML_ALIASES)
          return exhausting(at, `${subjectOf(check)} has a mapping or a sequence as a key behind more than ${MAX_YAML_ALIASES} anchors (&name)`);
        if (hasMoreLevelsThan(node.key, MAX_YAML_KEY_LEVELS))
          return exhausting(at, `${subjectOf(check)} has a key with more than ${MAX_YAML_KEY_LEVELS} levels of mappings and sequences`);
      }
      if (node.value === null || node.value === undefined) seen++;
      else todo.push(node.value);
      if (node.key === null || node.key === undefined) seen++;
      else todo.push(node.key);
    } else if (isMap(node) || isSeq(node)) {
      if (node.anchor) {
        anchors++;
        const use = new AnchorUse();
        use.open = true;
        use.seenAtOpen = seen;
        latest.set(node.anchor, use);
        open.push(use);
        todo.push(use);
      }
      for (let i = node.items.length - 1; i >= 0; i--) {
        const item: unknown = node.items[i];
        if (item === null || item === undefined) seen++;
        else todo.push(item);
      }
    } else if (node !== null && node !== undefined) {
      seen++;
      if (isScalar(node) && node.anchor) {
        anchors++;
        const use = new AnchorUse();
        use.ones = true;
        latest.set(node.anchor, use);
      }
    }
  }
  return undefined;
}

/**
 * The values of a checked document without errors, as the library's `doc.toJS(options)` gives them, or throws: an
 * error of {@link valueProblem} (a `YAMLParseError` at the alias or key).
 */
function valuesOf(doc: Document.Parsed, options: ToJSOptions, check: YamlCheckOptions): unknown {
  const maxAliasCount = typeof options.maxAliasCount === 'number' ? options.maxAliasCount : 100;
  const problem = valueProblem(doc, maxAliasCount, check);
  if (problem) throw problem;
  // 0 turns aliases off in the library; every other limit was held above, so its own count is off (-1).
  return doc.toJS({ ...options, maxAliasCount: maxAliasCount === 0 ? 0 : -1 });
}

/**
 * The library's `parse` for a text of a repository: the value of the one document, or throws its first error
 * ({@link firstYamlError}; a `YAMLParseError` without line and column in its message) or an error about its aliases
 * (without an anchor, used too often for `maxAliasCount`, or inside the value they stand for). Warnings are not
 * logged. For this package only: another package reads with {@link readYamlValue}, which does not throw.
 */
export function parseYamlValue(text: string, options: YamlParseOptions & ToJSOptions = {}, check: YamlCheckOptions = {}): unknown {
  const doc = parseYamlDocument(text, { prettyErrors: false, logLevel: 'error', ...options }, check);
  const error = firstYamlError(doc);
  if (error) throw error;
  return valuesOf(doc, options, check);
}

/** Why a YAML text has no values: the message, and the place in the text where one is known. */
export interface YamlProblem {
  readonly message: string;
  /** Offsets into the text (start, end), or `null` for a problem without a place. */
  readonly pos: readonly [number, number] | null;
}

/** The values of a YAML text, or why it has none. */
export type YamlValue = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly problem: YamlProblem };

function problemOf(thrown: unknown): YamlProblem {
  const e = thrown as { readonly message?: unknown; readonly pos?: unknown } | null;
  const pos = Array.isArray(e?.pos) && typeof e.pos[0] === 'number' && typeof e.pos[1] === 'number' ? ([e.pos[0], e.pos[1]] as const) : null;
  return { message: typeof e?.message === 'string' && e.message !== '' ? e.message : 'Invalid YAML', pos };
}

/**
 * The values of a document that {@link parseYamlDocument} read and that has no errors: what the library's
 * `doc.toJS(options)` gives, in time that grows with the text. Never throws: aliases used too often for
 * `maxAliasCount` (100 unless set), an alias inside the value it stands for, an alias without its anchor and a
 * document too deep to turn into values are a {@link YamlProblem}.
 */
export function yamlDocumentValue(doc: Document.Parsed, options: ToJSOptions = {}, check: YamlCheckOptions = {}): YamlValue {
  try {
    return { ok: true, value: valuesOf(doc, options, check) };
  } catch (thrown) {
    return { ok: false, problem: problemOf(thrown) };
  }
}

/**
 * The value of a YAML text of a repository (one document), or why it has none: its first error
 * ({@link firstYamlError}) or a problem of {@link yamlDocumentValue}. Never throws. Warnings are not logged.
 */
export function readYamlValue(text: string, options: YamlParseOptions & ToJSOptions = {}, check: YamlCheckOptions = {}): YamlValue {
  try {
    return { ok: true, value: parseYamlValue(text, options, check) };
  } catch (thrown) {
    return { ok: false, problem: problemOf(thrown) };
  }
}
