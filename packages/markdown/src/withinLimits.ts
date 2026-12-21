import type { Nodes } from 'mdast';
import { diffToEdit } from '@gitedit/text';
import { titleFromDocument } from './frontmatter';
import { reparse } from './incremental';
import { MAX_MARKDOWN_DEPTH, markdownSizeRefusal, type MarkdownRefusal } from './limits';
import { parse } from './parse';
import { buildSourceMap, type SourceMap } from './sourcemap';
import type { ParsedDocument, Range } from './types';

/**
 * A page parsed within the limits of `limits.ts` (R3-15, #186). Kept apart from them: the limits and their messages
 * are read on threads that never parse a page (the main thread, before the parse worker answers), and must not bring
 * the parser along.
 */

/** The deepest level of nested nodes below `root` (`root` alone: 1), without calling itself. */
export function markdownDepth(root: Nodes): number {
  let max = 0;
  const stack: [Nodes, number][] = [[root, 1]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (depth > max) max = depth;
    if ('children' in node) for (const c of node.children as Nodes[]) stack.push([c, depth + 1]);
  }
  return max;
}

/**
 * Parses `text` and holds it to the limits that do not need a clock (length, nesting); a parser exception becomes an
 * `error` refusal. The time limit is the caller's: it runs this in a worker it can end.
 */
export function parseWithinLimits(text: string, previous?: ParsedDocument): { readonly doc: ParsedDocument } | { readonly refusal: MarkdownRefusal } {
  const size = markdownSizeRefusal(text);
  if (size) return { refusal: size };
  let doc: ParsedDocument;
  try {
    doc = previous ? reparse(previous, diffToEdit(previous.text, text), text, { rawSyntax: 'none' }).doc : parse(text, { rawSyntax: 'none' });
  } catch (err) {
    return { refusal: { kind: 'error', message: err instanceof Error ? err.message : String(err) } };
  }
  if (markdownDepth(doc.mdast) > MAX_MARKDOWN_DEPTH) return { refusal: { kind: 'depth', limit: MAX_MARKDOWN_DEPTH } };
  return { doc };
}

/**
 * What the workspace needs of a page for its indexes and its page edits (link rewrites, title changes): the source
 * map and the content of the first top-level heading of level 1 (`# Title`, the title a rename rewrites).
 */
export interface PageStructure {
  readonly map: SourceMap;
  readonly title: Range | null;
  /**
   * The page's title as text without the file name (FR-TREE-03): front matter `title`, else the first top-level H1;
   * `null` when it has neither. Lets a thread that must not parse the page name it (`markdownTitle`).
   */
  readonly name: string | null;
}

/** {@link PageStructure} of a parsed page. */
export function pageStructure(doc: ParsedDocument): PageStructure {
  return { map: buildSourceMap(doc), title: firstTitleRange(doc), name: titleFromDocument(doc, '') || null };
}

/** The content of the first top-level `# heading` that has content. */
function firstTitleRange(doc: ParsedDocument): Range | null {
  for (const node of doc.mdast.children) {
    if (node.type !== 'heading' || node.depth !== 1 || node.children.length === 0) continue;
    const from = node.children[0]!.position?.start.offset;
    const to = node.children[node.children.length - 1]!.position?.end.offset;
    if (from === undefined || to === undefined) continue;
    return { from, to };
  }
  return null;
}
