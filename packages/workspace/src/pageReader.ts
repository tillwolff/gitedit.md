import { markdownRefusalError, pageStructure, parseWithinLimits, type PageStructure } from '@gitedit/markdown';
import type { RelPath } from '@gitedit/platform';

/**
 * Reads the structure of whole pages for the link index and page edits (link rewrites, title changes; R3-15, #186).
 * The app hands in a reader over a worker of its own that is ended when one page takes longer than the parser's time
 * limit (`@gitedit/app`'s parse guard), so no page somebody pushed holds up the workspace worker (the page tree, quick
 * open, search). Rejects `PARSE_ERROR` with `details.refusal` (`markdownRefusalOf`) for a page past a limit.
 */
export interface PageReader {
  read(text: string, path?: RelPath): Promise<PageStructure>;
}

/**
 * Reads in the calling thread: the length and nesting limits apply, the time limit does not (tests, tools, and the
 * default of `openWorkspace` without a reader).
 */
export function localPageReader(): PageReader {
  return {
    async read(text, path) {
      const r = parseWithinLimits(text);
      if ('refusal' in r) throw markdownRefusalError(r.refusal, path);
      return pageStructure(r.doc);
    },
  };
}
