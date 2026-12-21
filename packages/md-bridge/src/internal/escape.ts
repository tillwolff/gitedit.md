/**
 * Escaping of inserted plain text (printer tiers "escaped splice" and "whole-block reprint"). The goal is that
 * the text re-parses to exactly these characters in its context; validation checks it, so the rules may be
 * conservative (escaping too much only costs a backslash in the inserted text, never in kept bytes).
 */

interface EscapeCtx {
  /** Character before the text in the output (`''` at the start of the content). */
  readonly prev: string;
  /** Character after the text in the output (`''` at the end of the content). */
  readonly next: string;
  /** The text starts at the start of a line (block content start, or after a line break). */
  readonly lineStart: boolean;
  /** Inside a table cell (`|` must be escaped). */
  readonly table: boolean;
  /** Inside an ATX heading, and the text ends the heading content (a trailing `#` run would close it). */
  readonly atxEnd: boolean;
}

const isWs = (c: string): boolean => c === '' || c === ' ' || c === '\t' || c === '\n';
const isAlnum = (c: string): boolean => c !== '' && /[\p{L}\p{N}]/u.test(c);
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;

/** Escapes `text` (no line breaks) for its context. */
export function escapeInline(text: string, ctx: EscapeCtx): string {
  let out = '';
  // Line-start rules apply to the first non-space character of a line.
  let atLineStart = ctx.lineStart;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const p = i > 0 ? text[i - 1]! : ctx.prev;
    const n = i + 1 < text.length ? text[i + 1]! : ctx.next;
    const lineStartHere = atLineStart && (c !== ' ' || i > 3);
    if (atLineStart && c !== ' ' && c !== '\t') atLineStart = false;
    switch (c) {
      case '\\':
        out += n === '' || ASCII_PUNCT.test(n) ? '\\\\' : '\\';
        continue;
      case '`':
      case '[':
      case ']':
      case '$':
        out += '\\' + c;
        continue;
      case '*':
        out += !lineStartHere && isWs(p) && isWs(n) && p !== '' && n !== '' ? c : '\\' + c;
        continue;
      case '_':
        out += isAlnum(p) && isAlnum(n) ? c : '\\' + c;
        continue;
      case '~':
        out += !lineStartHere && isWs(p) && isWs(n) && p !== '' && n !== '' ? c : '\\' + c;
        continue;
      case '<':
        out += '\\<';
        continue;
      case '!':
        // `![` opens an image.
        out += n === '[' ? '\\!' : c;
        continue;
      case '>':
        out += lineStartHere ? '\\>' : c;
        continue;
      case '&':
        out += n === '' || /[A-Za-z#]/.test(n) ? '\\&' : c;
        continue;
      case '|':
        out += ctx.table ? '\\|' : c;
        continue;
      case '#':
        if (lineStartHere) {
          out += '\\#';
          continue;
        }
        if (ctx.atxEnd && /^#+[ \t]*$/.test(text.slice(i)) && (isWs(p) || p === '')) {
          out += '\\#';
          continue;
        }
        out += c;
        continue;
      case '-':
      case '+':
      case '=':
        out += lineStartHere && (isWs(n) || n === c || (c === '-' && n === '-')) ? '\\' + c : c;
        continue;
      default:
        if (lineStartHere && c >= '0' && c <= '9') {
          const m = /^(\d{1,9})([.)])/.exec(text.slice(i));
          if (m) {
            out += m[1] + '\\' + m[2];
            i += m[0].length - 1;
            continue;
          }
        }
        out += c;
    }
  }
  return out;
}

/**
 * Markdown that goes into a table cell, with every `|` written `\|` so that it does not end the cell. Only the pipe
 * (not a backslash escape of the text): the bytes are already Markdown for their place (escaped text, a code span's
 * content, a destination and a title that escaped their own backslashes), and the table gives every backslash that
 * is not before a `|` to the cell's content as written. Doubling backslashes here would change what the cell says:
 * an escaped `\*` would become `\\*` (a backslash, then emphasis) and `` `C:\dir` `` would show two backslashes
 * (FR-EDIT-06).
 */
export function escapeTablePipes(markdown: string): string {
  return markdown.split('|').join('\\|');
}

/** Minimal transformations that are needed even in "raw splice" mode. */
export function rawInline(text: string, table: boolean): string {
  return table ? escapeTablePipes(text) : text;
}

/** `true` when `text` contains characters that may have Markdown meaning. */
export function hasSpecial(text: string): boolean {
  return /[\\`*_[\]<>!#&|~$=+-]|^\s*\d+[.)]/.test(text);
}

/** A link destination as written: `<...>` when it has spaces, controls or unbalanced parentheses. */
export function formatDestination(href: string): string {
  if (href === '') return '<>';
  let depth = 0;
  let balanced = true;
  for (const ch of href) {
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) balanced = false;
    }
  }
  if (depth !== 0) balanced = false;
  // oxlint-disable-next-line no-control-regex -- control characters force the `<...>` form
  if (/[\s<>]/.test(href) || !balanced || /[\u0000-\u001f]/.test(href)) {
    return '<' + escapeEntities(href.replace(/[\\<>]/g, (c) => '\\' + c).replace(/\n/g, '%0A')) + '>';
  }
  // A backslash before punctuation, or at the end (before the closing parenthesis), would escape it.
  return escapeEntities(href.replace(/\\(?=[!-/:-@[-`{-~]|$)/g, '\\\\'));
}

/** A link title in double quotes. */
export function formatTitle(title: string): string {
  return '"' + escapeEntities(title.replace(/[\\"]/g, (c) => '\\' + c)) + '"';
}

/**
 * `&` that starts an entity or character reference (`&amp;`, `&#38;`, `&#x26;`) escaped, so the parser keeps it as
 * written: a link to `a&amp;b.md` stays that file, not `a&b.md`.
 */
function escapeEntities(s: string): string {
  return s.replace(/&(?=#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|[A-Za-z][A-Za-z0-9]{1,31};)/g, '\\&');
}

/** Escapes image alt text / link label text (brackets and backslashes). */
export function escapeBracketText(text: string): string {
  return text.replace(/[\\[\]]/g, (c) => '\\' + c);
}

/** A code span for `content` (backtick fence longer than any run inside, padding when needed). */
export function codeSpan(content: string, table: boolean): string {
  let longest = 0;
  for (const m of content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = '`'.repeat(longest + 1);
  const body = table ? escapeTablePipes(content) : content;
  const pad = /^[ `]|[ `]$/.test(content) && /[^ ]/.test(content) ? ' ' : '';
  return fence + pad + body + pad + fence;
}

/** Inline math (GitHub syntax): `$x$` when safe, else `` $`x`$ ``. */
export function inlineMath(tex: string): string {
  if (/^[^\s$`](?:[^$]*[^\s$\\])?$/.test(tex)) return '$' + tex + '$';
  return backtickMath(tex);
}

/** Inline math in the `` $`x`$ `` form (independent of the neighbouring characters). */
export function backtickMath(tex: string): string {
  let longest = 0;
  for (const m of tex.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = '`'.repeat(longest + 1);
  const pad = /^`|`$/.test(tex) ? ' ' : '';
  return '$' + fence + pad + tex + pad + fence + '$';
}
