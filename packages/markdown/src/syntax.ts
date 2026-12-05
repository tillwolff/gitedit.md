import type { Definition, Image, Link, Nodes } from 'mdast';
import type { CompileContext, Extension as FromMarkdownExtension } from 'mdast-util-from-markdown';
import type { Token } from 'micromark-util-types';

/**
 * Exact syntax sub-ranges of links, images, reference links and definitions, recorded from the micromark tokens
 * while the tree is built (IMPLEMENTATION 3.8 "Source map": mdast has no destination sub-ranges). Stored in
 * `node.data.syntax` with offsets **relative to `node.position.start.offset`**, so the data is position
 * independent (shifting a block does not change it) and survives structured cloning to workers.
 *
 * Use {@link buildSourceMap} for absolute ranges; read this directly only on the hot path.
 */
export interface LinkSyntaxData {
  /** Link text / alt text inside the first brackets. */
  readonly text?: readonly [number, number];
  /** Destination characters, excluding `<` `>`. Present (possibly empty) for resources and definitions. */
  readonly dest?: readonly [number, number];
  /** Destination written as `<…>`. */
  readonly angle?: boolean;
  /** Title characters, excluding the quotes or parentheses. */
  readonly title?: readonly [number, number];
  /** `[text][label]`: the label inside the second brackets (empty range for collapsed `[text][]`). */
  readonly ref?: readonly [number, number];
  /** Definitions: the label inside `[` `]`. */
  readonly label?: readonly [number, number];
  /** Resource `( … )` including the parentheses. */
  readonly resource?: readonly [number, number];
}

declare module 'mdast' {
  interface LinkData {
    syntax?: LinkSyntaxData;
  }
  interface ImageData {
    syntax?: LinkSyntaxData;
  }
  interface LinkReferenceData {
    syntax?: LinkSyntaxData;
  }
  interface ImageReferenceData {
    syntax?: LinkSyntaxData;
  }
  interface DefinitionData {
    syntax?: LinkSyntaxData;
  }
}

declare module 'mdast-util-from-markdown' {
  interface CompileData {
    gitEditRefOpen?: number | undefined;
  }
}

type Target = Link | Image | Definition;

/** Nearest link/image/definition under construction (labels sit in a buffered fragment on top of it). */
function target(ctx: CompileContext): Target | undefined {
  for (let i = ctx.stack.length - 1; i >= 0; i--) {
    const node = ctx.stack[i] as Nodes | { type: 'fragment' };
    if (node.type === 'fragment') continue;
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') return node as Target;
    return undefined;
  }
  return undefined;
}

function set(ctx: CompileContext, patch: (base: number) => Partial<Record<keyof LinkSyntaxData, unknown>>): void {
  const node = target(ctx);
  const base = node?.position?.start.offset;
  if (!node || base === undefined) return;
  const data = (node.data ??= {}) as { syntax?: LinkSyntaxData };
  data.syntax = { ...data.syntax, ...(patch(base) as LinkSyntaxData) };
}

const off = (token: Token, edge: 'start' | 'end'): number => token[edge].offset;

/** `labelText`: the content between the brackets (an empty token for `[]`), inside a buffered fragment. */
function enterLabelText(this: CompileContext, token: Token): undefined {
  set(this, (b) => ({ text: [off(token, 'start') - b, off(token, 'end') - b] }));
}

function enterDestLiteral(this: CompileContext, token: Token): undefined {
  set(this, (b) => ({ dest: [off(token, 'start') + 1 - b, off(token, 'end') - 1 - b], angle: true }));
}

function enterDestRaw(this: CompileContext, token: Token): undefined {
  set(this, (b) => ({ dest: [off(token, 'start') - b, off(token, 'end') - b], angle: false }));
}

function enterTitle(this: CompileContext, token: Token): undefined {
  set(this, (b) => ({ title: [off(token, 'start') + 1 - b, off(token, 'end') - 1 - b] }));
}

function enterResource(this: CompileContext, token: Token): undefined {
  set(this, (b) => ({ resource: [off(token, 'start') - b, off(token, 'end') - b] }));
}

function enterReferenceMarker(this: CompileContext, token: Token): undefined {
  const open = this.data.gitEditRefOpen;
  if (open === undefined) {
    this.data.gitEditRefOpen = off(token, 'end');
    return;
  }
  const end = off(token, 'start');
  set(this, (b) => ({ ref: [open - b, end - b] }));
  this.data.gitEditRefOpen = undefined;
}

function enterDefinitionLabel(this: CompileContext, token: Token): undefined {
  set(this, (b) => ({ label: [off(token, 'start') + 1 - b, off(token, 'end') - 1 - b] }));
}

/** mdast-util-from-markdown extension; only handles token types without a default handler. */
export function syntaxFromMarkdown(): FromMarkdownExtension {
  return {
    enter: {
      labelText: enterLabelText,
      resource: enterResource,
      resourceDestinationLiteral: enterDestLiteral,
      resourceDestinationRaw: enterDestRaw,
      resourceTitle: enterTitle,
      referenceMarker: enterReferenceMarker,
      definitionLabel: enterDefinitionLabel,
      definitionDestinationLiteral: enterDestLiteral,
      definitionDestinationRaw: enterDestRaw,
      definitionTitle: enterTitle,
    },
  };
}
