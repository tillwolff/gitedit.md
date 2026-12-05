import { ChangeSet, type ChangeSpec } from '@codemirror/state';
import { normalizeEdits, type TextEdit } from '@gitedit/text';

/**
 * Adapters between `@gitedit/text` edit batches and CodeMirror `ChangeSet`s. The canonical state is a headless
 * CodeMirror `EditorState` (D-05), so every edit from the printer, link rewrites or merges goes through these.
 */

/** A batch as a CodeMirror change spec (offsets are identical: both are UTF-16 into LF text). */
export function toChangeSpec(edits: readonly TextEdit[]): ChangeSpec[] {
  return normalizeEdits(edits).map((e) => ({ from: e.from, to: e.to, insert: e.insert }));
}

/** A CodeMirror `ChangeSet` as a normalized batch relative to the start document. */
export function fromChangeSet(changes: ChangeSet): TextEdit[] {
  const out: TextEdit[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out.push({ from: fromA, to: toA, insert: inserted.toString() });
  });
  return out;
}

/** Builds a `ChangeSet` for a document of `docLength`. */
export function toChangeSet(edits: readonly TextEdit[], docLength: number): ChangeSet {
  return ChangeSet.of(toChangeSpec(edits), docLength);
}
