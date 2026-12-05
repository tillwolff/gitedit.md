import type { Nodes } from 'mdast';

/** Compact structural notation for rule tables: `T(text)`, `M$(x)`, `D(x)`, `C(code)`, `type{…}`. */
export function show(node: Nodes): string {
  switch (node.type) {
    case 'text':
      return `T(${node.value})`;
    case 'inlineMath':
      return `M${node.data?.math?.open ?? '?'}(${node.value})`;
    case 'math':
      return `D(${node.value})`;
    case 'inlineCode':
      return `C(${node.value})`;
    case 'code':
      return `code[${node.lang ?? ''}](${node.value})`;
    default:
      if ('children' in node) {
        const inner = (node.children as Nodes[]).map(show).join(' ');
        return node.type === 'paragraph' ? inner : `${node.type}{${inner}}`;
      }
      return node.type;
  }
}

/** Every node of a tree in pre-order. */
export function allNodes(root: Nodes): Nodes[] {
  const out: Nodes[] = [];
  const visit = (n: Nodes): void => {
    out.push(n);
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(root);
  return out;
}

/** Position sanity: every node positioned, inside its parent, siblings ordered and disjoint. Returns problems. */
export function positionProblems(root: Nodes, length: number): string[] {
  const problems: string[] = [];
  const visit = (n: Nodes, parent: Nodes | null): void => {
    const p = n.position;
    const from = p?.start.offset;
    const to = p?.end.offset;
    if (from === undefined || to === undefined) {
      problems.push(`no position: ${n.type} in ${parent?.type}`);
      return;
    }
    if (from < 0 || to < from || to > length) problems.push(`bad range ${n.type} ${from}..${to}`);
    if ('children' in n) {
      let prev = from;
      for (const c of n.children as Nodes[]) {
        const cf = c.position?.start.offset;
        const ct = c.position?.end.offset;
        if (cf !== undefined && ct !== undefined) {
          if (cf < from || ct > to) problems.push(`outside: ${c.type} ${cf}..${ct} of ${n.type} ${from}..${to}`);
          if (cf < prev) problems.push(`overlap: ${c.type} at ${cf} < ${prev} in ${n.type}`);
          prev = ct;
        }
        visit(c, n);
      }
    }
  };
  visit(root, null);
  return problems;
}
