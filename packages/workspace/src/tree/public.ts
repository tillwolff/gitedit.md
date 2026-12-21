/**
 * Public helpers of the workspace core beyond the contract files (re-exported from the package root): tree
 * navigation, listing, cold/warm loading, metadata extraction, folder index, Setup previews, agent files, config
 * file I/O, user state (tree state, overrides, recent repositories) and the draft merge.
 */
export { nodeIdForPath, nodeIdForFolder, ancestorIds, revealPath, expandForReveal, migrateCollapsed, breadcrumbsFor, type TreeBreadcrumb } from './nav';
export { agentFileKind, detectAgentFiles } from './agents';
export { listRepository, letterOf, type ListedFile, type RepoListing } from './listing';
export {
  loadTree,
  PageMetaCache,
  resolvePageMeta,
  readOrderFiles,
  treeInputFrom,
  metaCacheKey,
  type PageRef,
  type TreeLoadInput,
  type TreeLoadResult,
  type MetaLoadStats,
} from './loader';
export { extractPageMeta, findH1, decodeHead, META_SCANNER_VERSION, META_HEAD_BYTES, type MetaProfile } from './meta';
export { buildFolderIndex } from './folderIndex';
export { previewFromTree } from './docsRoot';
export { createFileFilter, nodesEqual } from './build';
export { readConfigText, loadResolvedConfig } from '../config/io';
export * from '../core/userState';
export { merge3, type Merge3Result } from '../core/merge3';
export { isMarkdownPath, isAssetPath, isUnder, ASSET_EXTENSIONS } from '../core/paths';
