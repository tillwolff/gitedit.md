import { isDiagramPath } from '@gitedit/drawio';
import type { TreeSnapshot } from '@gitedit/workspace';
import { useServices } from '../services/context';
import type { AppServices } from '../services/types';
import { diagramEditorPool } from './editorPool';

/** Handlers to spread on an "Edit diagram" action (a `Button` or `MenuItem`; React Aria hover and focus events). */
export interface WarmDiagramEditorHandlers {
  readonly onHoverStart: () => void;
  readonly onFocus: () => void;
}

/**
 * Boots the draw.io editor on the first hover or focus of an "Edit diagram" action (IMPLEMENTATION 3.9 "Start-up",
 * D-30), so the click that follows finds it booting or ready. This is the preload where the editor's frame shares the
 * page's main thread (`diagrams.editorIsolated` is `false`: dev:web, Safari and phones on the web): booting it on idle
 * there blocked typing for 1.2–1.8 s. In the web app it is the only preload, also where the sandbox origin gives
 * the frame a process of its own (desktop Chrome, Edge and Firefox): draw.io loads on first use there (F58). In the
 * desktop app {@link DiagramEditorPreload} boots it on idle and these handlers do nothing. See {@link warmDiagramEditorOnIntent} for the conditions.
 */
export function useWarmDiagramEditor(): WarmDiagramEditorHandlers {
  const services = useServices();
  const warm = () => warmDiagramEditorOnIntent(services);
  return { onHoverStart: warm, onFocus: warm };
}

/**
 * Warms the services' editor pool ({@link diagramEditorPool}) unless the editor is isolated in the desktop app (the
 * idle preload covers it), there is no bundled editor, the pool already holds an instance (booting, ready, or failed: the next open replaces
 * a failed one, so a failing boot is not repeated on every hover), the user setting `diagramEditorPreload` is off, the
 * open repository is read-only (no diagram can be edited there), or it has no diagram files. Uses the app's current
 * theme. Besides "Edit diagram" actions, a diagram in a page calls it when the pointer reaches it (T26).
 */
export function warmDiagramEditorOnIntent(services: AppServices): void {
  // On the web, draw.io loads on first use only (F58), so the pointer warms it up even where its frame is isolated.
  if (services.diagrams.editorIsolated && !services.app.web) return;
  if (services.repositories.current.get()?.readOnlyReason) return;
  const pool = diagramEditorPool(services);
  if (!pool || pool.warm) return;
  if (!services.settings.value.get().diagramEditorPreload) return;
  const tree = services.workspace.tree.get();
  if (!tree || !treeHasDiagrams(tree)) return;
  pool.warmUp({ dark: services.app.theme.get() === 'dark' });
}

/** Whether the tree lists a draw.io file (`.drawio`, `.drawio.svg`, `.drawio.png`). */
export function treeHasDiagrams(tree: TreeSnapshot): boolean {
  for (const n of tree.nodes.values()) if (isDiagramPath(n.path)) return true;
  return false;
}
