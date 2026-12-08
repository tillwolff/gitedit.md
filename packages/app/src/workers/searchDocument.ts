import { createSlugger, headingSlugText, headingText, parse, plainText, titleFromDocument, type ParsedDocument, type TitleSource } from '@gitedit/markdown';
import type { FullTextDocument, FullTextHeading } from '@gitedit/search';
import type { Nodes } from 'mdast';

/**
 * A page as the full-text index sees it (FR-SRCH-01, D-32): the plain text of every block (front matter, link
 * targets, HTML tags, Mermaid sources and Markdown syntax dropped; code kept, people search for commands), one block
 * per line, the headings with their github-slugger anchors (so a hit opens the page at its section), front matter
 * `tags`, `status` and `lang` / `language` (which stemmer groups the page's word forms, F36), and the title as the page
 * tree computes it. Shared by the workspace worker and the mock services.
 */
export function searchDocument(
  path: string,
  markdown: string,
  o: { readonly titleSource?: TitleSource; readonly parsed?: ParsedDocument } = {},
): FullTextDocument {
  const doc = o.parsed ?? parse(markdown, { rawSyntax: 'none' });
  const parts: string[] = [];
  const headings: FullTextHeading[] = [];
  const slugger = createSlugger();
  let length = 0;
  const line = (s: string) => {
    const t = s.trim();
    if (!t) return;
    parts.push(t);
    length += t.length + 1;
  };
  const visit = (n: Nodes): void => {
    switch (n.type) {
      case 'yaml':
      case 'definition':
      case 'thematicBreak':
        return;
      case 'heading': {
        const text = headingText(n);
        headings.push({ offset: length, text, anchor: slugger.slug(headingSlugText(n)) });
        line(text);
        return;
      }
      case 'paragraph':
        line(plainText(n).replace(ALERT_MARKER, ''));
        return;
      case 'code':
        // Diagram sources are not prose (the rendered diagram shows its labels; the source is markup around them).
        if (n.lang?.toLowerCase() !== 'mermaid') line(n.value);
        return;
      case 'tableCell':
      case 'math':
        line(plainText(n));
        return;
      case 'html':
        line(htmlText(n.value));
        return;
      default:
        if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
        else if ('value' in n && typeof n.value === 'string') line(n.value);
    }
  };
  visit(doc.mdast);
  const data = doc.frontMatter?.data ?? null;
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  return {
    path,
    title: titleFromDocument(doc, fileName, o.titleSource),
    text: parts.join('\n'),
    headings,
    tags: tagsOf(data?.['tags']),
    status: typeof data?.['status'] === 'string' ? data['status'] : null,
    lang: langOf(data?.['lang']) ?? langOf(data?.['language']),
  };
}

/** Front matter `lang` / `language`: a tag or a list of tags (as Checks reads it, FR-CHECK-14); `null` when unset. */
function langOf(v: unknown): string | string[] | null {
  if (typeof v === 'string') return v.trim() === '' ? null : v.trim();
  if (!Array.isArray(v)) return null;
  const tags = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
  return tags.length > 0 ? tags : null;
}

/** A GitHub alert's marker line (`> [!NOTE]`): syntax, not text. */
const ALERT_MARKER = /^\s*\[!(?:note|tip|important|warning|caution)\][ \t]*\n?/i;

/** Text between HTML tags (`<details><summary>Logs</summary>` → `Logs`), comments dropped. */
function htmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');
}

/** `tags: [a, b]`, a YAML list, or `tags: a, b`. */
function tagsOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string | number => typeof x === 'string' || typeof x === 'number').map(String);
  if (typeof v === 'string')
    return v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  return [];
}
