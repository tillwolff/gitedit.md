import type { Nodes } from 'mdast';

/**
 * Link reference and footnote definitions of a document. Reference links only exist when their label is defined
 * somewhere in the document, so every fragment parse (verification, block windows) gets the definitions it needs
 * appended as a suffix ({@link definitionsSuffix}), and projections resolve hrefs through {@link Defs}.
 */
export interface Defs {
  /** identifier (normalized label) → destination and title; the first definition wins (CommonMark). */
  readonly links: ReadonlyMap<string, { readonly url: string; readonly title: string | null }>;
  /** Identifiers of footnote definitions. */
  readonly footnotes: ReadonlySet<string>;
  /** Fingerprint for change detection. */
  readonly key: string;
}

export const EMPTY_DEFS: Defs = { links: new Map(), footnotes: new Set(), key: '' };

/** Collects definitions anywhere in the tree (definitions inside containers are global too). */
export function collectDefs(nodes: readonly Nodes[]): Defs {
  const links = new Map<string, { url: string; title: string | null }>();
  const footnotes = new Set<string>();
  const visit = (n: Nodes): void => {
    // Inline content never holds definitions, also not in a top-level paragraph (the one typed in: NFR-03).
    if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'table') return;
    if (n.type === 'definition') {
      if (!links.has(n.identifier)) links.set(n.identifier, { url: n.url, title: n.title ?? null });
      return;
    }
    if (n.type === 'footnoteDefinition') footnotes.add(n.identifier);
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  for (const n of nodes) visit(n);
  if (links.size === 0 && footnotes.size === 0) return EMPTY_DEFS;
  const parts: string[] = [];
  for (const [k, v] of [...links].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) parts.push(`${k}\u0000${v.url}\u0000${v.title ?? ''}`);
  parts.push('\u0001', ...[...footnotes].sort());
  return { links, footnotes, key: parts.join('\u0002') };
}

/** micromark's label normalization (mdast `identifier`). */
export function normalizeIdentifier(label: string): string {
  return label
    .replace(/[\t\n\r ]+/g, ' ')
    .replace(/^ | $/g, '')
    .toLowerCase()
    .toUpperCase()
    .toLowerCase();
}

/**
 * Definition lines for the labels that may be referenced in `text` (every `[...]` segment is a candidate), so a
 * fragment parse resolves the same references as the whole document. Returns `''` when nothing is needed.
 */
export function definitionsSuffix(defs: Defs, text: string): string {
  if (defs === EMPTY_DEFS || text.indexOf('[') < 0) return '';
  const lines: string[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  for (let i = text.indexOf('['); i >= 0; i = text.indexOf('[', i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 92 && !escaped(text, i - 1)) continue;
    let j = i + 1;
    while (j < text.length && j - i < 1001) {
      const c = text.charCodeAt(j);
      if (c === 92) {
        j += 2;
        continue;
      }
      if (c === 93 || c === 91) break;
      j++;
    }
    if (j >= text.length || text.charCodeAt(j) !== 93) continue;
    let label = text.slice(i + 1, j);
    // A label wrapped onto the next line of a container carries that line's prefix (`> `, indentation), which is
    // not part of the label.
    if (label.indexOf('\n') >= 0) label = label.replace(/\n[ \t>]*/g, '\n');
    if (label.startsWith('^')) {
      const id = normalizeIdentifier(label.slice(1));
      if (defs.footnotes.has(id) && !seen.has(`^${id}`)) {
        seen.add(`^${id}`);
        notes.push(`[^${id}]: x`);
      }
      continue;
    }
    const id = normalizeIdentifier(label);
    if (id !== '' && defs.links.has(id) && !seen.has(id)) {
      seen.add(id);
      lines.push(`[${id}]: x`);
    }
  }
  if (!lines.length && !notes.length) return '';
  // Link definitions may follow each other; a footnote definition would swallow following lines (lazy
  // continuation), so each one stands alone after a blank line.
  let out = '\n\n';
  if (lines.length) out += lines.join('\n') + '\n';
  for (const n of notes) out += '\n' + n + '\n';
  return out;
}

/** `true` when the backslash at `i` is itself escaped. */
function escaped(text: string, i: number): boolean {
  let n = 0;
  for (let k = i - 1; k >= 0 && text.charCodeAt(k) === 92; k--) n++;
  return n % 2 === 1;
}
