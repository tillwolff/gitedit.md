import { GitEditError } from '@gitedit/platform';

/**
 * Text edits in canonical UTF-16 offsets. A **batch** is a list of {@link TextEdit}s that
 * all refer to the *same* original text (like a CodeMirror `ChangeSet`, not a sequence of steps).
 *
 * Invariants of a normalized batch: sorted by `from`, non-overlapping (`a.to <= b.from`), no no-op edits.
 * Two insertions at the same offset are allowed and apply in array order.
 *
 * These helpers are shared by the printer (md-bridge), link rewrites (workspace), drafts, and `mapEncoding`.
 * Adapters to CodeMirror `ChangeSet` live in `@gitedit/md-bridge` (`toChangeSpec`, `fromChangeSet`).
 */
export interface TextEdit {
  /** Start offset in the original text (inclusive). */
  readonly from: number;
  /** End offset in the original text (exclusive). `from === to` is a pure insertion. */
  readonly to: number;
  readonly insert: string;
}

/** Sorts, validates and drops no-op edits. Throws `INVALID_ARGUMENT` for overlapping or negative ranges. */
export function normalizeEdits(edits: readonly TextEdit[], docLength?: number): TextEdit[] {
  const out = edits
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => !(e.from === e.to && e.insert === ''))
    .sort((a, b) => a.e.from - b.e.from || a.e.to - b.e.to || a.i - b.i)
    .map(({ e }) => e);
  let prevTo = 0;
  for (const e of out) {
    if (e.from < 0 || e.to < e.from || (docLength !== undefined && e.to > docLength)) {
      throw new GitEditError('INVALID_ARGUMENT', `Invalid edit range ${e.from}..${e.to}.`, { details: { from: e.from, to: e.to, docLength } });
    }
    if (e.from < prevTo) throw new GitEditError('INVALID_ARGUMENT', `Overlapping edits at ${e.from}.`, { details: { from: e.from } });
    prevTo = e.to;
  }
  return out;
}

/** Applies a batch to `text`. */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  const sorted = normalizeEdits(edits, text.length);
  if (sorted.length === 0) return text;
  const parts: string[] = [];
  let pos = 0;
  for (const e of sorted) {
    parts.push(text.slice(pos, e.from), e.insert);
    pos = e.to;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

/** The batch that undoes `edits` when applied to `applyEdits(text, edits)`. */
export function invertEdits(text: string, edits: readonly TextEdit[]): TextEdit[] {
  const sorted = normalizeEdits(edits, text.length);
  const out: TextEdit[] = [];
  let delta = 0;
  for (const e of sorted) {
    const from = e.from + delta;
    out.push({ from, to: from + e.insert.length, insert: text.slice(e.from, e.to) });
    delta += e.insert.length - (e.to - e.from);
  }
  return out;
}

/**
 * Maps an offset in the original text to the edited text. `assoc` decides the side at an insertion point or a
 * replaced range: `-1` stays before inserted text (maps to the edit start), `1` moves after it.
 */
export function mapOffset(edits: readonly TextEdit[], offset: number, assoc: -1 | 1 = -1): number {
  let delta = 0;
  for (const e of edits) {
    if (e.from > offset) break;
    if (e.from === offset && e.to === offset) {
      // pure insertion exactly at the offset
      if (assoc < 0) break;
      delta += e.insert.length;
      continue;
    }
    if (offset < e.to) {
      // strictly inside (or at the start of) a replaced range
      return assoc < 0 ? e.from + delta : e.from + delta + e.insert.length;
    }
    delta += e.insert.length - (e.to - e.from);
  }
  return offset + delta;
}

/** Maps a range; an emptied range collapses to the mapped start. */
export function mapRange(edits: readonly TextEdit[], range: { from: number; to: number }): { from: number; to: number } {
  const from = mapOffset(edits, range.from, 1);
  const to = Math.max(from, mapOffset(edits, range.to, -1));
  return { from, to };
}

/** Total length change of a batch. */
export function lengthDelta(edits: readonly TextEdit[]): number {
  let d = 0;
  for (const e of edits) d += e.insert.length - (e.to - e.from);
  return d;
}

/** `true` if any edit intersects or touches `[from, to)`. */
export function touchesRange(edits: readonly TextEdit[], from: number, to: number): boolean {
  return edits.some((e) => e.from <= to && e.to >= from);
}

type Part = { kind: 'retain'; n: number } | { kind: 'replace'; del: number; ins: string };

function toParts(edits: readonly TextEdit[], docLength: number): Part[] {
  const sorted = normalizeEdits(edits, docLength);
  const parts: Part[] = [];
  let pos = 0;
  for (const e of sorted) {
    if (e.from > pos) parts.push({ kind: 'retain', n: e.from - pos });
    parts.push({ kind: 'replace', del: e.to - e.from, ins: e.insert });
    pos = e.to;
  }
  if (docLength > pos) parts.push({ kind: 'retain', n: docLength - pos });
  return parts;
}

/**
 * Composes two sequential batches into one batch relative to the original text:
 * `applyEdits(applyEdits(t, a), b) === applyEdits(t, composeEdits(t.length, a, b))`.
 * `docLength` is the length of the original text.
 */
export function composeEdits(docLength: number, a: readonly TextEdit[], b: readonly TextEdit[]): TextEdit[] {
  const aParts = toParts(a, docLength);
  const midLength = docLength + lengthDelta(a);
  const bParts = toParts(b, midLength);

  // A's output as a queue of segments: retained original text or inserted text (carrying A's deletions).
  type Seg = { kind: 'orig'; n: number } | { kind: 'ins'; text: string; del: number };
  const queue: Seg[] = [];
  let pendingDel = 0;
  for (const p of aParts) {
    if (p.kind === 'retain') {
      if (pendingDel) {
        queue.push({ kind: 'ins', text: '', del: pendingDel });
        pendingDel = 0;
      }
      queue.push({ kind: 'orig', n: p.n });
    } else if (p.ins.length === 0) pendingDel += p.del;
    else {
      queue.push({ kind: 'ins', text: p.ins, del: p.del + pendingDel });
      pendingDel = 0;
    }
  }
  if (pendingDel) queue.push({ kind: 'ins', text: '', del: pendingDel });

  const out: Part[] = [];
  const pushRetain = (n: number) => {
    if (n <= 0) return;
    const last = out[out.length - 1];
    if (last?.kind === 'retain') last.n += n;
    else out.push({ kind: 'retain', n });
  };
  const pushReplace = (del: number, ins: string) => {
    if (del === 0 && ins === '') return;
    const last = out[out.length - 1];
    if (last?.kind === 'replace') {
      last.del += del;
      last.ins += ins;
    } else out.push({ kind: 'replace', del, ins });
  };

  // Consume `n` chars of A's output. `keep` = B retains them; otherwise B deletes them.
  const consume = (n: number, keep: boolean) => {
    while (n > 0 || (queue[0]?.kind === 'ins' && queue[0].text.length === 0)) {
      const seg = queue[0];
      if (!seg) break;
      if (seg.kind === 'ins' && seg.text.length === 0) {
        pushReplace(seg.del, '');
        queue.shift();
        continue;
      }
      const len = seg.kind === 'orig' ? seg.n : seg.text.length;
      const take = Math.min(n, len);
      if (seg.kind === 'orig') {
        if (keep) pushRetain(take);
        else pushReplace(take, '');
        if (take === len) queue.shift();
        else seg.n -= take;
      } else {
        pushReplace(seg.del, keep ? seg.text.slice(0, take) : '');
        seg.del = 0;
        if (take === len) queue.shift();
        else seg.text = seg.text.slice(take);
      }
      n -= take;
    }
  };

  for (const p of bParts) {
    if (p.kind === 'retain') consume(p.n, true);
    else {
      consume(p.del, false);
      pushReplace(0, p.ins);
    }
  }
  consume(0, true); // flush trailing pure deletions of A

  const edits: TextEdit[] = [];
  let pos = 0;
  for (const p of out) {
    if (p.kind === 'retain') pos += p.n;
    else {
      edits.push({ from: pos, to: pos + p.del, insert: p.ins });
      pos += p.del;
    }
  }
  return edits;
}

/**
 * A minimal single-hunk diff between two texts (common prefix/suffix trim). Used as a cheap fallback where no
 * structural edit information exists (e.g. an external reload of an open file).
 */
export function diffToEdit(oldText: string, newText: string): TextEdit[] {
  if (oldText === newText) return [];
  let start = 0;
  const max = Math.min(oldText.length, newText.length);
  while (start < max && oldText.charCodeAt(start) === newText.charCodeAt(start)) start++;
  let endOld = oldText.length;
  let endNew = newText.length;
  while (endOld > start && endNew > start && oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)) {
    endOld--;
    endNew--;
  }
  // Do not split a surrogate pair.
  if (start > 0 && isHighSurrogate(oldText.charCodeAt(start - 1))) start--;
  if (endOld < oldText.length && isLowSurrogate(oldText.charCodeAt(endOld))) {
    endOld++;
    endNew++;
  }
  return [{ from: start, to: endOld, insert: newText.slice(start, endNew) }];
}

/** `true` for a UTF-16 code unit that starts a surrogate pair (U+D800 to U+DBFF). */
export function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}

/** `true` for a UTF-16 code unit that ends a surrogate pair (U+DC00 to U+DFFF). */
export function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}
