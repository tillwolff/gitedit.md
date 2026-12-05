import type { Nodes } from 'mdast';
import type { ProblemAction, RelatedLocation } from '../types';
import type { Finding, PageContext } from './page';
import { DEFAULT_ACTIONS } from './util';

/**
 * Safety rules (FR-CHECK-18). They scan the raw page text (code blocks included: pasted secrets and conflicts are
 * just as real there).
 *
 * - Conflict markers: `<<<<<<<` and `>>>>>>>` at the start of a line (seven characters, or the page's
 *   `conflict-marker-size` when the caller knows it from git (`PageInput.markerSize`); longer ones when a conflict of
 *   that length is in the page, see `longMarkerSizes`; then a space or the line end); `=======` and `|||||||` only
 *   between them and as long as the opening marker, so a setext `=======` underline is never reported.
 *   One problem per conflict, on its opening line, with the other marker lines as related locations. A conflict
 *   whose marker lines all sit inside one fenced code block is most likely a documented example: it is reported one
 *   step lower (a warning by default) with a message saying so.
 * - Secrets: known token formats only (gitleaks style), each with its exact length and alphabet, so ordinary words
 *   never match. The message masks the value.
 */

export interface Line {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

function* lines(text: string): Generator<Line> {
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const to = nl < 0 ? text.length : nl;
    yield { from: pos, to, text: text.slice(pos, to) };
    if (nl < 0) return;
    pos = nl + 1;
  }
}

// Any length: git's default is seven, the `conflict-marker-size` attribute sets another (`scanConflicts` keeps the
// lengths that are markers).
const START = /^(<+)(?:[ \t]|$)/;
const END = /^(>+)(?:[ \t]|$)/;
const MIDDLE = /^(=+)[ \t]*$/;
const BASE = /^(\|+)(?:[ \t]|$)/;

/** git's marker length without a `conflict-marker-size` attribute. */
export const DEFAULT_MARKER_SIZE = 7;

/** A line starting with an opening or closing marker of the length, per length (the scan's quick exit). */
const OPENING_OR_CLOSING = new Map<number, RegExp>();
function openingOrClosing(size: number): RegExp {
  let re = OPENING_OR_CLOSING.get(size);
  if (!re) OPENING_OR_CLOSING.set(size, (re = new RegExp(`^(?:<{${size}}|>{${size}})`, 'm')));
  return re;
}

/** A line starting with any marker of the length (the conflicted scan's quick exit, FR-GIT-03). */
const ANY_MARKER = new Map<number, RegExp>();
function anyMarker(size: number): RegExp {
  let re = ANY_MARKER.get(size);
  if (!re) ANY_MARKER.set(size, (re = new RegExp(`^(?:<{${size}}|>{${size}}|={${size}}[ \\t]*$|\\|{${size}}(?:[ \\t]|$))`, 'm')));
  return re;
}

/** What the caller knows about the file beyond its text. */
export interface ScanOptions {
  /**
   * git lists the file as conflicted (unmerged, or Sync's or Put my changes back's overlap left it with markers;
   * FR-GIT-03): a `=======` or `|||||||` line of the page's marker length outside fenced code is git's too when no
   * conflict is open there (its opening marker was deleted by hand). It starts a conflict of its own that the next
   * marker lines of that length join in git's order (`|||||||`, `=======`, `>>>>>>>`); one out of that order starts the
   * next. In other files such a line is Markdown (a setext underline, a paragraph), as before.
   */
  readonly conflicted?: boolean;
}

/** git's order of the marker lines after an opening. */
const RANK = { base: 1, middle: 2, end: 3 } as const;

/** The length of the marker `re` finds at the start of `line`, or 0. */
function markerSize(re: RegExp, line: string): number {
  return re.exec(line)?.[1]?.length ?? 0;
}

/** One conflict: its first marker line and the following marker lines (`=======`, `|||||||`, `>>>>>>>`). */
export interface Conflict {
  readonly first: Line;
  readonly others: readonly { readonly line: Line; readonly kind: 'middle' | 'base' | 'end' }[];
}

/** The labels git writes after an opening marker: `HEAD` (with the path after a rename), the stash's, or one name (a branch, a file). */
const GIT_LABEL = /^<+[ \t]+(?:HEAD(?::.*)?|Updated upstream|\S+)[ \t]*$/;

/**
 * Whether each line is inside a fenced code block (``` or ~~~, in a quote or list too), fences included: a light
 * scan (the text has no syntax tree here), enough to tell a diagram from markers left over.
 */
function inFencedCode(all: readonly Line[]): boolean[] {
  let fence: { readonly ch: string; readonly n: number } | null = null;
  return all.map(({ text }) => {
    const m = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (m && m[1]![0] === fence.ch && m[1]!.length >= fence.n && m[2]!.trim() === '') fence = null;
      return true;
    }
    if (!m || (m[1]![0] === '`' && m[2]!.includes('`'))) return false;
    fence = { ch: m[1]![0]!, n: m[1]!.length };
    return true;
  });
}

/**
 * The lengths above `size` (the page's marker length) that a conflict of the text uses: an opening, a `=======` and a
 * closing marker of that length, in this order, or (the `=======` line deleted by hand) an opening with one of git's
 * labels and a later closing marker, both outside fenced code. Only those count as markers; other longer runs (arrows
 * drawn with `<` and `>`, a reply quoted eight levels deep) are text.
 */
function longMarkerSizes(all: readonly Line[], size: number): Set<number> {
  const code = inFencedCode(all);
  // An opening of the length, and whether one of them may stand without its `=======` line.
  const opened = new Map<number, boolean>();
  const middled = new Set<number>();
  const out = new Set<number>();
  for (const [i, { text }] of all.entries()) {
    const start = markerSize(START, text);
    const middle = markerSize(MIDDLE, text);
    const end = markerSize(END, text);
    if (start > size) opened.set(start, opened.get(start) === true || (!code[i] && GIT_LABEL.test(text)));
    else if (middle > size && opened.has(middle)) middled.add(middle);
    else if (end > size && (middled.has(end) || (opened.get(end) === true && !code[i]))) out.add(end);
  }
  return out;
}

/**
 * The conflicts of a text, ordered by their first line. A `>>>>>>>` without an opening marker is a conflict of its
 * own. git writes every marker of a conflict in one length (seven, or the file's `conflict-marker-size`), so the
 * markers of a conflict are the lines as long as its opening marker; other marker lines in it (a heading underline,
 * the end of an example) are its text. An opening of another length starts a conflict inside the open one (an
 * example, or a real conflict after an example left unclosed), so it never hides a conflict: the inner one takes its
 * own markers, and a marker of a longer conflict further out closes the inner ones still open. Only in a conflict's
 * common version (after its `|||||||`, before its `=======`) are longer marker lines its text, when their conflict
 * closes before that `=======`: git writes the merge base's own conflicts there (a criss-cross merge in diff3 style),
 * with markers two characters longer. A conflict after an example cut off in its common version stays a conflict.
 *
 * `markerLength` is the length git writes into this page (its `conflict-marker-size` attribute, FR-GIT-07), when the
 * caller knows it: markers of that length count on their own (a lone closing marker too), longer ones only as above,
 * shorter runs are text. Without it, seven. `o.conflicted`: the file is conflicted ({@link ScanOptions}).
 */
export function scanConflicts(text: string, markerLength: number = DEFAULT_MARKER_SIZE, o: ScanOptions = {}): Conflict[] {
  if (!(markerLength >= 1 && markerLength <= text.length) || !(o.conflicted ? anyMarker : openingOrClosing)(markerLength).test(text)) return [];
  const all = [...lines(text)];
  // A conflicted file: the lines in fenced code (a headless conflict never starts there).
  const code = o.conflicted ? inFencedCode(all) : null;
  const long = longMarkerSizes(all, markerLength);
  const sizeOf = (re: RegExp, line: Line) => {
    const n = markerSize(re, line.text);
    return n === markerLength || long.has(n) ? n : 0;
  };
  const out: Conflict[] = [];
  const open: { first: Line; size: number; others: { line: Line; kind: 'middle' | 'base' | 'end' }[]; headless?: true }[] = [];
  const close = (from: number) => {
    for (const c of open.splice(from)) out.push({ first: c.first, others: c.others });
  };
  // The open conflict a marker of `size` belongs to: the innermost one, or one further out with longer markers.
  const owner = (size: number) => {
    const top = open[open.length - 1];
    if (!top || size < top.size) return -1;
    return size === top.size ? open.length - 1 : open.findLastIndex((c) => c.size === size);
  };
  // A longer marker line (line `i`) in the innermost conflict's common version that no conflict further out owns is its
  // text when it is git's: its conflict of that length closes before the innermost one's `=======`, with no other
  // marker of the innermost one's length in between. Otherwise (an example cut off in its common version) a marker.
  const baseText = (size: number, i: number) => {
    const top = open[open.length - 1];
    if (top === undefined || size <= top.size || top.others[top.others.length - 1]?.kind !== 'base' || owner(size) >= 0) return false;
    let closes = false;
    for (let j = i; j < all.length; j++) {
      const t = all[j]!.text;
      if (markerSize(MIDDLE, t) === top.size) return closes;
      if (markerSize(START, t) === top.size || markerSize(BASE, t) === top.size || markerSize(END, t) === top.size) return false;
      if (markerSize(END, t) === size) closes = true;
    }
    return false;
  };
  for (const [i, line] of all.entries()) {
    const start = sizeOf(START, line);
    if (start > 0) {
      if (baseText(start, i)) continue;
      const k = owner(start);
      if (k >= 0) close(k);
      open.push({ first: line, size: start, others: [] });
      continue;
    }
    const middle = sizeOf(MIDDLE, line);
    const base = sizeOf(BASE, line);
    const end = sizeOf(END, line);
    const size = middle || base || end;
    if (size === 0 || baseText(size, i)) continue;
    const k = owner(size);
    const kind = middle ? 'middle' : base ? 'base' : 'end';
    const c = k >= 0 ? open[k]! : null;
    // A headless conflict takes its marker lines in git's order only: one out of that order starts the next.
    if (c?.headless && !end && RANK[kind] <= RANK[c.others[c.others.length - 1]?.kind ?? (markerSize(MIDDLE, c.first.text) ? 'middle' : 'base')]) {
      close(k);
      open.push({ first: line, size, others: [], headless: true });
    } else if (c) {
      close(k + 1);
      c.others.push({ line, kind });
      if (end) close(k);
    } else if (end > (open[open.length - 1]?.size ?? 0)) out.push({ first: line, others: [] });
    else if (code && !end && open.length === 0 && size === markerLength && !code[i]) open.push({ first: line, size, others: [], headless: true });
  }
  close(0);
  return out.sort((a, b) => a.first.from - b.first.from);
}

/** Source ranges of the conflicts (first marker line start to last marker line end); `markerLength` as in {@link scanConflicts}. */
export function conflictRegions(text: string, markerLength?: number): { from: number; to: number }[] {
  return scanConflicts(text, markerLength).map((c) => ({ from: c.first.from, to: (c.others[c.others.length - 1]?.line ?? c.first).to }));
}

const RELATED_MESSAGES = {
  middle: 'The other side of the conflict starts here.',
  base: 'The common version starts here.',
  end: 'The conflict ends here.',
} as const;

/** Source ranges of fenced code blocks (``` or ~~~), where conflict markers are usually an example. */
function fencedCode(pc: PageContext): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const visit = (n: Nodes): void => {
    if (n.type === 'code') {
      const from = n.position?.start.offset;
      const to = n.position?.end.offset;
      if (from !== undefined && to !== undefined && /^[ \t>]*(?:`{3,}|~{3,})/.test(pc.text.slice(from, from + 40))) out.push({ from, to });
      return;
    }
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(pc.doc.mdast);
  return out;
}

function conflictFindings(pc: PageContext, out: Finding[]): void {
  const conflicts = scanConflicts(pc.text, pc.markerSize);
  if (conflicts.length === 0) return;
  const blocks = fencedCode(pc);
  for (const c of conflicts) {
    const lone = c.others.length === 0 && END.test(c.first.text);
    const related: RelatedLocation[] = c.others.map((o) => ({ page: pc.page, from: o.line.from, to: o.line.to, message: RELATED_MESSAGES[o.kind] }));
    // Every marker line inside one fenced code block (not on its fences): most likely a documented example. Still
    // reported, one step lower (a warning by default), since a real conflict inside a code sample looks the same.
    const markers = [c.first, ...c.others.map((o) => o.line)];
    const inCode = blocks.some((b) => markers.every((l) => l.from > b.from && l.to <= b.to));
    out.push({
      rule: 'safety/conflict-marker',
      from: c.first.from,
      to: c.first.to,
      message: inCode
        ? 'Conflict markers in a code block. If this is an example, ignore it.'
        : lone
          ? 'A merge conflict marker is still in the page.'
          : 'Merge conflict markers are still in the page.',
      actions: DEFAULT_ACTIONS,
      related,
      ...(inCode ? { demote: true } : {}),
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets

interface SecretPattern {
  readonly kind: string;
  readonly re: RegExp;
  /** Extra validation of a match (cuts false positives). */
  readonly valid?: (m: string) => boolean;
}

// Tokens are delimited by anything that cannot be part of them (`/` and `@` allowed: `https://ghp_…@github.com`).
const BOUNDARY_L = '(?<![A-Za-z0-9_-])';
const BOUNDARY_R = '(?![A-Za-z0-9_-])';

function base64UrlDecode(s: string): string | null {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const ch of s) {
    const v = alphabet.indexOf(ch);
    if (v < 0) return null;
    value = (value << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((value >> bits) & 0xff);
    }
  }
  return out;
}

/** A JWT header is base64url JSON with an `alg` (or `typ`) member. */
function validJwt(token: string): boolean {
  const header = base64UrlDecode(token.split('.')[0]!);
  if (!header) return false;
  try {
    const h = JSON.parse(header) as unknown;
    return typeof h === 'object' && h !== null && ('alg' in h || 'typ' in h);
  } catch {
    return false;
  }
}

/** Mixed alphabet: real tokens are random; `xxxxxxxx…` and `aaaa…` placeholders are not. */
function looksRandom(s: string): boolean {
  return new Set(s).size >= 8;
}

const SECRETS: readonly SecretPattern[] = [
  { kind: 'an AWS access key', re: new RegExp(`${BOUNDARY_L}(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}${BOUNDARY_R}`, 'g'), valid: looksRandom },
  { kind: 'a GitHub token', re: new RegExp(`${BOUNDARY_L}gh[pousr]_[A-Za-z0-9]{36}${BOUNDARY_R}`, 'g'), valid: looksRandom },
  { kind: 'a GitHub token', re: new RegExp(`${BOUNDARY_L}github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}${BOUNDARY_R}`, 'g'), valid: looksRandom },
  { kind: 'a Slack token', re: new RegExp(`${BOUNDARY_L}xox[abposr]-[0-9]{8,14}-[0-9A-Za-z-]{8,}${BOUNDARY_R}`, 'g'), valid: looksRandom },
  { kind: 'a Stripe secret key', re: new RegExp(`${BOUNDARY_L}(?:sk|rk)_live_[0-9A-Za-z]{24,99}${BOUNDARY_R}`, 'g'), valid: looksRandom },
  { kind: 'a Google API key', re: new RegExp(`${BOUNDARY_L}AIza[0-9A-Za-z_-]{35}${BOUNDARY_R}`, 'g'), valid: looksRandom },
  { kind: 'an npm token', re: new RegExp(`${BOUNDARY_L}npm_[A-Za-z0-9]{36}${BOUNDARY_R}`, 'g'), valid: looksRandom },
  {
    kind: 'a JSON Web Token',
    re: new RegExp(`${BOUNDARY_L}eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}${BOUNDARY_R}`, 'g'),
    valid: validJwt,
  },
];

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;

/** `ghp_…a1b2`: the kind's prefix and the last four characters, never the whole value. */
export function maskSecret(value: string): string {
  const prefix = /^(?:[a-z]+_(?:pat_|live_)?|xox[a-z]-|AKIA|ASIA|ABIA|ACCA|AIza|eyJ)/i.exec(value)?.[0] ?? '';
  return `${prefix}…${value.slice(-4)}`;
}

/**
 * No "Ignore once" for secrets: its key stores the problem's text and the text around it in the user's app data
 * (`checks-ignored`), which would copy the secret out of the repository, where it would outlive the page and its git
 * history. A secret that is no secret (an example) is ignored on its page, in a `gitedit-ignore safety` region or by
 * turning the rule off.
 */
const SECRET_ACTIONS: readonly ProblemAction[] = ['ignore-rule-page', 'disable-rule'];

function secretFindings(pc: PageContext, out: Finding[]): void {
  const text = pc.text;
  for (const p of SECRETS) {
    p.re.lastIndex = 0;
    for (let m = p.re.exec(text); m; m = p.re.exec(text)) {
      if (p.valid && !p.valid(m[0])) continue;
      out.push({
        rule: 'safety/secret',
        from: m.index,
        to: m.index + m[0].length,
        message: `Looks like ${p.kind} (${maskSecret(m[0])}). Once committed, it stays in git history.`,
        actions: SECRET_ACTIONS,
      });
    }
  }
  PRIVATE_KEY.lastIndex = 0;
  for (let m = PRIVATE_KEY.exec(text); m; m = PRIVATE_KEY.exec(text)) {
    // Only a block with key material: documentation placeholders (`...`) are not keys.
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 400);
    if (!/\n[ \t>]*[A-Za-z0-9+/=]{40,}/.test(after)) continue;
    out.push({
      rule: 'safety/secret',
      from: m.index,
      to: m.index + m[0].length,
      message: 'Looks like a private key. Once committed, it stays in git history.',
      actions: SECRET_ACTIONS,
    });
  }
}

export function checkSafety(pc: PageContext): Finding[] {
  const out: Finding[] = [];
  if (pc.enabled('safety/conflict-marker')) conflictFindings(pc, out);
  if (pc.enabled('safety/secret')) secretFindings(pc, out);
  return out;
}
