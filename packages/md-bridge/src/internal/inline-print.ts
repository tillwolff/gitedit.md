import type { Mark, Node as PMNode } from 'prosemirror-model';
import { backtickMath, codeSpan, escapeBracketText, escapeInline, formatDestination, formatTitle, hasSpecial, inlineMath, rawInline } from './escape';
import { inlineAtomKey } from './keys';
import type { Atom, Frame, TextSrc } from './model';
import { diffKeys } from './myers';
import { expandRuns } from './runs';

/**
 * The inline part of the format-preserving printer (IMPLEMENTATION 3.4 step 2.2 "Textblocks").
 *
 * 1. Flatten the new ProseMirror content and the original atoms into units and Myers-diff the unit keys
 *    (softbreak ≡ space, escape ≡ char, entity ≡ char: atoms are keyed by what they show).
 * 2. An original atom is *kept* when all its units survived contiguously with the same marks; kept atoms emit
 *    their original bytes (escapes, entities, hard wraps and the next line's prefix included).
 * 3. Marks become spans over items; a span is backed by an original frame when it covers kept atoms of that
 *    frame (its delimiter bytes are reused: `*` vs `_`, link destinations and reference labels stay as written).
 *    New spans use the block's inferred style, else the repo style (FR-EDIT-03). Crossing spans are split.
 * 4. Inserted text is emitted raw ("raw splice") or escaped ("escaped splice"); `fresh` ignores the original
 *    atoms (whole-block reprint); `format` ("Format page", FR-LINT-02) prints like `fresh` in the repo style but
 *    keeps the original line breaks of a paragraph (`lineWrap: preserve`).
 * 5. `lineWrap: <n>` (FR-EDIT-03, Q-07): the whole paragraph is rewrapped at plain spaces and soft breaks (never
 *    inside code, link destinations or atoms, never in front of a word that could start a block).
 */

export type PrintMode = 'raw' | 'escaped' | 'fresh' | 'format';

export interface EffStyle {
  readonly emphasis: '*' | '_';
  readonly strong: '**' | '__';
  readonly hardBreak: 'backslash' | 'spaces';
}

export interface InlinePrintCtx {
  /** Original canonical text (for kept bytes). */
  readonly text: string;
  /** Absolute offset of the textblock source node in `text`. */
  readonly base: number;
  /** Prefix for new continuation lines. */
  readonly prefix: string;
  /** Re-prefixes kept bytes that contain line breaks (when the block moved to another container), or `null`. */
  readonly reprefix: ((bytes: string) => string) | null;
  /** Strips container prefixes from kept bytes (standalone verification text). */
  readonly strip: (bytes: string) => string;
  readonly table: boolean;
  /** ATX heading: one line, a trailing `#` run must be escaped. */
  readonly atx: boolean;
  /** Soft breaks print as spaces (ATX headings). */
  readonly singleLine: boolean;
  readonly style: EffStyle;
  readonly mode: PrintMode;
  /** Rewrap at `width` columns; the content's first line starts at `firstColumn` (paragraphs, `lineWrap: <n>`). */
  readonly wrap?: { readonly width: number; readonly firstColumn: number } | null;
}

export interface InlineOut {
  /** New bytes of the content region (and the trailing whitespace region when given). */
  readonly out: string;
  /** The same without container prefixes (standalone verification). */
  readonly std: string;
  /** Inserted text had Markdown-special characters. */
  readonly special: boolean;
  /** Nothing changed (every unit kept, same marks, no reprefixing). */
  readonly same: boolean;
}

interface NewUnit {
  readonly key: string;
  readonly ch: string;
  readonly marks: readonly Mark[];
  readonly code: boolean;
  readonly node: PMNode | null;
}

type Item =
  | { readonly t: 'kept'; readonly atom: Atom; readonly marks: readonly Mark[]; readonly text: string }
  /** `format` mode: an original soft break (a line break of the paragraph as written). */
  | { readonly t: 'soft'; readonly marks: readonly Mark[]; readonly text: ' ' }
  | { readonly t: 'tail'; readonly from: number; readonly to: number; readonly marks: readonly Mark[]; readonly text: string }
  | { readonly t: 'text'; readonly text: string; readonly marks: readonly Mark[] }
  | { readonly t: 'code'; readonly text: string; readonly marks: readonly Mark[] }
  | { readonly t: 'node'; readonly node: PMNode; readonly marks: readonly Mark[]; readonly text: string };

interface Span {
  readonly mark: Mark;
  start: number;
  end: number;
  readonly frame: Frame | null;
  readonly depth: number;
  children: Span[];
}

interface Seg {
  out: string;
  std: string;
  /** Inserted text still to be escaped (raw form). */
  raw?: string;
  /** Inserted text starts at a line start. */
  lineStart?: boolean;
  /** Marks the end of the content (for the ATX closing-sequence rule). */
  last?: boolean;
  /** Kept inline math in the `$x$` form: re-printed as `` $`x`$ `` when a neighbour became alphanumeric. */
  math?: string;
  /** A wrap opportunity (a plain space or a soft break): becomes ` ` or a line break plus prefix. */
  brk?: boolean;
}

const RANK: Record<string, number> = { link: 0, strong: 1, em: 2, strike: 3 };
const isAlnum = (c: string): boolean => c !== '' && /[\p{L}\p{N}]/u.test(c);

function pmMarks(marks: readonly Mark[]): { marks: readonly Mark[]; code: boolean } {
  let code = false;
  let filtered: Mark[] | null = null;
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i]!;
    const drop = m.type.name === 'code' || (m.type.name === 'link' && m.attrs['kind'] === 'literal');
    if (m.type.name === 'code') code = true;
    if (drop) {
      filtered ??= marks.slice(0, i);
    } else filtered?.push(m);
  }
  return { marks: filtered ?? marks, code };
}

function sameMarks(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!a[i]!.eq(b[i]!)) return false;
  return true;
}

/** Prints the inline content of `node`, reusing `src` atoms (unless `mode` is `fresh`). */
export function printInline(node: PMNode, src: TextSrc | null, tail: { from: number; to: number } | null, ctx: InlinePrintCtx): InlineOut {
  const text = ctx.text;
  const base = ctx.base;
  // 1. New units.
  const nu: NewUnit[] = [];
  node.forEach((child) => {
    const { marks, code } = pmMarks(child.marks);
    if (child.isText) {
      const s = child.text ?? '';
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]!;
        nu.push({ key: code ? '\u0001' + ch : ch, ch, marks, code, node: null });
      }
    } else nu.push({ key: inlineAtomKey(child), ch: '', marks, code: false, node: child });
  });
  // 2. Original units (`format` uses them only to find the original soft breaks).
  const fresh = ctx.mode === 'fresh' || ctx.mode === 'format';
  // One atom per character (runs split, `runs.ts`): characters are diffed and kept one by one.
  const atoms: readonly Atom[] = ctx.mode === 'fresh' || !src ? [] : expandRuns(src.atoms);
  const ouKey: string[] = [];
  const ouAtom: number[] = [];
  const atomStart: number[] = [];
  for (let ai = 0; ai < atoms.length; ai++) {
    const a = atoms[ai]!;
    atomStart.push(ouKey.length);
    if (a.k === 'char') {
      for (let k = 0; k < a.text.length; k++) {
        ouKey.push(a.text[k]!);
        ouAtom.push(ai);
      }
    } else if (a.k === 'soft') {
      ouKey.push(' ');
      ouAtom.push(ai);
    } else if (a.k === 'code') {
      for (let k = 0; k < a.text.length; k++) {
        ouKey.push('\u0001' + a.text[k]!);
        ouAtom.push(ai);
      }
    } else {
      ouKey.push(a.key);
      ouAtom.push(ai);
    }
  }
  const tailStart = ouKey.length;
  const tailPos: number[] = [];
  if (tail && !fresh) {
    for (let p = tail.from; p < tail.to; p++) {
      const c = text[base + p]!;
      if (c !== ' ' && c !== '\t') break;
      ouKey.push(c);
      ouAtom.push(-1);
      tailPos.push(p);
    }
  }
  const tailEnd = ouKey.length;
  const tailRest = tail ? { from: tail.from + tailPos.length, to: tail.to } : null;
  // 3. Diff.
  const match = diffKeys(
    ouKey,
    nu.map((u) => u.key),
  );
  const omatch = new Int32Array(ouKey.length).fill(-1);
  for (let j = 0; j < match.length; j++) if (match[j]! >= 0) omatch[match[j]!] = j;
  // 4. Atom validity: all units kept contiguously, same marks, code spans not extended.
  for (let ai = 0; ai < atoms.length; ai++) {
    const a = atoms[ai]!;
    const s = atomStart[ai]!;
    const L = a.units;
    const j0 = omatch[s]!;
    let ok = L > 0 && j0 >= 0;
    for (let t = 1; ok && t < L; t++) if (omatch[s + t] !== j0 + t) ok = false;
    if (ok) {
      const m0 = nu[j0]!.marks;
      for (let t = 1; ok && t < L; t++) if (!sameMarks(nu[j0 + t]!.marks, m0)) ok = false;
      if (ok && a.k === 'code') {
        if ((j0 > 0 && nu[j0 - 1]!.code) || (j0 + L < nu.length && nu[j0 + L]!.code)) ok = false;
      }
      if (ok && a.k !== 'code' && nu[j0]!.code) ok = false;
    }
    // `format`: everything but the original soft breaks is printed anew.
    if (!ok || (ctx.mode === 'format' && a.k !== 'soft')) {
      for (let t = 0; t < L; t++) {
        const j = omatch[s + t]!;
        if (j >= 0) {
          match[j] = -1;
          omatch[s + t] = -1;
        }
      }
    }
  }
  // 5. Items.
  const items: Item[] = [];
  let keptAtoms = 0;
  {
    let j = 0;
    while (j < nu.length) {
      const u = nu[j]!;
      const oi = match[j]!;
      if (oi >= 0 && oi < tailStart) {
        const ai = ouAtom[oi]!;
        const a = atoms[ai]!;
        if (atomStart[ai] === oi) {
          if (ctx.mode === 'format') items.push({ t: 'soft', marks: u.marks, text: ' ' });
          else items.push({ t: 'kept', atom: a, marks: u.marks, text: a.k === 'soft' ? ' ' : a.k === 'node' || a.k === 'hard' ? '' : a.text });
          keptAtoms++;
          j += a.units;
          continue;
        }
      }
      if (oi >= tailStart && oi < tailEnd) {
        const p = tailPos[oi - tailStart]!;
        items.push({ t: 'tail', from: p, to: p + 1, marks: u.marks, text: u.ch });
        j++;
        continue;
      }
      if (u.node) {
        items.push({ t: 'node', node: u.node, marks: u.marks, text: '' });
        j++;
        continue;
      }
      // A run of inserted characters with equal marks and code flag.
      let k = j + 1;
      while (k < nu.length && match[k]! < 0 && !nu[k]!.node && nu[k]!.code === u.code && sameMarks(nu[k]!.marks, u.marks)) k++;
      let s = '';
      for (let q = j; q < k; q++) s += nu[q]!.ch;
      if (u.code) items.push({ t: 'code', text: s, marks: u.marks });
      else {
        // Split leading/trailing whitespace off so mark spans can be trimmed.
        // Markdown whitespace (space, tab, line feed) and other Unicode whitespace (a no-break space) are separate
        // items: only the former is unencodable at the edges, both end emphasis runs.
        const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s)!;
        for (const w of wsRuns(m[1]!)) items.push({ t: 'text', text: w, marks: u.marks });
        if (m[2]) items.push({ t: 'text', text: m[2], marks: u.marks });
        for (const w of wsRuns(m[3]!)) items.push({ t: 'text', text: w, marks: u.marks });
      }
      j = k;
    }
  }
  // Unencodable whitespace: leading whitespace of the content is dropped; in the escaping tiers also trailing
  // whitespace and whitespace next to line breaks.
  dropUnencodable(items, ctx.mode !== 'raw' || ctx.table);
  // 6. Mark spans.
  const spans = planSpans(items, atoms);
  // 7. Emit.
  const segs: Seg[] = [];
  let special = false;
  let lineStart = !(ctx.atx || ctx.table);
  const keptBytes = (from: number, to: number): { out: string; std: string } => {
    const b = text.slice(base + from, base + to);
    if (b.indexOf('\n') < 0) return { out: b, std: b };
    return { out: ctx.reprefix ? ctx.reprefix(b) : b, std: ctx.strip(b) };
  };
  const wrap = ctx.wrap && !ctx.singleLine && !ctx.table ? ctx.wrap : null;
  const emitItem = (it: Item): void => {
    switch (it.t) {
      case 'kept': {
        const a = it.atom;
        if ((a.k === 'soft' || a.k === 'hard') && (ctx.singleLine || ctx.table)) {
          segs.push({ out: ' ', std: ' ' });
          lineStart = false;
          return;
        }
        // Rewrapping: soft breaks and plain spaces are the wrap opportunities.
        if (wrap && (a.k === 'soft' || (a.k === 'char' && /^[ \t]+$/.test(a.text) && a.src.to - a.src.from === a.text.length))) {
          segs.push({ out: ' ', std: ' ', brk: true });
          lineStart = false;
          return;
        }
        if ((a.k === 'soft' || a.k === 'hard') && a.brk !== undefined && ctx.reprefix) {
          const core = text.slice(base + a.src.from, base + a.brk);
          segs.push({ out: core + ctx.prefix, std: core });
        } else if (a.k === 'node' && a.pm?.type.name === 'math_inline') {
          const b = keptBytes(a.src.from, a.src.to);
          segs.push(b.out.startsWith('$') && !b.out.startsWith('$`') ? { ...b, math: String(a.pm.attrs['tex']) } : b);
        } else segs.push(keptBytes(a.src.from, a.src.to));
        lineStart = a.k === 'soft' || a.k === 'hard';
        return;
      }
      case 'tail':
        segs.push(keptBytes(it.from, it.to));
        lineStart = false;
        return;
      case 'soft':
        // `format`: the paragraph's original line break (fresh prefix).
        if (ctx.singleLine || ctx.table || wrap) {
          segs.push(wrap ? { out: ' ', std: ' ', brk: true } : { out: ' ', std: ' ' });
          lineStart = false;
          return;
        }
        segs.push({ out: '\n' + ctx.prefix, std: '\n' });
        lineStart = true;
        return;
      case 'text': {
        // A run of line breaks (and the whitespace around it) is one soft break: Markdown has no other encoding.
        const parts = it.text.indexOf('\n') < 0 ? [it.text] : it.text.replace(/[ \t]*\n[ \t\n]*/g, '\n').split('\n');
        parts.forEach((p, i) => {
          if (i > 0) {
            if (wrap) segs.push({ out: ' ', std: ' ', brk: true });
            else if (ctx.singleLine || ctx.table) segs.push({ out: ' ', std: ' ' });
            else {
              segs.push({ out: '\n' + ctx.prefix, std: '\n' });
              lineStart = true;
            }
          }
          if (p === '') return;
          if (hasSpecial(p)) special = true;
          if (!wrap) {
            segs.push({ out: '', std: '', raw: p, lineStart });
            lineStart = false;
            return;
          }
          for (const w of p.split(/([ \t]+)/)) {
            if (w === '') continue;
            segs.push(w.charCodeAt(0) === 32 || w.charCodeAt(0) === 9 ? { out: ' ', std: ' ', brk: true } : { out: '', std: '', raw: w, lineStart });
            lineStart = false;
          }
        });
        return;
      }
      case 'code': {
        const s = codeSpan(it.text, ctx.table);
        segs.push({ out: s, std: s });
        special = true;
        lineStart = false;
        return;
      }
      case 'node': {
        const s = printInlineNode(it.node, ctx);
        segs.push(s);
        special = true;
        lineStart = it.node.type.name === 'hard_break' && !ctx.singleLine && !ctx.table;
        return;
      }
    }
  };
  const emitSpan = (sp: Span): void => {
    const { open, close } = delimiters(sp, items, atoms, ctx);
    if (open !== '') {
      segs.push({ out: open, std: open });
      lineStart = false;
    }
    emitRange(sp.start, sp.end, sp.children);
    if (close !== '') {
      segs.push({ out: close, std: close });
      lineStart = false;
    }
  };
  const emitRange = (from: number, to: number, children: Span[]): void => {
    let i = from;
    let c = 0;
    while (i <= to) {
      const child = children[c];
      if (child && child.start === i) {
        emitSpan(child);
        i = child.end + 1;
        c++;
        continue;
      }
      emitItem(items[i]!);
      i++;
    }
  };
  emitRange(0, items.length - 1, spans);
  if (wrap) wrapSegs(segs, wrap.width, wrap.firstColumn, ctx.prefix);
  // Unmatched original trailing whitespace stays at the end.
  if (tail && !fresh) {
    for (let k = tailStart; k < tailEnd; k++) {
      if (omatch[k]! < 0) {
        const p = tailPos[k - tailStart]!;
        segs.push(keptBytes(p, p + 1));
      }
    }
    if (tailRest && tailRest.to > tailRest.from) segs.push(keptBytes(tailRest.from, tailRest.to));
  }
  // Escape inserted text now that the neighbours are known.
  if (segs.length) segs[segs.length - 1]!.last = true;
  let out = '';
  let std = '';
  for (let i = 0; i < segs.length; i++) {
    const sg = segs[i]!;
    if (sg.raw !== undefined) {
      let s: string;
      if (ctx.mode === 'raw') s = rawInline(sg.raw, ctx.table);
      else {
        const prev = out.length ? out[out.length - 1]! : '';
        const next = nextChar(segs, i + 1);
        s = escapeInline(sg.raw, { prev, next, lineStart: sg.lineStart === true, table: ctx.table, atxEnd: ctx.atx && isLastText(segs, i) });
      }
      out += s;
      std += s;
    } else if (sg.math !== undefined && ctx.mode !== 'raw' && (isAlnum(out.length ? out[out.length - 1]! : '') || isAlnum(nextChar(segs, i + 1)))) {
      const s = backtickMath(sg.math);
      out += s;
      std += s;
    } else {
      out += sg.out;
      std += sg.std;
    }
  }
  let tailUnmatched = false;
  for (let k = tailStart; k < tailEnd; k++) if (omatch[k]! < 0) tailUnmatched = true;
  const same =
    keptAtoms === atoms.length &&
    !tailUnmatched &&
    !ctx.reprefix &&
    !fresh &&
    !wrap &&
    items.every((it) => it.t === 'kept' || it.t === 'tail') &&
    marksUnchanged(items);
  return { out, std, special, same };
}

/** Words that could start a block at the beginning of a line (a wrap never puts them there). */
const BLOCK_START =
  /^(?:[-+*](?:\s|$)|#{1,6}(?:\s|$)|>|\d{1,9}[.)](?:\s|$)|[=-]+\s*$|`{3}|~{3}|<|\||\[\^?[^\]]*\]:|\$\$|:::|!!!|\?\?\?|\{[%{]|(?:import|export)\b)/;

/**
 * Greedy rewrap (Q-07: the whole paragraph): every wrap opportunity becomes a space, or a line break plus the
 * continuation prefix when the next word would pass `width`. Lengths count UTF-16 units of the output (inserted text
 * before escaping), so a line may end up a backslash or two longer.
 */
function wrapSegs(segs: Seg[], width: number, firstColumn: number, prefix: string): void {
  let col = firstColumn;
  for (let i = 0; i < segs.length; i++) {
    const sg = segs[i]!;
    if (!sg.brk) {
      const t = sg.raw ?? sg.out;
      const nl = t.lastIndexOf('\n');
      col = nl >= 0 ? t.length - nl - 1 : col + t.length;
      continue;
    }
    let word = '';
    let first: Seg | null = null;
    for (let j = i + 1; j < segs.length && !segs[j]!.brk; j++) {
      const s = segs[j]!;
      const t = s.raw ?? s.out;
      first ??= s;
      const nl = t.indexOf('\n');
      if (nl >= 0) {
        word += t.slice(0, nl);
        break;
      }
      word += t;
    }
    if (word !== '' && col + 1 + word.length > width && col > prefix.length && !BLOCK_START.test(word)) {
      sg.out = '\n' + prefix;
      sg.std = '\n';
      col = prefix.length;
      if (first && first.raw !== undefined) first.lineStart = true;
    } else {
      sg.out = ' ';
      sg.std = ' ';
      col += 1;
    }
  }
}

function marksUnchanged(items: readonly Item[]): boolean {
  for (const it of items) {
    if (it.t !== 'kept') continue;
    const frames = it.atom.marks.filter((f) => !f.transparent);
    if (frames.length !== it.marks.length) return false;
    for (const f of frames) if (!f.mark.isInSet(it.marks)) return false;
  }
  return true;
}

function nextChar(segs: readonly Seg[], from: number): string {
  for (let i = from; i < segs.length; i++) {
    const s = segs[i]!;
    const t = s.raw ?? s.out;
    if (t !== '') return t[0]!;
  }
  return '';
}

function isLastText(segs: readonly Seg[], i: number): boolean {
  for (let k = i + 1; k < segs.length; k++) {
    const s = segs[k]!;
    if ((s.raw ?? s.out).trim() !== '') return false;
  }
  return true;
}

/** Whitespace-like items: an emphasis-like span never starts or ends on them (a delimiter next to whitespace or a
 * line break cannot open or close; a mark on a hard break has no meaning). */
function isWsItem(it: Item): boolean {
  if (it.t === 'text') return /^\s+$/.test(it.text);
  if (it.t === 'kept') return it.atom.k === 'soft' || it.atom.k === 'hard' || (it.atom.k === 'char' && /^\s+$/.test(it.atom.text));
  if (it.t === 'tail' || it.t === 'soft') return true;
  if (it.t === 'node') return it.node.type.name === 'hard_break';
  return false;
}

function isBreak(it: Item | undefined): boolean {
  if (!it) return false;
  if (it.t === 'soft') return true;
  if (it.t === 'kept') return it.atom.k === 'soft' || it.atom.k === 'hard';
  if (it.t === 'node') return it.node.type.name === 'hard_break';
  return false;
}

/** Markdown whitespace: what the parser strips at line edges (a no-break space is content). */
const MD_WS = /^[ \t\n]+$/;

/** Splits a whitespace run into runs of Markdown whitespace and of other Unicode whitespace. */
function wsRuns(s: string): string[] {
  return s === '' ? [] : (s.match(/[ \t\n]+|[^ \t\n]+/g) ?? []);
}

/** Removes inserted whitespace (and hard breaks at the edges) that Markdown cannot encode. */
function dropUnencodable(items: Item[], strict: boolean): void {
  // Line breaks at the edges of the content (new hard breaks, or kept soft/hard breaks whose neighbours were
  // deleted) have no encoding: they would end the paragraph early or leave a literal backslash.
  const isNewBr = (it: Item): boolean =>
    it.t === 'soft' || (it.t === 'node' && it.node.type.name === 'hard_break') || (it.t === 'kept' && (it.atom.k === 'soft' || it.atom.k === 'hard'));
  const isNewWs = (it: Item): boolean => it.t === 'text' && MD_WS.test(it.text);
  // Original whitespace that ended up first (the word before it was deleted); entities stay (`&#32;` is encodable).
  const isKeptWs = (it: Item): boolean =>
    it.t === 'kept' && it.atom.k === 'char' && /^[ \t]+$/.test(it.atom.text) && it.atom.src.to - it.atom.src.from === it.atom.text.length;
  // Leading: whitespace and hard breaks before any content (leading spaces move a list item's content column or
  // start indented code).
  while (items.length && (isNewWs(items[0]!) || isNewBr(items[0]!) || isKeptWs(items[0]!))) items.shift();
  // Trailing hard breaks (a `\` at the end of a paragraph is a literal backslash).
  for (;;) {
    let k = items.length - 1;
    while (k >= 0 && (items[k]!.t === 'tail' || isNewWs(items[k]!))) k--;
    if (k >= 0 && isNewBr(items[k]!)) items.splice(k, 1);
    else break;
  }
  if (!strict) return;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.t !== 'text' || !MD_WS.test(it.text)) continue;
    const next = items[i + 1];
    const prev = items[i - 1];
    const atEnd = items.slice(i + 1).every((x) => x.t === 'tail' || (x.t === 'text' && MD_WS.test(x.text)));
    if (atEnd || isBreak(next) || isBreak(prev)) items.splice(i, 1);
  }
}

/** Spans of one mark over the run `[i, j]`: one per original frame (nested and adjacent frames are kept apart),
 * uncovered items extend an adjacent frame span or get a new span. */
function planRun(mk: Mark, i: number, j: number, items: readonly Item[], out: Span[]): void {
  const frameSpans = new Map<Frame, { start: number; end: number }>();
  const order: Frame[] = [];
  for (let k = i; k <= j; k++) {
    const it = items[k]!;
    if (it.t !== 'kept') continue;
    for (const f of it.atom.marks) {
      if (f.transparent || f.type !== mk.type.name) continue;
      if (f.type === 'link' && !f.mark.eq(mk)) continue;
      const s = frameSpans.get(f);
      if (s) s.end = k;
      else {
        frameSpans.set(f, { start: k, end: k });
        order.push(f);
      }
    }
  }
  const covered = new Uint8Array(j - i + 1);
  for (const s of frameSpans.values()) for (let k = s.start; k <= s.end; k++) covered[k - i] = 1;
  let k = i;
  while (k <= j) {
    if (covered[k - i]) {
      k++;
      continue;
    }
    let g = k;
    while (g + 1 <= j && !covered[g + 1 - i]) g++;
    let best: { start: number; end: number } | null = null;
    for (const s of frameSpans.values()) {
      if (s.end === k - 1 || s.start === g + 1) {
        if (!best || s.end - s.start > best.end - best.start) best = s;
      }
    }
    if (best) {
      best.start = Math.min(best.start, k);
      best.end = Math.max(best.end, g);
    } else pushSpan(out, makeSpan(mk, k, g, null, items), items);
    k = g + 1;
  }
  for (const f of order) {
    const s = frameSpans.get(f)!;
    pushSpan(out, makeSpan(mk, s.start, s.end, f, items), items);
  }
}

/** Moves whitespace at the edges of an emphasis-like span outside of it (links keep their extent). */
function trimSpan(sp: Span, items: readonly Item[]): void {
  if (sp.mark.type.name === 'link') return;
  while (sp.start <= sp.end && isWsItem(items[sp.start]!)) sp.start++;
  while (sp.end >= sp.start && isWsItem(items[sp.end]!)) sp.end--;
}

/** Adds a span after moving whitespace at its edges outside (emphasis-like marks only). */
function pushSpan(out: Span[], sp: Span, items: readonly Item[]): void {
  trimSpan(sp, items);
  if (sp.start <= sp.end) out.push(sp);
}

/** A key per distinct mark (`Mark.eq`: the type and its attributes, such as a link's target). */
function markKey(m: Mark): string {
  return Object.keys(m.attrs).length ? `${m.type.name}\u0000${JSON.stringify(m.attrs)}` : m.type.name;
}

/**
 * The maximal runs of consecutive items carrying each distinct mark, in the order the marks first occur (and the runs
 * of one mark by position): one pass over the items, so a paragraph with hundreds of different links costs what one
 * with a single link does (NFR-03). Marks are compared with `Mark.eq`; the items of one text node share their mark
 * objects, so the key is computed once per object.
 */
function markRuns(items: readonly Item[]): { mark: Mark; runs: [number, number][] }[] {
  const byKey = new Map<string, number>();
  const byMark = new Map<Mark, number>();
  const out: { mark: Mark; runs: [number, number][] }[] = [];
  const open: number[] = [];
  const startOf: number[] = [];
  const seenAt: number[] = [];
  const close = (d: number, end: number): void => {
    out[d]!.runs.push([startOf[d]!, end]);
    startOf[d] = -1;
  };
  for (let i = 0; i < items.length; i++) {
    for (const m of items[i]!.marks) {
      let d = byMark.get(m);
      if (d === undefined) {
        const key = markKey(m);
        d = byKey.get(key);
        if (d === undefined) {
          d = out.length;
          byKey.set(key, d);
          out.push({ mark: m, runs: [] });
          startOf.push(-1);
          seenAt.push(-1);
        }
        byMark.set(m, d);
      }
      if (seenAt[d] === i) continue;
      seenAt[d] = i;
      if (startOf[d]! < 0) {
        startOf[d] = i;
        open.push(d);
      }
    }
    // Runs of marks this item does not carry end before it.
    for (let k = open.length - 1; k >= 0; k--) {
      const d = open[k]!;
      if (seenAt[d] === i) continue;
      close(d, i - 1);
      open.splice(k, 1);
    }
  }
  for (const d of open) close(d, items.length - 1);
  for (const r of out) r.runs.sort((a, b) => a[0] - b[0]);
  return out;
}

function planSpans(items: readonly Item[], atoms: readonly Atom[]): Span[] {
  void atoms;
  const spans: Span[] = [];
  for (const { mark, runs } of markRuns(items)) for (const [i, j] of runs) planRun(mark, i, j, items, spans);
  spans.sort((x, y) => x.start - y.start || y.end - x.end || x.depth - y.depth);
  // Nest; split spans that cross their parent's end. `queue` is consumed from `qi` on (no shift per span).
  const roots: Span[] = [];
  const stack: Span[] = [];
  const queue = spans.slice();
  let qi = 0;
  while (qi < queue.length) {
    const s = queue[qi++]!;
    while (stack.length && stack[stack.length - 1]!.end < s.start) stack.pop();
    const top = stack[stack.length - 1];
    if (top && s.end > top.end) {
      const right: Span = { ...s, start: top.end + 1, children: [] };
      s.end = top.end;
      // Both halves get whitespace moved outside again (`**t*** **here**`, not `**t***** here**`).
      trimSpan(right, items);
      trimSpan(s, items);
      if (right.start <= right.end) {
        let at = qi;
        while (at < queue.length) {
          const q = queue[at]!;
          if (q.start > right.start || (q.start === right.start && (q.end < right.end || (q.end === right.end && q.depth > right.depth)))) break;
          at++;
        }
        queue.splice(at, 0, right);
      }
      if (s.start > s.end) continue;
    }
    (top ? top.children : roots).push(s);
    stack.push(s);
  }
  return roots;
}

function makeSpan(mark: Mark, start: number, end: number, frame: Frame | null, items: readonly Item[]): Span {
  let depth = 100 + (RANK[mark.type.name] ?? 9);
  if (frame) {
    for (let k = start; k <= end; k++) {
      const it = items[k]!;
      if (it.t === 'kept') {
        const idx = it.atom.marks.indexOf(frame);
        if (idx >= 0) {
          depth = idx;
          break;
        }
      }
    }
  }
  return { mark, start, end, frame, depth, children: [] };
}

/** Is the span exactly the original frame's atoms (nothing inserted, deleted or re-marked)? */
function intact(sp: Span, items: readonly Item[], atoms: readonly Atom[]): boolean {
  const f = sp.frame;
  if (!f) return false;
  const own: Atom[] = [];
  for (let k = sp.start; k <= sp.end; k++) {
    const it = items[k]!;
    if (it.t !== 'kept' || !it.atom.marks.includes(f)) return false;
    own.push(it.atom);
  }
  let count = 0;
  for (const a of atoms) if (a.marks.includes(f)) count++;
  return count === own.length;
}

function itemsText(sp: Span, items: readonly Item[]): string {
  let s = '';
  for (let k = sp.start; k <= sp.end; k++) {
    const it = items[k]!;
    if (it.t === 'node') return '\u0000';
    s += it.text;
  }
  return s;
}

/** A stand-in character for atoms without text when checking delimiter flanking. */
function atomChar(it: Item): string | null {
  if (it.t === 'soft') return ' ';
  if (it.t === 'node') return it.node.type.name === 'hard_break' ? ' ' : ')';
  if (it.t === 'kept') {
    if (it.atom.k === 'node') return ')';
    if (it.atom.k === 'hard' || it.atom.k === 'soft') return ' ';
  }
  return null;
}

function charBefore(items: readonly Item[], i: number): string {
  for (let k = i - 1; k >= 0; k--) {
    const c = atomChar(items[k]!);
    if (c !== null) return c;
    const t = items[k]!.text;
    if (t) return t[t.length - 1]!;
  }
  return '';
}

function charAfter(items: readonly Item[], i: number): string {
  for (let k = i + 1; k < items.length; k++) {
    const c = atomChar(items[k]!);
    if (c !== null) return c;
    const t = items[k]!.text;
    if (t) return t[0]!;
  }
  return '';
}

function delimiters(sp: Span, items: readonly Item[], atoms: readonly Atom[], ctx: InlinePrintCtx): { open: string; close: string } {
  const f = sp.frame;
  const name = sp.mark.type.name;
  const before = charBefore(items, sp.start);
  const after = charAfter(items, sp.end);
  if (f) {
    const raw = (r: { from: number; to: number }): string => {
      const b = ctx.text.slice(ctx.base + r.from, ctx.base + r.to);
      return b.indexOf('\n') >= 0 && ctx.reprefix ? ctx.reprefix(b) : b;
    };
    if (name === 'link') {
      const kind = f.kind;
      if (kind === 'autolink') {
        if (intact(sp, items, atoms)) return { open: raw(f.open), close: raw(f.close) };
        if (showsTarget(sp, items, ctx.table)) return { open: '<', close: '>' };
        return { open: '[', close: newLinkClose(sp.mark, ctx.table) };
      }
      if ((kind === 'collapsed' || kind === 'shortcut') && !intact(sp, items, atoms)) {
        const label = ctx.text.slice(ctx.base + f.open.to, ctx.base + f.close.from);
        return { open: raw(f.open), close: `][${label}]` };
      }
      return { open: raw(f.open), close: raw(f.close) };
    }
    const open = raw(f.open);
    const close = raw(f.close);
    if (ctx.mode !== 'raw' && (open === '_' || open === '__') && (isAlnum(before) || isAlnum(after))) {
      const star = open.length === 1 ? '*' : '**';
      return { open: star, close: star };
    }
    return { open, close };
  }
  switch (name) {
    case 'em': {
      // The whole-block reprint prefers `_` next to `**` so delimiter runs never merge (`*a**b***`).
      const want = ctx.mode === 'fresh' ? '_' : ctx.style.emphasis;
      const d = want === '_' && !isAlnum(before) && !isAlnum(after) ? '_' : '*';
      return { open: d, close: d };
    }
    case 'strong': {
      const d = ctx.mode !== 'fresh' && ctx.style.strong === '__' && !isAlnum(before) && !isAlnum(after) ? '__' : '**';
      return { open: d, close: d };
    }
    case 'strike':
      return { open: '~~', close: '~~' };
    case 'link': {
      const { kind, ref } = sp.mark.attrs;
      // An autolink whose text was edited, its target following the text (the editor's `autolinkTargets`), stays one.
      if (kind === 'autolink' && showsTarget(sp, items, ctx.table)) return { open: '<', close: '>' };
      // A reference link whose whole text was replaced still points at its definition (the editor drops `ref` when the
      // target changes): a shortcut or collapsed one becomes a full one with its old text as the label. The fresh
      // reprint, the last fallback, writes an inline link.
      if ((kind === 'full' || kind === 'collapsed' || kind === 'shortcut') && typeof ref === 'string' && ctx.mode !== 'fresh')
        return { open: '[', close: `][${ref}]` };
      return { open: '[', close: newLinkClose(sp.mark, ctx.table) };
    }
    default:
      return { open: '', close: '' };
  }
}

/** CommonMark autolinks (spec 6.5): `<scheme:…>` without spaces, controls or angle brackets, and `<email>`. */
const URI_AUTOLINK = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>\p{Cc}]*$/u;
const EMAIL_AUTOLINK = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/**
 * Can the link span be written `<text>`: its text is an autolink to its target? Not with a `|` in a table cell: the
 * cell needs it escaped, and a backslash is literal in `<…>` (FR-EDIT-10, FR-EDIT-06).
 */
function showsTarget(sp: Span, items: readonly Item[], table: boolean): boolean {
  const t = itemsText(sp, items);
  if (table && t.includes('|')) return false;
  const href = String(sp.mark.attrs['href']);
  if (href === t) return URI_AUTOLINK.test(t);
  return href === 'mailto:' + t && EMAIL_AUTOLINK.test(t);
}

/** `](destination "title")`; in a table cell a `|` is escaped, which a destination and a title read back as `|`. */
function newLinkClose(mark: Mark, table: boolean): string {
  const href = String(mark.attrs['href'] ?? '');
  const title = mark.attrs['title'] as string | null;
  const close = '](' + formatDestination(href) + (title ? ' ' + formatTitle(title) : '') + ')';
  return table ? close.replace(/\|/g, '\\|') : close;
}

/** Markdown for an inserted inline node. */
function printInlineNode(node: PMNode, ctx: InlinePrintCtx): Seg {
  const a = node.attrs;
  switch (node.type.name) {
    case 'hard_break': {
      if (ctx.singleLine || ctx.table) return { out: ' ', std: ' ' };
      const core = ctx.style.hardBreak === 'spaces' ? '  \n' : '\\\n';
      return { out: core + ctx.prefix, std: core };
    }
    case 'image': {
      const src = String(a['src'] ?? '');
      const alt = String(a['alt'] ?? '');
      const title = a['title'] as string | null;
      if (a['width'] || a['height']) {
        const attr = (k: string, v: unknown): string =>
          v === null || v === undefined || v === '' ? '' : ` ${k}="${String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
        const s = `<img${attr('src', src)}${attr('alt', alt)}${attr('title', title)}${attr('width', a['width'])}${attr('height', a['height'])}>`;
        return { out: s, std: s };
      }
      const s = '![' + escapeBracketText(alt) + '](' + formatDestination(src) + (title ? ' ' + formatTitle(title) : '') + ')';
      return { out: s, std: s };
    }
    case 'math_inline': {
      // `$x$` needs non-alphanumeric neighbours (GitHub rules); the escaping tiers use `` $`x`$ ``, which does not.
      // Format page (FR-LINT-02, no math style rule) writes `$x$`, the form every renderer reads, and `math` turns it
      // into `` $`x`$ `` next to a letter or digit, like kept math.
      const tex = String(a['tex'] ?? '');
      const s = ctx.mode === 'raw' || ctx.mode === 'format' ? inlineMath(tex) : backtickMath(tex);
      return ctx.mode === 'format' && !s.startsWith('$`') ? { out: s, std: s, math: tex } : { out: s, std: s };
    }
    case 'footnote_ref': {
      const s = `[^${String(a['label'] ?? '')}]`;
      return { out: s, std: s };
    }
    case 'raw_inline': {
      const s = String(a['source'] ?? '');
      return { out: ctx.table ? s.replace(/(?<!\\)\|/g, '\\|') : s, std: s };
    }
    default: {
      const s = node.textContent;
      return { out: s, std: s };
    }
  }
}
