import { DrawioClient, DrawioEditorPool } from '@gitedit/drawio/dom';
import type { AppServices } from '../services/types';

const pools = new WeakMap<AppServices['diagrams'], DrawioEditorPool>();

/**
 * The warm draw.io editor instance of these services (IMPLEMENTATION 3.9 "Lifecycle"): kept after the first open so
 * the next one only loads the diagram, and booted early by {@link DiagramEditorPreload} when the user setting allows.
 * `null` without a bundled editor (`diagrams.editorBase`).
 */
export function diagramEditorPool(services: AppServices): DrawioEditorPool | null {
  const base = services.diagrams.editorBase;
  if (!base) return null;
  let pool = pools.get(services.diagrams);
  if (!pool) {
    // The client class of this module graph, so tests that mock `@gitedit/drawio/dom` get their fake frame.
    pool = new DrawioEditorPool({ base, createClient: (o) => new DrawioClient(o) });
    pools.set(services.diagrams, pool);
  }
  return pool;
}
