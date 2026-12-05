import { ToastQueue } from '@gitedit/ui';
import type { TreeSnapshot } from '@gitedit/workspace';
import type { AppServices, AppliedEditView, EditPlanView, EditRequest } from '../../services/types';
import { describeError } from '../../services/errors';
import { navigate, parseLocation, subscribeLocation, type Route } from '../../router';
import { focusEditorOnOpen } from '../../shell/pageModes';
import { isChildlessFolderPage } from '../../tree/model';
import { openStructureDialog, type EditFlowOptions, type StructureTarget } from './store';

export type { EditFlowOptions };

/**
 * The structural edit flow (IMPLEMENTATION 3.8 "WorkspaceEdit", FR-TREE-05..09, FR-LINK-02):
 * `plan(request)` → preview when the plan needs confirmation (files and links that will change, warnings) →
 * `apply(planId)` → toast with Undo (the `undo-edit` notification) → follow the page if it moved, open the result
 * of a create, leave a deleted page, offer FR-TREE-08 when a folder page lost its last child.
 */

/** Toasts of the structural flows (applied edits with Undo, copy confirmations, errors). Rendered by StructureHost. */
export const structureToasts = new ToastQueue();

/** Routes before an edit, by applied id: Undo goes back there when the edit navigated away. */
const navigationByApplied = new Map<string, { readonly before: string; readonly after: string | null }>();

export type FlowOutcome =
  | { readonly status: 'applied'; readonly applied: AppliedEditView }
  | { readonly status: 'preview'; readonly plan: EditPlanView }
  | { readonly status: 'error'; readonly error: unknown };

/** Plans and either previews (needs confirmation) or applies right away. Plan errors become an error toast. */
export async function runEdit(services: AppServices, request: EditRequest, options: EditFlowOptions = {}): Promise<FlowOutcome> {
  let plan: EditPlanView;
  try {
    plan = await services.workspace.plan(request);
  } catch (error) {
    showError(error, () => void runEdit(services, request, options));
    return { status: 'error', error };
  }
  return continueWithPlan(services, plan, options);
}

/** After planning (dialogs plan themselves to show inline errors): preview or apply. */
export async function continueWithPlan(services: AppServices, plan: EditPlanView, options: EditFlowOptions = {}): Promise<FlowOutcome> {
  if (plan.needsConfirmation || options.forcePreview) {
    openStructureDialog({ kind: 'preview', plan, flow: options });
    return { status: 'preview', plan };
  }
  return applyPlan(services, plan, options);
}

/** Applies a plan and runs the follow-ups (navigation, FR-TREE-08 offer). `STALE_PLAN` offers "Try again". */
export async function applyPlan(services: AppServices, plan: EditPlanView, options: EditFlowOptions = {}): Promise<FlowOutcome> {
  const before = currentHash();
  const tree = services.workspace.tree.get();
  let applied: AppliedEditView;
  try {
    applied = await services.workspace.apply(plan.id);
  } catch (error) {
    showError(error, () => void runEdit(services, plan.request, options));
    return { status: 'error', error };
  }
  navigateAfter(plan, applied, options, tree);
  navigationByApplied.set(applied.id, { before, after: currentHash() === before ? null : currentHash() });
  if (options.leafCandidates?.length) void offerLeafConversion(services, tree?.version ?? -1, options.leafCandidates);
  return { status: 'applied', applied };
}

/** Undo from a toast: reverts the edit and goes back to where the user was if the edit navigated. */
export async function undoApplied(services: AppServices, appliedId: string): Promise<void> {
  try {
    const undone = await services.workspace.undo(appliedId);
    const nav = navigationByApplied.get(appliedId);
    navigationByApplied.delete(appliedId);
    if (nav?.after && currentHash() === nav.after) {
      const loc = parseLocation(nav.before);
      navigate(loc.route, { replace: true });
    }
    structureToasts.show({ title: undone.message || 'Undone' });
  } catch (error) {
    showError(error);
  }
}

export function showError(error: unknown, retry?: () => void): void {
  const guide = describeError(error);
  structureToasts.show({
    title: guide.title,
    description: guide.message,
    tone: 'error',
    ...(retry && (guide.code === 'STALE_PLAN' || guide.actions.some((a) => a.id === 'retry'))
      ? { action: { label: guide.code === 'STALE_PLAN' ? 'Try again' : 'Retry', onAction: retry } }
      : {}),
  });
}

export function showInfo(title: string, description?: string): void {
  structureToasts.show({ title, ...(description ? { description } : {}) });
}

// --------------------------------------------------------------------------------------------------- navigation

function currentHash(): string {
  return typeof location === 'undefined' ? '' : location.hash;
}

/**
 * The last change of the location (every route change goes through the router), so {@link followAiEdit} can tell a
 * screen that followed a moved page to its new path from one that was there before the edit.
 */
let lastLocation = currentHash();
let lastChange: { readonly from: string; readonly to: string } | null = null;
subscribeLocation(() => {
  const now = currentHash();
  if (now === lastLocation) return;
  lastChange = { from: lastLocation, to: now };
  lastLocation = now;
});

/** The repository path the current screen shows (page, history, folder index), or `null`. */
export function currentRoutePath(): string | null {
  const { route } = parseLocation(currentHash());
  if (route.screen === 'page' || route.screen === 'history' || route.screen === 'folder') return route.path;
  return null;
}

const under = (p: string, folder: string) => p === folder || p.startsWith(`${folder}/`);

/** Where a path ends up after the plan's moves (exact file move, or a moved parent folder). */
export function mapPathThroughPlan(plan: EditPlanView, path: string): string | null {
  for (const f of plan.files) if (f.change === 'move' && f.from === path) return f.path;
  for (const f of plan.files) if (f.change === 'move' && f.from && path.startsWith(`${f.from}/`)) return `${f.path}${path.slice(f.from.length)}`;
  return null;
}

/** Where a path the plan moved something to came from (the reverse of {@link mapPathThroughPlan}), or `null`. */
function sourceInPlan(plan: EditPlanView, path: string): string | null {
  for (const f of plan.files) if (f.change === 'move' && f.from && f.path === path) return f.from;
  for (const f of plan.files) if (f.change === 'move' && f.from && path.startsWith(`${f.path}/`)) return `${f.from}${path.slice(f.path.length)}`;
  return null;
}

/** `tree`: the page tree before the edit. */
function navigateAfter(plan: EditPlanView, applied: AppliedEditView, options: EditFlowOptions, tree: TreeSnapshot | null): void {
  const mode = options.navigate ?? 'follow';
  if (mode === 'none') return;
  const result = applied.resultPath ?? plan.resultPath;
  if (mode === 'result') {
    if (!result) return;
    if (options.openIn === 'edit') focusEditorOnOpen(result);
    navigate({ screen: 'page', path: result, ...(options.openIn ? { mode: options.openIn } : {}) });
    return;
  }
  const { route } = parseLocation(currentHash());
  const path = route.screen === 'page' || route.screen === 'history' || route.screen === 'folder' || route.screen === 'diagram' ? route.path : null;
  if (!path) return;
  const mapped = mapPathThroughPlan(plan, path);
  // The screen is where the move took the page already: the page screen follows its file as the move starts (D-36).
  if (mapped === null && sourceInPlan(plan, path) !== null) return;
  // Only a move or a delete takes the page on screen away; a link the edit rewrites in it leaves it where it is.
  const goes = (f: EditPlanView['files'][number]) =>
    (f.change === 'move' && f.from !== undefined && under(path, f.from)) || (f.change === 'delete' && under(path, f.path));
  const plain = plainFolderAfter(plan, route, tree);
  const emptied = plain?.emptied === true;
  const affected = (options.affects ?? []).some((a) => under(path, a)) || plan.files.some(goes) || emptied;
  if (!affected) return;
  // Where the screen goes when what it shows is gone: the nearest folder left above it.
  const survivor = (): Route => plain?.survivor() ?? { screen: 'welcome' };
  if (plan.request.kind === 'delete') {
    navigate(options.fallback ?? survivor(), { replace: true });
    return;
  }
  if (emptied && mapped === null) {
    navigate(survivor(), { replace: true });
    return;
  }
  const target = mapped ?? (route.screen === 'folder' ? null : result);
  if (!target || target === path) return;
  navigate(movedRoute(route, target), { replace: true });
}

/**
 * The screen of `route` (a page, folder index, diagram or history) for the path it shows moved to `target`, as it was
 * otherwise: a page keeps its mode and section (as the page screen's own follow does), History its revision.
 */
function movedRoute(route: Route, target: string): Route {
  if (route.screen === 'page' || route.screen === 'folder' || route.screen === 'diagram' || route.screen === 'history') return { ...route, path: target };
  return { screen: 'page', path: target };
}

/**
 * The folder index on screen (`route`) of a folder without README.md in `tree` (the page tree before the edit), which
 * the tree shows only while it holds a page: whether the plan takes its last page away (deletes it or moves it out of
 * the folder), and the nearest folder left above it then (see {@link survivorRoute}). `null` for any other screen.
 */
function plainFolderAfter(plan: EditPlanView, route: Route, tree: TreeSnapshot | null): { readonly emptied: boolean; readonly survivor: () => Route } | null {
  if (route.screen !== 'folder' || !tree) return null;
  const path = route.path;
  const plain = [...tree.nodes.values()].find((n) => n.kind === 'plainFolder' && n.path === path);
  if (!plain) return null;
  // A page of `tree` is still below `folder` after the edit: not deleted, and not moved out of it.
  const stays = (page: string, folder: string) =>
    !plan.files.some((f) => f.change === 'delete' && under(page, f.path)) && under(mapPathThroughPlan(plan, page) ?? page, folder);
  return { emptied: !pagesBelow(tree, path).some((page) => stays(page, path)), survivor: () => survivorRoute(tree, plain.id, stays) };
}

/**
 * A workspace edit an AI tool applied (FR-AI-24), with `tree` the page tree before it: when it moved or renamed the
 * page, folder or diagram on screen (or a folder holding it), the screen follows to the new path as after the user's
 * own move, and when it deleted or moved out the last page of the folder without README.md whose index is on screen,
 * it goes to the nearest folder left, keeping its overlay either way; Undo from the edit's toast goes back. Any other
 * edit leaves the screen as it is.
 */
export function followAiEdit(plan: EditPlanView, applied: AppliedEditView, tree: TreeSnapshot | null): void {
  const now = currentHash();
  const { route, overlay, overlayParams } = parseLocation(now);
  if (route.screen !== 'page' && route.screen !== 'folder' && route.screen !== 'diagram' && route.screen !== 'history') return;
  const target = mapPathThroughPlan(plan, route.path);
  if (target === route.path) return;
  // The tree drops a folder without README.md with its last page (the folder itself did not move: that is `target`).
  const plain = target === null ? plainFolderAfter(plan, route, tree) : null;
  const next = target ? movedRoute(route, target) : plain?.emptied ? plain.survivor() : null;
  if (next) {
    navigate(next, { overlay, overlayParams: { ...overlayParams }, replace: true });
    navigationByApplied.set(applied.id, { before: now, after: currentHash() });
    return;
  }
  // The screen followed already (a page with its edit session follows its file as the move starts, D-36): Undo still
  // goes back to where it came from, also when no session there follows the Undo (Read). Only when it did come from
  // there: a screen on the new path before the edit (a missing page the AI moved a page onto) stays after Undo.
  const source = sourceInPlan(plan, route.path);
  if (!source || source === route.path || lastChange?.to !== now) return;
  const came = parseLocation(lastChange.from).route;
  if (came.screen === route.screen && 'path' in came && came.path === source) navigationByApplied.set(applied.id, { before: lastChange.from, after: now });
}

// --------------------------------------------------------------------------------------------------- FR-TREE-08

async function nextTree(services: AppServices, afterVersion: number, timeoutMs = 1500): Promise<TreeSnapshot | null> {
  const now = services.workspace.tree.get();
  if (now && now.version !== afterVersion) return now;
  return new Promise((resolve) => {
    const timer = setTimeout(() => (unsubscribe(), resolve(services.workspace.tree.get())), timeoutMs);
    const unsubscribe = services.workspace.tree.subscribe((t) => {
      if (t && t.version !== afterVersion) {
        clearTimeout(timer);
        unsubscribe();
        resolve(t);
      }
    });
  });
}

async function offerLeafConversion(services: AppServices, version: number, candidates: readonly string[]): Promise<void> {
  const tree = await nextTree(services, version);
  if (!tree) return;
  for (const id of candidates) {
    const n = tree.nodes.get(id);
    if (n && isChildlessFolderPage(n, tree)) {
      openStructureDialog({ kind: 'to-leaf', target: targetFromNode(n, tree), offered: true });
      return;
    }
  }
}

/** Dialog target for a tree node. */
export function targetFromNode(n: import('@gitedit/workspace').TreeNode, tree: TreeSnapshot): StructureTarget {
  const isHome = n.id === tree.rootId;
  return {
    nodeId: n.id,
    kind: isHome ? 'home' : n.kind === 'folderPage' ? 'folderpage' : n.kind === 'plainFolder' ? 'folder' : 'page',
    title: n.title,
    name: isHome && n.pagePath ? n.pagePath.slice(n.pagePath.lastIndexOf('/') + 1) : n.name,
    pagePath: n.pagePath,
    path: n.path,
  };
}

/** Where to go when `target` is deleted while shown: the nearest folder above it that is left (see {@link survivorRoute}). */
export function parentRoute(tree: TreeSnapshot | null, target: StructureTarget): Route {
  if (!tree) return { screen: 'welcome' };
  return survivorRoute(tree, target.nodeId, (page) => page !== target.pagePath && !under(page, target.path));
}

/** The pages below `folder` in `tree` (a folder page by its README). */
const pagesBelow = (tree: TreeSnapshot, folder: string) =>
  [...tree.nodes.values()].flatMap((n) => (n.pagePath && under(n.pagePath, folder) ? [n.pagePath] : []));

/**
 * The nearest folder above the node `nodeId` that the page tree still shows after an edit (`stays`: a page of `tree`
 * is still below `folder` then): a folder page whose README stays, or a folder without README.md that keeps a page
 * (the tree drops one that keeps none, and its folder index is gone); else the docs root page (FR-TREE-07, FR-TREE-09).
 */
function survivorRoute(tree: TreeSnapshot, nodeId: string, stays: (page: string, folder: string) => boolean): Route {
  const parentOf = (id: string) => {
    const n = tree.nodes.get(id);
    return n?.parentId ? tree.nodes.get(n.parentId) : undefined;
  };
  for (let p = parentOf(nodeId); p && p.id !== tree.rootId; p = parentOf(p.id)) {
    if (p.pagePath && stays(p.pagePath, p.path)) return { screen: 'page', path: p.pagePath };
    const folder = p.path;
    if (p.kind === 'plainFolder' && pagesBelow(tree, folder).some((page) => stays(page, folder))) return { screen: 'folder', path: folder };
  }
  const root = tree.nodes.get(tree.rootId);
  return root?.pagePath ? { screen: 'page', path: root.pagePath } : { screen: 'folder', path: tree.docsRoot };
}

/** FR-TREE-08 candidates: the folder page that contains `target` (a delete or move may empty it). */
export function leafCandidatesFor(tree: TreeSnapshot | null, target: StructureTarget): string[] {
  const n = tree?.nodes.get(target.nodeId);
  const parent = n?.parentId ? tree?.nodes.get(n.parentId) : undefined;
  return parent && parent.kind === 'folderPage' && parent.id !== tree?.rootId ? [parent.id] : [];
}
