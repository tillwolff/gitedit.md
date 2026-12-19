import { basename, type FileSystem, type RelPath } from '@gitedit/platform';
import picomatch from 'picomatch';
import { DEFAULT_REPO_CONFIG, docsRootLabel, resolveConfig, type ResolvedConfig } from '../config';
import { loadResolvedConfig } from '../config/io';
import type { TreeNode, TreeSnapshot } from '../tree';
import { buildTree } from '../tree';
import type { DocsRootCandidate, DocsRootPreview, DocsRootPreviewNode, GitPort } from '../workspace';
import { compareCodeUnits, isMarkdownPath, isUnder } from '../core/paths';
import { listRepository, type RepoListing } from './listing';
import { PageMetaCache, orderFilePaths, readOrderFiles, resolvePageMeta, treeInputFrom } from './loader';

/**
 * Setup (FR-REPO-05, FR-REPO-08; design-specs/Setup.md): docs-root candidates with Markdown counts and a read-only
 * top-level preview of the tree a root produces. Nothing is written.
 */

type Ports = { fs: Pick<FileSystem, 'readFile' | 'readMany'>; git: Pick<GitPort, 'indexEntries' | 'status' | 'readBlobs'> };

/**
 * Markdown files of the listing (so `.gitignore` applies) outside the default excludes (`node_modules`). The repo
 * config's own excludes are not applied here: the option row counts Markdown files, the preview counts pages.
 * Deleted files do not count.
 */
function markdownFiles(listing: RepoListing): RelPath[] {
  const exclude = picomatch(DEFAULT_REPO_CONFIG.exclude as string[], { dot: true });
  return listing.files.filter((f) => !f.deleted && isMarkdownPath(f.path) && !f.path.startsWith('.gitedit/') && !exclude(f.path)).map((f) => f.path);
}

export async function listDocsRootCandidatesImpl(ports: Ports): Promise<DocsRootCandidate[]> {
  const listing = await listRepository(ports.git);
  const md = markdownFiles(listing);
  const counts = new Map<string, number>();
  for (const p of md) {
    const slash = p.indexOf('/');
    if (slash < 0) continue;
    const top = p.slice(0, slash);
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  const folders = [...counts.keys()].sort(compareCodeUnits);
  const docs = folders.find((f) => f === 'docs') ?? folders.find((f) => f.toLowerCase() === 'docs');
  let suggested: string | null = docs ?? null;
  if (suggested === null) {
    let best = 0;
    for (const f of folders) {
      const n = counts.get(f)!;
      if (n > best) {
        best = n;
        suggested = f;
      }
    }
  }
  const out: DocsRootCandidate[] = [{ id: 'root', path: '', label: '/ (repo root)', markdownFileCount: md.length, suggested: suggested === null }];
  for (const f of folders) out.push({ id: f, path: f, label: docsRootLabel(f), markdownFileCount: counts.get(f)!, suggested: f === suggested });
  return out;
}

/** Top-level preview: root page first, then the root's children (asset folders left out), as on the Setup board. */
export async function previewDocsRootImpl(ports: Ports, root: RelPath, o: { maxNodes?: number } = {}): Promise<DocsRootPreview> {
  const [listing, base] = await Promise.all([listRepository(ports.git), loadConfigOrDefault(ports.fs)]);
  const config: ResolvedConfig = { ...base, space: { name: base.space.name, root } };
  const files = treeInputFrom(listing, config);
  // Titles are needed for the top level only: root-level pages and the folder-page files of top-level folders.
  const topLevel = files.filter((f) => isMarkdownPath(f.path) && depthBelow(f.path, root) <= 1);
  const cache = new PageMetaCache(null, '', { titleSource: config.repo.pages.titleSource, orderKey: config.repo.pages.orderKey });
  const refs = topLevel.map((f) => ({ path: f.path, oid: f.oid, indexOid: listing.byPath.get(f.path)?.indexOid ?? null, deleted: f.deleted ?? false }));
  const meta = await resolvePageMeta(refs, cache, ports, { titleSource: config.repo.pages.titleSource, orderKey: config.repo.pages.orderKey });
  const orderFiles = config.repo.pages.order === 'orderFile' ? await readOrderFiles(orderFilePaths(listing, config), ports.fs) : new Map<RelPath, string[]>();
  const tree = buildTree(files, meta, config, orderFiles);
  return previewFromTree(tree, o.maxNodes ?? 50);
}

/** Builds the preview rows from a tree (exported for tests and the mock). */
export function previewFromTree(tree: TreeSnapshot, maxNodes = 50): DocsRootPreview {
  const root = tree.nodes.get(tree.rootId)!;
  const nodes: DocsRootPreviewNode[] = [];
  if (root.pagePath) nodes.push({ kind: 'page', title: root.title, meta: basename(root.pagePath), depth: 0 });
  for (const id of root.children.title) {
    const n = tree.nodes.get(id);
    if (!n || n.kind === 'asset' || n.kind === 'assetFolder') continue;
    if (nodes.length >= maxNodes) break;
    if (n.kind === 'page') nodes.push({ kind: 'page', title: n.title, meta: n.name, depth: 0 });
    else if (n.kind === 'folderPage') nodes.push({ kind: 'folderPage', title: n.title, meta: `${basename(n.pagePath!)} + ${pagesBelow(tree, n)}`, depth: 0 });
    else {
      const count = pagesBelow(tree, n);
      nodes.push({ kind: 'folder', title: n.title, meta: `${count} ${count === 1 ? 'page' : 'pages'}`, depth: 0 });
    }
  }
  return { root: tree.docsRoot, pageCount: tree.pageCount, nodes };
}

function pagesBelow(tree: TreeSnapshot, n: TreeNode): number {
  let count = 0;
  const visit = (node: TreeNode) => {
    for (const id of node.children.title) {
      const c = tree.nodes.get(id);
      if (!c) continue;
      if (c.kind === 'page' || c.kind === 'folderPage') count++;
      if (c.kind === 'folderPage' || c.kind === 'plainFolder') visit(c);
    }
  };
  visit(n);
  return count;
}

async function loadConfigOrDefault(fs: Pick<FileSystem, 'readFile' | 'readMany'>): Promise<ResolvedConfig> {
  try {
    return await loadResolvedConfig(fs);
  } catch {
    return resolveConfig(DEFAULT_REPO_CONFIG as never, {}, false);
  }
}

function depthBelow(path: RelPath, root: RelPath): number {
  if (!isUnder(path, root)) return Infinity;
  const rel = root === '' ? path : path.slice(root.length + 1);
  let n = 0;
  for (let i = 0; i < rel.length; i++) if (rel.charCodeAt(i) === 47) n++;
  return n;
}
