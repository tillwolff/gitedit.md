import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import type { Nodes, Parent, Root } from 'mdast';
import type { Point, Position } from 'unist';
import { LineIndex } from '@gitedit/text';

/**
 * Position quirk normalization (IMPLEMENTATION 3.4 "Open" step 3). After this pass every node has a position,
 * every child lies inside its parent, and siblings are ordered and do not overlap:
 *
 * - **Overlapping definitions.** A setext heading (or paragraph) whose content started with link reference
 *   definitions starts at the first definition (`[foo]: /url\nbar\n===` → heading from offset 0, overlapping the
 *   definition). The node is moved to start at its first child (or right after the previous sibling).
 * - **Position-less nodes.** `mdast-util-gfm-autolink-literal`'s find-and-replace transform creates literal
 *   autolinks (and split text) without positions (`_foo@bar.com_`, `<foo\+@bar.example.com>`). They are recovered
 *   by scanning the source between the positioned siblings, read as the parser reads text: a backslash escape and
 *   a character reference (`me&#64;example.org`) are the character they stand for. Anything that cannot be located
 *   gets an empty range at the scan cursor. The scan is one pass per link ({@link findEscaped}), a run of such
 *   nodes is read once when its links are all in it, and at most 64 times however many are not (R3-14).
 *
 * Returns the number of nodes changed. Mutates the tree (called by `parse()` on its own fresh tree).
 */
export function normalizePositions(tree: Root, text: string): number {
  const ctx: Ctx = { text, lines: undefined, fixes: 0 };
  if (!tree.position) {
    tree.position = { start: { line: 1, column: 1, offset: 0 }, end: pointAt(ctx, text.length) };
    ctx.fixes++;
  }
  walk(tree, ctx);
  return ctx.fixes;
}

interface Ctx {
  readonly text: string;
  lines: LineIndex | undefined;
  fixes: number;
}

function pointAt(ctx: Ctx, offset: number): Point {
  ctx.lines ??= new LineIndex(ctx.text);
  const p = ctx.lines.positionAt(offset);
  return { line: p.line, column: p.column, offset };
}

const startOf = (n: Nodes): number | undefined => n.position?.start.offset;
const endOf = (n: Nodes): number | undefined => n.position?.end.offset;

function walk(parent: Parent, ctx: Ctx): void {
  const children = parent.children as Nodes[];
  if (children.length === 0) return;
  const pFrom = parent.position!.start.offset!;
  const pTo = parent.position!.end.offset!;
  if (children.some((c) => !c.position || c.position.start.offset === undefined || c.position.end.offset === undefined)) recover(children, pFrom, pTo, ctx);
  let prevEnd = pFrom;
  for (const child of children) {
    const pos = child.position!;
    let from = pos.start.offset!;
    let to = pos.end.offset!;
    if (from < prevEnd) {
      // Overlap (definitions before a setext heading): start at the first positioned child, never before prevEnd.
      const first = 'children' in child ? (child.children as Nodes[]).find((c) => startOf(c) !== undefined) : undefined;
      from = Math.max(prevEnd, first ? startOf(first)! : prevEnd);
      pos.start = pointAt(ctx, from);
      ctx.fixes++;
    }
    if (to < from || to > pTo) {
      to = Math.min(Math.max(to, from), pTo);
      pos.end = pointAt(ctx, to);
      ctx.fixes++;
    }
    prevEnd = to;
    if ('children' in child) walk(child as Parent, ctx);
  }
}

/** ASCII punctuation: the characters a backslash escapes in Markdown text. */
function isAsciiPunctuation(code: number): boolean {
  return (code >= 0x21 && code <= 0x2f) || (code >= 0x3a && code <= 0x40) || (code >= 0x5b && code <= 0x60) || (code >= 0x7b && code <= 0x7e);
}

const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;
const isLetter = (code: number): boolean => (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
const isHexDigit = (code: number): boolean => isDigit(code) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);

/** What `&#…;` with this number stands for: the parser's own rule (a control character, a surrogate, a noncharacter and a number out of range are U+FFFD). */
function numericReference(code: number): string {
  const not =
    code < 9 ||
    code === 11 ||
    (code > 13 && code < 32) ||
    (code > 126 && code < 160) ||
    (code > 0xd7ff && code < 0xe000) ||
    (code > 0xfdcf && code < 0xfdf0) ||
    (code & 0xffff) === 0xffff ||
    (code & 0xffff) === 0xfffe ||
    code > 0x10ffff;
  return not ? '\uFFFD' : String.fromCodePoint(code);
}

/**
 * The character reference that starts with the `&` at `at` and ends before `to` (`&#64;`, `&#x40;`, `&commat;`),
 * as the Markdown parser reads one in text: up to 7 digits, 6 hexadecimal digits, or a name of up to 31 letters and
 * digits that HTML knows. What it stands for (one character, for a few names two) and where it ends, or `null`.
 */
function characterReference(text: string, at: number, to: number): { readonly value: string; readonly end: number } | null {
  let p = at + 1;
  if (text.charCodeAt(p) === 0x23) {
    p++;
    const hex = (text.charCodeAt(p) | 0x20) === 0x78;
    if (hex) p++;
    const digits = p;
    const most = hex ? 6 : 7;
    while (p < to && p - digits < most && (hex ? isHexDigit(text.charCodeAt(p)) : isDigit(text.charCodeAt(p)))) p++;
    if (p === digits || p >= to || text.charCodeAt(p) !== 0x3b) return null;
    return { value: numericReference(Number.parseInt(text.slice(digits, p), hex ? 16 : 10)), end: p + 1 };
  }
  const name = p;
  while (p < to && p - name < 31 && (isLetter(text.charCodeAt(p)) || isDigit(text.charCodeAt(p)))) p++;
  if (p === name || p >= to || text.charCodeAt(p) !== 0x3b) return null;
  const value = decodeNamedCharacterReference(text.slice(name, p));
  return value === false ? null : { value, end: p + 1 };
}

/**
 * How much source {@link findEscaped} may read for one run of position-less nodes: this many times its length. A run
 * whose keys are all in it is read once, and the keys of the parser's own links are (the source is read as the
 * parser reads it). A run that uses the budget up has more than 64 different keys that cannot be located, far from
 * its end; the nodes after that point get the place of an unlocated one.
 */
export const SEARCH_BUDGET_FACTOR = 64;
/** And this much on top, so that short runs are never cut off. */
export const SEARCH_BUDGET_BASE = 65_536;

/** The source characters still to be read for one run of position-less nodes. */
export interface SearchBudget {
  left: number;
}

/**
 * Finds `key`, the text a literal autolink shows, in the source `text` between `from` and `to`: the first place where
 * the source reads as `key` the way the Markdown parser reads text. A backslash before ASCII punctuation is that
 * character (`foo\+@bar.example.com` for `foo+@bar.example.com`), a character reference is what it stands for
 * (`me&#64;example.org`, `a&amp;b`), and a NUL is U+FFFD. Returns the source range, with all of a first escaped or
 * referenced character inside it and all of a last one, or `null`.
 *
 * One pass over the source (Knuth-Morris-Pratt), whatever the key and the source repeat. It replaces a regular
 * expression that was built from the key: for a key of some 16,000 characters the engine refused to compile it
 * (`SyntaxError`, "Stack overflow" or "Regular expression too large"), which `parse()` threw on; and it was run over
 * the text to its end, not to `to`, for every key that is not in the run (R3-14). `budget` counts the source
 * characters read.
 */
export function findEscaped(text: string, key: string, from: number, to: number, budget: SearchBudget): [number, number] | null {
  const m = key.length;
  if (m === 0 || to - from < m) return null;
  // fail[i]: the length of the longest proper prefix of key[0..i] that is also its end.
  const fail = new Int32Array(m);
  for (let i = 1, k = 0; i < m; i++) {
    const code = key.charCodeAt(i);
    while (k > 0 && code !== key.charCodeAt(k)) k = fail[k - 1]!;
    if (code === key.charCodeAt(k)) k++;
    fail[i] = k;
  }
  // Where each of the last `m` characters read begins in the source (at its backslash or `&`, when it has one).
  const starts = new Int32Array(m);
  let read = 0;
  let k = 0;
  let p = from;
  while (p < to) {
    if (budget.left <= 0) return null;
    const start = p;
    let code = text.charCodeAt(p++);
    // The further characters of a character reference that stands for more than one.
    let more = '';
    if (code === 0x5c) {
      if (p < to && isAsciiPunctuation(text.charCodeAt(p))) code = text.charCodeAt(p++);
    } else if (code === 0x26) {
      const reference = characterReference(text, start, to);
      if (reference) {
        code = reference.value.charCodeAt(0);
        more = reference.value;
        p = reference.end;
      }
    } else if (code === 0) code = 0xfffd;
    budget.left -= p - start;
    for (let unit = 0; ; code = more.charCodeAt(unit)) {
      starts[read % m] = start;
      read++;
      while (k > 0 && code !== key.charCodeAt(k)) k = fail[k - 1]!;
      if (code === key.charCodeAt(k)) k++;
      if (k === m) return [starts[(read - m) % m]!, p];
      if (++unit >= more.length) break;
    }
  }
  return null;
}

/** Text a literal autolink shows (its source, modulo escapes). */
function searchKey(node: Nodes): string | null {
  if (node.type === 'link' && node.children.length === 1 && node.children[0]!.type === 'text') return node.children[0]!.value;
  if (node.type === 'text') return null;
  return null;
}

function setPos(node: Nodes, from: number, to: number, ctx: Ctx): void {
  const position: Position = { start: pointAt(ctx, from), end: pointAt(ctx, to) };
  node.position = position;
  ctx.fixes++;
}

function recover(children: Nodes[], pFrom: number, pTo: number, ctx: Ctx): void {
  const text = ctx.text;
  let i = 0;
  while (i < children.length) {
    if (startOf(children[i]!) !== undefined && endOf(children[i]!) !== undefined) {
      i++;
      continue;
    }
    // A run [i, j) of position-less siblings between lo and hi.
    let j = i;
    while (j < children.length && (startOf(children[j]!) === undefined || endOf(children[j]!) === undefined)) j++;
    const lo = i > 0 ? endOf(children[i - 1]!)! : pFrom;
    const hi = j < children.length ? startOf(children[j]!)! : pTo;
    const located: ([number, number] | null)[] = [];
    let cursor = lo;
    // Every key that is found moves the cursor on, so a run is read once. A key that is not there costs the rest of
    // the run; many of those are held to a multiple of the run. (The parser's own links are there: these are links
    // of a tree made or changed by other code.)
    const budget: SearchBudget = { left: SEARCH_BUDGET_BASE + SEARCH_BUDGET_FACTOR * (hi - lo) };
    // A key that is not behind the cursor is not behind a later cursor either: it is looked for once.
    const absent = new Set<string>();
    for (let k = i; k < j; k++) {
      const key = searchKey(children[k]!);
      const found = key === null || absent.has(key) ? null : findEscaped(text, key, cursor, hi, budget);
      located.push(found);
      if (found) cursor = found[1];
      else if (key !== null && budget.left > 0) absent.add(key);
    }
    // Where the next located node after each one starts (`hi` after the last), found from the end in one pass:
    // looking ahead from every node took the square of a run in which none is located.
    const nextStarts: number[] = [];
    for (let q = located.length - 1, next = hi; q >= 0; q--) {
      nextStarts[q] = next;
      next = located[q]?.[0] ?? next;
    }
    // Text nodes (and unlocated nodes) fill the gaps between located ones.
    let prevEnd = lo;
    for (let k = i; k < j; k++) {
      const node = children[k]!;
      const loc = located[k - i];
      if (loc) {
        setPos(node, loc[0], loc[1], ctx);
        prevEnd = loc[1];
        continue;
      }
      const nextStart = nextStarts[k - i]!;
      if (node.type === 'text') {
        const len = node.value.length;
        if (text.slice(prevEnd, prevEnd + len) === node.value && prevEnd + len <= nextStart) {
          setPos(node, prevEnd, prevEnd + len, ctx);
          prevEnd += len;
        } else if (text.slice(nextStart - len, nextStart) === node.value && nextStart - len >= prevEnd) {
          setPos(node, nextStart - len, nextStart, ctx);
          prevEnd = nextStart;
        } else {
          setPos(node, prevEnd, nextStart, ctx);
          prevEnd = nextStart;
        }
      } else {
        setPos(node, prevEnd, prevEnd, ctx);
      }
    }
    i = j;
  }
}
