/**
 * The desktop git CLI driver (D-11, IMPLEMENTATION 3.7): `createCliGitEngine` on a ProcessRunner port, the stable
 * output flags, the pure parsers, failure classification, branch-name validation, repo change detection and the
 * askpass bridge pieces. Implementation modules live in `./cli/`.
 */
export { createCliGitEngine, isCliRepo, type CliGitEngine, type CliGitEngineOptions } from './cli/engine';
export { labelFromMergeMsg } from './cli/parsers';
export { CliRepo, countConflictMarkers, type OperationMarker, type StashConflictMarker, type StashConflictRecords } from './cli/repo';
export {
  GIT_SCRUBBED_ENV,
  GIT_STABLE_CONFIG,
  GIT_STABLE_ENV,
  LOCK_RETRY_DELAYS_MS,
  GitExecutor,
  isLockHeld,
  isLockReleasing,
  type GitExecOptions,
  type GitExecResult,
} from './cli/exec';
export {
  DEFAULT_CONFLICT_MARKER_SIZE,
  FOR_EACH_REF_FORMAT,
  GITEDIT_STASH_TAG,
  LOG_FIELDS,
  LOG_FORMAT,
  STASH_FORMAT,
  TAG_FORMAT,
  LogRecordSplitter,
  compareVersions,
  conflictKindFromStages,
  conflictKindFromXY,
  conflictMarkerSize,
  diffRefSnapshots,
  isoOffset,
  parseBlamePorcelain,
  parseCheckAttr,
  parseFetchPorcelain,
  parseForEachRef,
  parseGitVersion,
  parseLog,
  parseLogRecord,
  parseLsFilesStage,
  parseLsTree,
  parseMergeTree,
  parseProgressLine,
  parsePushPorcelain,
  parseRawDiff,
  parseRemoteVerbose,
  parseStashList,
  parseStatusV2,
  parseTags,
  parseTrack,
  parseWorktreeList,
  remoteOfRef,
  shortRefName,
  withPathAtCommit,
  type CheckAttrRow,
  type IndexEntry,
  type MergeTreeParsed,
  type PushRefStatus,
  type StatusBranchHeader,
} from './cli/parsers';
export { classifyGitFailure, gitFailure } from './cli/errors';
export { branchNameProblem } from './cli/refname';
export { CatFileReader, type CatFileObject } from './cli/catfile';
export {
  MIN_GIT_VERSION,
  bundledGitLayout,
  checkChosenGit,
  cliCapabilities,
  gitFeatures,
  gitVersion,
  gitEnv,
  isBundledGit,
  isGitProgramName,
  probeGitInstallation,
  wellKnownGitPaths,
  type BundledGit,
  type ChosenGitOptions,
  type GitFeatures,
  type ProbeOptions,
  type ProbedGit,
} from './cli/discovery';
export {
  FINGERPRINT_KINDS,
  RepoChangeTracker,
  changedKinds,
  classifyGitDirEvents,
  classifyGitDirPath,
  fingerprintString,
  toGitDirPath,
  type FingerprintParts,
  type GitDirEvent,
  type GitDirEventSummary,
  type RepoChangeTrackerOptions,
  type TrackerTimers,
} from './cli/changes';
export {
  ASKPASS_CLIENT_SOURCE,
  answerAskpass,
  askpassEnv,
  askpassLauncherScript,
  handleAskpassRequest,
  parseAskpassPrompt,
  type AskpassCallbacks,
  type AskpassRequest,
} from './cli/askpass';
