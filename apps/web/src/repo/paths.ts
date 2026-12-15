import { GitEditError, hasDotSegment, hasGitSegment } from '@gitedit/platform';

export { hasGitSegment };

/**
 * Where repositories live in the Origin Private File System: each one is a folder `repos/<name>/` holding its working
 * tree and its `.git` folder (web plan: "Files"). The web shell names a repository by the path `/repos/<name>`, which
 * is what the shared app sees as a repository root ("host path"); nothing outside `/repos/` can be opened.
 */
export const REPOS_DIR = 'repos';
/** Next to `repos/`: one empty file per repository folder whose clone has not finished (`host.ts`). */
export const INCOMPLETE_DIR = '.incomplete-clones';

/** The root path of the repository named `name`. */
export const repoRootPath = (name: string): string => `/${REPOS_DIR}/${name}`;

/**
 * The repository name of `/repos/<name>` (a trailing `/` is fine). `null` for any other path, and for names OPFS or
 * the app would trip over: empty, `.` or `..`, a `/` or `\`, control characters, `.git`, or not NFC.
 */
export function repoNameOf(absPath: string): string | null {
  if (typeof absPath !== 'string') return null;
  const prefix = `/${REPOS_DIR}/`;
  if (!absPath.startsWith(prefix)) return null;
  const name = absPath.slice(prefix.length).replace(/\/$/, '');
  return isRepoName(name) ? name : null;
}

export function isRepoName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\]/.test(name) &&
    // oxlint-disable-next-line no-control-regex -- control characters are exactly what this refuses
    !/[\u0000-\u001f\u007f]/.test(name) &&
    !/^\.git$/i.test(name) &&
    name.normalize('NFC') === name
  );
}

/**
 * `OUTSIDE_WORKSPACE` for paths inside the git folder (only git may change it) and for names Windows reads as `.` or
 * `..` (a repository the web app commits to is checked out on Windows too): the desktop host's rule.
 */
export function requireWorkingTreePath(path: unknown, what: string): void {
  if (typeof path === 'string' && hasGitSegment(path))
    throw new GitEditError('OUTSIDE_WORKSPACE', `${what}: "${path}" is inside the git directory, which only git may change.`, { details: { path } });
  if (typeof path === 'string' && hasDotSegment(path))
    throw new GitEditError('OUTSIDE_WORKSPACE', `${what}: "${path}" has a name Windows reads as "." or "..".`, { details: { path } });
}

/** A stable id for the repository at `root` (hex, like the desktop's ids, so app data and drafts key the same way). */
export async function repoIdOf(root: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`opfs:${root}`));
  return [...new Uint8Array(digest).slice(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Folders of the user's computer (the local folder mode, F59; `local.ts`): `/local/<id>`, where `id` names the folder
 * in the page's store of picked folders (`openLocalFolderStore`). Kept here, apart from the worker's git, because the
 * page uses these too.
 */
export const LOCAL_DIR = 'local';

/** The repository root of the local folder `id`. */
export const localRootPath = (id: string): string => `/${LOCAL_DIR}/${id}`;

/** The folder id of `/local/<id>` (16 hex digits; a trailing `/` is fine), else `null`. */
export function localFolderIdOf(absPath: string): string | null {
  if (typeof absPath !== 'string') return null;
  const m = /^\/local\/([0-9a-f]{16})\/?$/.exec(absPath);
  return m ? m[1]! : null;
}
