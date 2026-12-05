import { isGitEditError, type FileSystem } from '@gitedit/platform';
import { tryDecode } from '@gitedit/text';
import { REPO_CONFIG_PATH, resolveConfigText, type ResolvedConfig, type UserRepoOverrides } from '../config';

/**
 * Reads `.gitedit/config.yml` through the codec. `null` when the file does not exist (the defaults apply, FR-REPO-06).
 * A file that cannot be decoded is reported as an invalid config (empty text), not as missing.
 */
export async function readConfigText(fs: Pick<FileSystem, 'readFile'>, signal?: AbortSignal): Promise<string | null> {
  try {
    const bytes = await fs.readFile(REPO_CONFIG_PATH, signal ? { signal } : undefined);
    return tryDecode(bytes)?.text ?? '\u0000';
  } catch (err) {
    if (isGitEditError(err, 'NOT_FOUND')) return null;
    throw err;
  }
}

/** Reads and resolves the effective config (repo file + user overrides, REQUIREMENTS §12). */
export async function loadResolvedConfig(fs: Pick<FileSystem, 'readFile'>, overrides: UserRepoOverrides = {}, signal?: AbortSignal): Promise<ResolvedConfig> {
  return resolveConfigText(await readConfigText(fs, signal), overrides);
}
