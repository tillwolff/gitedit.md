import { basename, GitEditError, type FileSystem, type RelPath } from '@gitedit/platform';
import type { ResolvedConfig } from '../config';
import type { TreeNode, TreeSnapshot } from '../tree';
import type { FolderIndexData, GitPort } from '../workspace';
import { join } from '../core/paths';
import { nodeIdForFolder } from './nav';

/**
 * Plain folder index (FR-TREE-02; design-specs/Folder.md): the folder's pages in tree order with title,
 * description, file name, git status and last change ("Edited today" for uncommitted pages, else the last commit),
 * its folders without README.md with their page counts (each has a folder index of its own), plus the hidden asset
 * folders. One `git log` pass covers every clean page of the folder.
 */
export async function buildFolderIndex(
  tree: TreeSnapshot,
  folder: RelPath,
  deps: { config: ResolvedConfig; git?: Pick<GitPort, 'log'>; fs?: Pick<FileSystem, 'statMany'>; signal?: AbortSignal; maxCommits?: number },
): Promise<FolderIndexData> {
  const id = nodeIdForFolder(tree, folder);
  const node = id ? tree.nodes.get(id) : undefined;
  if (!node || (node.kind !== 'plainFolder' && node.kind !== 'folderPage')) {
    throw new GitEditError('NOT_FOUND', `"${folder}" is not a folder in the page tree.`, { details: { path: folder } });
  }
  const children = node.children.title.map((c) => tree.nodes.get(c)).filter((c): c is TreeNode => c !== undefined);
  const entries = children.filter((c) => c.kind === 'page' || c.kind === 'folderPage' || c.kind === 'plainFolder');
  const pages = entries.filter((c) => c.kind !== 'plainFolder');
  const hiddenAssetFolders = children.filter((c) => c.kind === 'assetFolder').map((c) => c.name);

  const dirty = pages.filter((p) => p.status !== null);
  const clean = pages.filter((p) => p.status === null);
  const editedAt = new Map<RelPath, number>();
  if (deps.fs && dirty.length) {
    try {
      const stats = await deps.fs.statMany(dirty.map((p) => p.pagePath!));
      stats.forEach((s, i) => {
        if (s) editedAt.set(dirty[i]!.pagePath!, s.mtimeMs);
      });
    } catch {
      // stats are cosmetic
    }
  }
  const commits = new Map<RelPath, { date: string; oid: string; subject: string }>();
  if (deps.git && clean.length) {
    const wanted = new Set(clean.map((p) => p.pagePath!));
    try {
      let seen = 0;
      for await (const c of deps.git.log({
        paths: [...wanted],
        nameStatus: true,
        limit: deps.maxCommits ?? 500,
        ...(deps.signal ? { signal: deps.signal } : {}),
      })) {
        seen++;
        const touched = c.changes?.map((ch) => ch.path) ?? [];
        // Without name-status (or a one-path log) the commit touches the requested path.
        if (!c.changes && wanted.size === 1) touched.push(...wanted);
        for (const p of touched) {
          if (wanted.has(p) && !commits.has(p)) commits.set(p, { date: c.author.date, oid: c.oid, subject: c.subject });
        }
        if (commits.size === wanted.size || seen >= (deps.maxCommits ?? 500)) break;
      }
    } catch {
      // history is optional (e.g. an unborn branch)
    }
  }
  const sort = node.order ?? deps.config.repo.pages.order;
  return {
    folder: { name: node.name, path: node.path, readmePath: join(node.path, deps.config.repo.pages.folderPageFiles[0] ?? 'README.md') },
    sort,
    pages: entries.map((p) => {
      if (p.kind === 'plainFolder') {
        const fileName = `${p.name}/`;
        return {
          kind: 'folder' as const,
          id: p.id,
          title: p.name,
          description: null,
          fileName,
          path: p.path,
          status: null,
          lastChange: null,
          pageCount: pagesBelow(tree, p),
        };
      }
      const path = p.pagePath!;
      const commit = commits.get(path);
      const edited = editedAt.get(path);
      return {
        kind: 'page' as const,
        id: p.id,
        title: p.title,
        description: p.description,
        fileName: p.kind === 'page' ? p.name : `${p.name}/${basename(path)}`,
        path,
        status: p.status,
        lastChange:
          p.status !== null
            ? { kind: 'working-tree' as const, editedAt: edited ?? Date.now() }
            : commit
              ? { kind: 'commit' as const, date: commit.date, commit: { oid: commit.oid, subject: commit.subject } }
              : null,
      };
    }),
    hiddenAssetFolders,
  };
}

/** Pages and folder pages at or below a folder. */
function pagesBelow(tree: TreeSnapshot, n: TreeNode): number {
  let count = 0;
  for (const id of n.children.filename) {
    const c = tree.nodes.get(id);
    if (c?.kind === 'page' || c?.kind === 'folderPage') count++;
    if (c?.kind === 'folderPage' || c?.kind === 'plainFolder') count += pagesBelow(tree, c);
  }
  return count;
}
