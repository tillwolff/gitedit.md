import { GitEditError, ValueStore, type Observable } from '@gitedit/platform';
import {
  breadcrumbsFor,
  createTreeStateStore,
  nodeIdForPath,
  relativeLinkTo,
  revealPath,
  type ResolvedConfig,
  type TreeSnapshot,
  type TreeStateStore,
  type TreeUiStateRecord,
} from '@gitedit/workspace';
import type { AppliedSummary, PlanSummary } from '../../workers/api';
import type {
  AppliedEditView,
  BreadcrumbItem,
  EditPlanView,
  FolderIndexView,
  LastChange,
  RouteTarget,
  TreeUiState,
  WorkspaceConfigView,
  WorkspaceService,
} from '../types';
import type { RealContext } from './context';
import { unusedFilesView } from '../unusedFiles';

/**
 * Workspace (FR-TREE-*, FR-LINK-02, FR-ASSET-*): the tree snapshot patched from the workspace worker, per-repository
 * tree UI state in app data, routes and breadcrumbs from the snapshot, and structural edits planned, applied and
 * undone in the worker (preview, journal, `git mv` index update, link rewrites). Open editors receive their text
 * edits after an apply or an undo (`hooks.afterApply`, with the reason of {@link incomingReason}).
 */
export function createWorkspaceService(ctx: RealContext): WorkspaceService {
  const ws = ctx.workspaceWorker;
  let store: TreeStateStore | null = null;
  const record = new ValueStore<TreeUiStateRecord>({ collapsed: {}, showAssets: false });
  let offStore: (() => void) | null = null;
  let offMigrate: (() => void) | null = null;

  ctx.repo.subscribe((r) => {
    offStore?.();
    offMigrate?.();
    store?.dispose();
    store = null;
    record.set({ collapsed: {}, showAssets: false });
    if (!r) return;
    const s = createTreeStateStore(ctx.appData, r.repoId);
    store = s;
    offStore = s.subscribe((v) => record.set(v));
    void s.load().then((v) => {
      if (store === s) record.set(v);
    }, ctx.onError);
    offMigrate = ctx.tree.subscribe((t) => {
      if (t && store === s) s.migrate(t);
    });
  });
  ctx.hooks.beforeClose.add(async () => {
    await store?.flush();
  });

  const treeState: Observable<TreeUiState> = derived([record, ctx.settings, ctx.config], () => {
    const rec = record.get();
    return {
      labels: rec.labels ?? ctx.settings.get().treeLabels ?? ctx.config.get()?.treeLabel ?? 'title',
      showAssets: rec.showAssets,
      collapsed: rec.collapsed,
    };
  });

  const config: Observable<WorkspaceConfigView | null> = derived([ctx.config], () => {
    const c = ctx.config.get();
    return c ? configView(c) : null;
  });

  const lastApplied = new ValueStore<AppliedEditView | null>(null);
  const requests = new Map<string, PlanSummary['request']>();
  /** The request kind of each applied edit of this repository (its undo reaches open editors with the same reason). */
  const appliedKinds = new Map<string, PlanSummary['request']['kind']>();
  ctx.repo.subscribe(() => appliedKinds.clear());

  const toAppliedView = (a: AppliedSummary): AppliedEditView => ({
    id: a.id,
    planId: a.planId,
    label: a.label,
    message: a.message,
    resultPath: a.resultPath,
    undoable: a.undoable,
    appliedAt: new Date(a.appliedAt).toISOString(),
  });

  const afterApply = (a: AppliedSummary, kind: PlanSummary['request']['kind'] | undefined, by: string | null = null) => {
    const reason = incomingReason(kind);
    for (const hook of ctx.hooks.afterApply) {
      try {
        hook(a, reason, by);
      } catch (err) {
        ctx.onError(err);
      }
    }
    for (const w of a.warnings) ctx.notifications.emit({ id: ctx.nextId('n'), kind: 'warning', message: w });
    ctx.invalidations.emit({ scope: 'all' });
  };

  const service: WorkspaceService = {
    tree: ctx.tree,
    treeState,
    config,
    async setTreeLabels(mode) {
      // Both label orders are precomputed in every snapshot, so this is display state only (no rebuild).
      store?.setLabels(mode);
    },
    async setShowAssets(show) {
      store?.setShowAssets(show);
    },
    async setCollapsed(id, collapsed) {
      store?.setCollapsed(id, collapsed);
    },
    async reveal(path) {
      const tree = await ctx.whenTree();
      const r = revealPath(tree, path);
      if (!r) return;
      store?.expand(r.expand);
      if (r.needsAssets) store?.setShowAssets(true);
    },
    async resolveRoute(path): Promise<RouteTarget> {
      const tree = await ctx.whenTree();
      return routeOf(tree, path);
    },
    async breadcrumbs(path) {
      return crumbsOf(await ctx.whenTree(), path);
    },
    async folderIndex(folder): Promise<FolderIndexView> {
      const tree = await ctx.whenTree();
      const data = await ws.folderIndex(folder);
      const root = tree.docsRoot;
      const rel = (p: string) => (root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
      return {
        folder: {
          name: data.folder.name,
          path: data.folder.path,
          displayPath: data.folder.path === root ? `${root || '.'}/` : `${rel(data.folder.path)}/`,
          readmePath: rel(data.folder.readmePath),
        },
        breadcrumbs: crumbsOf(tree, folder),
        sort: data.sort,
        pages: data.pages.map((p) => ({
          kind: p.kind,
          id: p.id,
          title: p.title,
          description: p.description,
          fileName: p.fileName,
          path: p.path,
          status: p.status,
          lastChange: lastChangeOf(p.lastChange),
          ...(p.pageCount !== undefined ? { pageCount: p.pageCount } : {}),
        })),
        hiddenAssetFolders: record.get().showAssets ? [] : data.hiddenAssetFolders,
      };
    },
    async plan(request): Promise<EditPlanView> {
      ctx.requireRepo();
      // A plan that reads or rewrites pages reads their files: open pages write what is pending first (D-36). Not the
      // diagram editor: a new diagram's first write is a plan of its own and would wait for itself.
      if (readsPages(request, ctx.tree.get())) await ctx.flushPages();
      const p = await ws.plan(request);
      requests.set(p.id, request);
      return {
        id: p.id,
        label: p.label,
        request,
        files: p.files,
        summary: p.summary,
        warnings: p.warnings,
        needsConfirmation: p.needsConfirmation,
        resultPath: p.resultPath,
        ...(p.asset ? { asset: { path: p.asset.path, markdown: p.asset.markdown, link: p.asset.link, oversize: p.asset.oversize } } : {}),
      };
    },
    async apply(planId, o) {
      const request = requests.get(planId);
      requests.delete(planId);
      // Until the open pages and the change marks took the edit (afterApply), its moves are not outside changes.
      const view = await ctx.workspaceEdit(async () => {
        const a = await ws.apply(planId);
        const v = toAppliedView(a);
        lastApplied.set(v);
        if (request) appliedKinds.set(a.id, request.kind);
        afterApply(a, request?.kind, o?.by ?? null);
        return v;
      });
      ctx.notifications.emit({ id: ctx.nextId('n'), kind: 'success', message: view.message, action: { label: 'Undo', kind: 'undo-edit', targetId: view.id } });
      return view;
    },
    async discardPlan(planId) {
      requests.delete(planId);
      await ws.discardPlan(planId);
    },
    async undo(appliedId) {
      await ctx.flushPages();
      return ctx.workspaceEdit(async () => {
        const a = await ws.undo(appliedId);
        const view = toAppliedView(a);
        const kind = appliedKinds.get(appliedId);
        appliedKinds.delete(appliedId);
        afterApply(a, kind);
        return view;
      });
    },
    lastApplied,
    async relativeLink(fromPage, target) {
      return fromPage ? relativeLinkTo(fromPage, target) : target;
    },
    async absolutePath(path) {
      return ctx.absolutePath(path);
    },
    async unusedFiles(folder) {
      ctx.requireRepo();
      // A link typed moments ago counts: open pages write what is pending, the worker indexes it (D-36).
      await ctx.flushPages();
      const r = await ws.unusedAssets(folder ?? null);
      const tree = await ctx.whenTree();
      return unusedFilesView(tree.docsRoot, folder ?? tree.docsRoot, r.files, r.complete);
    },
  };
  return service;
}

/**
 * Whether a workspace edit's planner reads or rewrites the text of pages (moves, renames and deletes with their link
 * updates, restores, fixes, order in front matter, a template), so open pages must write what is pending first (D-36).
 * Pasting or dropping an image, a new page, folder page or file and the spaces setting read no page text: they do not
 * wait for a write (on a slow disk the user would wait for it, and the image would land where the caret moved to).
 * A child page reads pages only when its parent is a leaf page (FR-TREE-07: it becomes a folder page, its links are
 * rewritten); under a folder page, a plain folder or the docs root it is a new page in that folder. A parent missing
 * from `tree` (the app's snapshot behind the worker's) counts as a leaf page.
 */
export function readsPages(request: PlanSummary['request'], tree: TreeSnapshot | null): boolean {
  switch (request.kind) {
    case 'insertAsset':
    case 'createFile':
    case 'createFolderReadme':
    case 'writeSpaces':
      return false;
    case 'createPage':
      return request.template !== undefined;
    case 'createChildPage': {
      if (request.template !== undefined) return true;
      const id = tree ? nodeIdForPath(tree, request.parentPage) : null;
      const kind = id ? tree?.nodes.get(id)?.kind : undefined;
      return kind !== 'folderPage' && kind !== 'plainFolder';
    }
    default:
      return true;
  }
}

/**
 * The `PageEditSession.incoming` reason an open editor gets the text edits of an applied (or undone) workspace edit
 * with: `fix` for `textEdits` (fixes of the Checks service, FR-CHECK-08: the editor applies exactly these edits as one
 * undo step, in Read too), `restore` for a restored revision (FR-GIT-09), `link-rewrite` for every other structural
 * edit (FR-LINK-02). Unknown kinds (an undo of an edit applied before the repository reopened) are `link-rewrite`.
 */
export function incomingReason(kind: PlanSummary['request']['kind'] | undefined): 'link-rewrite' | 'restore' | 'fix' {
  if (kind === 'textEdits') return 'fix';
  if (kind === 'restoreRevision') return 'restore';
  return 'link-rewrite';
}

export function routeOf(tree: TreeSnapshot, path: string): RouteTarget {
  const id = nodeIdForPath(tree, path);
  const n = id ? tree.nodes.get(id) : undefined;
  if (!id || !n) return { kind: 'missing', path };
  if (n.kind === 'page' || n.kind === 'folderPage') return { kind: 'page', path: n.pagePath ?? path, nodeId: id };
  if (n.kind === 'plainFolder') return { kind: 'folder-index', folder: n.path, nodeId: id };
  return { kind: 'asset', path: n.path, nodeId: id };
}

export function crumbsOf(tree: TreeSnapshot, path: string): BreadcrumbItem[] {
  const id = nodeIdForPath(tree, path);
  if (!id) return [];
  const list = breadcrumbsFor(tree, id);
  return list.map((b, i) => ({ label: b.label, path: b.path, kind: b.kind, current: i === list.length - 1 }));
}

function lastChangeOf(
  c: { kind: 'working-tree'; editedAt: number } | { kind: 'commit'; date: string; commit: { oid: string; subject: string } } | null,
): LastChange | null {
  if (!c) return null;
  if (c.kind === 'working-tree') return { kind: 'working-tree', editedAt: new Date(c.editedAt).toISOString() };
  return { kind: 'commit', date: c.date, sha: c.commit.oid, shortSha: c.commit.oid.slice(0, 7), subject: c.commit.subject, authorName: '' };
}

export function configView(c: ResolvedConfig): WorkspaceConfigView {
  const r = c.repo;
  return {
    docsRoot: c.space.root,
    markdown: {
      bullet: r.markdown.bullet,
      emphasis: r.markdown.emphasis,
      strong: r.markdown.strong,
      headingStyle: r.markdown.headingStyle,
      lineWrap: r.markdown.lineWrap,
    },
    assets: { strategy: r.assets.strategy, warnSizeKB: r.assets.warnSizeKB },
    git: {
      protectedBranches: r.git.protectedBranches,
      branchPrefix: r.git.branchPrefix,
      commitTemplate: r.git.commitTemplate,
      pullStrategy: r.git.pullStrategy,
    },
    pages: { order: r.pages.order, folderPageFiles: r.pages.folderPageFiles },
    configFileExists: c.fileExists,
    diagnostics: c.diagnostics.map((d) => ({ severity: d.severity, message: d.message, ...(d.line !== undefined ? { line: d.line } : {}) })),
  };
}

/** An observable recomputed when any source changes; the value keeps its identity until a source changes. */
export function derived<T>(sources: readonly Observable<unknown>[], compute: () => T): Observable<T> {
  let stamp = sources.map((s) => s.get());
  let value = compute();
  const get = () => {
    const now = sources.map((s) => s.get());
    if (now.some((v, i) => v !== stamp[i])) {
      stamp = now;
      value = compute();
    }
    return value;
  };
  return {
    get,
    subscribe(listener) {
      const offs = sources.map((s) => s.subscribe(() => listener(get())));
      return () => offs.forEach((o) => o());
    },
  };
}

export function requireTreeNode(tree: TreeSnapshot, path: string) {
  const id = nodeIdForPath(tree, path);
  const n = id ? tree.nodes.get(id) : undefined;
  if (!n) throw new GitEditError('NOT_FOUND', `"${path}" is not in the page tree.`, { details: { path } });
  return n;
}
