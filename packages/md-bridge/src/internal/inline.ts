import { Mark, type Node as PMNode, type Schema } from 'prosemirror-model';
import type { Nodes, PhrasingContent } from 'mdast';
import type { RawRange } from '@gitedit/markdown';
import type { LinkKind } from '../schema';
import type { Defs } from './defs';
import { inlineAtomKey } from './keys';
import type { Atom, Frame } from './model';
import { decodeNamedEntity, endOf, startOf } from './parser';
import { coalesceRuns } from './runs';

/**
 * Inline projection: mdast phrasing content → flattened atoms with exact source spans → ProseMirror inline nodes.
 *
 * Every byte of the inline content region belongs either to an atom (characters, escapes and entities with their
 * source, soft/hard breaks *including the next line's container prefix*, code spans, inline atoms) or to a mark
 * frame's delimiters. The ProseMirror content is derived from the atoms, so there is a 1:1 correspondence between
 * ProseMirror positions and atom units — the printer's diff and the selection source map rely on it. Plain characters
 * of one frame context are joined into runs (`runs.ts`, NFR-03).
 */

export interface InlineCtx {
  /** The text mdast positions refer to. */
  readonly text: string;
  readonly schema: Schema;
  readonly defs: Defs;
  /** Raw ranges (absolute in `text`), sorted; only `inline` ones are used here. */
  readonly raw: readonly RawRange[];
}

export interface InlineResult {
  readonly atoms: Atom[];
  /** Content region relative to `base`. */
  readonly cFrom: number;
  readonly cTo: number;
  /** A raw-syntax range crossed mark delimiters: the caller turns the whole block raw. */
  readonly rawConflict: boolean;
}

const ASCII_PUNCT = (c: number): boolean => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
const ENTITY = /&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const isPrefixChar = (c: number): boolean => c === 32 || c === 9 || c === 62;

/**
 * Where the text of a block whose node starts at `s` starts. GFM's task list extension starts the text of a task item
 * that goes on the line after its checkbox (`- [ ]\n  text`, which a Source edit can write) at the start of that line,
 * before its container prefix: the text starts after the prefix, so a print of the text keeps it (FR-EDIT-02).
 */
export function textStart(text: string, s: number): number {
  if (s === 0 || text.charCodeAt(s - 1) !== 10) return s;
  let p = s;
  while (isPrefixChar(text.charCodeAt(p))) p++;
  return p;
}

interface MutAtom {
  k: Atom['k'];
  kind: Atom['kind'];
  text: string;
  marks: readonly Frame[];
  src: { from: number; to: number };
  units: number;
  key: string;
  brk?: number;
  pm?: PMNode;
}

/**
 * Extracts the atoms of `children` (positions in `ctx.text`); the result is relative to `base`. `emptyAt` is the
 * (absolute) insertion point when there are no children.
 */
export function projectInline(ctx: InlineCtx, children: readonly PhrasingContent[], base: number, emptyAt: number): InlineResult {
  const atoms: MutAtom[] = [];
  const text = ctx.text;
  const schema = ctx.schema;
  // Extends the last emitted piece (an atom's src or a frame's close delimiter) over trivia bytes.
  let extendLast: ((to: number) => void) | null = null;
  let cursor = children.length ? textStart(text, startOf(children[0] as Nodes)) : emptyAt;
  const cFrom = cursor;
  const frameAbs: FrameAbs = new Map();

  const push = (a: MutAtom): void => {
    atoms.push(a);
    extendLast = (to) => {
      if (a.src.to <= to) a.src.to = to;
    };
  };
  const trivia = (to: number): void => {
    extendLast?.(to);
  };
  const afterFrame = (frame: Frame): void => {
    const abs = frameAbs.get(frame)!;
    extendLast = (to) => {
      if (abs.close.to <= to) {
        abs.close.to = to;
        (frame.close as { to: number }).to = to - base;
      }
    };
  };
  const charAtom = (from: number, to: number, value: string, frames: readonly Frame[]): void => {
    push({ k: 'char', kind: 'char', text: value, marks: frames, src: { from, to }, units: value.length, key: value });
  };
  const nodeAtom = (pm: PMNode, from: number, to: number, frames: readonly Frame[]): void => {
    push({ k: 'node', kind: 'atom', text: '', marks: frames, src: { from, to }, units: 1, key: inlineAtomKey(pm), pm });
  };

  const alignText = (value: string, s: number, e: number, frames: readonly Frame[]): void => {
    let i = 0;
    let j = s;
    while (i < value.length) {
      if (j >= e) {
        // The value has characters the source slice does not explain (should not happen): keep them together.
        charAtom(e, e, value.slice(i), frames);
        return;
      }
      const v = value.charCodeAt(i);
      if (v === 10) {
        let k = j;
        while (k < e && (text.charCodeAt(k) === 32 || text.charCodeAt(k) === 9)) k++;
        if (k < e && text.charCodeAt(k) === 10) {
          const brk = k + 1;
          let m = brk;
          if (i + 1 < value.length) {
            while (m < e && isPrefixChar(text.charCodeAt(m))) m++;
            // A lazy line indented past a quote marker keeps a literal `>` (`\t>\tx`): the value starts there.
            if (value.charCodeAt(i + 1) === 62) {
              for (let q = brk; q < m; q++) {
                if (text.slice(q, m) === value.slice(i + 1, i + 1 + (m - q))) {
                  m = q;
                  break;
                }
              }
            }
          } else m = e;
          push({ k: 'soft', kind: 'softbreak', text: ' ', marks: frames, src: { from: j, to: m }, units: 1, key: ' ', brk });
          i++;
          j = m;
          continue;
        }
      }
      const c = text.charCodeAt(j);
      if (c === 92 && j + 1 < e) {
        const n = text.charCodeAt(j + 1);
        if (n === v && ASCII_PUNCT(n)) {
          charAtom(j, j + 2, value[i]!, frames);
          i++;
          j += 2;
          continue;
        }
      }
      if (c === 38) {
        ENTITY.lastIndex = j;
        const m = ENTITY.exec(text);
        if (m && j + m[0].length <= e) {
          const ent = m[0];
          let dec: string | null;
          if (ent.charCodeAt(1) === 35) {
            const cp = value.codePointAt(i);
            dec = cp === undefined ? null : String.fromCodePoint(cp);
          } else dec = decodeNamedEntity(ent);
          if (dec && value.startsWith(dec, i)) {
            charAtom(j, j + ent.length, dec, frames);
            i += dec.length;
            j += ent.length;
            continue;
          }
        }
      }
      if (c === v) {
        if (v >= 0xd800 && v <= 0xdbff && i + 1 < value.length && text.charCodeAt(j + 1) === value.charCodeAt(i + 1)) {
          charAtom(j, j + 2, value.slice(i, i + 2), frames);
          i += 2;
          j += 2;
          continue;
        }
        charAtom(j, j + 1, value[i]!, frames);
        i++;
        j++;
        continue;
      }
      // Trivia (line prefix, trailing whitespace before a line ending): belongs to the previous atom.
      trivia(j + 1);
      j++;
    }
    if (j < e) trivia(e);
  };

  const makeFrame = (
    type: Frame['type'],
    s: number,
    openTo: number,
    closeFrom: number,
    e: number,
    mark: Mark,
    extra: Partial<Pick<Frame, 'kind' | 'ref' | 'href' | 'title'>> = {},
  ): Frame => {
    const f: Frame = {
      type,
      open: { from: s - base, to: openTo - base },
      close: { from: closeFrom - base, to: e - base },
      mark,
      transparent: extra.kind === 'literal',
      ...extra,
    };
    frameAbs.set(f, { open: { from: s, to: openTo }, close: { from: closeFrom, to: e } });
    return f;
  };

  const walk = (nodes: readonly PhrasingContent[], frames: readonly Frame[]): void => {
    for (const n of nodes) {
      const s = startOf(n as Nodes);
      const e = endOf(n as Nodes);
      if (s > cursor) trivia(s);
      switch (n.type) {
        case 'text':
          alignText(n.value, s, e, frames);
          break;
        case 'emphasis':
        case 'strong':
        case 'delete': {
          const kids = n.children;
          const openTo = kids.length ? startOf(kids[0] as Nodes) : Math.min(e, s + (n.type === 'strong' ? 2 : 1));
          const closeFrom = kids.length ? endOf(kids[kids.length - 1] as Nodes) : openTo;
          const type = n.type === 'emphasis' ? 'em' : n.type === 'strong' ? 'strong' : 'strike';
          const frame = makeFrame(type, s, openTo, closeFrom, e, schema.marks[type]!.create());
          cursor = openTo;
          extendLast = null;
          walk(kids, [...frames, frame]);
          afterFrame(frame);
          break;
        }
        case 'link':
        case 'linkReference': {
          const kids = n.children;
          if (kids.length === 0) {
            // `[](url)`: no text to carry a mark; kept as an atom.
            nodeAtom(schema.nodes['raw_inline']!.create({ source: text.slice(s, e), kind: 'link', label: 'Link' }), s, e, frames);
            break;
          }
          let kind: LinkKind;
          let ref: string | null = null;
          let href: string;
          let title: string | null;
          if (n.type === 'link') {
            href = n.url;
            title = n.title ?? null;
            const c0 = text.charCodeAt(s);
            kind = c0 === 60 ? 'autolink' : c0 === 91 ? 'inline' : 'literal';
          } else {
            const def = ctx.defs.links.get(n.identifier);
            href = def?.url ?? '';
            title = def?.title ?? null;
            kind = n.referenceType;
            if (kind === 'full') {
              const after = kids.length ? endOf(kids[kids.length - 1] as Nodes) : s + 1;
              const lb = text.indexOf('][', after - 1);
              ref = lb >= 0 && lb + 2 <= e - 1 ? text.slice(lb + 2, e - 1) : (n.label ?? n.identifier);
            } else {
              // A shortcut or collapsed reference's label is its text as written: text typed over all of it still points
              // at the definition (`[new][label]`).
              ref = text.slice(startOf(kids[0] as Nodes), endOf(kids[kids.length - 1] as Nodes));
            }
          }
          let openTo: number;
          let closeFrom: number;
          if (kind === 'literal') {
            openTo = s;
            closeFrom = e;
          } else if (kind === 'autolink') {
            openTo = Math.min(e, s + 1);
            closeFrom = Math.max(openTo, e - 1);
          } else {
            openTo = kids.length ? startOf(kids[0] as Nodes) : s + 1;
            closeFrom = kids.length ? endOf(kids[kids.length - 1] as Nodes) : openTo;
          }
          const mark = schema.marks['link']!.create({ href, title, kind, ref });
          const frame = makeFrame('link', s, openTo, closeFrom, e, mark, { kind, ref, href, title });
          cursor = openTo;
          if (kind !== 'literal') extendLast = null;
          walk(kids, [...frames, frame]);
          if (kind !== 'literal') afterFrame(frame);
          break;
        }
        case 'inlineCode': {
          if (n.value === '') {
            nodeAtom(schema.nodes['raw_inline']!.create({ source: text.slice(s, e), kind: 'code', label: 'Code' }), s, e, frames);
            break;
          }
          push({ k: 'code', kind: 'atom', text: n.value, marks: frames, src: { from: s, to: e }, units: n.value.length, key: '\u0001' + n.value });
          break;
        }
        case 'break': {
          const nl = text.indexOf('\n', s);
          const brk = nl >= 0 && nl < e ? nl + 1 : e;
          push({ k: 'hard', kind: 'hardbreak', text: '\n', marks: frames, src: { from: s, to: e }, units: 1, key: '\u0003br', brk });
          break;
        }
        case 'image':
          nodeAtom(schema.nodes['image']!.create({ src: n.url, alt: n.alt ?? '', title: n.title ?? null }), s, e, frames);
          break;
        case 'imageReference': {
          const def = ctx.defs.links.get(n.identifier);
          const pm = schema.nodes['image']!.create({ src: def?.url ?? '', alt: n.alt ?? '', title: def?.title ?? null, ref: n.label ?? n.identifier });
          nodeAtom(pm, s, e, frames);
          break;
        }
        case 'inlineMath':
          nodeAtom(schema.nodes['math_inline']!.create({ tex: n.value }), s, e, frames);
          break;
        case 'html':
          nodeAtom(schema.nodes['raw_inline']!.create({ source: n.value, kind: 'html', label: 'HTML' }), s, e, frames);
          break;
        case 'footnoteReference':
          nodeAtom(schema.nodes['footnote_ref']!.create({ label: n.label ?? n.identifier }), s, e, frames);
          break;
        default:
          nodeAtom(schema.nodes['raw_inline']!.create({ source: text.slice(s, e), kind: 'unknown', label: (n as Nodes).type }), s, e, frames);
      }
      cursor = Math.max(cursor, e);
    }
  };

  walk(children, []);
  const cTo = children.length ? Math.max(cursor, endOf(children[children.length - 1] as Nodes)) : emptyAt;
  let rawConflict = false;
  let out: MutAtom[] = atoms;
  if (ctx.raw.length) {
    const merged = mergeRawInline(ctx, atoms, cFrom, cTo, frameAbs);
    if (merged === null) rawConflict = true;
    else out = merged;
  }
  const rel: Atom[] = out.map((a) => {
    const r: MutAtom = { ...a, src: { from: a.src.from - base, to: a.src.to - base } };
    if (a.brk !== undefined) r.brk = a.brk - base;
    return r as Atom;
  });
  return { atoms: coalesceRuns(rel), cFrom: cFrom - base, cTo: cTo - base, rawConflict };
}

type FrameAbs = Map<Frame, { open: { from: number; to: number }; close: { from: number; to: number } }>;

/** Merges atoms covered by inline raw ranges into raw_inline atoms; `null` when a range crosses delimiters. */
function mergeRawInline(ctx: InlineCtx, atoms: MutAtom[], cFrom: number, cTo: number, frameAbs: FrameAbs): MutAtom[] | null {
  const ranges = ctx.raw.filter((r) => r.scope === 'inline' && r.range.from < cTo && r.range.to > cFrom);
  if (ranges.length === 0) return atoms;
  const out: MutAtom[] = [];
  let i = 0;
  for (const r of ranges) {
    while (i < atoms.length && atoms[i]!.src.to <= r.range.from) out.push(atoms[i++]!);
    if (i >= atoms.length) break;
    let j = i;
    while (j < atoms.length && atoms[j]!.src.from < r.range.to) j++;
    if (j === i) continue;
    const from = Math.max(cFrom, Math.min(r.range.from, atoms[i]!.src.from));
    const to = Math.min(cTo, Math.max(r.range.to, atoms[j - 1]!.src.to));
    const first = atoms[i]!.marks;
    const enclosing: Frame[] = [];
    const seen = new Set<Frame>();
    for (let k = i; k < j; k++) for (const f of atoms[k]!.marks) seen.add(f);
    for (const f of seen) {
      const abs = frameAbs.get(f);
      if (!abs) return null;
      if (abs.open.to <= from && abs.close.from >= to) {
        if (!first.includes(f)) return null;
        enclosing.push(f);
      } else if (!(abs.open.from >= from && abs.close.to <= to)) return null;
    }
    enclosing.sort((a, b) => first.indexOf(a) - first.indexOf(b));
    const pm = ctx.schema.nodes['raw_inline']!.create({ source: ctx.text.slice(from, to), kind: 'raw', label: r.label });
    out.push({ k: 'node', kind: 'atom', text: '', marks: enclosing, src: { from, to }, units: 1, key: inlineAtomKey(pm), pm });
    i = j;
  }
  while (i < atoms.length) out.push(atoms[i++]!);
  return out;
}

/** Marks of a frames array (cached per array: atoms in one frame context share it). */
const markCache = new WeakMap<readonly Frame[], readonly Mark[]>();
export function framesMarks(frames: readonly Frame[]): readonly Mark[] {
  let m = markCache.get(frames);
  if (!m) {
    m = frames.length === 0 ? Mark.none : Mark.setFrom(frames.map((f) => f.mark));
    markCache.set(frames, m);
  }
  return m;
}

/** ProseMirror inline content for atoms. */
export function inlineContent(schema: Schema, atoms: readonly Atom[]): PMNode[] {
  const out: PMNode[] = [];
  let buf = '';
  let bufMarks: readonly Mark[] | null = null;
  const flush = (): void => {
    if (buf !== '' && bufMarks) out.push(schema.text(buf, bufMarks));
    buf = '';
    bufMarks = null;
  };
  const codeMark = schema.marks['code']!.create();
  for (const a of atoms) {
    let marks = framesMarks(a.marks);
    if (a.k === 'code') marks = codeMark.addToSet(marks);
    if (a.k === 'char' || a.k === 'soft' || a.k === 'code') {
      const t = a.k === 'soft' ? ' ' : a.text;
      if (t === '') continue;
      if (bufMarks && Mark.sameSet(bufMarks, marks)) buf += t;
      else {
        flush();
        buf = t;
        bufMarks = marks;
      }
    } else {
      flush();
      const node = a.k === 'hard' ? schema.nodes['hard_break']!.create() : a.pm!;
      out.push(marks.length ? node.mark(marks) : node);
    }
  }
  flush();
  return out;
}
