import {
  YAMLParseError,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  type Document,
  type DocumentOptions,
  type Pair,
  type ParseOptions,
  type SchemaOptions,
  type YAMLMap,
} from 'yaml';

/**
 * `.gitedit/config.yml` read as YAML in time that grows with the size of the file, not with its square (P4 of the
 * review of the round 3 fixes). The file is the repository's own text and is read without being asked. Three things
 * took the square of what a file under the megabyte can hold:
 *
 * - The parser's check for a key written twice holds every key against all keys before it (20,000 keys: 3 s; a
 *   megabyte of keys: minutes). It is off here; {@link parseConfigYaml} makes the same check with one index per
 *   mapping and reports the same error.
 * - Looking a key up (`doc.getIn`, for the line of a diagnostic) walks the keys of its mapping: with a diagnostic for
 *   each of 80,000 unknown keys, 7 minutes. {@link pairWithKey} reads the index.
 * - Turning the document into values looks through every anchor for every alias (`*name`): 35 s for a megabyte of
 *   them. A document with more than {@link MAX_CONFIG_ALIASES} aliases is an error.
 */

/** The most aliases (`*name`) a config may have. A config has no use for them; a few do no harm. */
export const MAX_CONFIG_ALIASES = 100;

type KeyIndex = Map<unknown, Pair>;

const keyIndexes = new WeakMap<YAMLMap, KeyIndex>();

/** The pairs of `map` by the value of their scalar key, the first pair for each value; the keys written twice. */
function indexKeys(map: YAMLMap): { readonly index: KeyIndex; readonly twice: readonly Pair[] } {
  const index: KeyIndex = new Map();
  const twice: Pair[] = [];
  for (const pair of map.items) {
    if (!isScalar(pair.key)) continue;
    const value: unknown = pair.key.value;
    // Two keys are the same when `===` says so, as in the parser: a `.nan` is never the same as another one.
    if (value !== value) continue;
    if (index.has(value)) twice.push(pair);
    else index.set(value, pair);
  }
  keyIndexes.set(map, index);
  return { index, twice };
}

/** The pair of `map` whose scalar key has the value `key`: the first one, as `map.get(key)` finds it. */
export function pairWithKey(map: YAMLMap, key: unknown): Pair | undefined {
  return (keyIndexes.get(map) ?? indexKeys(map).index).get(key);
}

/**
 * `parseDocument` for the text of `.gitedit/config.yml`. A key written twice in one mapping is the parser's error
 * `DUPLICATE_KEY` at that key, and more than {@link MAX_CONFIG_ALIASES} aliases are an error at the first of them:
 * both are in `errors` of the result, after the parser's own.
 */
export function parseConfigYaml(text: string, options: ParseOptions & DocumentOptions & SchemaOptions = {}): Document.Parsed {
  const doc = parseDocument(text, { ...options, uniqueKeys: false });
  const twice: number[] = [];
  let aliases = 0;
  let firstAlias = Infinity;
  // Not recursive: the parser limits how deep a document goes, this walk does not depend on it.
  const todo: unknown[] = [doc.contents];
  while (todo.length > 0) {
    const node = todo.pop();
    if (isAlias(node)) {
      aliases++;
      firstAlias = Math.min(firstAlias, node.range?.[0] ?? 0);
    } else if (isPair(node)) {
      todo.push(node.key, node.value);
    } else if (isMap(node)) {
      for (const pair of indexKeys(node).twice) twice.push((pair.key as { range?: readonly number[] | null }).range?.[0] ?? 0);
      for (const pair of node.items) todo.push(pair);
    } else if (isSeq(node)) {
      for (const item of node.items) todo.push(item);
    }
  }
  for (const at of twice.sort((a, b) => a - b)) doc.errors.push(new YAMLParseError([at, at + 1], 'DUPLICATE_KEY', 'Map keys must be unique'));
  if (aliases > MAX_CONFIG_ALIASES) {
    doc.errors.push(new YAMLParseError([firstAlias, firstAlias + 1], 'RESOURCE_EXHAUSTION', `The file has more than ${MAX_CONFIG_ALIASES} aliases (*name)`));
  }
  return doc;
}
