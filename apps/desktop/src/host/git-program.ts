import { isAbsolute } from 'node:path';
import { isGitProgramName } from '@gitedit/git';
import type { AppDataStore, OsId } from '@gitedit/platform';

/**
 * The git program chosen in Settings > Git (IMPLEMENTATION 3.7 "Finding git", step 1), kept by the host.
 *
 * Main opens the native file dialog (`MainApi.chooseGitProgram`) and hands the picked path to the host on its own
 * connection (`HostMainApi.setGitProgram`, main-only); the host checks it with `checkChosenGit` (named git, runs as
 * git, at least `MIN_GIT_VERSION`) and only then stores it here, in `<userData>/host-data`, a store no HostApi call
 * reaches. The renderer's app data (`settings.gitPath` of older builds) is never read: a renderer must not be able to
 * name a program the host runs. Migration: an old `settings.gitPath` is ignored (the earlier UI never let anyone set
 * it), so the git found automatically is used until the user chooses one again.
 */

/** Key of the chosen git program in the host's private store. */
export const GIT_PROGRAM_KEY = 'git-program';

export interface ChosenGit {
  /** Absolute path of the executable. */
  readonly path: string;
  /** Its version when it was chosen (for information; the engine asks the program again when it starts). */
  readonly version: string;
}

/** Reads the stored choice; a missing or malformed value reads as `null` (the git found automatically is used). */
export async function readChosenGit(store: Pick<AppDataStore, 'get'>, os: OsId): Promise<ChosenGit | null> {
  const value = await store.get<unknown>(GIT_PROGRAM_KEY);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { path, version } = value as Record<string, unknown>;
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || !isAbsolute(path) || !isGitProgramName(path, os)) return null;
  return { path, version: typeof version === 'string' ? version : '' };
}
