import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';
import { frontmatterFromMarkdown, frontmatterToMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import type { Extension as MicromarkExtension } from 'micromark-util-types';
import type { Extension as FromMarkdownExtension } from 'mdast-util-from-markdown';
import type { Options as ToMarkdownExtension } from 'mdast-util-to-markdown';
import { locateFrontMatter } from './fence';
import { githubMath } from './math/syntax';
import { githubMathFromMarkdown, githubMathToMarkdown } from './math/mdast';
import { syntaxFromMarkdown } from './syntax';
import { taskListGuardFromMarkdown } from './tasklist';

/**
 * The ONE shared Markdown extension set (D-06). Editor, renderer, diff, link index and search all parse with
 * exactly these extensions, so offsets and node kinds agree everywhere.
 *
 * Current set:
 * - GFM (tables, footnotes, task lists, strikethrough, autolink literals),
 * - YAML front matter (`---` fences at offset 0 only),
 * - `micromark-extension-github-math` (`./math`): GitHub's delimiter rules (IMPLEMENTATION 3.5). Node types are
 *   mdast-util-math's `inlineMath` / `math`; the delimiter form is in `data.math`.
 * - syntax capture (`./syntax`): exact destination/title/label sub-ranges in `data.syntax` of links, images,
 *   references and definitions (relative offsets).
 *
 * Bump {@link PARSER_VERSION} whenever this set or any transform changes: it is part of every cache key.
 * - `md-1`: skeleton (remark-math placeholder).
 * - `md-2`: GitHub math, `data.syntax`, `data.math`, position quirk normalization, raw-syntax ranges.
 * - `md-3`: task checks outside a list item's first paragraph stay text (`./tasklist`); alert markers must be alone
 *   on their line.
 * - `md-4`: literal autolinks are located by a search of their own instead of a regular expression (no error for a
 *   long one; a place after an escaped backslash is exact); front matter is read by `./yaml` (the line of a key
 *   written twice is the key's own; more than 100 aliases are an error) (R3-14).
 */
export const PARSER_VERSION = 'md-4';

export interface MarkdownExtensionSet {
  readonly micromark: MicromarkExtension[];
  readonly fromMarkdown: (FromMarkdownExtension | FromMarkdownExtension[])[];
  readonly toMarkdown: ToMarkdownExtension[];
}

let cached: MarkdownExtensionSet | undefined;
let cachedFragment: MarkdownExtensionSet | undefined;

/**
 * The shared extension set. To parse a whole document yourself, prefer {@link markdownExtensionsFor} (or just
 * `parse()` / `parseTree()`): micromark-extension-frontmatter 2.0 has a bug where a *failed* front matter attempt
 * (a document starting with a `---` thematic break and no closing fence) disables lists and block quotes for the
 * rest of the document.
 */
export function markdownExtensions(): MarkdownExtensionSet {
  if (!cached) {
    cached = {
      micromark: [gfm(), frontmatter(['yaml']), githubMath()],
      fromMarkdown: [gfmFromMarkdown(), taskListGuardFromMarkdown(), frontmatterFromMarkdown(['yaml']), githubMathFromMarkdown(), syntaxFromMarkdown()],
      toMarkdown: [gfmToMarkdown(), frontmatterToMarkdown(['yaml']), githubMathToMarkdown()],
    };
  }
  return cached;
}

/** The extension set for parsing the whole document `text` (front matter only when a complete block exists). */
export function markdownExtensionsFor(text: string): MarkdownExtensionSet {
  return locateFrontMatter(text) !== null ? markdownExtensions() : fragmentExtensions();
}

/**
 * The same set without front matter, for parsing a slice that does not start at offset 0 (incremental block
 * windows): a `---` line in the middle of a document is a thematic break or setext underline, never front matter.
 */
export function fragmentExtensions(): MarkdownExtensionSet {
  if (!cachedFragment) {
    cachedFragment = {
      micromark: [gfm(), githubMath()],
      fromMarkdown: [gfmFromMarkdown(), taskListGuardFromMarkdown(), githubMathFromMarkdown(), syntaxFromMarkdown()],
      toMarkdown: [gfmToMarkdown(), githubMathToMarkdown()],
    };
  }
  return cachedFragment;
}
