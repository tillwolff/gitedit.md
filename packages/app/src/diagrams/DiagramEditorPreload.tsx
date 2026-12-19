import { useEffect } from 'react';
import { useObservable, useServices } from '../services/context';
import { diagramEditorPool } from './editorPool';
import { treeHasDiagrams } from './useWarmDiagramEditor';

/** Time after the workspace settled before the editor boots, so start-up work and the first page come first. */
const PRELOAD_DELAY_MS = 1500;

/**
 * Boots the draw.io editor in the background (IMPLEMENTATION 3.9 "Start-up", D-30), so the first "Edit diagram" does
 * not wait 2–3 s for it. Mounted once next to the overlays; renders nothing.
 *
 * - Only in the desktop app, where the editor's frame runs in a process of its own (`diagrams.editorIsolated`), with the user
 *   setting `diagramEditorPreload` on, a bundled editor, an open repository that is not read-only and whose tree has
 *   loaded (titles included) and has diagram files, and then only once the main thread is idle. A frame on the app's own origin (dev:web) boots
 *   on the page's main thread and held typing for 1.2–1.8 s: there the editor warms up on the first hover or focus of
 *   an "Edit diagram" action instead ({@link useWarmDiagramEditor}).
 * - Turning the setting off drops a preloaded instance that was never used. An editor that was opened (or warmed up)
 *   stays warm regardless ({@link diagramEditorPool}). After a theme change an isolated one is rebooted with the new
 *   theme on idle (Q-36); one that shares the page is left alone, since rebooting it would hold typing again, and the
 *   next open replaces it with one in the new theme.
 */
export function DiagramEditorPreload() {
  const services = useServices();
  // The web app loads draw.io on first use only (F58's first-load budget): a diagram in a page or an "Edit diagram"
  // action warms it up when the pointer reaches it (T26, {@link warmDiagramEditorOnIntent}), never on idle.
  const isolated = services.diagrams.editorIsolated && !services.app.web;
  const enabled = useObservable(services.settings.value).diagramEditorPreload;
  const dark = useObservable(services.app.theme) === 'dark';
  const tree = useObservable(services.workspace.tree);
  // A read-only repository (the web app's read-only clones and local folders) edits no diagram: nothing to warm up.
  const readOnly = Boolean(useObservable(services.repositories.current)?.readOnlyReason);
  const settled = tree !== null && tree.titlesComplete && treeHasDiagrams(tree) && !readOnly;

  useEffect(() => {
    const pool = diagramEditorPool(services);
    if (!pool) return;
    if (!enabled) pool.coolDown();
    // Nothing boots in the background where the frame shares the page's main thread.
    if (!isolated) return;
    if (!(enabled && settled) && !pool.warm) return;
    return whenIdle(() => pool.warmUp({ dark }), pool.warm ? 0 : PRELOAD_DELAY_MS);
  }, [services, isolated, enabled, settled, dark]);

  return null;
}

/** Runs `run` after `delayMs`, once the main thread is idle; returns a cancel function. */
function whenIdle(run: () => void, delayMs: number): () => void {
  let idle: number | null = null;
  const timer = setTimeout(() => {
    if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(run, { timeout: 5000 });
    else run();
  }, delayMs);
  return () => {
    clearTimeout(timer);
    if (idle !== null) cancelIdleCallback(idle);
  };
}
