import { GitEditError, isRelPath } from '@gitedit/platform';
import { normalizeEdits, type TextEdit } from '@gitedit/text';
import type { EditRequest, WorkspaceEdit } from '../edits';
import { EditBuilder, finishEdit, type PlanState } from './plan';

/**
 * `textEdits` (FR-CHECK-08, FR-CHECK-09): text edits in existing text files as one planned, undoable change. The
 * checks apply the fixes of pages that are not open in an editor this way: the applier writes each file through its
 * own encoding (byte-minimal, FR-EDIT-02), journals the change and computes the inverse for Undo.
 */

type Req = Extract<EditRequest, { kind: 'textEdits' }>;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** `true` when `at` falls between the two halves of a surrogate pair of `text`. */
function splitsPair(text: string, at: number): boolean {
  return at > 0 && at < text.length && isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at));
}

function invalid(message: string, details: Record<string, unknown>): GitEditError {
  return new GitEditError('INVALID_ARGUMENT', message, { details });
}

/** Checks one file's batch against its text and returns it normalized (sorted, no-op insertions dropped). */
function checkedEdits(path: string, text: string, edits: readonly TextEdit[]): TextEdit[] {
  if (!Array.isArray(edits)) throw invalid(`The edits for "${path}" are not a list.`, { path });
  for (const e of edits) {
    const ok =
      e !== null &&
      typeof e === 'object' &&
      Number.isInteger(e.from) &&
      Number.isInteger(e.to) &&
      typeof e.insert === 'string' &&
      e.from >= 0 &&
      e.from <= e.to &&
      e.to <= text.length;
    if (!ok) throw invalid(`An edit for "${path}" is outside its text.`, { path, edit: e });
    // Canonical text has only LF line breaks and no BOM; the codec restores the file's own line endings.
    if (e.insert.includes('\r') || e.insert.includes('\uFEFF')) throw invalid(`An edit for "${path}" contains a carriage return or a BOM.`, { path });
    if (splitsPair(text, e.from) || splitsPair(text, e.to)) throw invalid(`An edit for "${path}" splits a character in two.`, { path, edit: e });
  }
  // Rejects overlapping edits with INVALID_ARGUMENT.
  return normalizeEdits(edits, text.length);
}

export async function planTextEdits(st: PlanState, req: Req): Promise<WorkspaceEdit> {
  const label = typeof req.label === 'string' ? req.label.trim() : '';
  if (label === '') throw invalid('The change needs a label.', {});
  if (!Array.isArray(req.files) || req.files.length === 0) throw invalid('There is nothing to change.', {});
  const b = new EditBuilder();
  const seen = new Set<string>();
  for (const f of req.files) {
    const path = f?.path;
    if (typeof path !== 'string' || path === '' || !isRelPath(path) || path === '.git' || path.startsWith('.git/') || path.includes('/.git/'))
      throw invalid(`"${String(path)}" is not a file of the repository.`, { path });
    // One batch per file: two entries for one file (also in another letter case) would apply against stale offsets.
    const key = path.toLowerCase();
    if (seen.has(key)) throw invalid(`"${path}" is listed twice.`, { path });
    seen.add(key);
    const file = await st.readText(path);
    if (!file) {
      if ((await st.exists(path)) === true) throw invalid(`"${path}" is not a text file.`, { path });
      throw new GitEditError('NOT_FOUND', `"${path}" does not exist.`, { details: { path } });
    }
    if (f.expectOid !== undefined && f.expectOid !== file.hash)
      throw new GitEditError('CONFLICT', `"${path}" changed since the change was prepared.`, { details: { path, expected: f.expectOid, actual: file.hash } });
    const edits = checkedEdits(path, file.text, f.edits).filter((e) => file.text.slice(e.from, e.to) !== e.insert);
    b.edit(path, file.hash, edits);
  }
  if (b.ops().length === 0) throw invalid('The edits do not change anything.', {});
  const only = b.edits.size === 1 ? [...b.edits.keys()][0]! : null;
  return finishEdit(st, b, {
    label,
    done: typeof req.done === 'string' && req.done.trim() !== '' ? req.done.trim() : label,
    cause: 'textEdits',
    request: req,
    resultPath: only,
    // Fixes apply at once; the toast offers Undo (NFR-05).
    needsConfirmation: false,
  });
}
