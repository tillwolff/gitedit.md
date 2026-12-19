import { basename, compileGlobs, globBudget, validateFileName, WINDOWS_MAX_PATH, type NameProblem, type RelPath } from '@gitedit/platform';
import type { GitStatusLetter } from '@gitedit/git';
import type { OrderMode, ResolvedConfig } from '../config';
import type { EditRequest } from '../edits';
import type {
  BuildTreeOptions,
  PageMeta,
  TreeChangeSummary,
  TreeInputFile,
  TreeNode,
  TreeNodeId,
  TreeNodeKind,
  TreePatch,
  TreeSnapshot,
  TreeWarning,
} from '../tree';
import { compareCodeUnits, isAssetPath, isMarkdownPath, isUnder, join, pageStem } from '../core/paths';
import { isHiddenAgentFile } from './agents';
import { labelCollator, ROOT_NODE_ID } from './constants';

/**
 * The pure tree builder (REQUIREMENTS §3 folder page rules, FR-TREE-01/03/04/10/11/14/15). Given the listed files,
 * cached page metadata, the config and `.order` contents it produces an immutable snapshot. With
 * `options.previous`, unchanged nodes keep their identity (structural sharing), and an unchanged tree returns the
 * previous snapshot itself.
 */
export function buildTreeImpl(
  files: readonly TreeInputFile[],
  meta: ReadonlyMap<RelPath, PageMeta>,
  config: ResolvedConfig,
  orderFiles: ReadonlyMap<RelPath, readonly string[]>,
  options: BuildTreeOptions = {},
): TreeSnapshot {
  const docsRoot = config.space.root;
  const filter = createFileFilter(config);
  // The place of each folder-page name in the configured order, the first place when a name is listed twice. The list
  // is the repository's text: a folder is looked at once, however long the list is.
  const pageRank = new Map<string, number>();
  config.repo.pages.folderPageFiles.forEach((f, i) => {
    const name = f.toLowerCase();
    if (!pageRank.has(name)) pageRank.set(name, i);
  });
  const orderByFolder = normalizeOrderFiles(orderFiles, config.repo.pages.orderFile);

  // 1. Folders and their direct entries.
  interface Dir {
    path: RelPath;
    files: TreeInputFile[];
    dirs: Map<string, Dir>;
  }
  const rootDir: Dir = { path: docsRoot, files: [], dirs: new Map() };
  const dirFor = (folder: RelPath): Dir => {
    if (folder === docsRoot) return rootDir;
    const rel = docsRoot === '' ? folder : folder.slice(docsRoot.length + 1);
    let d = rootDir;
    let path = docsRoot;
    for (const seg of rel.split('/')) {
      path = join(path, seg);
      let next = d.dirs.get(seg);
      if (!next) {
        next = { path, files: [], dirs: new Map() };
        d.dirs.set(seg, next);
      }
      d = next;
    }
    return d;
  };
  const changeFiles: TreeInputFile[] = [];
  for (const f of files) {
    if (!filter(f.path)) continue;
    if (f.status) changeFiles.push(f);
    if (f.deleted) continue;
    const slash = f.path.lastIndexOf('/');
    dirFor(slash < 0 ? '' : f.path.slice(0, slash)).files.push(f);
  }

  const nodes = new Map<TreeNodeId, TreeNode>();
  const rootPathLength = options.rootPathLength ?? 60;
  let titlesComplete = true;
  const ownerByAssetDir = assetDirOwnerMatcher(config.repo.assets.pageAssetsDir);

  type Built = Built0;

  const nameWarnings = (name: string, path: RelPath, isPage: boolean): TreeWarning[] => {
    const out: TreeWarning[] = [];
    const problems = validateFileName(name).filter((p) => p !== 'not-nfc');
    if (problems.length) {
      out.push({
        code: 'invalid-name',
        message: `"${name}" ${problems.map(describeNameProblem).join(' and ')}.`,
        fix: { label: `Rename ${name}…`, request: { kind: 'rename', target: path, renameFile: true } satisfies EditRequest },
      });
    }
    if (rootPathLength + 1 + path.length >= WINDOWS_MAX_PATH) {
      out.push({
        code: 'path-too-long',
        message: `The path is close to the ${WINDOWS_MAX_PATH}-character limit on Windows${isPage ? '; consider a shorter file name' : ''}.`,
      });
    }
    return out;
  };

  /**
   * The node of the page `pagePath` in `options.previous`. A page whose metadata is not read yet keeps the title, draft
   * flag and description it had there (still `titleSource: 'pending'`): a refresh after a change of the page (a Sync,
   * changes put back) publishes a first snapshot before it read the page again, which showed its file name for a moment,
   * in the tree and in what the app said about the page (FR-TREE-03).
   */
  let previousByPage: Map<RelPath, TreeNode> | null = null;
  const previousOf = (pagePath: RelPath): TreeNode | undefined => {
    if (!options.previous) return undefined;
    if (!previousByPage) {
      previousByPage = new Map();
      for (const n of options.previous.nodes.values()) if (n.pagePath !== null) previousByPage.set(n.pagePath, n);
    }
    return previousByPage.get(pagePath);
  };

  const pageNode = (f: TreeInputFile, parentId: TreeNodeId): Built => {
    const name = basename(f.path);
    const m = meta.get(f.path);
    if (!m) titlesComplete = false;
    const before = m ? undefined : previousOf(f.path);
    const node: TreeNode = {
      id: f.path,
      kind: 'page',
      name,
      path: f.path,
      pagePath: f.path,
      title: m ? (m.title ?? pageStem(name)) : (before?.title ?? pageStem(name)),
      titleSource: m ? (m.title !== null ? (m.titleSource ?? 'filename') : 'filename') : 'pending',
      parentId,
      children: EMPTY_CHILDREN,
      status: f.status,
      descendantChanges: NO_CHANGES,
      draft: m ? m.draft : (before?.draft ?? false),
      description: m ? m.description : (before?.description ?? null),
      warnings: nameWarnings(name, f.path, true),
    };
    return { node, orderValue: m?.order ?? null };
  };

  const assetNode = (f: TreeInputFile, parentId: TreeNodeId, ownerPage?: RelPath): Built => {
    const name = basename(f.path);
    const node: TreeNode = {
      id: f.path,
      kind: 'asset',
      name,
      path: f.path,
      pagePath: null,
      title: name,
      titleSource: 'filename',
      parentId,
      children: EMPTY_CHILDREN,
      status: f.status,
      descendantChanges: NO_CHANGES,
      draft: false,
      description: null,
      warnings: nameWarnings(name, f.path, false),
      ...(f.size !== undefined ? { sizeBytes: f.size } : {}),
      ...(ownerPage !== undefined ? { ownerPage } : {}),
    };
    return { node, orderValue: null };
  };

  const hasMarkdownCache = new Map<Dir, boolean>();
  const hasMarkdown = (d: Dir): boolean => {
    let v = hasMarkdownCache.get(d);
    if (v === undefined) {
      v = d.files.some((f) => isMarkdownPath(f.path)) || [...d.dirs.values()].some(hasMarkdown);
      hasMarkdownCache.set(d, v);
    }
    return v;
  };

  /** Builds a folder (post-order). `siblingPages` are the parent's Markdown file names (for owner/clash checks). */
  const folderNode = (d: Dir, parentId: TreeNodeId | null, inAssetFolder: boolean, ownerPage: RelPath | undefined): Built => {
    const isRoot = parentId === null;
    const id = isRoot ? ROOT_NODE_ID : `${d.path}/`;
    const name = isRoot ? (docsRoot === '' ? '' : basename(docsRoot)) : basename(d.path);
    const warnings: TreeWarning[] = [];

    // Folder page resolution: case-insensitive, configured order, first match wins (REQUIREMENTS §3).
    const md = inAssetFolder ? [] : d.files.filter((f) => isMarkdownPath(f.path));
    const candidates = md
      .map((file) => ({ file, rank: pageRank.get(basename(file.path).toLowerCase()) ?? -1 }))
      .filter((c) => c.rank >= 0)
      .sort((a, b) => a.rank - b.rank || compareCodeUnits(a.file.path, b.file.path))
      .map((c) => c.file);
    const page = candidates[0] ?? null;
    if (candidates.length > 1) {
      const losers = candidates.slice(1);
      const sameName = losers.filter((l) => basename(l.path).toLowerCase() === basename(page!.path).toLowerCase());
      const others = losers.filter((l) => !sameName.includes(l));
      if (others.length) {
        warnings.push({
          code: 'multiple-folder-page-files',
          message: `${[page!, ...others].map((f) => basename(f.path)).join(' and ')} are both in this folder; ${basename(page!.path)} is shown.`,
          related: others.map((f) => f.path),
          fix: { label: `Rename ${basename(others[0]!.path)}…`, request: { kind: 'rename', target: others[0]!.path, renameFile: true } },
        });
      }
      if (sameName.length) {
        warnings.push({
          code: 'case-clash',
          message: `${[page!, ...sameName].map((f) => basename(f.path)).join(' and ')} differ only in case; they break on Windows and macOS.`,
          related: sameName.map((f) => f.path),
          fix: { label: `Rename ${basename(sameName[0]!.path)}…`, request: { kind: 'rename', target: sameName[0]!.path, renameFile: true } },
        });
      }
    }
    const kind: TreeNodeKind = isRoot
      ? page
        ? 'folderPage'
        : 'plainFolder'
      : inAssetFolder
        ? 'assetFolder'
        : page
          ? 'folderPage'
          : hasMarkdown(d)
            ? 'plainFolder'
            : 'assetFolder';
    const childAssetMode = kind === 'assetFolder';

    // Children.
    const kids: Built[] = [];
    const pageFileSet = new Set(candidates);
    const pageNames = new Map<string, RelPath>();
    const stems = new Map<string, RelPath>();
    for (const f of d.files) {
      if (pageFileSet.has(f)) continue;
      if (!childAssetMode && isMarkdownPath(f.path)) {
        const b = pageNode(f, id);
        kids.push(b);
        pageNames.set(pageStem(b.node.name).toLowerCase(), f.path);
        stems.set(pageStem(b.node.name), f.path);
      } else {
        kids.push(assetNode(f, id, childAssetMode ? ownerPage : undefined));
      }
    }
    for (const sub of d.dirs.values()) {
      let owner: RelPath | undefined = childAssetMode ? ownerPage : undefined;
      const subName = basename(sub.path);
      const pageName = ownerByAssetDir(subName);
      if (pageName !== null && owner === undefined && !hasMarkdown(sub)) {
        // `deploy.assets` next to `deploy.md`, or `foo/foo.assets` inside the folder page `foo` (Q-12).
        const sibling = stems.get(pageName);
        if (sibling) owner = sibling;
        else if (page && !isRoot && pageName === name) owner = page.path;
        else {
          const folderSibling = d.dirs.get(pageName);
          const fp = folderSibling ? folderPageFileOf(folderSibling.files, pageRank) : null;
          if (fp) owner = fp.path;
        }
      }
      kids.push(folderNode(sub, id, childAssetMode, owner));
    }

    // Structural warnings between siblings (FR-TREE-15).
    const byLower = new Map<string, Built[]>();
    for (const k of kids) {
      // Always checked case-insensitively: clones travel between operating systems (IMPLEMENTATION 3.8).
      const key = k.node.name.toLowerCase();
      const list = byLower.get(key);
      if (list) list.push(k);
      else byLower.set(key, [k]);
    }
    const extraWarnings = new Map<Built, TreeWarning[]>();
    const addWarning = (b: Built, w: TreeWarning) => {
      const list = extraWarnings.get(b);
      if (list) list.push(w);
      else extraWarnings.set(b, [w]);
    };
    for (const group of byLower.values()) {
      if (group.length < 2) continue;
      for (const b of group) {
        const others = group.filter((o) => o !== b);
        addWarning(b, {
          code: 'case-clash',
          message: `"${b.node.name}" and "${others.map((o) => o.node.name).join('", "')}" differ only in case; they break on Windows and macOS.`,
          related: others.map((o) => o.node.path),
          fix: { label: `Rename ${b.node.name}…`, request: { kind: 'rename', target: b.node.path, renameFile: true } },
        });
      }
    }
    if (!childAssetMode) {
      for (const k of kids) {
        if (k.node.kind !== 'folderPage') continue;
        const leaf = pageNames.get(k.node.name.toLowerCase());
        if (!leaf) continue;
        const leafBuilt = kids.find((x) => x.node.path === leaf)!;
        const leafName = leafBuilt.node.name;
        const folderPage = k.node.pagePath!;
        addWarning(k, {
          code: 'page-and-folder-page',
          message: `${leafName} is next to the folder page ${k.node.name}/; merge them or rename one.`,
          related: [leaf],
          fix: { label: `Rename ${leafName}…`, request: { kind: 'rename', target: leaf, renameFile: true } },
        });
        addWarning(leafBuilt, {
          code: 'page-and-folder-page',
          message: `${leafName} is next to the folder page ${k.node.name}/ (${basename(folderPage)}); merge them or rename one.`,
          related: [folderPage],
          fix: { label: `Rename ${leafName}…`, request: { kind: 'rename', target: leaf, renameFile: true } },
        });
      }
    }
    const finalKids: Built[] = kids.map((k) => {
      const extra = extraWarnings.get(k);
      if (!extra) return k;
      const node = { ...k.node, warnings: [...k.node.warnings, ...extra] };
      nodes.set(node.id, node);
      return { node, orderValue: k.orderValue };
    });

    // Order (FR-TREE-04).
    const mode = config.repo.pages.order;
    const orderList = mode === 'orderFile' ? orderByFolder.get(d.path) : undefined;
    const effective: OrderMode = mode === 'orderFile' ? (orderList ? 'orderFile' : 'alphabetical') : mode;
    const byTitle = sortChildren(finalKids, effective, 'title', orderList, warnings);
    const byName = sortChildren(finalKids, effective, 'filename', orderList, null);

    // Status aggregation (FR-TREE-10): pages vs assets, assets do not bubble while hidden (design PageTree §4).
    let pages = false;
    let assets = false;
    for (const k of finalKids) {
      const own = k.node.status !== null;
      if (k.node.kind === 'asset' || k.node.kind === 'assetFolder') assets ||= own || k.node.descendantChanges.assets || k.node.descendantChanges.pages;
      else pages ||= own || k.node.descendantChanges.pages;
      assets ||= k.node.descendantChanges.assets;
    }

    // Title.
    let title = name;
    let titleSource: TreeNode['titleSource'] = 'filename';
    let draft = false;
    let description: string | null = null;
    let orderValue: number | null = null;
    if (page) {
      const m = meta.get(page.path);
      if (!m) {
        titlesComplete = false;
        titleSource = 'pending';
        const before = previousOf(page.path);
        if (before) {
          title = before.title;
          draft = before.draft;
          description = before.description;
        }
      } else {
        if (m.title !== null) {
          title = m.title;
          titleSource = m.titleSource ?? 'filename';
        }
        draft = m.draft;
        description = m.description;
        orderValue = m.order;
      }
    }
    if (isRoot && title === '') title = config.space.name;
    if (!isRoot) warnings.push(...nameWarnings(name, d.path, false));

    const node: TreeNode = {
      id,
      kind,
      name,
      path: d.path,
      pagePath: page?.path ?? null,
      title,
      titleSource,
      parentId,
      children: { title: byTitle, filename: byName },
      status: page?.status ?? null,
      descendantChanges: pages || assets ? { pages, assets } : NO_CHANGES,
      draft,
      description,
      warnings,
      order: effective,
      ...(ownerPage !== undefined && kind === 'assetFolder' ? { ownerPage } : {}),
    };
    for (const k of finalKids) if (!nodes.has(k.node.id)) nodes.set(k.node.id, k.node);
    nodes.set(id, node);
    return { node, orderValue };
  };

  const root = folderNode(rootDir, null, false, undefined);
  nodes.set(ROOT_NODE_ID, root.node);

  let pageCount = 0;
  for (const n of nodes.values()) if (n.kind === 'page' || n.kind === 'folderPage') pageCount++;
  const changes = summarizeChanges(changeFiles, nodes);

  const prev = options.previous;
  if (prev) {
    let same = prev.nodes.size === nodes.size && prev.docsRoot === docsRoot && prev.titlesComplete === titlesComplete;
    for (const [id, n] of nodes) {
      const p = prev.nodes.get(id);
      if (p && nodesEqual(p, n)) nodes.set(id, p);
      else same = false;
    }
    same &&= agentFilesEqual(prev.agentFiles, options.agentFiles) && changesEqual(prev.changes, changes);
    if (same) return prev;
  }
  return {
    version: options.version ?? (prev ? prev.version + 1 : 1),
    docsRoot,
    rootId: ROOT_NODE_ID,
    nodes,
    pageCount,
    titlesComplete,
    agentFiles: options.agentFiles ?? prev?.agentFiles ?? [],
    changes,
  };
}

/** Patch from `prev` to `next` (node identity first, then a field comparison). */
export function diffTreesImpl(prev: TreeSnapshot, next: TreeSnapshot): TreePatch {
  const upserts: TreeNode[] = [];
  const removals: TreeNodeId[] = [];
  for (const [id, n] of next.nodes) {
    const p = prev.nodes.get(id);
    if (p !== n && (!p || !nodesEqual(p, n))) upserts.push(n);
  }
  for (const id of prev.nodes.keys()) if (!next.nodes.has(id)) removals.push(id);
  return {
    fromVersion: prev.version,
    toVersion: next.version,
    upserts,
    removals,
    ...(prev.titlesComplete !== next.titlesComplete ? { titlesComplete: next.titlesComplete } : {}),
    ...(!agentFilesEqual(prev.agentFiles, next.agentFiles) ? { agentFiles: next.agentFiles ?? [] } : {}),
    ...(!changesEqual(prev.changes, next.changes) && next.changes ? { changes: next.changes } : {}),
  };
}

/**
 * Include/exclude/docs-root filter for tree files (FR-REPO-05, FR-REPO-08). Agent instruction files (`AGENTS.md`,
 * `CLAUDE.md`, ...) are not documentation pages: they are kept out of the page tree (`isHiddenAgentFile`) and listed in
 * `TreeSnapshot.agentFiles` instead (FR-AI-03).
 */
export function createFileFilter(config: ResolvedConfig): (path: RelPath) => boolean {
  const root = config.space.root;
  // `include` and `exclude` are the repository's text: they are matched in bounded time by `@gitedit/platform`'s own
  // matcher (R3-8), never by a regular expression made of them, and the patterns of both lists together have a limit
  // (`globBudget`; the config's diagnostics say which pattern is the first one over it).
  const budget = globBudget();
  const include = compileGlobs(config.repo.include, budget).matches;
  const exclude = compileGlobs(config.repo.exclude, budget).matches;
  const orderFile = config.repo.pages.orderFile;
  return (path) => {
    if (!isUnder(path, root) || path === root) return false;
    if (path.startsWith('.git/') || path.startsWith('.gitedit/')) return false;
    if (basename(path) === orderFile) return false;
    if (isHiddenAgentFile(path)) return false;
    if (exclude(path)) return false;
    return include(path) || isAssetPath(path);
  };
}

/** Change summary for the tree footer: files changed under the docs root, and the pages they belong to. */
function summarizeChanges(changed: readonly TreeInputFile[], nodes: ReadonlyMap<TreeNodeId, TreeNode>): TreeChangeSummary {
  const pages = new Set<string>();
  for (const f of changed) {
    if (isMarkdownPath(f.path)) {
      pages.add(f.path);
      continue;
    }
    const n = nodes.get(f.path);
    let owner: string | undefined = n?.ownerPage;
    let parent = n?.parentId ? nodes.get(n.parentId) : undefined;
    while (!owner && parent && parent.kind === 'assetFolder') {
      owner = parent.ownerPage;
      parent = parent.parentId ? nodes.get(parent.parentId) : undefined;
    }
    pages.add(owner ?? f.path);
  }
  return { changeCount: changed.length, pageCount: pages.size };
}

function sortChildren(
  kids: readonly Built0[],
  mode: OrderMode,
  labels: 'title' | 'filename',
  orderList: readonly string[] | undefined,
  warnings: TreeWarning[] | null,
): TreeNodeId[] {
  const label = (b: Built0) => (labels === 'title' ? b.node.title : b.node.name);
  const alpha = (a: Built0, b: Built0) => labelCollator.compare(label(a), label(b)) || compareCodeUnits(a.node.name, b.node.name);
  const list = [...kids];
  if (mode === 'frontmatter') {
    const seen = new Map<number, string>();
    for (const k of list) {
      if (k.orderValue === null || warnings === null) continue;
      const other = seen.get(k.orderValue);
      if (other !== undefined) warnings.push({ code: 'order-conflict', message: `"${other}" and "${k.node.name}" have the same order value ${k.orderValue}.` });
      else seen.set(k.orderValue, k.node.name);
    }
    list.sort((a, b) => {
      if (a.orderValue !== null && b.orderValue !== null) return a.orderValue - b.orderValue || alpha(a, b);
      if (a.orderValue !== null) return -1;
      if (b.orderValue !== null) return 1;
      return alpha(a, b);
    });
  } else if (mode === 'orderFile' && orderList) {
    const index = new Map<string, number>();
    const lower = new Map<string, number>();
    orderList.forEach((entry, i) => {
      if (index.has(entry)) {
        if (warnings) warnings.push({ code: 'order-conflict', message: `"${entry}" is listed twice in the order file; the first entry counts.` });
        return;
      }
      index.set(entry, i);
      if (!lower.has(entry.toLowerCase())) lower.set(entry.toLowerCase(), i);
    });
    const rank = (b: Built0) => {
      const key = b.node.kind === 'page' ? pageStem(b.node.name) : b.node.name;
      return index.get(key) ?? lower.get(key.toLowerCase()) ?? -1;
    };
    const ranks = new Map(list.map((b) => [b, rank(b)]));
    list.sort((a, b) => {
      const ra = ranks.get(a)!;
      const rb = ranks.get(b)!;
      if (ra >= 0 && rb >= 0) return ra - rb || (isLeaf(a) ? 0 : 1) - (isLeaf(b) ? 0 : 1) || alpha(a, b);
      if (ra >= 0) return -1;
      if (rb >= 0) return 1;
      return alpha(a, b);
    });
  } else {
    list.sort(alpha);
  }
  return list.map((b) => b.node.id);
}

type Built0 = { node: TreeNode; orderValue: number | null };

function isLeaf(b: Built0): boolean {
  return b.node.kind === 'page' || b.node.kind === 'asset';
}

function normalizeOrderFiles(orderFiles: ReadonlyMap<RelPath, readonly string[]>, orderFileName: string): Map<RelPath, readonly string[]> {
  const out = new Map<RelPath, readonly string[]>();
  for (const [key, list] of orderFiles) {
    const folder = basename(key) === orderFileName ? (key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '') : key;
    out.set(folder, list);
  }
  return out;
}

/** Matches asset folder names against `pages.pageAssetsDir` (`{pageName}.assets`) and returns the page name. */
function assetDirOwnerMatcher(template: string): (dirName: string) => string | null {
  if (!template.includes('{pageName}') || template.includes('/')) return () => null;
  const [before, after] = template.split('{pageName}') as [string, string];
  return (dirName) => {
    if (dirName.length <= before.length + after.length || !dirName.startsWith(before) || !dirName.endsWith(after)) return null;
    return dirName.slice(before.length, dirName.length - after.length);
  };
}

/** The file of `files` whose name comes first in the configured order of folder-page names (`pageRank`). */
function folderPageFileOf(files: readonly TreeInputFile[], pageRank: ReadonlyMap<string, number>): TreeInputFile | null {
  let found: TreeInputFile | null = null;
  let foundRank = Infinity;
  for (const file of files) {
    const rank = pageRank.get(basename(file.path).toLowerCase());
    if (rank !== undefined && rank < foundRank) {
      found = file;
      foundRank = rank;
    }
  }
  return found;
}

const NAME_PROBLEM_TEXT: Readonly<Record<NameProblem, string>> = {
  empty: 'has an empty name',
  'reserved-windows-name': 'is a reserved name on Windows',
  'invalid-character': 'contains characters that are not allowed on Windows',
  'trailing-dot-or-space': 'ends with a dot or space, which Windows drops',
  'leading-or-trailing-whitespace': 'starts or ends with a space',
  'too-long': 'is longer than 255 characters',
  'not-nfc': 'is not NFC-normalized',
};

function describeNameProblem(p: NameProblem): string {
  return NAME_PROBLEM_TEXT[p];
}

const EMPTY_CHILDREN: TreeNode['children'] = Object.freeze({
  title: Object.freeze([]) as readonly TreeNodeId[],
  filename: Object.freeze([]) as readonly TreeNodeId[],
});
const NO_CHANGES: TreeNode['descendantChanges'] = Object.freeze({ pages: false, assets: false });

// --- equality (structural sharing) ------------------------------------------------------------------------------

function arraysEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function warningsEqual(a: readonly TreeWarning[], b: readonly TreeWarning[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.code !== y.code || x.message !== y.message || !arraysEqual(x.related ?? [], y.related ?? []) || x.fix?.label !== y.fix?.label) return false;
    if (JSON.stringify(x.fix?.request ?? null) !== JSON.stringify(y.fix?.request ?? null)) return false;
  }
  return true;
}

export function nodesEqual(a: TreeNode, b: TreeNode): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.kind === b.kind &&
      a.name === b.name &&
      a.path === b.path &&
      a.pagePath === b.pagePath &&
      a.title === b.title &&
      a.titleSource === b.titleSource &&
      a.parentId === b.parentId &&
      a.status === b.status &&
      a.draft === b.draft &&
      a.description === b.description &&
      a.sizeBytes === b.sizeBytes &&
      a.ownerPage === b.ownerPage &&
      a.order === b.order &&
      a.descendantChanges.pages === b.descendantChanges.pages &&
      a.descendantChanges.assets === b.descendantChanges.assets &&
      arraysEqual(a.children.title, b.children.title) &&
      arraysEqual(a.children.filename, b.children.filename) &&
      warningsEqual(a.warnings, b.warnings))
  );
}

function agentFilesEqual(a: TreeSnapshot['agentFiles'], b: TreeSnapshot['agentFiles']): boolean {
  if (b === undefined) return true; // not given: kept from the previous snapshot
  const x = a ?? [];
  if (x.length !== b.length) return false;
  for (let i = 0; i < x.length; i++)
    if (x[i]!.path !== b[i]!.path || x[i]!.status !== b[i]!.status || x[i]!.insideDocsRoot !== b[i]!.insideDocsRoot) return false;
  return true;
}

function changesEqual(a: TreeChangeSummary | undefined, b: TreeChangeSummary | undefined): boolean {
  return a?.changeCount === b?.changeCount && a?.pageCount === b?.pageCount;
}

/** Status letter of a file in the snapshot, if it has a node. */
export function statusOfNode(snapshot: TreeSnapshot, id: TreeNodeId): GitStatusLetter | null {
  return snapshot.nodes.get(id)?.status ?? null;
}
