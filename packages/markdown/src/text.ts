import GithubSlugger, { slug as githubSlug } from 'github-slugger';
import type { Heading, Nodes } from 'mdast';

/**
 * Plain text of mdast nodes and GitHub heading slugs (FR-MD-02 heading anchors, FR-MD-10 outline, FR-LINK-03).
 */

export interface PlainTextOptions {
  /** Include image alt text (default `true`; heading slugs and titles use `false`, like GitHub's text content). */
  readonly imageAlt?: boolean;
  /** Include raw HTML source (default `false`: tags are dropped, the text between them is kept). */
  readonly html?: boolean;
}

/**
 * Plain text of a node: text, inline code and math values, (optionally) image alt; inline markup stripped; source
 * text of emoji shortcodes (`:tada:`) kept as written. Soft line endings stay `\n`, hard breaks become `\n`.
 */
export function plainText(node: Nodes | readonly Nodes[], options: PlainTextOptions = {}): string {
  const out: string[] = [];
  const imageAlt = options.imageAlt ?? true;
  const html = options.html ?? false;
  const visit = (n: Nodes): void => {
    switch (n.type) {
      case 'text':
      case 'inlineCode':
      case 'inlineMath':
        out.push(n.value);
        return;
      case 'html':
        if (html) out.push(n.value);
        return;
      case 'image':
      case 'imageReference':
        if (imageAlt && n.alt) out.push(n.alt);
        return;
      case 'break':
        out.push('\n');
        return;
      case 'code':
      case 'math':
        out.push(n.value);
        return;
      default:
        if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
    }
  };
  if (Array.isArray(node)) for (const n of node as readonly Nodes[]) visit(n);
  else visit(node as Nodes);
  return out.join('');
}

/** Heading text for the outline and titles: plain text without image alt and HTML tags, whitespace collapsed. */
export function headingText(heading: Heading): string {
  return plainText(heading, { imageAlt: false }).replace(/\s+/g, ' ').trim();
}

/**
 * The text GitHub slugs: the heading's text content (no image alt, no tags), *not* trimmed, so a heading that
 * starts with an image gets GitHub's leading `-` (`## ![](i.png) Setup` → `-setup`).
 */
export function headingSlugText(heading: Heading): string {
  return plainText(heading, { imageAlt: false });
}

/** One GitHub slug without duplicate tracking (`github-slugger`'s `slug`). */
export function slugify(text: string): string {
  return githubSlug(text);
}

/**
 * Document-wide slugger with GitHub's duplicate suffixes (`-1`, `-2`). Create one per document and feed the
 * headings in source order. Anchors in rendered HTML get the `user-content-` prefix (render's job).
 */
export interface Slugger {
  slug(text: string): string;
  reset(): void;
}

export function createSlugger(): Slugger {
  const s = new GithubSlugger();
  return {
    slug: (text) => s.slug(text),
    reset: () => s.reset(),
  };
}
