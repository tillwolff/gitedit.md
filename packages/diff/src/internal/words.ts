/**
 * Word segmentation and token diffs. Words come from `Intl.Segmenter` (dictionary-based for CJK and Thai, so a
 * Chinese sentence splits into words, not one blob); whitespace runs are one token and compare equal to any other
 * whitespace (rendering collapses whitespace, and reflowed lines must not light up). Token sequences are diffed with
 * diff-match-patch on a one-code-unit-per-token encoding, then cleaned up on tokens (cleanup.ts: whole-word
 * replacements, `cleanupSemantic` counted in words, natural boundaries) (IMPLEMENTATION 3.6 step 4).
 */
import { makeDiff } from '@sanity/diff-match-patch';
import { cleanupTokens, mergeOps, type D } from './cleanup';
import { Interner } from './hash';
import { xdiff } from './xdiff';

export interface WordSeg {
  readonly text: string;
  readonly ws: boolean;
  readonly wordLike: boolean;
}

let segmenter: Intl.Segmenter | undefined;

/** Word segments of `text`; consecutive whitespace segments are merged into one. */
export function segmentWords(text: string): WordSeg[] {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' });
  const out: WordSeg[] = [];
  for (const s of segmenter.segment(text)) {
    const ws = /^\s+$/.test(s.segment);
    const last = out[out.length - 1];
    if (ws && last?.ws) out[out.length - 1] = { text: last.text + s.segment, ws: true, wordLike: false };
    else out.push({ text: s.segment, ws, wordLike: s.isWordLike === true });
  }
  return out;
}

/** Matching key of a plain segment: whitespace → `' '`. */
export function segKey(s: WordSeg): string {
  return s.ws ? ' ' : s.text;
}

export interface KeyDiffOp {
  readonly op: -1 | 0 | 1;
  readonly aFrom: number;
  readonly aTo: number;
  readonly bFrom: number;
  readonly bTo: number;
}

const MAX_CODES = 0xffff - 0x100 - 0x800;

function codeFor(index: number): string {
  // Skip the surrogate range so every token is one valid UTF-16 code unit.
  const c = 0x100 + index;
  return String.fromCharCode(c >= 0xd800 ? c + 0x800 : c);
}

/**
 * Diffs two key sequences (one key per token; whitespace keys are `' '`). Single ASCII characters encode as
 * themselves so the boundary scoring sees punctuation and spaces; other keys get private code units.
 */
export function diffKeys(a: readonly string[], b: readonly string[], o: { semantic?: boolean } = {}): KeyDiffOp[] {
  const codes = new Map<string, string>();
  const keys = new Map<string, string>();
  let overflow = false;
  const enc = (list: readonly string[]): string => {
    let s = '';
    for (const k of list) {
      if (k.length === 1 && k.charCodeAt(0) < 0x80) {
        s += k;
        continue;
      }
      let c = codes.get(k);
      if (c === undefined) {
        if (codes.size >= MAX_CODES) {
          overflow = true;
          return '';
        }
        c = codeFor(codes.size);
        codes.set(k, c);
        keys.set(c, k);
      }
      s += c;
    }
    return s;
  };
  const ea = enc(a);
  const eb = overflow ? '' : enc(b);
  if (overflow) return toKeyOps(plainDiff(a, b));
  const raw: D[] = makeDiff(ea, eb, { checkLines: false, timeout: 0 }).map(([op, text]) => ({ op, keys: [...text].map((c) => keys.get(c) ?? c) }));
  return toKeyOps(o.semantic === false ? mergeOps(raw) : cleanupTokens(raw));
}

function toKeyOps(ds: readonly D[]): KeyDiffOp[] {
  const out: KeyDiffOp[] = [];
  let i = 0;
  let j = 0;
  for (const d of ds) {
    const n = d.keys.length;
    if (d.op === 0) {
      out.push({ op: 0, aFrom: i, aTo: i + n, bFrom: j, bTo: j + n });
      i += n;
      j += n;
    } else if (d.op === -1) {
      out.push({ op: -1, aFrom: i, aTo: i + n, bFrom: j, bTo: j });
      i += n;
    } else {
      out.push({ op: 1, aFrom: i, aTo: i, bFrom: j, bTo: j + n });
      j += n;
    }
  }
  return out;
}

/** Fallback for huge vocabularies: xdiff on interned keys (no semantic cleanup). */
function plainDiff(a: readonly string[], b: readonly string[]): D[] {
  const interner = new Interner();
  const ia = Int32Array.from(a, (k) => interner.id(k));
  const ib = Int32Array.from(b, (k) => interner.id(k));
  const out: D[] = [];
  let i = 0;
  for (const c of xdiff(ia, ib)) {
    if (c.i1 > i) out.push({ op: 0, keys: a.slice(i, c.i1) });
    if (c.chg1) out.push({ op: -1, keys: a.slice(c.i1, c.i1 + c.chg1) });
    if (c.chg2) out.push({ op: 1, keys: b.slice(c.i2, c.i2 + c.chg2) });
    i = c.i1 + c.chg1;
  }
  if (i < a.length) out.push({ op: 0, keys: a.slice(i) });
  return out;
}

/** A word-level run for plain text (source lines, code lines, merge highlights). */
export interface TextRun {
  readonly op: '' | 'add' | 'del';
  readonly text: string;
}

/** Word diff of two plain texts: the runs of each side (`del` on the old side, `add` on the new side). */
export function wordDiff(oldText: string, newText: string): { old: TextRun[]; new: TextRun[] } {
  const sa = segmentWords(oldText);
  const sb = segmentWords(newText);
  const ops = diffKeys(sa.map(segKey), sb.map(segKey));
  const old: TextRun[] = [];
  const neu: TextRun[] = [];
  const push = (arr: TextRun[], op: TextRun['op'], text: string) => {
    if (!text) return;
    const last = arr[arr.length - 1];
    if (last && last.op === op) arr[arr.length - 1] = { op, text: last.text + text };
    else arr.push({ op, text });
  };
  for (const o of ops) {
    if (o.op === 0) {
      for (let k = o.aFrom; k < o.aTo; k++) push(old, '', sa[k]!.text);
      for (let k = o.bFrom; k < o.bTo; k++) push(neu, '', sb[k]!.text);
    } else if (o.op === -1) for (let k = o.aFrom; k < o.aTo; k++) push(old, 'del', sa[k]!.text);
    else for (let k = o.bFrom; k < o.bTo; k++) push(neu, 'add', sb[k]!.text);
  }
  return { old, new: neu };
}
