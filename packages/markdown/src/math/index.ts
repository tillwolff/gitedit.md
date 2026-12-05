import type { Nodes } from 'mdast';
import type { MathForm, MathSyntaxData } from './mdast';

export { githubMath, isAlphanumericCode } from './syntax';
export { githubMathFromMarkdown, githubMathToMarkdown, transformDisplayMath, type MathForm, type MathSyntaxData } from './mdast';

/** Math in any of its forms (FR-MD-05). */
export interface MathInfo {
  /** Display math (`$$` paragraph, ```` ```math ```` fence) vs inline. */
  readonly display: boolean;
  /** TeX source to render (backslash escapes kept, Q-29). */
  readonly value: string;
  readonly form: MathForm;
  /** Delimiters and content range as recorded by the parser (absent for ```` ```math ```` fences). */
  readonly syntax?: MathSyntaxData;
}

/**
 * Math carried by a node: `inlineMath`, `math` (display paragraph) or a `code` node with the info string `math`
 * (fences stay `code` nodes so the fence style round-trips). `null` for anything else.
 */
export function mathOf(node: Nodes): MathInfo | null {
  if (node.type === 'inlineMath') {
    const syntax = node.data?.math;
    return syntax ? { display: false, value: node.value, form: syntax.form, syntax } : { display: false, value: node.value, form: 'dollar' };
  }
  if (node.type === 'math') {
    const syntax = node.data?.math;
    return syntax ? { display: true, value: node.value, form: syntax.form, syntax } : { display: true, value: node.value, form: 'display' };
  }
  if (node.type === 'code' && node.lang?.toLowerCase() === 'math') return { display: true, value: node.value, form: 'fence' };
  return null;
}
