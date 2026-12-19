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
 * - **Position-less nodes.** `mdast-util-gfm-autolink-literal`'s find-and-replace transform splits a text into
 *   texts and literal autolinks without positions (`_foo@bar.com_`, `<foo\+@bar.example.com>`). The source between
 *   the positioned siblings is read once for the whole run, as the parser reads text (a backslash escape and a
 *   character reference, `me&#64;example.org`, are the character they stand for), and each node gets the stretch
 *   that reads as its value ({@link placeRun}). A run that is not the split of one text (a tree that other code
 *   made or changed) is searched link by link ({@link findEscaped}): one pass per link, at most 64 times the run
 *   however many links are not in it (R3-14), and what cannot be located gets an empty range at the scan cursor.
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

/** Where a key was found in the source: the slot of its first character in the two rings, and where its last one ends. */
interface Found {
  readonly first: number;
  readonly end: number;
}

const isBlank = (code: number): boolean => code === 0x20 || code === 0x09;

/**
 * Looks for `key` in the source `text` between `from` and `to`, read the way the Markdown parser reads text: a
 * backslash before ASCII punctuation is that character, a character reference is what it stands for, and a NUL is
 * U+FFFD. With `lines`, also what the parser leaves out of a text of several lines: the blanks before a line ending,
 * and the blanks and `>` of a block quote at the start of the next line.
 *
 * One pass over the source (Knuth-Morris-Pratt), whatever the key and the source repeat. `starts` and `ends` have
 * the length of the key and are used as rings: after a find, the slots from `first` on hold where each character of
 * the key begins in the source (at its backslash or `&`, when it has one) and where it ends. `budget` counts the
 * source characters read.
 */
function findRead(
  text: string,
  key: string,
  from: number,
  to: number,
  budget: SearchBudget,
  lines: boolean,
  starts: Int32Array,
  ends: Int32Array,
): Found | null {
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
  let read = 0;
  let k = 0;
  let p = from;
  // Blanks up to here are part of the text: they were looked at once and no line ends behind them.
  let blanksTo = from;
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
    else if (lines && isBlank(code) && start >= blanksTo) {
      let q = p;
      while (q < to && isBlank(text.charCodeAt(q))) q++;
      if (q < to && text.charCodeAt(q) === 0x0a) {
        budget.left -= q - start;
        p = q;
        continue;
      }
      blanksTo = q;
    }
    const end = p;
    if (lines && code === 0x0a && p === start + 1) {
      // A line ending of the source (not one written as `&#10;`): the next line begins at its text.
      while (p < to && (isBlank(text.charCodeAt(p)) || text.charCodeAt(p) === 0x3e)) p++;
    }
    budget.left -= p - start;
    for (let unit = 0; ; code = more.charCodeAt(unit)) {
      starts[read % m] = start;
      ends[read % m] = end;
      read++;
      while (k > 0 && code !== key.charCodeAt(k)) k = fail[k - 1]!;
      if (code === key.charCodeAt(k)) k++;
      // (A key that ends inside a character reference of two characters ends with the reference.)
      if (k === m) return { first: (read - m) % m, end };
      if (++unit >= more.length) break;
    }
  }
  return null;
}

/**
 * Finds `key`, the text a literal autolink shows, in the source `text` between `from` and `to`: the first place where
 * the source reads as `key` the way the Markdown parser reads text. A backslash before ASCII punctuation is that
 * character (`foo\+@bar.example.com` for `foo+@bar.example.com`), a character reference is what it stands for
 * (`me&#64;example.org`, `a&amp;b`), and a NUL is U+FFFD. Returns the source range, with all of a first escaped or
 * referenced character inside it and all of a last one, or `null`.
 *
 * One pass over the source ({@link findRead}), whatever the key and the source repeat. It replaces a regular
 * expression that was built from the key: for a key of some 16,000 characters the engine refused to compile it
 * (`SyntaxError`, "Stack overflow" or "Regular expression too large"), which `parse()` threw on; and it was run over
 * the text to its end, not to `to`, for every key that is not in the run (R3-14). `budget` counts the source
 * characters read.
 */
export function findEscaped(text: string, key: string, from: number, to: number, budget: SearchBudget): [number, number] | null {
  const starts = new Int32Array(key.length);
  const found = findRead(text, key, from, to, budget, false, starts, new Int32Array(key.length));
  return found && [starts[found.first]!, found.end];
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

/**
 * Gives the nodes `[i, j)` of a run without places their places when the run is what the parser's transform makes
 * of one text: texts and literal autolinks whose values, one after the other, are that text. The source between
 * `lo` and `hi` is read once for all of them ({@link findRead}, as a text of several lines), and each node gets the
 * stretch that reads as its value: a link exactly, a text also what the parser left out before the next node.
 *
 * So a link is where it stands in the text, also when the same address stands before it without being a link
 * (`docs/me@example.org, me@example.org`: no link behind `/`), which a search for the address alone cannot know
 * (second review of pull request 160). Returns `false`, and places nothing, for a run that is not such a text.
 */
function placeRun(children: Nodes[], i: number, j: number, lo: number, hi: number, budget: SearchBudget, ctx: Ctx): boolean {
  const values: string[] = [];
  for (let k = i; k < j; k++) {
    const node = children[k]!;
    const value = node.type === 'text' ? node.value : searchKey(node);
    if (value === null) return false;
    values.push(value);
  }
  const all = values.join('');
  const m = all.length;
  const starts = new Int32Array(m);
  const ends = new Int32Array(m);
  const found = findRead(ctx.text, all, lo, hi, budget, true, starts, ends);
  if (!found) return false;
  const startOfUnit = (unit: number): number => (unit < m ? starts[(found.first + unit) % m]! : found.end);
  let unit = 0;
  let prevEnd = startOfUnit(0);
  for (let k = i; k < j; k++) {
    const node = children[k]!;
    const length = values[k - i]!.length;
    const exact = node.type !== 'text';
    const from = exact && length > 0 ? startOfUnit(unit) : prevEnd;
    unit += length;
    // A text reaches to the next node, as the parser's own texts do; the last one, and a link, to the end of the
    // last character.
    const to = length === 0 ? from : exact || k === j - 1 ? ends[(found.first + unit - 1) % m]! : startOfUnit(unit);
    setPos(node, from, to, ctx);
    prevEnd = to;
  }
  return true;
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
    const budget: SearchBudget = { left: SEARCH_BUDGET_BASE + SEARCH_BUDGET_FACTOR * (hi - lo) };
    // The run as a whole first: one read of the source places every node of a text that the parser split.
    if (placeRun(children, i, j, lo, hi, budget, ctx)) {
      i = j;
      continue;
    }
    // Not such a text (a tree made or changed by other code): each link is looked for by its own text.
    const located: ([number, number] | null)[] = [];
    let cursor = lo;
    // Every key that is found moves the cursor on, so a run is read once. A key that is not there costs the rest of
    // the run; many of those are held to a multiple of the run.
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
