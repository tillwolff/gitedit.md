import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import type { Definition, Heading, Image, ImageReference, Link, LinkReference, Nodes } from 'mdast';
import type { LinkSyntaxData } from './syntax';
import { createSlugger, headingSlugText, headingText } from './text';
import type { ParsedDocument, Range } from './types';

/**
 * Per-file source maps (IMPLEMENTATION 3.8 "Link index and link maintenance"). mdast does not give destination
 * sub-ranges; the parser records them from the micromark tokens (`data.syntax`, see `./syntax`), HTML attributes
 * and autolinks are re-scanned from the node's source slice. The link index, the link rewriter (destination
 * splices only), the renderer (link classification) and the outline all consume this.
 *
 * Invariants:
 * - Every range is an offset into `doc.text`. `destRange` covers exactly the destination characters, *excluding*
 *   angle brackets (they are reported by `angle`), so a rewrite splices `destRange` and keeps the author's style
 *   (`%20` vs spaces, `./`, `#anchor`, `?query`, titles).
 * - `dest` is the destination as written (not URL-decoded). `decodedDest` is escape-, entity- and percent-decoded.
 * - Headings carry the plain text used for slugs (source text, before emoji substitution, like GitHub) and the
 *   slug with GitHub's duplicate suffixes (`-1`, `-2`).
 * - Position-less nodes (autolink literals) are recovered by `parse()` (position normalization).
 * - Entries are in document order.
 */

export type LinkKind = 'inline' | 'reference' | 'collapsed' | 'shortcut' | 'autolink' | 'literal' | 'html';

export interface LinkRef {
  readonly kind: LinkKind;
  /** `true` for images (`![...]`, `<img src>`, `<source srcset>`). */
  readonly image: boolean;
  /** Whole construct (for `html`: the attribute value's tag). */
  readonly range: Range;
  /** Link text / alt text (source range inside the brackets, may be empty); `null` for HTML. */
  readonly textRange: Range | null;
  /** Destination as written; `null` for reference-style links (see `label`). */
  readonly dest: string | null;
  readonly decodedDest: string | null;
  readonly destRange: Range | null;
  /** Destination written as `<...>` (also `true` for `<https://…>` autolinks). */
  readonly angle: boolean;
  /** Title text without its quotes or parentheses. */
  readonly titleRange: Range | null;
  /** Normalized reference label for reference-style links (matches {@link DefinitionRef.normalizedLabel}). */
  readonly label?: string;
  /** Reference-style links: source range of the label (the second brackets for full references, else the text). */
  readonly labelRange?: Range;
  /** For `html`: the attribute (`href`, `src`, or one `srcset` candidate URL). */
  readonly htmlAttribute?: 'href' | 'src' | 'srcset';
}

export interface DefinitionRef {
  readonly label: string;
  /** Case-folded, whitespace-collapsed label used for matching. */
  readonly normalizedLabel: string;
  readonly range: Range;
  readonly dest: string;
  readonly decodedDest: string;
  readonly destRange: Range;
  readonly angle: boolean;
  readonly titleRange: Range | null;
  /** Source range of the label inside `[` `]`. */
  readonly labelRange: Range | null;
}

export interface HeadingRef {
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6;
  /** Plain text (inline markup stripped, source text before emoji substitution), whitespace collapsed. */
  readonly text: string;
  /** GitHub slug including duplicate suffix. Anchors in the DOM get the `user-content-` prefix. */
  readonly slug: string;
  readonly range: Range;
  readonly contentRange: Range;
}

export interface FootnoteRef {
  /** Label as written (`[^Label]` → `Label`). */
  readonly label: string;
  /** Normalized identifier used for matching references to definitions. */
  readonly identifier: string;
  readonly range: Range;
  readonly definition: boolean;
}

export interface SourceMap {
  readonly links: readonly LinkRef[];
  readonly definitions: readonly DefinitionRef[];
  readonly headings: readonly HeadingRef[];
  /** `[^label]` references and definitions. */
  readonly footnotes: readonly FootnoteRef[];
}

/** Builds the source map of a parsed document. Cost target: about 3 ms per 8 KB page. */
export function buildSourceMap(doc: ParsedDocument): SourceMap {
  const links: LinkRef[] = [];
  const definitions: DefinitionRef[] = [];
  const headings: HeadingRef[] = [];
  const footnotes: FootnoteRef[] = [];
  const slugger = createSlugger();
  const text = doc.text;
  const visit = (node: Nodes): void => {
    switch (node.type) {
      case 'link':
      case 'image':
        links.push(resourceLink(text, node));
        break;
      case 'linkReference':
      case 'imageReference':
        links.push(referenceLink(text, node));
        break;
      case 'definition': {
        const d = definitionRef(text, node);
        if (d) definitions.push(d);
        break;
      }
      case 'html':
        htmlLinks(text, node, links);
        return;
      case 'heading': {
        const h = headingRef(text, node, slugger.slug(headingSlugText(node)));
        if (h) headings.push(h);
        break;
      }
      case 'footnoteReference':
      case 'footnoteDefinition': {
        const r = range(node);
        if (r) footnotes.push({ label: node.label ?? node.identifier, identifier: node.identifier, range: r, definition: node.type === 'footnoteDefinition' });
        break;
      }
      default:
        break;
    }
    if ('children' in node) for (const c of node.children as Nodes[]) visit(c);
  };
  visit(doc.mdast);
  return { links, definitions, headings, footnotes };
}

/** Headings only (cheaper; used by the outline and quick open). */
export function extractHeadings(doc: ParsedDocument): HeadingRef[] {
  const out: HeadingRef[] = [];
  const slugger = createSlugger();
  const visit = (node: Nodes): void => {
    if (node.type === 'heading') {
      const h = headingRef(doc.text, node, slugger.slug(headingSlugText(node)));
      if (h) out.push(h);
      return;
    }
    if (node.type === 'paragraph' || node.type === 'code' || node.type === 'html' || node.type === 'table') return;
    if ('children' in node) for (const c of node.children as Nodes[]) visit(c);
  };
  visit(doc.mdast);
  return out;
}

/** CommonMark label normalization (case fold + collapse whitespace), shared by definitions and references. */
export function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase().toUpperCase();
}

/** Percent-decodes valid `%XX` UTF-8 sequences; malformed ones are kept as written. */
export function percentDecode(value: string): string {
  if (value.indexOf('%') < 0) return value;
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** Decodes HTML character references (`&amp;`, `&#32;`, `&#x20;`) like a browser reading an attribute value. */
export function decodeCharacterReferences(value: string): string {
  if (value.indexOf('&') < 0) return value;
  return value.replace(/&(#[xX][0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g, (all, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
      return code === 0 ? '�' : String.fromCodePoint(code);
    }
    const decoded = decodeNamedCharacterReference(ref);
    return decoded === false ? all : decoded;
  });
}

function range(node: Nodes): Range | null {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  return from === undefined || to === undefined ? null : { from, to };
}

const abs = (base: number, rel: readonly [number, number] | undefined): Range | null => (rel ? { from: base + rel[0], to: base + rel[1] } : null);

function syntaxOf(node: { data?: { syntax?: LinkSyntaxData } }): LinkSyntaxData | undefined {
  return node.data?.syntax;
}

function resourceLink(text: string, node: Link | Image): LinkRef {
  const r = range(node) ?? { from: 0, to: 0 };
  const syntax = syntaxOf(node);
  const image = node.type === 'image';
  if (syntax && (syntax.dest || syntax.resource)) {
    const destRange = abs(r.from, syntax.dest) ?? { from: r.from + syntax.resource![0] + 1, to: r.from + syntax.resource![0] + 1 };
    return {
      kind: 'inline',
      image,
      range: r,
      textRange: abs(r.from, syntax.text),
      dest: text.slice(destRange.from, destRange.to),
      decodedDest: percentDecode(node.url),
      destRange,
      angle: syntax.angle ?? false,
      titleRange: abs(r.from, syntax.title),
    };
  }
  // Autolink `<https://…>` / `<a@b.c>` or GFM literal (`www.x.com`, `https://x`, `a@b.c`).
  const angle = text[r.from] === '<' && text[r.to - 1] === '>';
  const destRange = angle ? { from: r.from + 1, to: r.to - 1 } : r;
  return {
    kind: angle ? 'autolink' : 'literal',
    image,
    range: r,
    textRange: destRange,
    dest: text.slice(destRange.from, destRange.to),
    decodedDest: percentDecode(node.url),
    destRange,
    angle,
    titleRange: null,
  };
}

function referenceLink(text: string, node: LinkReference | ImageReference): LinkRef {
  const r = range(node) ?? { from: 0, to: 0 };
  const syntax = syntaxOf(node);
  const textRange = abs(r.from, syntax?.text);
  const kind: LinkKind = node.referenceType === 'full' ? 'reference' : node.referenceType === 'collapsed' ? 'collapsed' : 'shortcut';
  const labelRange = node.referenceType === 'full' ? abs(r.from, syntax?.ref) : textRange;
  const label = normalizeLabel(labelRange ? text.slice(labelRange.from, labelRange.to) : (node.label ?? node.identifier));
  const out: LinkRef = {
    kind,
    image: node.type === 'imageReference',
    range: r,
    textRange,
    dest: null,
    decodedDest: null,
    destRange: null,
    angle: false,
    titleRange: null,
    label,
  };
  return labelRange ? { ...out, labelRange } : out;
}

function definitionRef(text: string, node: Definition): DefinitionRef | null {
  const r = range(node);
  if (!r) return null;
  const syntax = syntaxOf(node);
  const destRange = abs(r.from, syntax?.dest) ?? { from: r.to, to: r.to };
  const labelRange = abs(r.from, syntax?.label);
  const label = labelRange ? text.slice(labelRange.from, labelRange.to) : (node.label ?? node.identifier);
  return {
    label,
    normalizedLabel: normalizeLabel(label),
    range: r,
    dest: text.slice(destRange.from, destRange.to),
    decodedDest: percentDecode(node.url),
    destRange,
    angle: syntax?.angle ?? false,
    titleRange: abs(r.from, syntax?.title),
    labelRange,
  };
}

function headingRef(text: string, node: Heading, slug: string): HeadingRef | null {
  const r = range(node);
  if (!r) return null;
  const first = node.children[0];
  const last = node.children[node.children.length - 1];
  let contentRange: Range;
  if (first?.position && last?.position) contentRange = { from: first.position.start.offset!, to: last.position.end.offset! };
  else {
    // Empty ATX heading (`#`, `## ##`): an empty range after the opening sequence.
    const m = /^[ \t]*#{1,6}[ \t]*/.exec(text.slice(r.from, r.to));
    const at = Math.min(r.to, r.from + (m ? m[0].length : 0));
    contentRange = { from: at, to: at };
  }
  return { depth: node.depth, text: headingText(node), slug, range: r, contentRange };
}

// HTML: `href`, `src` and `srcset` attribute values inside raw HTML (flow blocks and inline tags).
const TAG_RE = /<([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
const ATTR_RE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/dg;
const IMAGE_TAGS = new Set(['img', 'source', 'picture', 'image', 'video', 'audio', 'track', 'input']);

function htmlLinks(text: string, node: Nodes & { value: string }, out: LinkRef[]): void {
  const r = range(node);
  if (!r) return;
  let source = text.slice(r.from, r.to);
  if (source.indexOf('<') < 0) return;
  // Comments are not markup: blank them out (keeping offsets).
  source = source.replace(/<!--[\s\S]*?(?:-->|$)/g, (c) => ' '.repeat(c.length));
  TAG_RE.lastIndex = 0;
  for (let tag = TAG_RE.exec(source); tag; tag = TAG_RE.exec(source)) {
    const attrs = tag[2];
    if (!attrs) continue;
    const tagName = tag[1]!.toLowerCase();
    const attrsFrom = tag.index + 1 + tag[1]!.length;
    ATTR_RE.lastIndex = 0;
    for (let a = ATTR_RE.exec(attrs); a; a = ATTR_RE.exec(attrs)) {
      const name = a[1]!.toLowerCase();
      if (name !== 'href' && name !== 'src' && name !== 'srcset') continue;
      const group = a[2] !== undefined ? 2 : a[3] !== undefined ? 3 : a[4] !== undefined ? 4 : 0;
      if (group === 0) continue;
      const [vFrom, vTo] = a.indices![group]!;
      const valueFrom = r.from + attrsFrom + vFrom;
      const tagRange = { from: r.from + tag.index, to: r.from + tag.index + tag[0].length };
      const image = name !== 'href' && IMAGE_TAGS.has(tagName);
      const raw = text.slice(valueFrom, r.from + attrsFrom + vTo);
      if (name === 'srcset') {
        for (const c of srcsetCandidates(raw)) out.push(htmlRef(tagRange, valueFrom + c.from, c.url, 'srcset', image));
        continue;
      }
      out.push(htmlRef(tagRange, valueFrom, raw, name, image));
    }
  }
}

function htmlRef(tagRange: Range, from: number, raw: string, attribute: 'href' | 'src' | 'srcset', image: boolean): LinkRef {
  return {
    kind: 'html',
    image,
    range: tagRange,
    textRange: null,
    dest: raw,
    decodedDest: percentDecode(decodeCharacterReferences(raw)),
    destRange: { from, to: from + raw.length },
    angle: false,
    titleRange: null,
    htmlAttribute: attribute,
  };
}

/** `srcset` candidate URLs with their offsets inside the attribute value (`a.png 1x, b.png 2x`). */
function srcsetCandidates(value: string): { url: string; from: number }[] {
  const out: { url: string; from: number }[] = [];
  const re = /[^\s,][^\s]*/g;
  let expectUrl = true;
  for (let m = re.exec(value); m; m = re.exec(value)) {
    let token = m[0];
    if (expectUrl) {
      const endsCandidate = token.endsWith(',');
      if (endsCandidate) token = token.replace(/,+$/, '');
      if (token) out.push({ url: token, from: m.index });
      expectUrl = endsCandidate;
    } else if (token.includes(',')) {
      // Descriptor ending the candidate (`2x,`), possibly glued to the next URL (`2x,b.png`).
      const rest = token.slice(token.indexOf(',') + 1).replace(/^,+/, '');
      if (rest) {
        const restFrom = m.index + token.length - rest.length;
        const url = rest.replace(/,+$/, '');
        out.push({ url, from: restFrom });
        expectUrl = rest.endsWith(',');
      } else expectUrl = true;
    }
  }
  return out;
}
