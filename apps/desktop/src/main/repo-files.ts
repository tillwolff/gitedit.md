import { lstat, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative } from 'node:path';
import { GitEditError } from '@gitedit/platform';
import { OPENABLE_REPOSITORY_FILES, type OpenableRepositoryFile } from '@gitedit/platform-electron';

/**
 * Settings > Checks "Open file" in main (`MainApi.openRepositoryFile`; FR-CHECK-15, FR-CHECK-19, NFR-07): opens the
 * checks settings or the project dictionary of the window's repository in the app the OS uses for it.
 *
 * The renderer is not trusted, so it only names which of the two files it means. Main builds the path itself, from the
 * window's repository root (a folder main trusts: granted to the host through a dialog, a launch path, the recent list
 * or the user's confirmation) and its own segments for the file, and opens it only when every step is what it should
 * be: `.gitedit` a real folder, the file a plain file (no symbolic link or junction anywhere below the root), and its
 * real path still inside the repository. The OS then picks the app by the file's extension (`.json`, `.txt`), so a
 * repository cannot make the app run a program through this call. Electron-free (tests pass `openPath`).
 */

/** The segments of each allowed file under the repository root (main's own list; never split from renderer input). */
const SEGMENTS: ReadonlyMap<string, readonly string[]> = new Map(OPENABLE_REPOSITORY_FILES.map((p) => [p, p.split('/')]));

export interface RepositoryFileOpenerDeps {
  /** The repository root of the window that asks (`MainApi.setWindowRepository`); `null` while it shows Welcome. */
  readonly repoRoot: () => string | null;
  /** Whether main trusts the folder (`RepositoryFolderGrants.isTrusted`). */
  readonly isTrusted: (absRoot: string) => boolean;
  /** `shell.openPath`: resolves with an error message, `''` when the OS opened the file. */
  readonly openPath: (absPath: string) => Promise<string>;
}

/** `true` for the names {@link openRepositoryFile} accepts. */
export function isOpenableRepositoryFile(file: unknown): file is OpenableRepositoryFile {
  return typeof file === 'string' && SEGMENTS.has(file);
}

const fsCode = (err: unknown): string | undefined => (err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined) as string | undefined;

function fsError(err: unknown, file: string): GitEditError {
  const code = fsCode(err);
  if (code === 'ENOENT' || code === 'ENOTDIR') return new GitEditError('NOT_FOUND', `${file} does not exist.`, { details: { path: file } });
  if (code === 'EACCES' || code === 'EPERM') return new GitEditError('PERMISSION_DENIED', `GitEdit may not read ${file}.`, { details: { path: file } });
  return new GitEditError('IO_ERROR', `${file} could not be read.`, { details: { path: file, code: code ?? null } });
}

/**
 * The absolute (real) path of `file` in the repository at `absRoot`, after checking each step with `lstat`:
 * `NOT_FOUND` when something is missing, `PERMISSION_DENIED` for a link, a folder or another non-file in the way, or
 * a real path outside the repository.
 */
export async function resolveRepositoryFile(absRoot: string, file: OpenableRepositoryFile): Promise<string> {
  const segments = SEGMENTS.get(file);
  if (!segments) throw new GitEditError('INVALID_ARGUMENT', 'Only the repository’s checks files can be opened this way.');
  let root: string;
  try {
    root = await realpath(absRoot);
  } catch (err) {
    throw fsCode(err) === 'ENOENT' ? new GitEditError('NOT_FOUND', 'The repository folder does not exist any more.') : fsError(err, file);
  }
  let at = root;
  for (let i = 0; i < segments.length; i++) {
    at = join(at, segments[i]!);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(at);
    } catch (err) {
      throw fsError(err, file);
    }
    const last = i === segments.length - 1;
    if (st.isSymbolicLink())
      throw new GitEditError('PERMISSION_DENIED', `${last ? file : segments.slice(0, i + 1).join('/')} is a link, so GitEdit does not open it.`, {
        details: { path: file },
      });
    if (last ? !st.isFile() : !st.isDirectory())
      throw new GitEditError('PERMISSION_DENIED', last ? `${file} is not a file.` : `${segments.slice(0, i + 1).join('/')} is not a folder.`, {
        details: { path: file },
      });
  }
  let real: string;
  try {
    real = await realpath(at);
  } catch (err) {
    throw fsError(err, file);
  }
  const rel = relative(root, real);
  if (rel === '' || isAbsolute(rel) || rel.split(/[\\/]/)[0] === '..')
    throw new GitEditError('PERMISSION_DENIED', `${file} is outside the repository.`, { details: { path: file } });
  return real;
}

/**
 * `MainApi.openRepositoryFile`: validates the name (`INVALID_ARGUMENT`), needs a trusted repository root for the window
 * (`NO_REPOSITORY`, `PERMISSION_DENIED`), resolves the file ({@link resolveRepositoryFile}) and hands it to the OS
 * (`UNSUPPORTED` with the OS's reason when no app opened it).
 */
export async function openRepositoryFile(file: unknown, deps: RepositoryFileOpenerDeps): Promise<void> {
  if (!isOpenableRepositoryFile(file)) {
    throw new GitEditError('INVALID_ARGUMENT', 'Only the repository’s checks files can be opened this way.', {
      details: { file: typeof file === 'string' ? file.slice(0, 200) : typeof file },
    });
  }
  const root = deps.repoRoot();
  if (!root) throw new GitEditError('NO_REPOSITORY', 'No repository is open in this window.');
  if (!isAbsolute(root) || !deps.isTrusted(root)) throw new GitEditError('PERMISSION_DENIED', 'GitEdit does not open files of this folder.');
  const abs = await resolveRepositoryFile(root, file);
  const error = await deps.openPath(abs);
  if (error) {
    const reason = error.trim().replace(/[.\s]+$/, '');
    throw new GitEditError('UNSUPPORTED', `No app opened ${file}: ${reason}. Choose an app for ${extname(file)} files, or show the file in its folder.`, {
      details: { path: file },
    });
  }
}
