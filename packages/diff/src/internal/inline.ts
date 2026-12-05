/**
 * Inline (phrasing) diff (IMPLEMENTATION 3.6 step 4): mdast phrasing content becomes word tokens that carry their
 * mark stack; inline code, math and images are atomic tokens. Tokens are matched on their text (marks excluded),
 * diffed with diff-match-patch + `cleanupSemantic`, and equal text whose marks or link target changed becomes a
 * `format` change; a word that changed partly is replaced as a whole (cleanup.ts), formatting included.
 */
import type { InlineMark, InlineToken } from '../types';
import type { MdNode } from './md';
import { diffKeys, segmentWords, type WordSeg } from './words';

export interface Tok {
  readonly text: string;
  /** Matching key: text (whitespace → `' '`) plus the atom kind. */
  readonly key: string;
  readonly marks: readonly InlineMark[];
  readonly atom?: 'code' | 'math' | 'image';
  readonly href?: string;
  readonly ws: boolean;
  readonly wordLike: boolean;
}

export interface TokenizeOptions {
  /** Split text into words (only needed for changed blocks; unchanged ones keep one token per text node). */
  readonly segment: boolean;
  /** Drop the `[!WARNING]` marker of an alert's first paragraph. */
  readonly stripAlertMarker?: boolean;
  readonly defs?: ReadonlyMap<string, string>;
}

const ALERT_MARKER = /^\s*\[![A-Za-z]+\][ \t]*\n?/;

export function tokenize(children: readonly MdNode[], o: TokenizeOptions): Tok[] {
  const out: Tok[] = [];
  let first = o.stripAlertMarker === true;
  const text = (value: string, marks: readonly InlineMark[], href: string | undefined) => {
    let v = value;
    if (first) {
      v = v.replace(ALERT_MARKER, '');
      first = false;
    }
    if (!v) return;
    if (!o.segment) {
      out.push({ text: v, key: v, marks, ...(href !== undefined ? { href } : {}), ws: /^\s+$/.test(v), wordLike: true });
      return;
    }
    for (const s of segmentWords(v)) out.push(fromSeg(s, marks, href));
  };
  const walk = (nodes: readonly MdNode[], marks: readonly InlineMark[], href: string | undefined) => {
    for (const n of nodes) {
      switch (n.type) {
        case 'text':
          text(n.value ?? '', marks, href);
          break;
        case 'emphasis':
          walk(n.children ?? [], add(marks, 'em'), href);
          break;
        case 'strong':
          walk(n.children ?? [], add(marks, 'strong'), href);
          break;
        case 'delete':
          walk(n.children ?? [], add(marks, 'strike'), href);
          break;
        case 'link':
          walk(n.children ?? [], add(marks, 'link'), n.url ?? '');
          break;
        case 'linkReference':
          walk(n.children ?? [], add(marks, 'link'), o.defs?.get(n.identifier ?? '') ?? `[${n.label ?? n.identifier ?? ''}]`);
          break;
        case 'inlineCode':
          first = false;
          out.push(atom('code', n.value ?? '', marks, href));
          break;
        case 'inlineMath':
          first = false;
          out.push(atom('math', n.value ?? '', marks, href));
          break;
        case 'image':
        case 'imageReference': {
          first = false;
          const src = n.type === 'image' ? (n.url ?? '') : (o.defs?.get(n.identifier ?? '') ?? `[${n.label ?? n.identifier ?? ''}]`);
          const alt = n.alt ?? '';
          out.push({ text: alt, key: `\u0003i${src}\u0000${alt}`, marks, atom: 'image', href: src, ws: false, wordLike: true });
          break;
        }
        case 'break':
          out.push({ text: '\n', key: ' ', marks, ws: true, wordLike: false });
          break;
        case 'footnoteReference': {
          const t = `[^${n.label ?? n.identifier ?? ''}]`;
          out.push({ text: t, key: t, marks, ws: false, wordLike: true });
          break;
        }
        case 'html':
          text(n.value ?? '', marks, href);
          break;
        default:
          if (n.children) walk(n.children, marks, href);
          else if (typeof n.value === 'string') text(n.value, marks, href);
      }
    }
  };
  walk(children, [], undefined);
  return out;
}

function add(marks: readonly InlineMark[], m: InlineMark): readonly InlineMark[] {
  return marks.includes(m) ? marks : [...marks, m];
}

function atom(kind: 'code' | 'math', value: string, marks: readonly InlineMark[], href: string | undefined): Tok {
  return {
    text: value,
    key: `\u0003${kind === 'code' ? 'c' : 'm'}${value}`,
    marks,
    atom: kind,
    ...(href !== undefined ? { href } : {}),
    ws: false,
    wordLike: true,
  };
}

function fromSeg(s: WordSeg, marks: readonly InlineMark[], href: string | undefined): Tok {
  return { text: s.text, key: s.ws ? ' ' : s.text, marks, ...(href !== undefined ? { href } : {}), ws: s.ws, wordLike: s.wordLike };
}

function fmtKey(t: Tok): string {
  return `${[...t.marks].sort().join(',')}|${t.href ?? ''}`;
}

type Op = { op: InlineToken['op']; tok: Tok; old?: Tok };

/** Tokens of one side only (inserted, deleted or unchanged block). */
export function sideTokens(toks: readonly Tok[], op: 'equal' | 'insert' | 'delete'): InlineToken[] {
  return merge(toks.map((tok) => ({ op, tok })));
}

/** Word diff of two token sequences. */
export function diffTokens(a: readonly Tok[], b: readonly Tok[]): InlineToken[] {
  const ops0 = diffKeys(
    a.map((t) => t.key),
    b.map((t) => t.key),
  );
  const ops: Op[] = [];
  for (const o of ops0) {
    if (o.op === 0) {
      for (let k = 0; k < o.aTo - o.aFrom; k++) {
        const ta = a[o.aFrom + k]!;
        const tb = b[o.bFrom + k]!;
        ops.push(!tb.ws && fmtKey(ta) !== fmtKey(tb) ? { op: 'format', tok: tb, old: ta } : { op: 'equal', tok: tb });
      }
    } else if (o.op === -1) for (let k = o.aFrom; k < o.aTo; k++) ops.push({ op: 'delete', tok: a[k]! });
    else for (let k = o.bFrom; k < o.bTo; k++) ops.push({ op: 'insert', tok: b[k]! });
  }
  // Whitespace inside a reformatted phrase (a link whose target changed) belongs to the format change.
  ops.forEach((o, k) => {
    const p = ops[k - 1];
    const n = ops[k + 1];
    if (o.op === 'equal' && o.tok.ws && p?.op === 'format' && n?.op === 'format' && fmtKey(p.tok) === fmtKey(n.tok) && fmtKey(p.old!) === fmtKey(n.old!))
      ops[k] = {
        op: 'format',
        tok: o.tok,
        old: { text: o.tok.text, key: o.tok.key, ws: true, wordLike: false, marks: p.old!.marks, ...(p.old!.href !== undefined ? { href: p.old!.href } : {}) },
      };
  });
  return merge(splitGluedFormats(ops));
}

/**
 * A format change glued (no whitespace) to an insert/delete is part of a replaced word (`deploy` →
 * `**deploy-staging**`): show the whole word as deleted and inserted. A format change on its own stays `format`.
 */
function splitGluedFormats(ops: readonly Op[]): Op[] {
  let cur = [...ops];
  for (let pass = 0; pass < 16; pass++) {
    let changed = false;
    const next: Op[] = [];
    cur.forEach((o, k) => {
      const glued = (x: Op | undefined) => x !== undefined && (x.op === 'insert' || x.op === 'delete') && !x.tok.ws;
      if (o.op === 'format' && (glued(cur[k - 1]) || glued(cur[k + 1]))) {
        next.push({ op: 'delete', tok: o.old! }, { op: 'insert', tok: o.tok });
        changed = true;
      } else next.push(o);
    });
    cur = deletesFirst(next);
    if (!changed) break;
  }
  return cur;
}

/** Within a run of changes, deletes come before inserts. */
function deletesFirst(ops: readonly Op[]): Op[] {
  const out: Op[] = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k]!.op !== 'delete' && ops[k]!.op !== 'insert') {
      out.push(ops[k++]!);
      continue;
    }
    const dels: Op[] = [];
    const ins: Op[] = [];
    while (k < ops.length && (ops[k]!.op === 'delete' || ops[k]!.op === 'insert')) (ops[k]!.op === 'delete' ? dels : ins).push(ops[k++]!);
    out.push(...dels, ...ins);
  }
  return out;
}

function sameMarks(a: readonly InlineMark[], b: readonly InlineMark[]): boolean {
  return a.length === b.length && a.every((m, i) => m === b[i]);
}

/** Merges adjacent tokens with the same op, marks and link target into one {@link InlineToken} (atoms stay separate). */
function merge(ops: readonly Op[]): InlineToken[] {
  const out: InlineToken[] = [];
  for (const o of ops) {
    const t = o.tok;
    const tok: InlineToken = {
      op: o.op,
      text: t.text,
      marks: t.marks,
      ...(t.atom ? { atom: t.atom } : {}),
      ...(t.href !== undefined ? { href: t.href } : {}),
      ...(o.op === 'format' && o.old ? { oldMarks: o.old.marks, ...(o.old.href !== undefined ? { oldHref: o.old.href } : {}) } : {}),
    };
    const last = out[out.length - 1];
    if (
      last &&
      !last.atom &&
      !tok.atom &&
      last.op === tok.op &&
      sameMarks(last.marks, tok.marks) &&
      last.href === tok.href &&
      (tok.op !== 'format' || (sameMarks(last.oldMarks ?? [], tok.oldMarks ?? []) && last.oldHref === tok.oldHref))
    ) {
      out[out.length - 1] = { ...last, text: last.text + tok.text };
    } else out.push(tok);
  }
  return out;
}
