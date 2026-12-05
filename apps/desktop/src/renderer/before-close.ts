/**
 * The renderer's side of the close guard (NFR-05, D-36; main's `close-guard.ts`). Before a window closes, the app quits
 * or "Restart to update" installs, main sends `before-close`; the renderer writes what is pending and answers with
 * `MainApi.setDocumentEdited(writeBeforeClose(...))`.
 */

/** The part of the real services composition (`composeRealServices`) the answer needs. */
export interface WritesBeforeClose {
  readonly ctx: {
    /** Writes the open pages and the diagram editor, then the pages again; `false` when the diagram editor could not write. */
    flushWrites(): Promise<boolean>;
  };
  readonly pages: { readonly sessions: ReadonlyMap<string, { readonly pending: boolean }> };
}

/**
 * Writes every pending change of the open pages and the diagram editor (`ctx.flushWrites`, which writes the pages once
 * more after the diagram editor: a new diagram's first write inserts its image into its page). Resolves `true` when
 * edits are left that could not be written (a locked file, no permission, a full disk, a page deleted on disk): main
 * then asks the user before the window goes ("Some changes could not be saved"). Never rejects.
 */
export async function writeBeforeClose(real: WritesBeforeClose): Promise<boolean> {
  try {
    if (!(await real.ctx.flushWrites())) return true;
  } catch {
    return true;
  }
  return [...real.pages.sessions.values()].some((s) => s.pending);
}
