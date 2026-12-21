/**
 * @gitedit/markdown — the one micromark extension set, mdast adapters, block index, per-file source maps,
 * front matter fast path and raw-syntax detectors (D-06). DOM-free, Node-free.
 *
 * Requirement IDs: FR-MD-01, FR-MD-02 (alerts, footnotes, heading anchors, emoji helpers), FR-MD-03, FR-MD-05
 * (`micromark-extension-github-math`), FR-MD-11, FR-MD-12 (detector extension point), FR-EDIT-13/14,
 * FR-LINK-02/03 (source maps), FR-TREE-03 (titles), NFR-01.
 */
export * from './types';
export * from './extensions';
export { parse, parseTree, rangeOf, withRawSyntax } from './parse';
export { alertTypeOf, detectAlert, type AlertInfo, type DetectAlertOptions } from './alerts';
export { EMAIL_AUTOLINK, URI_AUTOLINK } from './autolink';
export * from './math/index';
export type { LinkSyntaxData } from './syntax';
export { normalizePositions } from './normalize';
export { normalizeUri } from './uri';
export * from './text';
export * from './emoji';
export * from './sourcemap';
export * from './rawsyntax';
export { locateFrontMatter } from './fence';
export { closesFence } from './linescan';
export * from './frontmatter';
export * from './frontmatter-edit';
export {
  FRONT_MATTER_YAML,
  MAX_DUPLICATE_KEY_ERRORS,
  MAX_YAML_ALIASES,
  MAX_YAML_DEPTH,
  MAX_YAML_DIRECTIVES,
  MAX_YAML_DIRECTIVES_IN_FORCE,
  MAX_YAML_ERRORS,
  MAX_YAML_KEY_LEVELS,
  REPOSITORY_YAML,
  checkYamlDocument,
  firstYamlError,
  pairWithKey,
  parseYamlDocument,
  parseYamlDocuments,
  readYamlValue,
  yamlDocumentValue,
  type YamlCheckOptions,
  type YamlParseOptions,
  type YamlProblem,
  type YamlValue,
} from './yaml';
export * from './incremental';
export { reparseRegions } from './regions';
export * from './limits';
export * from './withinLimits';
