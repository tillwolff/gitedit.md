import { Annotation, ChangeSet, EditorSelection, StateField, Transaction } from '@codemirror/state';
import { mapOffset, type EolOverride, type TextEdit } from '@gitedit/text';

/**
 * The canonical undo history (FR-EDIT-15: one history across WYSIWYG and Source mode), as a CodeMirror
 * `StateField` with the semantics of `@codemirror/commands` `history()`:
 * - a change joins the previous event when its user event is `input.type*`, `delete*` or unlabelled, it touches
 *   the previous change and comes less than `newGroupDelay` ms later; `input.type.compose` (a later change of an
 *   IME composition) always joins, `input.type.compose.start` (its first change) joins like typing;
 * - like there, a change may join a previous event of any kind (typing after a newline typed in Source mode, which is
 *   a plain `input`, or after a WYSIWYG structural change belongs to it), except the events that stay on their own
 *   ({@link ISOLATED}: `input.fix`, `input.autofix`, `input.format`, `input.paste`, `input.drop`, `external-reload`,
 *   `merge`): text typed right after a fix is its own undo step (FR-CHECK-08);
 * - `addToHistory: false` changes (external reloads of a clean file) are rebased into both stacks;
 * - every event remembers the per-line EOL overrides its change deleted, so undo restores mixed line endings
 *   exactly (FR-EDIT-16, Q-08);
 * - the stacks serialize to JSON for recovery drafts (Q-11, NFR-05).
 */

export interface HistEvent {
  /** Undoes the event; applies to the document after it. */
  readonly inverse: ChangeSet;
  /** Selection before the event (restored by undo). */
  readonly selection: EditorSelection;
  /** EOL overrides deleted by the event (positions in the document before it). */
  readonly eol: readonly EolOverride[];
  readonly time: number;
  readonly userEvent: string | null;
}

export interface HistoryState {
  readonly done: readonly HistEvent[];
  readonly undone: readonly HistEvent[];
  readonly prevTime: number;
}

export interface HistoryConfig {
  readonly newGroupDelay: number;
  readonly maxDepth: number;
}

/** Marks undo/redo transactions. */
export const historyAction = Annotation.define<'undo' | 'redo'>();
/** EOL overrides a transaction removed (computed by the canonical document, which owns the encoding). */
export const eolRemoved = Annotation.define<readonly EolOverride[]>();

const JOINABLE = /^(input\.type|delete)($|\.)/;

/** Typing (`input.type*`, `delete*`) or an unlabelled change: the user events that may join the previous event. */
const isTyping = (userEvent: string | null): boolean => userEvent === null || JOINABLE.test(userEvent);

/**
 * Events nothing joins: fixes and formatting (FR-CHECK-08), AI edits (`input.ai`, FR-AI-22), pastes, drops, reloads and
 * merges stay one undo step of their own, so text typed right after them is undone separately.
 */
const ISOLATED = /^(input\.(fix|autofix|format|paste|drop|ai)|external-reload|merge)($|\.)/;

/** CodeMirror's `isAdjacent`: the previous inverse's changed ranges (A side) touch the new inverse's B side. */
function adjacent(a: ChangeSet, b: ChangeSet): boolean {
  const ranges: number[] = [];
  a.iterChangedRanges((f, t) => ranges.push(f, t));
  let hit = false;
  b.iterChangedRanges((_f, _t, f, t) => {
    for (let i = 0; i < ranges.length && !hit; i += 2) if (t >= ranges[i]! && f <= ranges[i + 1]!) hit = true;
  });
  return hit;
}

/**
 * A single insertion or deletion inside a run of repeated text has several equivalent positions (`ab| cd` + ` `
 * is also `ab |cd` + ` `). WYSIWYG edits come from the printer's minimal diff, which picks the rightmost one (common
 * prefix first), not the caret: a space typed in front of an existing space then did not touch the previous
 * keystroke and started its own undo step. This is `adjacent` over every equivalent position of the new change.
 */
function adjacentSliding(last: ChangeSet, changes: ChangeSet, doc: { sliceString(from: number, to: number): string; length: number }): boolean {
  const one: { from: number; to: number; ins: string }[] = [];
  changes.iterChanges((fromA, toA, _fb, _tb, inserted) => one.push({ from: fromA, to: toA, ins: inserted.toString() }));
  if (one.length !== 1) return false;
  const { from, to, ins } = one[0]!;
  if ((from === to) === (ins === '')) return false; // pure insertions and pure deletions only
  const LIMIT = 256;
  const at = (i: number): string => doc.sliceString(i, i + 1);
  let lo = from;
  let hi = to;
  let loShift = 0;
  let hiShift = 0;
  if (from === to) {
    // Insertion of `ins` at `from`: slides left while the character before equals the (rotated) last inserted one.
    for (let k = 1; k <= LIMIT && from - k >= 0 && at(from - k) === ins[(((ins.length - k) % ins.length) + ins.length) % ins.length]; k++) loShift = k;
    for (let k = 0; k < LIMIT && from + k < doc.length && at(from + k) === ins[k % ins.length]; k++) hiShift = k + 1;
    lo = from - loShift;
    hi = from + hiShift;
  } else {
    // Deletion of [from, to): slides while the characters at both ends match.
    for (let k = 1; k <= LIMIT && from - k >= 0 && at(from - k) === at(to - k); k++) loShift = k;
    for (let k = 0; k < LIMIT && to + k < doc.length && at(from + k) === at(to + k); k++) hiShift = k + 1;
    lo = from - loShift;
    hi = to + hiShift;
  }
  if (loShift === 0 && hiShift === 0) return false;
  let hit = false;
  last.iterChangedRanges((f, t) => {
    if (!hit && hi >= f && lo <= t) hit = true;
  });
  return hit;
}

export function changeEdits(cs: ChangeSet): TextEdit[] {
  const out: TextEdit[] = [];
  cs.iterChanges((fromA, toA, _fromB, _toB, inserted) => out.push({ from: fromA, to: toA, insert: inserted.toString() }));
  return out;
}

/** Maps EOL overrides (character positions) through edits; deleted line breaks drop out. */
export function mapEolOverrides(list: readonly EolOverride[], edits: readonly TextEdit[]): EolOverride[] {
  if (list.length === 0) return [];
  const out: EolOverride[] = [];
  for (const o of list) {
    if (edits.some((e) => e.from <= o.offset && o.offset < e.to)) continue;
    out.push({ offset: mapOffset(edits, o.offset, 1), eol: o.eol });
  }
  return out;
}

/** Rebases events (most recent last) over `changes`, which apply to the document after the most recent one. */
function rebase(events: readonly HistEvent[], changes: ChangeSet): HistEvent[] {
  let mapping = changes;
  const out: HistEvent[] = events.slice();
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    const inverse = ev.inverse.map(mapping);
    const next = mapping.map(ev.inverse, true);
    out[i] = { ...ev, inverse, selection: ev.selection.map(next), eol: mapEolOverrides(ev.eol, changeEdits(next)) };
    mapping = next;
  }
  return out;
}

export function historyField(config: HistoryConfig): StateField<HistoryState> {
  return StateField.define<HistoryState>({
    create: () => ({ done: [], undone: [], prevTime: 0 }),
    update(value, tr) {
      const action = tr.annotation(historyAction);
      if (action) {
        const back: HistEvent = {
          inverse: tr.changes.invert(tr.startState.doc),
          selection: tr.startState.selection,
          eol: tr.annotation(eolRemoved) ?? [],
          time: 0,
          userEvent: null,
        };
        if (action === 'undo') return { done: value.done.slice(0, -1), undone: [...value.undone, back], prevTime: 0 };
        return { done: [...value.done, back], undone: value.undone.slice(0, -1), prevTime: 0 };
      }
      if (!tr.docChanged) return value;
      if (tr.annotation(Transaction.addToHistory) === false) {
        return { done: rebase(value.done, tr.changes), undone: rebase(value.undone, tr.changes), prevTime: value.prevTime };
      }
      const time = tr.annotation(Transaction.time) ?? Date.now();
      const userEvent = tr.annotation(Transaction.userEvent) ?? null;
      const inverse = tr.changes.invert(tr.startState.doc);
      const eol = tr.annotation(eolRemoved) ?? [];
      const last = value.done[value.done.length - 1];
      const joinable =
        !!last &&
        !ISOLATED.test(last.userEvent ?? '') &&
        (userEvent === 'input.type.compose' ||
          (isTyping(userEvent) &&
            time - value.prevTime < config.newGroupDelay &&
            (adjacent(last.inverse, inverse) || adjacentSliding(last.inverse, tr.changes, tr.startState.doc))));
      if (last && joinable) {
        const joined: HistEvent = {
          inverse: inverse.compose(last.inverse),
          selection: last.selection,
          eol: [...last.eol, ...mapEolOverrides(eol, changeEdits(last.inverse))],
          time,
          userEvent: last.userEvent ?? userEvent,
        };
        return { done: [...value.done.slice(0, -1), joined], undone: [], prevTime: time };
      }
      const ev: HistEvent = { inverse, selection: tr.startState.selection, eol, time, userEvent };
      const done = [...value.done, ev];
      return { done: done.length > config.maxDepth ? done.slice(done.length - config.maxDepth) : done, undone: [], prevTime: time };
    },
  });
}

export interface SerializedHistory {
  readonly version: 1;
  readonly docLength: number;
  readonly done: readonly unknown[];
  readonly undone: readonly unknown[];
}

function eventToJSON(e: HistEvent): unknown {
  return { inverse: e.inverse.toJSON(), selection: e.selection.toJSON(), eol: e.eol, time: e.time, userEvent: e.userEvent };
}

function eventFromJSON(j: unknown): HistEvent | null {
  if (typeof j !== 'object' || j === null) return null;
  const o = j as { inverse?: unknown; selection?: unknown; eol?: unknown; time?: unknown; userEvent?: unknown };
  try {
    return {
      inverse: ChangeSet.fromJSON(o.inverse),
      selection: EditorSelection.fromJSON(o.selection),
      eol: Array.isArray(o.eol) ? (o.eol as EolOverride[]) : [],
      time: typeof o.time === 'number' ? o.time : 0,
      userEvent: typeof o.userEvent === 'string' ? o.userEvent : null,
    };
  } catch {
    return null;
  }
}

export function serializeHistoryState(h: HistoryState, docLength: number): SerializedHistory {
  return { version: 1, docLength, done: h.done.map(eventToJSON), undone: h.undone.map(eventToJSON) };
}

/** Restores serialized stacks; `null` when they do not fit the document. */
export function deserializeHistoryState(json: unknown, docLength: number): HistoryState | null {
  if (typeof json !== 'object' || json === null) return null;
  const o = json as Partial<SerializedHistory>;
  if (o.version !== 1 || o.docLength !== docLength || !Array.isArray(o.done) || !Array.isArray(o.undone)) return null;
  const done = o.done.map(eventFromJSON);
  const undone = o.undone.map(eventFromJSON);
  if (done.some((e) => !e) || undone.some((e) => !e)) return null;
  const d = done as HistEvent[];
  const u = undone as HistEvent[];
  const top = d[d.length - 1];
  if (top && top.inverse.length !== docLength) return null;
  const topU = u[u.length - 1];
  if (topU && topU.inverse.length !== docLength) return null;
  return { done: d, undone: u, prevTime: 0 };
}
