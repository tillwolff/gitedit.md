import { mapOffset, mapRange, normalizeEdits, touchesRange, type TextEdit } from '@gitedit/text';
import type { EditorProblem, EditorProblemAction, ProblemSeverity } from '../types';

/**
 * The problems of one editor in canonical offsets (FR-CHECK-03, 07): the single source the WYSIWYG decorations, the
 * Source decorations, the card and F8 navigation read. DOM-free.
 *
 * Every canonical change maps the ranges (`mapRange`); a change that touches a problem's range (`touchesRange`,
 * adjacent edits included) removes it. Fix edits are mapped too, each on its own: a change that touches one makes
 * that fix stale (it is refused), while the problem stays shown.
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

export interface SetResult {
  /** Problems whose decoration must go (dropped, or moved / changed severity). */
  readonly removed: ReadonlySet<string>;
  /** Problems that need a decoration (new, or moved / changed severity). */
  readonly added: readonly LiveProblem[];
}

const SEVERITIES: ReadonlySet<string> = new Set(['error', 'warning', 'info']);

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
  set(problems: readonly EditorProblem[], text: string): SetResult {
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
    this.#byId.clear();
    for (const p of next) this.#byId.set(p.id, p);
    if (removed.size || added.length) this.version++;
    return { removed, added };
  }

  /** Maps every problem through a canonical change (edits relative to the previous text). Returns the removed ids. */
  map(edits: readonly TextEdit[]): string[] {
    if (edits.length === 0 || this.#list.length === 0) return [];
    let first = Number.POSITIVE_INFINITY;
    for (const e of edits) if (e.from < first) first = e.from;
    const removed: string[] = [];
    const list = this.#list;
    let w = 0;
    for (const p of list) {
      // Entirely before the change (not even adjacent): nothing moves.
      if (p.hi < first) {
        list[w++] = p;
        continue;
      }
      if (touchesRange(edits, p.from, p.to)) {
        removed.push(p.id);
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
    if (removed.length) this.version++;
    return removed;
  }

  /** Removes one problem (a fix that did not touch its range). */
  remove(id: string): boolean {
    const p = this.#byId.get(id);
    if (!p) return false;
    this.#byId.delete(id);
    this.#list.splice(this.#list.indexOf(p), 1);
    this.version++;
    return true;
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
