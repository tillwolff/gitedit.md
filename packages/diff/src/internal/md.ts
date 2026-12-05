/**
 * Minimal structural view of mdast nodes (core + GFM + math + front matter). The diff engine reads nodes through
 * this shape so it does not depend on the mdast extension type augmentations.
 */
export interface MdNode {
  readonly type: string;
  readonly children?: readonly MdNode[];
  readonly value?: string;
  readonly position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } };
  readonly depth?: number;
  readonly ordered?: boolean | null;
  readonly start?: number | null;
  readonly spread?: boolean | null;
  readonly checked?: boolean | null;
  readonly lang?: string | null;
  readonly meta?: string | null;
  readonly url?: string;
  readonly alt?: string | null;
  readonly title?: string | null;
  readonly identifier?: string;
  readonly label?: string | null;
  readonly align?: readonly ('left' | 'right' | 'center' | null)[] | null;
}

export function offsets(n: MdNode): { from: number; to: number } | null {
  const from = n.position?.start.offset;
  const to = n.position?.end.offset;
  return from === undefined || to === undefined ? null : { from, to };
}

/** Plain text of a subtree (text, code, math values, image alt), like mdast-util-to-string. */
export function plainText(n: MdNode): string {
  if (n.type === 'image' || n.type === 'imageReference') return n.alt ?? '';
  if (typeof n.value === 'string' && n.type !== 'html' && n.type !== 'yaml') return n.value;
  if (!n.children) return '';
  let s = '';
  for (const c of n.children) s += plainText(c);
  return s;
}

/** Link and image definitions of a document (`[id]: url`), for resolving references. */
export function collectDefinitions(root: MdNode): Map<string, string> {
  const defs = new Map<string, string>();
  const walk = (n: MdNode) => {
    if (n.type === 'definition' && n.identifier && n.url !== undefined && !defs.has(n.identifier)) defs.set(n.identifier, n.url);
    n.children?.forEach(walk);
  };
  walk(root);
  return defs;
}
