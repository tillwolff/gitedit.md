import { mapOffset, mapRange, normalizeEdits, touchesRange, type TextEdit } from '@gitedit/text';
import type { EditorProblem, EditorProblemAction, ProblemSeverity } from '../types';

/**
 * The problems of one editor in canonical offsets (FR-CHECK-03, 07): the single source the WYSIWYG decorations, the
 * Source decorations, the card and F8 navigation read. DOM-free.
 *
 * Every canonical change maps the ranges (`mapRange`); a change that touches a problem's range (`touchesRange`,
 * adjacent edits included) removes it. Fix edits are mapped too, each on its own: a change that touches one makes
 * that fix stale (it is refused), while the problem stays shown.
 *
 * Removed problems are kept with the text they were removed from (B8, FR-CHECK-03): when a later change brings the
 * text back exactly (an undo, a redo, or typing that ends where it started), they come back at their places. A kept
 * state is a hash and the length of that text, never a copy of it; a problem comes back only when its quote is there
 * again and no shown problem has its id or its rule and range.
 */

/** A fix edit at its current position, with the text it replaces (verified before the fix is applied). */
export interface LiveEdit {
  from: number;
  to: number;
  readonly insert: string;
  readonly expect: string;
}

export interface LiveFix {
  readonly label: string;
  readonly hint: string | undefined;
  readonly edits: LiveEdit[];
  /** The text around one of its edits changed, or the edits were invalid: the fix is refused. */
  stale: boolean;
}

export interface LiveProblem {
  readonly id: string;
  from: number;
  to: number;
  readonly severity: ProblemSeverity;
  readonly rule: string;
  readonly message: string;
  readonly fixes: readonly LiveFix[];
  readonly actions: readonly EditorProblemAction[];
  /** The text of `[from, to)` when the problem was set. */
  readonly quote: string;
  /** Largest offset of the range and the fix edits (problems entirely before a change are skipped). */
  hi: number;
}

/** What a change did to the shown problems. */
export interface MapResult {
  /** Problems the change touched (removed). */
  readonly removed: string[];
  /** Problems that came back because the change restored a text they were removed from. */
  readonly restored: LiveProblem[];
}

export interface SetResult {
  /** Problems whose decoration must go (dropped, or moved / changed severity). */
  readonly removed: ReadonlySet<string>;
  /** Problems that need a decoration (new, or moved / changed severity). */
  readonly added: readonly LiveProblem[];
}

const SEVERITIES: ReadonlySet<string> = new Set(['error', 'warning', 'info']);

/** Texts whose removed problems are kept for an undo (the oldest is dropped first). */
const MAX_REMOVED_STATES = 100;
/** Removed problems kept in all (whole texts are dropped, oldest first, above this). */
const MAX_REMOVED_PROBLEMS = 5000;

/** Problems removed from a text: its length and hash, and the problems at their offsets in it. */
interface RemovedState {
  readonly length: number;
  readonly hash: string;
  readonly problems: LiveProblem[];
}

/** A 64-bit fingerprint of `text` (two 32-bit FNV-1a lanes over its UTF-16 units); not a security hash. */
export function textHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return `${(a >>> 0).toString(16)}:${(b >>> 0).toString(16)}`;
}

/** A problem as it is now, apart from later mapping (fix edits and flags copied). */
function cloneProblem(p: LiveProblem): LiveProblem {
  return { ...p, fixes: p.fixes.map((f) => ({ ...f, edits: f.edits.map((e) => ({ ...e })) })) };
}

function compare(a: LiveProblem, b: LiveProblem): number {
  return a.from - b.from || a.to - b.to || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function liveFix(f: EditorProblem['fixes'][number], text: string): LiveFix {
  const edits: LiveEdit[] = [];
  let stale = false;
  try {
    const raw = (f.edits ?? []).map((e) => ({ from: e.from, to: e.to, insert: String(e.insert ?? '').replace(/\r\n?/g, '\n') }));
    for (const e of raw) if (!Number.isInteger(e.from) || !Number.isInteger(e.to)) throw new Error('not an offset');
    for (const e of normalizeEdits(raw, text.length)) edits.push({ from: e.from, to: e.to, insert: e.insert, expect: text.slice(e.from, e.to) });
    if (edits.length === 0) stale = true;
  } catch {
    stale = true;
  }
  return { label: String(f.label ?? ''), hint: f.hint, edits, stale };
}

function hiOf(p: { to: number; fixes: readonly LiveFix[] }): number {
  let hi = p.to;
  for (const f of p.fixes) if (!f.stale) for (const e of f.edits) if (e.to > hi) hi = e.to;
  return hi;
}

export class ProblemStore {
  #list: LiveProblem[] = [];
  readonly #byId = new Map<string, LiveProblem>();
  /** The text the offsets refer to. */
  #text = '';
  /** Problems removed by changes, newest last, with the texts they were removed from (B8). */
  #removedStates: RemovedState[] = [];
  /** Bumped whenever the shown set changes (set, removal); views compare it to know they are current. */
  version = 0;

  /** Sorted by position. */
  get list(): readonly LiveProblem[] {
    return this.#list;
  }

  get size(): number {
    return this.#list.length;
  }

  get(id: string): LiveProblem | undefined {
    return this.#byId.get(id);
  }

  has(id: string): boolean {
    return this.#byId.has(id);
  }

  indexOf(id: string): number {
    const p = this.#byId.get(id);
    return p ? this.#list.indexOf(p) : -1;
  }

  /**
   * Replaces the problems (offsets in `text`). Invalid entries (no id, a duplicate id, an unknown severity, an empty
   * range after clamping to the text) are dropped. Returns what the views must change.
   */
  set(problems: readonly EditorProblem[], text: string, known?: Iterable<string>): SetResult {
    const len = text.length;
    const next: LiveProblem[] = [];
    const seen = new Set<string>();
    for (const p of problems) {
      if (!p || typeof p.id !== 'string' || seen.has(p.id) || !SEVERITIES.has(p.severity)) continue;
      if (!Number.isFinite(p.from) || !Number.isFinite(p.to)) continue;
      const from = Math.max(0, Math.min(len, Math.trunc(Math.min(p.from, p.to))));
      const to = Math.max(0, Math.min(len, Math.trunc(Math.max(p.from, p.to))));
      if (from >= to) continue;
      seen.add(p.id);
      const fixes = (p.fixes ?? []).map((f) => liveFix(f, text));
      const live: LiveProblem = {
        id: p.id,
        from,
        to,
        severity: p.severity,
        rule: String(p.rule ?? ''),
        message: String(p.message ?? ''),
        fixes,
        actions: (p.actions ?? []).filter((a) => a && typeof a.id === 'string'),
        quote: text.slice(from, to),
        hi: 0,
      };
      live.hi = hiOf(live);
      next.push(live);
    }
    next.sort(compare);
    const removed = new Set<string>();
    const added: LiveProblem[] = [];
    const nextIds = new Map(next.map((p) => [p.id, p]));
    for (const old of this.#list) {
      const n = nextIds.get(old.id);
      if (!n || n.from !== old.from || n.to !== old.to || n.severity !== old.severity) removed.add(old.id);
    }
    for (const n of next) {
      const old = this.#byId.get(n.id);
      if (!old || removed.has(n.id)) added.push(n);
    }
    this.#list = next;
    this.#text = text;
    if (known !== undefined && this.#removedStates.length) this.#forgetUnknown(new Set(known), nextIds);
    this.#byId.clear();
    for (const p of next) this.#byId.set(p.id, p);
    if (removed.size || added.length) this.version++;
    return { removed, added };
  }

  /**
   * Maps every problem through a canonical change (edits relative to the previous text, `text` the text after it).
   * Problems the change touched are removed and kept with the text before it; problems kept with `text` come back.
   */
  map(edits: readonly TextEdit[], text: string): MapResult {
    const before = this.#text;
    this.#text = text;
    if (edits.length === 0) return { removed: [], restored: [] };
    const gone = this.#mapList(edits);
    // A change that leaves the text as it was (text replaced by the same text) keeps and restores nothing.
    const same = (gone.length > 0 || this.#removedStates.length > 0) && before.length === text.length && before === text;
    if (gone.length && !same) this.#keep(before, gone);
    const restored = this.#removedStates.length && !same ? this.#restore(text) : [];
    if (gone.length || restored.length) this.version++;
    return { removed: gone.map((p) => p.id), restored };
  }

  /** Maps the list through `edits`; returns the problems it removed (as they were in the text before). */
  #mapList(edits: readonly TextEdit[]): LiveProblem[] {
    if (this.#list.length === 0) return [];
    let first = Number.POSITIVE_INFINITY;
    for (const e of edits) if (e.from < first) first = e.from;
    const removed: LiveProblem[] = [];
    const list = this.#list;
    let w = 0;
    for (const p of list) {
      // Entirely before the change (not even adjacent): nothing moves.
      if (p.hi < first) {
        list[w++] = p;
        continue;
      }
      if (touchesRange(edits, p.from, p.to)) {
        removed.push(p);
        this.#byId.delete(p.id);
        continue;
      }
      const r = mapRange(edits, p);
      p.from = r.from;
      p.to = r.to;
      for (const f of p.fixes) {
        if (f.stale) continue;
        for (const e of f.edits) {
          if (touchesRange(edits, e.from, e.to)) {
            f.stale = true;
            break;
          }
          if (e.from === e.to) e.from = e.to = mapOffset(edits, e.from);
          else {
            const m = mapRange(edits, e);
            e.from = m.from;
            e.to = m.to;
          }
        }
      }
      p.hi = hiOf(p);
      list[w++] = p;
    }
    list.length = w;
    return removed;
  }

  /** Forgets kept problems the app no longer has (neither shown nor `known`). */
  #forgetUnknown(known: ReadonlySet<string>, shown: ReadonlyMap<string, unknown>): void {
    const states: RemovedState[] = [];
    for (const st of this.#removedStates) {
      const problems = st.problems.filter((p) => known.has(p.id) || shown.has(p.id));
      if (problems.length) states.push({ ...st, problems });
    }
    this.#removedStates = states;
  }

  /** Keeps `problems` (offsets in `text`) for a change that brings `text` back. */
  #keep(text: string, problems: readonly LiveProblem[]): void {
    const hash = textHash(text);
    const last = this.#removedStates[this.#removedStates.length - 1];
    if (last && last.length === text.length && last.hash === hash) {
      last.problems.push(...problems);
      return;
    }
    this.#removedStates.push({ length: text.length, hash, problems: [...problems] });
    // At most so many texts, and so many problems in all (select-all deletes keep every problem shown).
    let total = 0;
    for (const st of this.#removedStates) total += st.problems.length;
    while (this.#removedStates.length > MAX_REMOVED_STATES || (total > MAX_REMOVED_PROBLEMS && this.#removedStates.length > 1))
      total -= this.#removedStates.shift()!.problems.length;
  }

  /** Brings back the problems kept with `text` (the newest state that matches it; the state is used up). */
  #restore(text: string): LiveProblem[] {
    let hash: string | null = null;
    for (let i = this.#removedStates.length - 1; i >= 0; i--) {
      const st = this.#removedStates[i]!;
      if (st.length !== text.length) continue;
      hash ??= textHash(text);
      if (st.hash !== hash) continue;
      this.#removedStates.splice(i, 1);
      const taken = new Set(this.#list.map((p) => `${p.rule}\u0000${p.from}\u0000${p.to}`));
      const back: LiveProblem[] = [];
      for (const p of st.problems) {
        const at = `${p.rule}\u0000${p.from}\u0000${p.to}`;
        if (this.#byId.has(p.id) || taken.has(at) || p.to > text.length || text.slice(p.from, p.to) !== p.quote) continue;
        taken.add(at);
        this.#byId.set(p.id, p);
        back.push(p);
      }
      if (back.length) {
        this.#list.push(...back);
        this.#list.sort(compare);
      }
      return back;
    }
    return [];
  }

  /**
   * Removes one problem (a fix that did not touch its range). `kept`: the problem as it was in `before`, the text
   * before the fix, so that an undo of the fix brings it back.
   */
  remove(id: string, kept?: { readonly problem: LiveProblem; readonly before: string }): boolean {
    const p = this.#byId.get(id);
    if (!p) return false;
    this.#byId.delete(id);
    this.#list.splice(this.#list.indexOf(p), 1);
    if (kept) this.#keep(kept.before, [kept.problem]);
    this.version++;
    return true;
  }

  /** A copy of problem `id` as it is now (kept for {@link ProblemStore.remove} before a change maps it). */
  snapshot(id: string): LiveProblem | undefined {
    const p = this.#byId.get(id);
    return p ? cloneProblem(p) : undefined;
  }

  /**
   * The edits of fix `index` at the current positions, or `null` when the fix is unknown or stale, or the text at
   * the problem or at an edit is not what it was when the problem was set.
   */
  planFix(id: string, index: number, text: string): TextEdit[] | null {
    const p = this.#byId.get(id);
    const fix = p?.fixes[index];
    if (!p || !fix || fix.stale) return null;
    if (text.slice(p.from, p.to) !== p.quote) return null;
    for (const e of fix.edits) if (e.to > text.length || text.slice(e.from, e.to) !== e.expect) return null;
    try {
      return normalizeEdits(
        fix.edits.map((e) => ({ from: e.from, to: e.to, insert: e.insert })),
        text.length,
      );
    } catch {
      return null;
    }
  }

  /** Problems whose range contains `offset` (edges included), smallest first. */
  at(offset: number): LiveProblem[] {
    const out: LiveProblem[] = [];
    for (const p of this.#list) {
      if (p.from > offset) break;
      if (offset <= p.to) out.push(p);
    }
    return out.sort((a, b) => a.to - a.from - (b.to - b.from) || compare(a, b));
  }
}
