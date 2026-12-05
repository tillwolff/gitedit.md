import { EditorSelection, EditorState, Transaction, type Annotation, type StateField, type Text, type TransactionSpec } from '@codemirror/state';
import { Emitter, GitEditError, type EventSource } from '@gitedit/platform';
import { composeEdits, encode, mapEncoding, normalizeEdits, type EolOverride, type FileEncoding, type TextEdit } from '@gitedit/text';
import type { Node as PMNode, Schema } from 'prosemirror-model';
import type { BlockIndex, CanonicalDocSnapshot, ConflictOptions, PrintResult, Projection, RepoStyle } from './types';
import { toChangeSpec } from './codemirror';
import { changeEdits, deserializeHistoryState, eolRemoved, historyAction, historyField, serializeHistoryState, type HistoryState } from './history';
import { createSchema } from './schema';
import { DEFAULT_REPO_STYLE } from './internal/style';
import { printChange, projectText, reprojectChange, reprojectConflicts } from './projection';

/** Where a canonical change came from. */
export type ChangeOrigin = 'wysiwyg' | 'text' | 'undo' | 'redo';

/** One applied change (relative to the previous text). */
export interface CanonicalChange {
  readonly edits: readonly TextEdit[];
  readonly text: string;
  readonly userEvent: string | null;
  readonly origin: ChangeOrigin;
  /**
   * The ProseMirror document no longer matches the editor's: after text-side changes (Source mode, undo/redo,
   * reloads, link rewrites) and after WYSIWYG corrections. Read {@link CanonicalDocument.projection} and apply
   * it with `syncTransaction`.
   */
  readonly reproject: boolean;
}

/**
 * The canonical document: a headless CodeMirror `EditorState` holding the text, selection and **the only undo
 * history** (FR-EDIT-15: undo works across mode switches). WYSIWYG and Source mode both dispatch into it.
 *
 * - `apply` takes one normalized batch; `userEvent` follows CodeMirror conventions (`input.type`, `delete`,
 *   `input.paste`, `move`, `link-rewrite`, `external-reload`, `merge`) and controls history grouping.
 *   `addToHistory: false` is used for external reloads of a clean file.
 * - The encoding's EOL overrides are mapped through every batch (`mapEncoding`), and undo restores the overrides
 *   a change deleted, so a save restores the exact line endings (FR-EDIT-16).
 * - `serializeHistory` produces the JSON stored in drafts (Q-11) and `restoreHistory` reverses it.
 * - WYSIWYG transactions go through {@link CanonicalDocument.applyTransaction} (format-preserving printer); the
 *   ProseMirror projection is kept in sync with every other change (re-projected lazily on access).
 */
export interface CanonicalDocument {
  readonly text: string;
  readonly encoding: FileEncoding;
  readonly baseBlobOid: string | null;
  readonly selection: { readonly anchor: number; readonly head: number };
  apply(edits: readonly TextEdit[], o?: { userEvent?: string; addToHistory?: boolean; selection?: { anchor: number; head?: number } }): void;
  setSelection(anchor: number, head?: number): void;
  undo(): boolean;
  redo(): boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Fires after every change with the batch relative to the previous text. */
  readonly changes: EventSource<CanonicalChange>;
  /** After a successful save: new base, dirty cleared (history kept). */
  markSaved(newBaseOid: string): void;
  readonly dirty: boolean;
  snapshot(): CanonicalDocSnapshot;
  serializeHistory(): unknown;

  /** The headless CodeMirror state (Source mode builds its view on it and dispatches through {@link dispatch}). */
  readonly state: EditorState;
  /** The ProseMirror schema of the projection. */
  readonly schema: Schema;
  /** The current WYSIWYG projection (re-projected on access after text-side changes). */
  readonly projection: Projection;
  /** Repo style for new content (FR-EDIT-03). */
  readonly style: RepoStyle;
  setStyle(style: RepoStyle): void;
  /**
   * Prints a WYSIWYG change (`before` must be the current `projection.doc`) into the text with the
   * format-preserving printer and records it in the history. Returns the print result; when
   * `result.projection.doc !== after` the editor must adopt it (corrective transaction, duplicate ids).
   */
  applyTransaction(before: PMNode, after: PMNode, o?: { userEvent?: string; selection?: { anchor: number; head?: number } }): PrintResult;
  /** Applies a CodeMirror transaction spec (Source mode); the history and projection follow. */
  dispatch(spec: TransactionSpec): void;
  /** Replaces the text after an external change (`addToHistory: false` for a clean file). */
  reload(text: string, o?: { baseBlobOid?: string | null; encoding?: FileEncoding; addToHistory?: boolean }): void;
  /**
   * Changes git's conflict facts of the page (FR-GIT-03, FR-GIT-07) and re-projects it with them; the text and history
   * stay. Returns whether the projection changed (a WYSIWYG view then takes it).
   */
  setConflicts(conflicts: ConflictOptions | null): boolean;
  /** Changes the encoding (e.g. "Convert line endings"); not part of the undo history. */
  setEncoding(encoding: FileEncoding): void;
  /** Restores serialized history (drafts); `false` when it does not fit the text. */
  restoreHistory(history: unknown): boolean;
  /** The bytes to write (FR-EDIT-16: original EOL and BOM restored). */
  encodeBytes(): Uint8Array;
}

export interface CanonicalInit {
  text: string;
  encoding: FileEncoding;
  baseBlobOid: string | null;
  history?: unknown;
  /** Selection to restore (a recovered draft); clamped to the text. */
  selection?: { anchor: number; head?: number };
  schema?: Schema;
  style?: RepoStyle;
  /**
   * git's conflict regions (FR-GIT-03, FR-GIT-07): each becomes one atomic, non-editable `raw_block` of kind `conflict`
   * holding its exact text (the app passes the checks' finder with the page's marker length and conflicted state).
   */
  conflicts?: ConflictOptions | null;
  /** History grouping delay (CodeMirror default 500 ms). */
  newGroupDelay?: number;
}

const HISTORY = historyField({ newGroupDelay: 500, maxDepth: 1000 });

function historyFor(newGroupDelay: number | undefined): StateField<HistoryState> {
  return newGroupDelay === undefined || newGroupDelay === 500 ? HISTORY : historyField({ newGroupDelay, maxDepth: 1000 });
}

function removedOverrides(encoding: FileEncoding, edits: readonly TextEdit[]): EolOverride[] {
  if (encoding.eolOverrides.length === 0 || edits.length === 0) return [];
  const out: EolOverride[] = [];
  for (const o of encoding.eolOverrides) if (edits.some((e) => e.from <= o.offset && o.offset < e.to)) out.push(o);
  return out;
}

function withOverrides(encoding: FileEncoding, add: readonly EolOverride[]): FileEncoding {
  if (add.length === 0) return encoding;
  const map = new Map<number, EolOverride>();
  for (const o of encoding.eolOverrides) map.set(o.offset, o);
  for (const o of add) if (o.eol !== encoding.eol) map.set(o.offset, o);
  return { ...encoding, eolOverrides: [...map.values()].sort((a, b) => a.offset - b.offset) };
}

class Canonical implements CanonicalDocument {
  #state: EditorState;
  #text: string;
  #textOf: Text;
  #encoding: FileEncoding;
  #base: string | null;
  #saved: Text;
  #emitter = new Emitter<CanonicalChange>();
  readonly #history: StateField<HistoryState>;
  #schema: Schema;
  /** git's conflict regions of the page (FR-GIT-03): projected as atomic conflict blocks. */
  #conflicts: ConflictOptions | null;
  #style: RepoStyle;
  #projection: Projection | null = null;
  /** Text and edits since `#projection` was computed (re-projected lazily). */
  #pending: { textBefore: string; edits: TextEdit[] } | null = null;

  constructor(init: CanonicalInit) {
    if (init.text.includes('\r')) throw new GitEditError('INVALID_ARGUMENT', 'Canonical text must not contain "\\r".');
    this.#schema = init.schema ?? createSchema();
    this.#conflicts = init.conflicts ?? null;
    this.#style = init.style ?? DEFAULT_REPO_STYLE;
    this.#encoding = init.encoding;
    this.#base = init.baseBlobOid;
    const restored = init.history === undefined ? null : deserializeHistoryState(init.history, init.text.length);
    this.#history = historyFor(init.newGroupDelay);
    const history = this.#history;
    const sel = init.selection ? this.#selection(init.selection, init.text.length) : undefined;
    this.#state = EditorState.create({ doc: init.text, ...(sel ? { selection: sel } : {}), extensions: [restored ? history.init(() => restored) : history] });
    this.#text = init.text;
    this.#textOf = this.#state.doc;
    this.#saved = this.#state.doc;
  }

  get state(): EditorState {
    return this.#state;
  }
  get schema(): Schema {
    return this.#schema;
  }
  get style(): RepoStyle {
    return this.#style;
  }
  setStyle(style: RepoStyle): void {
    this.#style = style;
  }

  get text(): string {
    if (this.#textOf !== this.#state.doc) {
      this.#text = this.#state.doc.toString();
      this.#textOf = this.#state.doc;
    }
    return this.#text;
  }
  get encoding(): FileEncoding {
    return this.#encoding;
  }
  get baseBlobOid(): string | null {
    return this.#base;
  }
  get selection(): { anchor: number; head: number } {
    const m = this.#state.selection.main;
    return { anchor: m.anchor, head: m.head };
  }
  get changes(): EventSource<CanonicalChange> {
    return this.#emitter;
  }
  get canUndo(): boolean {
    return this.#state.field(this.#history).done.length > 0;
  }
  get canRedo(): boolean {
    return this.#state.field(this.#history).undone.length > 0;
  }
  get dirty(): boolean {
    return !this.#state.doc.eq(this.#saved);
  }

  get projection(): Projection {
    if (!this.#projection) {
      this.#projection = projectText(this.text, this.#schema, this.#conflicts);
      this.#pending = null;
    } else if (this.#pending) {
      const p = this.#pending;
      this.#pending = null;
      this.#projection = reprojectChange(this.#projection, p.textBefore, p.edits, this.text, this.#schema);
    }
    return this.#projection;
  }

  /**
   * Changes git's conflict facts of the page (FR-GIT-03, FR-GIT-07): git now reports the file as conflicted or no longer,
   * or its marker length changed. The page is re-projected with them (blocks they leave as they were keep their nodes);
   * the text and the history stay. Returns whether the projection changed, so a WYSIWYG view takes it
   * (`syncTransaction`). Facts equal to the current ones change nothing.
   */
  setConflicts(conflicts: ConflictOptions | null): boolean {
    const was = this.#conflicts;
    const same =
      was === conflicts ||
      (was !== null && conflicts !== null && was.markerSize === conflicts.markerSize && (was.conflicted ?? false) === (conflicts.conflicted ?? false));
    this.#conflicts = conflicts;
    if (same || !this.#projection) return false;
    const before = this.projection;
    const next = reprojectConflicts(before, this.text, this.#schema, conflicts);
    this.#projection = { doc: next.doc, blocks: next.blocks };
    return next.doc !== before.doc;
  }

  #selection(sel: { anchor: number; head?: number } | undefined, length: number): EditorSelection | undefined {
    if (!sel) return undefined;
    const clamp = (n: number): number => Math.max(0, Math.min(length, n));
    return EditorSelection.single(clamp(sel.anchor), clamp(sel.head ?? sel.anchor));
  }

  #commit(
    tr: Transaction,
    origin: ChangeOrigin,
    projection: Projection | null,
    restoreEol: readonly EolOverride[],
    reproject: boolean,
    knownText: string | null = null,
  ): void {
    const textBefore = this.text;
    const edits = changeEdits(tr.changes);
    this.#state = tr.state;
    // The printer already built the new text: no rope-to-string copy per keystroke.
    if (knownText !== null) {
      this.#text = knownText;
      this.#textOf = tr.state.doc;
    }
    if (edits.length) {
      this.#encoding = withOverrides(mapEncoding(this.#encoding, edits), restoreEol);
      if (projection) {
        this.#projection = projection;
        this.#pending = null;
      } else if (this.#projection) {
        if (this.#pending)
          this.#pending = { textBefore: this.#pending.textBefore, edits: composeEdits(this.#pending.textBefore.length, this.#pending.edits, edits) };
        else this.#pending = { textBefore, edits };
      }
      this.#emitter.emit({ edits, text: this.text, userEvent: tr.annotation(Transaction.userEvent) ?? null, origin, reproject });
    }
  }

  apply(edits: readonly TextEdit[], o: { userEvent?: string; addToHistory?: boolean; selection?: { anchor: number; head?: number } } = {}): void {
    this.#applyEdits(edits, o, 'text', null, true);
  }

  #applyEdits(
    edits: readonly TextEdit[],
    o: { userEvent?: string; addToHistory?: boolean; selection?: { anchor: number; head?: number } },
    origin: ChangeOrigin,
    projection: Projection | null,
    reproject: boolean,
    knownText: string | null = null,
  ): void {
    const sorted = normalizeEdits(edits, this.#state.doc.length);
    for (const e of sorted) if (e.insert.includes('\r')) throw new GitEditError('INVALID_ARGUMENT', 'Canonical text must not contain "\\r".');
    const lengthAfter = sorted.reduce((n, e) => n + e.insert.length - (e.to - e.from), this.#state.doc.length);
    const annotations: Annotation<unknown>[] = [eolRemoved.of(removedOverrides(this.#encoding, sorted))];
    if (o.addToHistory === false) annotations.push(Transaction.addToHistory.of(false));
    const spec: TransactionSpec = { changes: toChangeSpec(sorted), annotations };
    if (o.userEvent) spec.userEvent = o.userEvent;
    const sel = this.#selection(o.selection, lengthAfter);
    if (sel) spec.selection = sel;
    if (sorted.length === 0) {
      if (sel) this.#state = this.#state.update({ selection: sel }).state;
      if (projection) this.#projection = projection;
      return;
    }
    this.#commit(this.#state.update(spec), origin, projection, [], reproject, knownText);
  }

  applyTransaction(before: PMNode, after: PMNode, o: { userEvent?: string; selection?: { anchor: number; head?: number } } = {}): PrintResult {
    const proj = this.projection;
    if (before !== proj.doc)
      throw new GitEditError('INVALID_ARGUMENT', 'The ProseMirror document is not the current projection; adopt the canonical projection first.');
    const result = printChange({ text: this.text, blocks: proj.blocks, before, after, style: this.#style });
    const opts: { userEvent?: string; selection?: { anchor: number; head?: number } } = {};
    if (o.userEvent) opts.userEvent = o.userEvent;
    if (o.selection) opts.selection = o.selection;
    this.#applyEdits(result.edits, opts, 'wysiwyg', result.projection, result.projection.doc !== after, result.text);
    return result;
  }

  dispatch(spec: TransactionSpec): void {
    const probe = this.#state.update(spec);
    if (!probe.docChanged) {
      this.#state = probe.state;
      return;
    }
    const removed = removedOverrides(this.#encoding, changeEdits(probe.changes));
    const extra = [eolRemoved.of(removed)];
    const tr = this.#state.update(spec, { annotations: extra });
    this.#commit(tr, 'text', null, [], true);
  }

  setSelection(anchor: number, head?: number): void {
    const sel = this.#selection({ anchor, head: head ?? anchor }, this.#state.doc.length)!;
    this.#state = this.#state.update({ selection: sel }).state;
  }

  #step(kind: 'undo' | 'redo'): boolean {
    const h: HistoryState = this.#state.field(this.#history);
    const ev = kind === 'undo' ? h.done[h.done.length - 1] : h.undone[h.undone.length - 1];
    if (!ev) return false;
    const edits = changeEdits(ev.inverse);
    const removed = removedOverrides(this.#encoding, edits);
    const tr = this.#state.update({
      changes: ev.inverse,
      selection: ev.selection,
      annotations: [historyAction.of(kind), eolRemoved.of(removed), Transaction.userEvent.of(kind)],
    });
    this.#commit(tr, kind, null, ev.eol, true);
    return true;
  }

  undo(): boolean {
    return this.#step('undo');
  }
  redo(): boolean {
    return this.#step('redo');
  }

  markSaved(newBaseOid: string): void {
    this.#base = newBaseOid;
    this.#saved = this.#state.doc;
  }

  reload(text: string, o: { baseBlobOid?: string | null; encoding?: FileEncoding; addToHistory?: boolean } = {}): void {
    const old = this.text;
    if (o.baseBlobOid !== undefined) this.#base = o.baseBlobOid;
    if (text !== old) {
      let start = 0;
      const max = Math.min(old.length, text.length);
      while (start < max && old.charCodeAt(start) === text.charCodeAt(start)) start++;
      let eo = old.length;
      let en = text.length;
      while (eo > start && en > start && old.charCodeAt(eo - 1) === text.charCodeAt(en - 1)) {
        eo--;
        en--;
      }
      const edit = [{ from: start, to: eo, insert: text.slice(start, en) }];
      const opts: { userEvent: string; addToHistory?: boolean } = { userEvent: 'external-reload' };
      if (o.addToHistory === false) opts.addToHistory = false;
      this.#applyEdits(edit, opts, 'text', null, true);
    }
    if (o.encoding) this.#encoding = o.encoding;
    if (o.addToHistory === false) this.#saved = this.#state.doc;
  }

  setEncoding(encoding: FileEncoding): void {
    this.#encoding = encoding;
  }

  restoreHistory(history: unknown): boolean {
    const h = deserializeHistoryState(history, this.#state.doc.length);
    if (!h) return false;
    this.#state = EditorState.create({ doc: this.#state.doc, selection: this.#state.selection, extensions: [this.#history.init(() => h)] });
    return true;
  }

  snapshot(): CanonicalDocSnapshot {
    // The block index is computed on first access (drafts and saves only read text and encoding).
    const text = this.text;
    const state = this.#state;
    let blocks: BlockIndex | null = null;
    const compute = (): BlockIndex => (this.#state === state ? this.projection.blocks : projectText(text, this.#schema, this.#conflicts).blocks);
    return {
      text,
      encoding: this.#encoding,
      baseBlobOid: this.#base,
      get blocks(): BlockIndex {
        blocks ??= compute();
        return blocks;
      },
    };
  }

  serializeHistory(): unknown {
    return serializeHistoryState(this.#state.field(this.#history), this.#state.doc.length);
  }

  encodeBytes(): Uint8Array {
    return encode(this.text, this.#encoding);
  }
}

/** Creates the canonical document of an opened file (`text`/`encoding` from `@gitedit/text` `decode`). */
export function createCanonicalDocument(init: CanonicalInit): CanonicalDocument {
  return new Canonical(init);
}
