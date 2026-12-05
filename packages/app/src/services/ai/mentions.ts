import { basename, dirname } from '@gitedit/platform';
import { parseTree } from '@gitedit/markdown';
import type { AiMention, AiMentionCandidate, RepoPath } from '../types';

/**
 * Mentions in the chat's message box (FR-AI-44): `@` and `#` offer the sections of the page on screen by their headings
 * and the files the chat may read; what is chosen goes with the message. Pure helpers: the sections of a page, the
 * ranking of what is offered, `@path` tokens typed by hand, and the labels of the context tags.
 */

/** A section of a page: its heading and the text up to the next heading of the same or a higher level. */
export interface PageSection {
  readonly heading: string;
  /** 1 to 6. */
  readonly level: number;
  /** 1-based line of the heading. */
  readonly line: number;
  /** UTF-16 offsets of the section in the page text (heading included). */
  readonly from: number;
  readonly to: number;
  /** The headings of the sections it is in, outermost first (`Changelog`, `1.1.0` for a `### Fixed` below them). */
  readonly parents: readonly string[];
  /** A hash of its own text, from its heading to the next heading of any level: tells headings with the same text apart. */
  readonly hash: string;
}

interface MdNode {
  readonly type: string;
  readonly depth?: number;
  readonly value?: unknown;
  readonly children?: readonly MdNode[];
  readonly position?: { readonly start: { readonly line: number; readonly offset?: number } };
}

function plainText(node: MdNode): string {
  if (typeof node.value === 'string' && (node.type === 'text' || node.type === 'inlineCode')) return node.value;
  return (node.children ?? []).map(plainText).join('');
}

/** The sections of a page, in order (headings inside lists or quotes count too). */
export function pageSections(text: string): PageSection[] {
  const headings: { heading: string; level: number; line: number; from: number }[] = [];
  const visit = (node: MdNode) => {
    if (node.type === 'heading') {
      const heading = plainText(node).replace(/\s+/g, ' ').trim();
      const from = node.position?.start.offset;
      if (heading && from !== undefined) headings.push({ heading, level: node.depth ?? 1, line: node.position?.start.line ?? 1, from });
      return;
    }
    for (const c of node.children ?? []) visit(c);
  };
  try {
    visit(parseTree(text, true) as unknown as MdNode);
  } catch {
    return [];
  }
  const open: { readonly heading: string; readonly level: number }[] = [];
  return headings.map((h, i) => {
    const next = headings.slice(i + 1).find((n) => n.level <= h.level);
    while (open.length && open.at(-1)!.level >= h.level) open.pop();
    const parents = open.map((o) => o.heading);
    open.push(h);
    return { ...h, to: next ? next.from : text.length, parents, hash: textHash(text.slice(h.from, headings[i + 1]?.from ?? text.length)) };
  });
}

/** FNV-1a (32-bit) of the UTF-16 code units, as 8 hex digits: enough to tell the few same-named sections of a page apart. */
function textHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** What a section mention keeps of the section it names, to find it again in the page as it is now. */
export type SectionTarget = Pick<AiMention, 'line' | 'occurrence' | 'twins' | 'parents' | 'hash'> & { readonly heading: string };

/**
 * The section a mention names among the headings with its text. Of two or more: the `occurrence`-th, while it is still
 * on `line` below the same headings and the page has as many of them as when it was chosen (`twins`): nothing moved,
 * and its own text may have changed (the user wrote in it) while another one still has the text it had. Else it keeps
 * those below the same headings as it was, then those with its own text, as long as any are left: both hold when
 * another one is added or removed above it, unlike its line and its index. Of those: the one on `line`, unless that is
 * another one than the `occurrence`-th (the line having shifted onto a twin); else the `occurrence`-th; else the one
 * nearest `line` (the first without a line). The index counts only while the page has as many of them.
 */
export function findSection(sections: readonly PageSection[], target: SectionTarget): PageSection | null {
  const twins = sections.filter((s) => s.heading === target.heading);
  if (twins.length <= 1) return twins[0] ?? null;
  const { line, occurrence, parents, hash } = target;
  const below = (s: PageSection) => !parents || (s.parents.length === parents.length && s.parents.every((p, i) => p === parents[i]));
  const counted = occurrence !== undefined && (target.twins === undefined || target.twins === twins.length) ? twins[occurrence] : undefined;
  if (counted && counted.line === line && below(counted)) return counted;
  let pool = twins;
  const narrow = (keep: (s: PageSection) => boolean) => {
    const kept = pool.filter(keep);
    if (kept.length) pool = kept;
  };
  if (parents) narrow(below);
  if (hash) narrow((s) => s.hash === hash);
  const nth = counted && pool.includes(counted) ? counted : undefined;
  const onLine = pool.find((s) => s.line === line);
  if (onLine && (!nth || onLine === nth)) return onLine;
  if (nth) return nth;
  let best = pool[0]!;
  if (line !== undefined) for (const s of pool) if (Math.abs(s.line - line) < Math.abs(best.line - line)) best = s;
  return best;
}

/**
 * How well `query` names a candidate; `null` when it does not. Exact and prefix matches of the label first, then of the
 * file name, words that start with the query, the query anywhere, and last its letters in order (fuzzy, as in quick
 * open). Case-insensitive.
 */
export function mentionScore(c: Pick<AiMentionCandidate, 'label' | 'path' | 'kind'>, query: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const label = c.label.toLowerCase();
  const path = c.kind === 'section' ? '' : c.path.toLowerCase();
  const name = c.kind === 'section' ? label : basename(c.path).toLowerCase();
  if (label === q || name === q) return 1000;
  if (label.startsWith(q)) return 900 - label.length / 100;
  if (name.startsWith(q)) return 850 - name.length / 100;
  const words = (s: string) => s.split(/[\s/._-]+/).filter(Boolean);
  if (words(label).some((w) => w.startsWith(q)) || words(path).some((w) => w.startsWith(q))) return 700;
  if (label.includes(q)) return 600;
  if (path.includes(q)) return 500;
  // The query's letters in order; fewer gaps score higher.
  const hay = c.kind === 'section' ? label : path;
  let at = -1;
  let gaps = 0;
  for (const ch of q) {
    if (ch === ' ') continue;
    const next = hay.indexOf(ch, at + 1);
    if (next < 0) return null;
    if (at >= 0 && next > at + 1) gaps++;
    at = next;
  }
  return 300 - gaps * 10 - hay.length / 100;
}

/** The best `limit` candidates for `query`, in rank order (ties keep the given order). */
export function rankMentions<T extends Pick<AiMentionCandidate, 'label' | 'path' | 'kind'>>(candidates: readonly T[], query: string, limit: number): T[] {
  const scored: { c: T; score: number; i: number }[] = [];
  candidates.forEach((c, i) => {
    const score = mentionScore(c, query);
    if (score !== null) scored.push({ c, score, i });
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.slice(0, limit).map((s) => s.c);
}

/**
 * `@path` tokens typed by hand (not chosen from the list): `@` at the start or after a space or an opening bracket,
 * up to the next space; a trailing full stop, comma, colon, semicolon, question or exclamation mark or closing bracket
 * is not part of the path.
 */
export function typedMentionPaths(text: string): { readonly token: string; readonly path: string }[] {
  const out: { token: string; path: string }[] = [];
  for (const m of text.matchAll(/(^|[\s([{])@([^\s@]+)/g)) {
    const path = m[2]!.replace(/[.,:;!?)\]}]+$/, '');
    if (path && !out.some((o) => o.path === path)) out.push({ token: `@${path}`, path });
  }
  return out;
}

/**
 * What may follow a chosen mention: the end, or a character that does not go on with a path or heading (a space, the
 * punctuation {@link typedMentionPaths} leaves out, an apostrophe or quote, `。` or `、`). A letter, digit, `_`, `-`, `/`
 * or `\` makes it the start of a longer name.
 */
const MENTION_END = /^(?:$|[^\p{L}\p{N}\p{M}_\-/\\])/u;
/**
 * Letters of scripts written without spaces between words (Chinese, Japanese, Korean): one right after a mention is the
 * next word (`@docs/deploy.md的步骤`), except after a folder, where it goes on with a path inside it.
 */
const CJK_LETTER = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/**
 * What may come before a mention: the start, a space or an opening bracket (as {@link typedMentionPaths}), or an
 * opening quote or CJK bracket (`"@docs/deploy.md"`, `「#Install」`).
 */
const MENTION_START = /[\s"'\p{Ps}\p{Pi}\p{Pf}]/u;

/**
 * The chosen mentions whose token is in `text` as a whole mention: after the start, a space, an opening bracket or a
 * quote, and before the end, a space, trailing punctuation or CJK text, and not where a longer chosen token starts with
 * it (`@docs/guides/` in `@docs/guides/deploy.md`, `#Install` in `#Install on Windows`).
 */
export function mentionsInText<T extends { readonly token: string }>(text: string, chosen: readonly T[]): T[] {
  const ends = (token: string, next: string) => MENTION_END.test(next) || (CJK_LETTER.test(next) && !token.endsWith('/'));
  const whole = (token: string, at: number) =>
    text.startsWith(token, at) && (at === 0 || MENTION_START.test(text[at - 1]!)) && ends(token, text.slice(at + token.length, at + token.length + 1));
  const present = (token: string) => {
    for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
      if (!whole(token, at)) continue;
      if (chosen.some((o) => o.token.length > token.length && o.token.startsWith(token) && whole(o.token, at))) continue;
      return true;
    }
    return false;
  };
  return chosen.filter((m) => m.token !== '' && present(m.token));
}

/** The trigger and query being typed at `caret`: `@dep` or `#inst` right before the caret, with where it starts. */
export function mentionAt(text: string, caret: number): { readonly trigger: '@' | '#'; readonly query: string; readonly start: number } | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s([{])([@#])([^\s@#]*)$/.exec(before);
  if (!m) return null;
  const start = caret - m[3]!.length - 1;
  return { trigger: m[2] as '@' | '#', query: m[3]!, start };
}

/** The tag label of a range of a page, as code editors show it: `deploy.md:12–14` (`deploy.md:12` on one line). */
export function rangeLabel(path: RepoPath, startLine: number, endLine: number): string {
  return `${basename(path)}:${startLine === endLine ? startLine : `${startLine}–${endLine}`}`;
}

/** A path's folder as a candidate detail: `docs/guides/` (`null` at the repository root). */
export function folderDetail(path: RepoPath): string | null {
  const dir = dirname(path);
  return dir ? `${dir}/` : null;
}

/** A short single-line preview of text for a tag's hint. */
export function previewOf(text: string, max = 280): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
