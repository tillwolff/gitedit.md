import { pageStructure, parseWithinLimits, type MarkdownRefusal, type PageStructure, type ParsedDocument, type TitleSource } from '@gitedit/markdown';
import type { RelPath } from '@gitedit/platform';
import type { FullTextDocument } from '@gitedit/search';
import { searchDocument } from './searchDocument';

/**
 * The parse worker's logic (R3-15, #186): whole pages parsed where a page that takes the parser too long can be ended
 * (`parseGuard.ts` ends the worker past `markdownTimeLimitMs`), held to the length and nesting limits of
 * `@gitedit/markdown`. Kept free of the worker global, so the guard runs it in-process too (tests, and a browser that
 * cannot start the worker).
 */

/** What the workspace worker's indexes take of a page (links, headings, full text). */
export interface ParseIndexRequest {
  readonly text: string;
  /**
   * Keep this parse for the next request of the same page (an open page, written every few seconds while the user
   * types): only the blocks around a change are parsed again. {@link ParseCore.forget} drops it.
   */
  readonly keep?: RelPath;
  /** The page's full-text document as well (FR-SRCH-01): its path and the tree's title source. */
  readonly search?: { readonly path: RelPath; readonly titleSource?: TitleSource };
}

export interface ParseIndexResult extends PageStructure {
  readonly search: FullTextDocument | null;
}

/** A request to the parse worker. `forget` has no answer. */
export type ParseMessage =
  | { readonly id: number; readonly op: 'check'; readonly text: string }
  | { readonly id: number; readonly op: 'index'; readonly request: ParseIndexRequest }
  | { readonly op: 'forget'; readonly path: RelPath };

/** The worker's answers: `ready` once it runs, then one answer per request. */
export type ParseReply =
  | { readonly ready: true }
  | { readonly id: number; readonly value: ParseIndexResult | null }
  | { readonly id: number; readonly refusal: MarkdownRefusal };

export interface ParseCore {
  /** `null` when the page may be parsed: within the length and nesting limits, and the parser did not throw. */
  check(text: string): MarkdownRefusal | null;
  index(request: ParseIndexRequest): { readonly value: ParseIndexResult } | { readonly refusal: MarkdownRefusal };
  forget(path: RelPath): void;
  /** Answers one message (`null` for `forget`). */
  handle(message: ParseMessage): ParseReply | null;
}

export function createParseCore(): ParseCore {
  const kept = new Map<RelPath, ParsedDocument>();
  const core: ParseCore = {
    check(text) {
      const r = parseWithinLimits(text);
      return 'refusal' in r ? r.refusal : null;
    },
    index(request) {
      const previous = request.keep !== undefined ? kept.get(request.keep) : undefined;
      // Dropped first: a page that is refused (or ends the worker) is parsed whole the next time.
      if (request.keep !== undefined) kept.delete(request.keep);
      const r = parseWithinLimits(request.text, previous);
      if ('refusal' in r) return r;
      if (request.keep !== undefined) kept.set(request.keep, r.doc);
      const s = request.search;
      const search = s ? searchDocument(s.path, request.text, { parsed: r.doc, ...(s.titleSource ? { titleSource: s.titleSource } : {}) }) : null;
      return { value: { ...pageStructure(r.doc), search } };
    },
    forget(path) {
      kept.delete(path);
    },
    handle(message) {
      switch (message.op) {
        case 'forget':
          core.forget(message.path);
          return null;
        case 'check': {
          const refusal = core.check(message.text);
          return refusal ? { id: message.id, refusal } : { id: message.id, value: null };
        }
        case 'index': {
          const r = core.index(message.request);
          return 'refusal' in r ? { id: message.id, refusal: r.refusal } : { id: message.id, value: r.value };
        }
      }
    },
  };
  return core;
}
