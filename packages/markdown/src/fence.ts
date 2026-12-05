import type { Range } from './types';

/**
 * Locates the YAML front matter block exactly like `micromark-extension-frontmatter`: `---` at offset 0 (spaces or
 * tabs may follow), a line ending, and a closing line `---` (spaces or tabs may follow) before the end of the text.
 * `range` ends after the closing fence (without its line ending); `valueRange` is the YAML between the fences.
 *
 * `parse()` only enables the front matter construct when this finds a block: a *failed* attempt of
 * micromark-extension-frontmatter 2.0 (a document that starts with a `---` thematic break and has no closing
 * fence) disables lists and block quotes for the rest of the document, which GitHub renders normally.
 */
export function locateFrontMatter(text: string): { range: Range; valueRange: Range } | null {
  if (!text.startsWith('---')) return null;
  const firstEnd = text.indexOf('\n');
  if (firstEnd < 0 || !/^---[ \t]*$/.test(text.slice(0, firstEnd))) return null;
  let lineStart = firstEnd + 1;
  while (lineStart <= text.length) {
    const nl = text.indexOf('\n', lineStart);
    const lineEnd = nl < 0 ? text.length : nl;
    if (text.startsWith('---', lineStart) && /^---[ \t]*$/.test(text.slice(lineStart, lineEnd))) {
      const valueTo = lineStart === firstEnd + 1 ? lineStart : lineStart - 1;
      return { range: { from: 0, to: lineEnd }, valueRange: { from: firstEnd + 1, to: valueTo } };
    }
    if (nl < 0) return null;
    lineStart = nl + 1;
  }
  return null;
}
