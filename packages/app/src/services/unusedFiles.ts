import type { RepoPath, UnusedFile, UnusedFilesView } from './types';

/**
 * Builds the "Unused files" report (FR-ASSET-09) from the unused files a link index found: names and folders relative
 * to the docs root, sorted by path. Shared by the real and the mock services.
 */
export function unusedFilesView(
  docsRoot: RepoPath,
  folder: RepoPath,
  found: readonly { readonly path: RepoPath; readonly sizeBytes: number | null }[],
  complete: boolean,
): UnusedFilesView {
  const rel = (p: RepoPath) => (docsRoot === '' ? p : p === docsRoot ? '' : p.startsWith(`${docsRoot}/`) ? p.slice(docsRoot.length + 1) : p);
  const files: UnusedFile[] = [...found]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(({ path, sizeBytes }) => {
      const slash = path.lastIndexOf('/');
      const dir = rel(slash < 0 ? '' : path.slice(0, slash));
      return { path, name: path.slice(slash + 1), folder: dir === '' ? '' : `${dir}/`, sizeBytes };
    });
  const relFolder = rel(folder);
  return {
    folder,
    displayFolder: relFolder === '' ? (docsRoot === '' ? '/' : `${docsRoot}/`) : `${relFolder}/`,
    files,
    totalBytes: files.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0),
    complete,
  };
}
