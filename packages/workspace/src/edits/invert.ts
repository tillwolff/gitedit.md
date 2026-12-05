import { GitEditError, type RelPath } from '@gitedit/platform';
import { applyEdits, decode, encode, invertEdits, mapEncoding, normalizeEdits } from '@gitedit/text';
import type { FileOp, PlannedFileChange, WorkspaceEdit } from '../edits';
import { gitBlobOidSync } from './sha1';
import { isUnderPath, unmapThrough } from './plan';

/** The bytes an edit op writes, from the file's bytes before the edit (codec round trip, FR-EDIT-02). */
export function editedBytes(before: Uint8Array, edits: readonly import('@gitedit/text').TextEdit[]): { bytes: Uint8Array; text: string; beforeText: string } {
  const d = decode(before);
  const sorted = normalizeEdits(edits, d.text.length);
  const text = applyEdits(d.text, sorted);
  return { bytes: encode(text, mapEncoding(d.encoding, sorted)), text, beforeText: d.text };
}

export interface InvertOptions {
  /** `mkdir` paths that already existed (their inverse does not remove them). */
  readonly existingDirs?: ReadonlySet<RelPath>;
  /** Deleted files whose bytes were deliberately not kept (too large, they went to the OS trash): no restore op. */
  readonly unkept?: ReadonlySet<RelPath>;
}

/**
 * Inverse edit (IMPLEMENTATION 3.8 "Undo. The applier computes an inverse edit"). Phase order stays mkdir → moves →
 * creates → edits → deletes → rmdir, so paths are mapped back through the moves: inverse edits, creates and deletes
 * name the paths as they are after the inverse moves.
 */
export function invertEditImpl(edit: WorkspaceEdit, preimages: ReadonlyMap<RelPath, Uint8Array>, o: InvertOptions = {}): WorkspaceEdit {
  const moves = edit.ops.filter((op): op is Extract<FileOp, { op: 'move' }> => op.op === 'move');
  const back = (p: RelPath) => unmapThrough(moves, p);
  const ops: FileOp[] = [];
  const rows: PlannedFileChange[] = [];
  for (const op of edit.ops) if (op.op === 'rmdir') ops.push({ op: 'mkdir', path: op.path });
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i]!;
    ops.push({ op: 'move', from: m.to, to: m.from, caseOnly: m.caseOnly, tracked: m.tracked });
    rows.push({ path: m.from, from: m.to, change: 'move', isAsset: false });
  }
  for (const op of edit.ops) {
    if (op.op !== 'delete') continue;
    const own = preimages.get(op.path);
    const under = [...preimages].filter(([p]) => p !== op.path && isUnderPath(p, op.path));
    if (own === undefined && under.length === 0) {
      if (o.unkept && [...o.unkept].some((p) => p === op.path || isUnderPath(p, op.path))) continue;
      throw new GitEditError('INVALID_ARGUMENT', `Undo needs the content of "${op.path}" before it was deleted.`, { details: { path: op.path } });
    }
    if (own !== undefined) {
      ops.push({ op: 'create', path: back(op.path), bytes: own, ifExists: 'reuseIfSameHash' });
      rows.push({ path: back(op.path), change: 'create', isAsset: false });
    }
    for (const [p, bytes] of under.sort(([a], [b]) => (a < b ? -1 : 1))) {
      ops.push({ op: 'create', path: back(p), bytes, ifExists: 'reuseIfSameHash' });
      rows.push({ path: back(p), change: 'create', isAsset: false });
    }
  }
  for (const op of edit.ops) {
    if (op.op !== 'edit') continue;
    const before = preimages.get(op.path);
    if (before === undefined)
      throw new GitEditError('INVALID_ARGUMENT', `Undo needs the content of "${op.path}" before the edit.`, { details: { path: op.path } });
    const { bytes, beforeText } = editedBytes(before, op.edits);
    ops.push({ op: 'edit', path: back(op.path), expect: gitBlobOidSync(bytes), edits: invertEdits(beforeText, op.edits) });
    rows.push({ path: back(op.path), change: 'edit', isAsset: false });
  }
  for (const op of edit.ops) {
    if (op.op !== 'write') continue;
    const before = preimages.get(op.path);
    if (before === undefined)
      throw new GitEditError('INVALID_ARGUMENT', `Undo needs the content of "${op.path}" before it was replaced.`, { details: { path: op.path } });
    ops.push({ op: 'write', path: back(op.path), expect: gitBlobOidSync(op.bytes), bytes: before });
    rows.push({ path: back(op.path), change: 'edit', isAsset: false });
  }
  for (const op of edit.ops) {
    if (op.op !== 'create' || preimages.has(op.path)) continue;
    ops.push({ op: 'delete', path: back(op.path), expect: gitBlobOidSync(op.bytes), tracked: false });
    rows.push({ path: back(op.path), change: 'delete', isAsset: false });
  }
  const mkdirs = edit.ops.filter((op): op is Extract<FileOp, { op: 'mkdir' }> => op.op === 'mkdir' && !o.existingDirs?.has(op.path));
  for (const op of [...mkdirs].sort((a, b) => b.path.length - a.path.length)) ops.push({ op: 'rmdir', path: op.path });
  const created = new Set(edit.ops.filter((op) => op.op === 'create').map((op) => (op as { path: RelPath }).path));
  const resultPath = edit.resultPath === null || created.has(edit.resultPath) ? null : back(edit.resultPath);
  const message = edit.message ?? edit.label;
  return {
    id: `undo-${edit.id}`,
    label: edit.label.startsWith('Undo: ') ? edit.label.slice('Undo: '.length) : `Undo: ${edit.label}`,
    message: message.startsWith('Undone: ') ? message.slice('Undone: '.length) : `Undone: ${message}`,
    cause: edit.cause,
    request: edit.request,
    ops,
    index: edit.index,
    summary: { files: rows.length, linksRewritten: edit.summary.linksRewritten, assetsMoved: edit.summary.assetsMoved },
    files: rows,
    warnings: [],
    resultPath,
    needsConfirmation: false,
    basedOn: { treeVersion: edit.basedOn.treeVersion },
  };
}
