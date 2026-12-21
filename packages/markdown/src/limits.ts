import { GitEditError } from '@gitedit/platform';

/**
 * What one page may cost the Markdown parser (R3-15, #186).
 *
 * micromark's time for some shapes of text grows with the square of their length or faster (8,000 times `]`: 5 s;
 * 10,000 nested list markers: minutes), and no list of such shapes can be complete for a parser we do not control.
 * So every reader of a whole page that must stay responsive (the indexes in the workspace worker, the page view and the
 * editor on the main thread, the diffs in the markdown worker) has the page parsed first in a worker of its own that
 * is ended when the page takes longer than {@link markdownTimeLimitMs} (`@gitedit/app`'s parse guard;
 * `parseWithinLimits` in `withinLimits.ts`). These limits are what that worker holds a page to; a page past one is
 * left out of the indexes and shown as its Markdown source.
 */

/** Characters of a page the parser reads at most: 4 Mi (a real page has a few thousand; a megabyte takes about 3 s). */
export const MAX_MARKDOWN_CHARS = 4 * 1024 * 1024;

/**
 * Levels of nested Markdown nodes a page may have (quotes, lists, list items, emphasis, ...). Every consumer of the
 * tree (the renderer, the editor, the indexes) walks it by calling itself for every level; thousands of levels use up
 * the stack. A real page has fewer than 20.
 */
export const MAX_MARKDOWN_DEPTH = 128;

/** The time a page may take with any length: a cold worker's first parse. */
export const MARKDOWN_TIME_BASE_MS = 2000;

/**
 * The time a page may take for each 1,024 characters on top of {@link MARKDOWN_TIME_BASE_MS}: about three times
 * what a real page takes (a page of headings, lists, tables, code and math: 3 ms per KB).
 */
export const MARKDOWN_TIME_PER_KB_MS = 10;

/** The time limit for parsing a page of `chars` characters (2 s for a short page, 12 s for a megabyte). */
export function markdownTimeLimitMs(chars: number): number {
  return MARKDOWN_TIME_BASE_MS + Math.ceil((Math.max(0, chars) / 1024) * MARKDOWN_TIME_PER_KB_MS);
}

/** Why a page is not parsed where it must not hold anything up. */
export type MarkdownRefusal =
  | { readonly kind: 'size'; readonly chars: number; readonly limit: number }
  | { readonly kind: 'time'; readonly limitMs: number }
  | { readonly kind: 'depth'; readonly limit: number }
  /** The parser threw (it runs out of stack on thousands of nested quotes) or its worker ended. */
  | { readonly kind: 'error'; readonly message: string };

/** One sentence for people: why the page shows as its Markdown source (or is not found by search). */
export function markdownRefusalMessage(r: MarkdownRefusal): string {
  switch (r.kind) {
    case 'size':
      return `The page is longer than ${Math.round(r.limit / 1024 / 1024)} million characters, more than GitEdit.md reads as Markdown.`;
    case 'time':
      return `Reading its Markdown took longer than ${Math.round(r.limitMs / 1000)} seconds.`;
    case 'depth':
      return `Its Markdown is nested more than ${r.limit} levels deep.`;
    case 'error':
      return 'GitEdit.md cannot read its Markdown.';
  }
}

/** The refusal of a page that is too long for the parser, before it is parsed; `null` when it may be parsed. */
export function markdownSizeRefusal(text: string): MarkdownRefusal | null {
  return text.length > MAX_MARKDOWN_CHARS ? { kind: 'size', chars: text.length, limit: MAX_MARKDOWN_CHARS } : null;
}

/**
 * The error of a page past a limit: `PARSE_ERROR` with the refusal in `details.refusal` (structured-cloneable, so it
 * crosses the workers' RPC) and the page's path when known.
 */
export function markdownRefusalError(refusal: MarkdownRefusal, path?: string): GitEditError {
  return new GitEditError('PARSE_ERROR', `${path ? `"${path}" is not read as Markdown. ` : ''}${markdownRefusalMessage(refusal)}`, {
    details: { refusal, ...(path !== undefined ? { path } : {}) },
  });
}

/** The refusal an error of {@link markdownRefusalError} carries (also after crossing a worker); `null` for any other error. */
export function markdownRefusalOf(err: unknown): MarkdownRefusal | null {
  if (!GitEditError.is(err) || err.code !== 'PARSE_ERROR') return null;
  const r = (err.details as { refusal?: unknown } | undefined)?.refusal;
  return r && typeof r === 'object' && typeof (r as { kind?: unknown }).kind === 'string' ? (r as MarkdownRefusal) : null;
}
