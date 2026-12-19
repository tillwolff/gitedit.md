import { ValueStore } from '@gitedit/platform';
import { mapOffset, normalizeEdits, type TextEdit } from '@gitedit/text';
import { diffTextEdits } from '@gitedit/workspace';
import type { ChangeMarkView, ChangeMarksEntry, ChangeMarksSummary, Observable } from './types';

/**
 * Change marks (FR-AI-27, D-36): the ranges of a file that an AI edit (`ai`: the chat or an MCP client) or another
 * program (`external`: changed outside GitEdit.md while the page was open) inserted or replaced, in canonical offsets.
 * Shared by the mock and the real services.
 *
 * Marks belong to the file for the rest of the run, not to an editor: {@link ChangeMarks} keeps one {@link FileMarks}
 * per path together with the text its marks refer to, so a page that closes and opens again keeps them, and a file that
 * changed while no editor had it open maps them through the difference ({@link FileMarks.sync}).
 *
 * - {@link FileMarks.add}: an AI or outside change (edits relative to the text before it) adds a mark per edit, at its
 *   new place; marks of the same kind and author that touch are joined.
 * - {@link FileMarks.map}: any other change moves the marks; a change that replaces a mark's whole text (Undo of the AI
 *   edit, or the user rewriting it) removes it.
 * - A mark whose text was deleted (by anyone) goes: an empty mark would bar the untouched block after it.
 * - {@link ChangeMarks.move}: a file or folder moved; the marks of the file, or of every file inside, go along.
 * - {@link ChangeMarks.clearPaths}: the files have no uncommitted change any more (committed here or elsewhere,
 *   discarded, reverted, deleted: the commit is the review). A new file at the same path starts unmarked.
 */
export class FileMarks {
  readonly #marks = new ValueStore<readonly ChangeMarkView[]>([]);
  readonly #owner: ChangeMarks;
  /** The text the marks refer to. */
  #text: string;

  constructor(owner: ChangeMarks, text: string) {
    this.#owner = owner;
    this.#text = text;
  }

  get value(): Observable<readonly ChangeMarkView[]> {
    return this.#marks;
  }

  get text(): string {
    return this.#text;
  }

  /** A change by `kind`/`by`: `edits` lead from the marks' text to `next`. */
  add(edits: readonly TextEdit[], next: string, kind: ChangeMarkView['kind'], by: string, at: string): void {
    const prevLength = this.#text.length;
    this.#text = next;
    let sorted: TextEdit[];
    try {
      sorted = normalizeEdits(edits, prevLength);
    } catch {
      return this.#set([]);
    }
    if (!sorted.length) return;
    const moved = this.#mapped(sorted, false);
    let delta = 0;
    const added: ChangeMarkView[] = [];
    for (const e of sorted) {
      const from = e.from + delta;
      delta += e.insert.length - (e.to - e.from);
      // A pure deletion leaves nothing to mark.
      if (!e.insert.length) continue;
      added.push({ id: this.#owner.nextId(), kind, from, to: from + e.insert.length, by, at });
    }
    this.#set(join([...moved, ...added]));
  }

  /**
   * Any other change (`edits` lead from the marks' text to `next`): moves the marks. Nothing is sent when no mark
   * moved (typing below every mark), so the editors and the summary do no work per keystroke.
   */
  map(edits: readonly TextEdit[], next: string): void {
    const prevLength = this.#text.length;
    this.#text = next;
    const cur = this.#marks.get();
    if (!cur.length || !edits.length) return;
    let sorted: TextEdit[];
    try {
      sorted = normalizeEdits(edits, prevLength);
    } catch {
      return this.#set([]);
    }
    const moved = this.#mapped(sorted, true);
    if (moved.length === cur.length && moved.every((m, i) => m === cur[i])) return;
    this.#set(moved);
  }

  /** The file's text is `text` now (it changed while no editor had it open): maps the marks through the difference. */
  sync(text: string): void {
    if (text === this.#text) return;
    if (!this.#marks.get().length) {
      this.#text = text;
      return;
    }
    this.map(diffTextEdits(this.#text, text), text);
  }

  clear(): void {
    this.#set([]);
  }

  #set(marks: readonly ChangeMarkView[]): void {
    const before = this.#marks.get();
    if (!before.length && !marks.length) return;
    this.#marks.set(marks);
    this.#owner.changed(this);
  }

  #mapped(sorted: readonly TextEdit[], dropReplaced: boolean): ChangeMarkView[] {
    const out: ChangeMarkView[] = [];
    for (const m of this.#marks.get()) {
      // An edit that replaces all of a mark's text (Undo, or the user retyping it) takes the mark away.
      if (dropReplaced && m.to > m.from && sorted.some((e) => e.from <= m.from && e.to >= m.to && e.to > e.from)) continue;
      const from = mapOffset(sorted, m.from, 1);
      const to = Math.max(from, mapOffset(sorted, m.to, -1));
      // Its text was deleted: nothing is left to mark (an empty mark would bar the untouched block after it, D-36).
      if (to === from) continue;
      out.push(from === m.from && to === m.to ? m : { ...m, from, to });
    }
    return out;
  }
}

/** The change marks of one repository (D-36), per path. */
export class ChangeMarks {
  readonly #files = new Map<string, FileMarks>();
  readonly #pathOf = new Map<FileMarks, string>();
  readonly #summary = new ValueStore<ChangeMarksSummary>(new Map());
  readonly #keyOf: (path: string) => string;
  #next = 1;

  /**
   * `keyOf`: what two spellings of one file have in common under the file system's case rules (on a case-insensitive
   * disk a file renamed in case only keeps its marks, under git's spelling, NFR-10); by default the path itself.
   */
  constructor(keyOf: (path: string) => string = (p) => p) {
    this.#keyOf = keyOf;
  }

  /** Per path: who made the last AI change still marked, and whether a change outside GitEdit.md is marked. */
  get summary(): Observable<ChangeMarksSummary> {
    return this.#summary;
  }

  /**
   * The marks of `path`, created for `text` when there are none yet, else brought to `text` ({@link FileMarks.sync}).
   * Under another spelling of the same file they stay where they are: a page opened under its old spelling after a
   * rename in case only shows the marks Changes and the page tree list under git's.
   */
  for(path: string, text: string): FileMarks {
    let f = this.#files.get(path) ?? this.#sameFile(path);
    if (!f) {
      this.#files.set(path, (f = new FileMarks(this, text)));
      this.#pathOf.set(f, path);
    } else f.sync(text);
    return f;
  }

  get(path: string): FileMarks | undefined {
    return this.#files.get(path);
  }

  /** The marks of the file `path` names, kept under another spelling of it. */
  #sameFile(path: string): FileMarks | undefined {
    const key = this.#keyOf(path);
    for (const [p, f] of this.#files) if (this.#keyOf(p) === key) return f;
    return undefined;
  }

  /** The file or folder moved (rename, move): the marks of the file, or of every file inside the folder, go along. */
  move(from: string, to: string): void {
    if (from === to) return;
    const moved: [string, string, FileMarks][] = [];
    for (const [path, f] of this.#files) {
      const next = path === from ? to : path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : null;
      if (next !== null) moved.push([path, next, f]);
    }
    if (!moved.length) return;
    for (const [path] of moved) this.#files.delete(path);
    for (const [, next, f] of moved) {
      this.#files.set(next, f);
      this.#pathOf.set(f, next);
    }
    this.changed();
  }

  /** The files have no uncommitted change any more (committed, discarded, reverted, deleted), or their marks no longer apply. */
  clearPaths(paths: Iterable<string>): void {
    for (const p of paths) this.#files.get(p)?.clear();
  }

  /** Another repository opened, or none. */
  clearAll(): void {
    for (const f of this.#files.values()) f.clear();
    this.#files.clear();
    this.#pathOf.clear();
    this.changed();
  }

  /** @internal */
  nextId(): string {
    return `change-mark-${this.#next++}`;
  }

  /**
   * @internal The marks of `file` changed (of every file without it): updates the summary. Per keystroke above a mark
   * only that file's entry is computed, and the summary is not sent again when it stays the same.
   */
  changed(file?: FileMarks): void {
    const prev = this.#summary.get();
    if (file) {
      const path = this.#pathOf.get(file);
      if (path === undefined || this.#files.get(path) !== file) return;
      const entry = summaryOf(file);
      const old = prev.get(path);
      if (entry ? old !== undefined && sameEntry(old, entry) : !old) return;
      const next = new Map(prev);
      if (entry) next.set(path, entry);
      else next.delete(path);
      this.#summary.set(next);
      return;
    }
    const next = new Map<string, ChangeMarksEntry>();
    for (const [path, f] of this.#files) {
      const entry = summaryOf(f);
      if (entry) next.set(path, entry);
    }
    if (
      prev.size === next.size &&
      [...next].every(([p, v]) => {
        const old = prev.get(p);
        return old !== undefined && sameEntry(old, v);
      })
    )
      return;
    this.#summary.set(next);
  }
}

/** Who made the last AI change still marked in `f`, every AI with a mark (by their last change), and whether a change outside GitEdit.md is marked; `null`: none. */
function summaryOf(f: FileMarks): ChangeMarksEntry | null {
  const last = new Map<string, string>();
  let external = false;
  for (const m of f.value.get()) {
    if (m.kind === 'external') external = true;
    else if ((last.get(m.by) ?? '') <= m.at) last.set(m.by, m.at);
  }
  if (!last.size && !external) return null;
  const ais = [...last].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)).map(([by]) => by);
  return { ai: ais.at(-1) ?? null, ais, external };
}

function sameEntry(a: ChangeMarksEntry, b: ChangeMarksEntry): boolean {
  return a.ai === b.ai && a.external === b.external && a.ais.length === b.ais.length && a.ais.every((x, i) => x === b.ais[i]);
}

/** Joins marks of one kind and author that overlap or touch, sorted by position. */
function join(marks: readonly ChangeMarkView[]): ChangeMarkView[] {
  const sorted = [...marks].sort((a, b) => a.from - b.from || a.to - b.to);
  const out: ChangeMarkView[] = [];
  for (const m of sorted) {
    const last = out[out.length - 1];
    if (last && last.kind === m.kind && last.by === m.by && m.from <= last.to)
      out[out.length - 1] = { ...last, to: Math.max(last.to, m.to), at: m.at > last.at ? m.at : last.at };
    else out.push(m);
  }
  return out;
}
