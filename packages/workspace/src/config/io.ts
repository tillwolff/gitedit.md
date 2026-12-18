import { isGitEditError, type Bytes, type FileSystem } from '@gitedit/platform';
import { tryDecode } from '@gitedit/text';
import {
  configTooLargeToChange,
  MAX_CONFIG_FILE_BYTES,
  REPO_CONFIG_PATH,
  resolveConfigText,
  resolveOversizedConfig,
  type ResolvedConfig,
  type UserRepoOverrides,
} from '../config';

type ConfigFs = Pick<FileSystem, 'readFile' | 'readMany'>;

/**
 * The bytes of `.gitedit/config.yml`: `null` when the file does not exist, `'too-large'` when it has more than
 * {@link MAX_CONFIG_FILE_BYTES}. The file is the repository's own and is read without being asked, so no more than
 * the limit and one byte is read of it (P4 of the review of the round 3 fixes): the host cuts at `maxBytes`, and the
 * one byte tells a larger file from one of exactly that size.
 */
async function readConfigBytes(fs: ConfigFs, signal?: AbortSignal): Promise<Bytes | 'too-large' | null> {
  const read = await fs.readMany([REPO_CONFIG_PATH], { maxBytes: MAX_CONFIG_FILE_BYTES + 1, ...(signal ? { signal } : {}) });
  let bytes = read.get(REPO_CONFIG_PATH);
  if (!bytes) {
    // Left out: there is no file (the usual case), or it could not be read. `readFile` says which, and throws what the
    // read failed with.
    try {
      bytes = await fs.readFile(REPO_CONFIG_PATH, signal ? { signal } : undefined);
    } catch (err) {
      if (isGitEditError(err, 'NOT_FOUND')) return null;
      throw err;
    }
  }
  return bytes.length > MAX_CONFIG_FILE_BYTES ? 'too-large' : bytes;
}

/** A file that cannot be decoded is reported as an invalid config (a text that is no YAML), not as missing. */
const textOf = (bytes: Bytes): string => tryDecode(bytes)?.text ?? '\u0000';

/**
 * Reads `.gitedit/config.yml` through the codec, for a change to it. `null` when the file does not exist (the defaults
 * apply, FR-REPO-06). A file that cannot be decoded is reported as an invalid config (`'\u0000'`), not as missing.
 * Throws `CONFIG_INVALID` for a file of more than {@link MAX_CONFIG_FILE_BYTES}: it is not used, and not changed.
 */
export async function readConfigText(fs: ConfigFs, signal?: AbortSignal): Promise<string | null> {
  const bytes = await readConfigBytes(fs, signal);
  if (bytes === 'too-large') throw configTooLargeToChange();
  return bytes === null ? null : textOf(bytes);
}

/**
 * Reads and resolves the effective config (repo file + user overrides, REQUIREMENTS §12). A file of more than
 * {@link MAX_CONFIG_FILE_BYTES} is not used: the defaults apply, with a diagnostic.
 */
export async function loadResolvedConfig(fs: ConfigFs, overrides: UserRepoOverrides = {}, signal?: AbortSignal): Promise<ResolvedConfig> {
  const bytes = await readConfigBytes(fs, signal);
  if (bytes === 'too-large') return resolveOversizedConfig(overrides);
  return resolveConfigText(bytes === null ? null : textOf(bytes), overrides);
}
