/**
 * The web engine's building blocks (D-12), as `@gitedit/git/web`: isomorphic-git over the platform FileSystem port,
 * plus what it lacks for parity with the desktop CLI engine (git's rename detection, `git status` entries with
 * conflicts, staging that keeps executable bits). Kept apart from the package's main entry so that the desktop app
 * never bundles isomorphic-git. Findings and remaining gaps: docs/specs/web-git-parity.md.
 */
export { createIsoGitFs, type IsoGitFs, type IsoGitStat } from './fs';
export { conflictKindOfStages, readIndexConflicts, readIndexEntries, type IndexConflict, type IndexEntry } from './index-file';
export { comparePathBytes, detectRenames, type DetectRenamesOptions, type DetectRenamesResult, type RenameCandidate, type RenamePair } from './renames';
export { copiedBytes, estimateSimilarity, isBinaryContent, MAX_SCORE, similarityPercent, spanHash, type SimilaritySide, type SpanHash } from './similarity';
export { restoreIndexModes, webStage, type WebStageOptions } from './stage';
export { webStatus, type WebStatusOptions } from './status';
