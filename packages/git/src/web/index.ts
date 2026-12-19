/**
 * The web engine's building blocks (D-12), as `@gitedit/git/web`: isomorphic-git over the platform FileSystem port,
 * plus what it lacks for parity with the desktop CLI engine (git's rename detection, `git status` entries with
 * conflicts, staging that keeps executable bits). Kept apart from the package's main entry so that the desktop app
 * never bundles isomorphic-git. Remaining gaps: the `gap:` tests in test/web-parity.test.ts.
 */
export { createIsoGitFs, type IsoGitFs, type IsoGitStat } from './fs';
export { conflictKindOfStages, readIndexConflicts, readIndexEntries, type IndexConflict, type IndexEntry } from './index-file';
export { comparePathBytes, detectRenames, type DetectRenamesOptions, type DetectRenamesResult, type RenameCandidate, type RenamePair } from './renames';
export { copiedBytes, estimateSimilarity, isBinaryContent, MAX_SCORE, similarityPercent, spanHash, type SimilaritySide, type SpanHash } from './similarity';
export { restoreIndexModes, webStage, type WebStageOptions } from './stage';
export { webStatus, type WebStatusOptions } from './status';
export { writeIndexFile, type IndexEntryToWrite, type IndexStat } from './index-file';
export {
  DELIM,
  discoverV2,
  fetchPack,
  FLUSH,
  isPackTooLarge,
  lsRefs,
  pkt,
  readPkts,
  type FetchPackOptions,
  type Pkt,
  type RemoteOptions,
  type RemoteRef,
  type V2Capabilities,
} from './remote';
export {
  DEFAULT_MAX_PACK_BYTES,
  fetchBlobs,
  sparseClone,
  type FetchBlobsOptions,
  type SparseCloneOptions,
  type SparseCloneProgress,
  type SparseCloneResult,
} from './sparse-clone';
export { createWebRepoReader, isoDate, type WebRepoReader, type WebRepoReaderOptions } from './reader';
export {
  commitsBetween,
  diffTreeIds,
  EMPTY_TREE,
  flatTree,
  isAncestor,
  objectId,
  serializeTree,
  writeTreeOf,
  ZERO_OID,
  type ObjectStore,
  type TreeChange,
  type TreeFile,
} from './objects';
export {
  looksBinary,
  mergeContent,
  mergeText,
  mergeTrees,
  mergeTreesFull,
  type ContentMerge,
  type FullMergeOptions,
  type FullMergeResult,
  type MergeConflict,
  type MergeLabels,
  type TreeMergeResult,
} from './merge';
export { conflictsOf, readOperation } from './operation';
export { dropStash, readStashes, storeStash, STASH_REF } from './stash';
export { receivePackAdvertisement, webPush, type RefPushResult, type RefUpdate, type WebPushOptions, type WebPushResult } from './push';
export { webFetch, type WebFetchOptions, type WebFetchResult } from './fetch';
export { httpFailure } from './remote';
export {
  appendSignoff,
  cleanupMessage,
  createWebRepoWriter,
  lineStat,
  type LocalOnlyWork,
  type WebRemoteOp,
  type WebRepoWriter,
  type WebRepoWriterOptions,
  type WebTransport,
  type WorktreeEvent,
  type AttributesAt,
  type WorktreeFilters,
  type WorktreeWrite,
} from './writer';
export {
  convertsEol,
  createAttributeReader,
  fromWorktreeEol,
  lfsPointerMatches,
  needsFilter,
  parseAttributes,
  toWorktreeEol,
  type EolSettings,
  type AttributeRule,
  type AttributesFile,
  type PathAttributes,
} from './attributes';
export {
  attributesNormalizeAll,
  createLocalIsoGitFs,
  inspectLocalRepository,
  lineEndingOnlyChanges,
  localGitWriteBlocker,
  looksLikeCrlfCheckout,
  parseGitConfig,
  type LocalGitWriteGuard,
  type LocalIsoGitFsOptions,
  type LocalRepoInspection,
  type LocalRepoProblem,
  type LocalRepoProblemCode,
} from './local';
export { indexFileInfo, indexV4AsV3, type IndexFileInfo } from './index-file';
