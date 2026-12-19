import { MAX_YAML_ALIASES, parseYamlDocument, yamlDocumentValue, type YamlCheckOptions, type YamlParseOptions, type YamlValue } from '@gitedit/markdown';
import type { Document } from 'yaml';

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
 *   them. A document with more than {@link MAX_CONFIG_ALIASES} aliases is an error, and {@link configYamlValue}
 *   makes the values without the library's own count of aliases, which walks the document for every alias.
 *
 * The reader itself is `@gitedit/markdown`'s (`src/yaml.ts`), which a page's front matter is read with as well
 * (R3-14): one reader for every YAML text of a repository. Its other limits hold for the config too: a file with more
 * than 64 levels of mappings and sequences inside one another is an error and gives an empty document, and
 * {@link configYamlValue} refuses a key that is itself a mapping or sequence of more than 4 levels or that stands
 * behind more than 100 anchors (the library prints such a key for every key in it and with every anchor).
 */

/** The most aliases (`*name`) a config may have. A config has no use for them; a few do no harm. */
export const MAX_CONFIG_ALIASES = MAX_YAML_ALIASES;

export { pairWithKey } from '@gitedit/markdown';

/**
 * `parseDocument` for the text of `.gitedit/config.yml`. A key written twice in one mapping is the parser's error
 * `DUPLICATE_KEY` at that key, and more than {@link MAX_CONFIG_ALIASES} aliases are an error at the first of them:
 * both are in `errors` of the result, after the parser's own.
 */
export function parseConfigYaml(text: string, options: YamlParseOptions = {}): Document.Parsed {
  return parseYamlDocument(text, options, CONFIG_YAML);
}

const CONFIG_YAML: YamlCheckOptions = { subject: 'The file', maxAliases: MAX_CONFIG_ALIASES };

/**
 * The values of a config that {@link parseConfigYaml} read without errors, or why it has none (aliases that
 * multiply, an alias inside the value it stands for, an alias without its anchor, a mapping or sequence as a key
 * with more than 4 levels or behind more than 100 anchors). Not the library's `doc.toJS()`,
 * whose guard against aliases that multiply walks the document for every alias: a megabyte with 100 aliases took
 * over a minute (review of pull request 160).
 */
export function configYamlValue(doc: Document.Parsed): YamlValue {
  return yamlDocumentValue(doc, { maxAliasCount: 100 }, CONFIG_YAML);
}
