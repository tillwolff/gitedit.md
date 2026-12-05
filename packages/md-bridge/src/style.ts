import type { Nodes } from 'mdast';
import type { ParsedDocument } from '@gitedit/markdown';
import type { RepoStyle } from './types';
import { DEFAULT_REPO_STYLE } from './internal/style';

/**
 * The dominant style of existing documents (FR-EDIT-03: `.gitedit/config.yml` → `.markdownlint.json` → dominant
 * style in the repo). The workspace merges this with the configured values; configured values win.
 */
export function inferRepoStyle(docs: ParsedDocument | readonly ParsedDocument[], fallback: RepoStyle = DEFAULT_REPO_STYLE): RepoStyle {
  const list = Array.isArray(docs) ? (docs as readonly ParsedDocument[]) : [docs as ParsedDocument];
  const counts = {
    bullet: new Map<string, number>(),
    emphasis: new Map<string, number>(),
    strong: new Map<string, number>(),
    heading: new Map<string, number>(),
  };
  const inc = (m: Map<string, number>, k: string): void => {
    m.set(k, (m.get(k) ?? 0) + 1);
  };
  for (const doc of list) {
    const text = doc.text;
    const visit = (n: Nodes): void => {
      const s = n.position?.start.offset;
      if (s !== undefined) {
        if (n.type === 'listItem') {
          const c = text[s];
          if (c === '-' || c === '*' || c === '+') inc(counts.bullet, c);
        } else if (n.type === 'emphasis') {
          const c = text[s];
          if (c === '*' || c === '_') inc(counts.emphasis, c);
        } else if (n.type === 'strong') {
          const c = text.slice(s, s + 2);
          if (c === '**' || c === '__') inc(counts.strong, c);
        } else if (n.type === 'heading') {
          let p = s;
          while (text[p] === ' ') p++;
          inc(counts.heading, text[p] === '#' ? 'atx' : 'setext');
        }
      }
      if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
    };
    visit(doc.mdast);
  }
  const top = <T extends string>(m: Map<string, number>, d: T): T => {
    let best: string = d;
    let n = 0;
    for (const [k, v] of m) {
      if (v > n) {
        best = k;
        n = v;
      }
    }
    return best as T;
  };
  return {
    ...fallback,
    bullet: top(counts.bullet, fallback.bullet),
    emphasis: top(counts.emphasis, fallback.emphasis),
    strong: top(counts.strong, fallback.strong),
    headingStyle: top(counts.heading, fallback.headingStyle),
  };
}
