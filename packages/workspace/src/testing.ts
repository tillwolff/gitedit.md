import type { GitStatusLetter } from '@gitedit/git';
import { labelCollator, ROOT_NODE_ID, type TreeNode, type TreeNodeId, type TreeNodeKind, type TreeSnapshot } from './tree';

/** In-memory ports (FileSystem, GitPort, AppDataStore, Watcher) for tests and mocks (NFR-13). */
export * from './core/memory';

/**
 * Builds a {@link TreeSnapshot} from a nested description. For tests, fixtures and the mock AppServices; the real
 * builder is {@link buildTree}. Children are sorted with the shared collator by title and by file name (alphabetical
 * mode), and change aggregates are computed.
 */
export interface TreeSpecNode {
  readonly kind: Exclude<TreeNodeKind, never>;
  /** File or folder name. */
  readonly name: string;
  /** Title for pages/folder pages; defaults to the name. */
  readonly title?: string;
  readonly status?: GitStatusLetter | null;
  readonly description?: string;
  readonly draft?: boolean;
  readonly sizeBytes?: number;
  /** Folder pages: the page file name (default `README.md`). */
  readonly pageFile?: string;
  readonly children?: readonly TreeSpecNode[];
  /** Asset folders: owning page path. */
  readonly ownerPage?: string;
}

export interface TreeSpecRoot {
  /** Docs root RelPath (`docs`), `''` for the repo root. */
  readonly docsRoot: string;
  /** Title of the root page; `null` if the docs root has no README (plain folder root). */
  readonly title: string | null;
  readonly pageFile?: string;
  readonly status?: GitStatusLetter | null;
  readonly description?: string;
  readonly children: readonly TreeSpecNode[];
}

export function buildTreeSnapshotFromSpec(spec: TreeSpecRoot, version = 1): TreeSnapshot {
  const nodes = new Map<TreeNodeId, TreeNode>();
  const join = (a: string, b: string) => (a ? `${a}/${b}` : b);

  type Built = { node: TreeNode; pages: boolean; assets: boolean };
  const build = (s: TreeSpecNode, parentPath: string, parentId: TreeNodeId): Built => {
    const path = join(parentPath, s.name);
    const isFolder = s.kind === 'folderPage' || s.kind === 'plainFolder' || s.kind === 'assetFolder';
    const id = isFolder ? `${path}/` : path;
    const pagePath = s.kind === 'page' ? path : s.kind === 'folderPage' ? join(path, s.pageFile ?? 'README.md') : null;
    const kids = (s.children ?? []).map((c) => build(c, path, id));
    const node = finish(s, id, path, pagePath, parentId, kids);
    return node;
  };

  const finish = (
    s: TreeSpecNode | null,
    id: string,
    path: string,
    pagePath: string | null,
    parentId: TreeNodeId | null,
    kids: Built[],
    rootTitle?: string | null,
  ): Built => {
    const isAssetKind = (k: TreeNodeKind) => k === 'asset' || k === 'assetFolder';
    let pages = false;
    let assets = false;
    for (const k of kids) {
      const own = k.node.status !== null;
      if (isAssetKind(k.node.kind)) assets ||= own || k.assets || k.pages;
      else pages ||= own || k.pages;
      assets ||= k.assets;
    }
    const byTitle = [...kids].sort((a, b) => labelCollator.compare(a.node.title, b.node.title)).map((k) => k.node.id);
    const byName = [...kids].sort((a, b) => labelCollator.compare(a.node.name, b.node.name)).map((k) => k.node.id);
    const name = s ? s.name : (path.split('/').pop() ?? '');
    const title = s ? (s.title ?? s.name) : (rootTitle ?? name);
    const kind: TreeNodeKind = s ? s.kind : pagePath ? 'folderPage' : 'plainFolder';
    const node: TreeNode = {
      id,
      kind,
      name,
      path,
      pagePath,
      title,
      titleSource: s?.title ? 'frontmatter' : 'filename',
      parentId,
      children: { title: byTitle, filename: byName },
      status: (s ? s.status : null) ?? null,
      descendantChanges: { pages, assets },
      draft: s?.draft ?? false,
      description: s?.description ?? null,
      warnings: [],
      ...(s?.sizeBytes !== undefined ? { sizeBytes: s.sizeBytes } : {}),
      ...(s?.ownerPage !== undefined ? { ownerPage: s.ownerPage } : {}),
    };
    nodes.set(id, node);
    return { node, pages, assets };
  };

  const rootPagePath = spec.title !== null ? join(spec.docsRoot, spec.pageFile ?? 'README.md') : null;
  const rootKids = spec.children.map((c) => build(c, spec.docsRoot, ROOT_NODE_ID));
  const root = finish(null, ROOT_NODE_ID, spec.docsRoot, rootPagePath, null, rootKids, spec.title);
  if (spec.status !== undefined || spec.description !== undefined) {
    nodes.set(ROOT_NODE_ID, { ...root.node, status: spec.status ?? null, description: spec.description ?? null });
  }
  let pageCount = 0;
  for (const n of nodes.values()) if (n.pagePath) pageCount++;
  return { version, docsRoot: spec.docsRoot, rootId: ROOT_NODE_ID, nodes, pageCount, titlesComplete: true };
}
