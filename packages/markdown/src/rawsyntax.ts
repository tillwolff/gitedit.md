import type { Nodes, Parent } from 'mdast';
import type { BlockEntry, ParsedDocument, Range, RawRange } from './types';

export type { RawRange } from './types';

/**
 * Raw-syntax detectors (IMPLEMENTATION 3.4 "Open" step 4; FR-MD-11, FR-EDIT-14, Q-10).
 *
 * Unknown dialect syntax renders as literal text (like GitHub) but must never be reprinted by the WYSIWYG
 * printer. Detectors mark source ranges as **raw**: the editor shows them as editable raw-source blocks
 * ("Raw Markdown · not standard GFM, so it is kept exactly as written") or raw inline atoms, and emits them
 * byte for byte. A whole-block reprint never crosses a raw range.
 *
 * Built-in detector ids and what they match:
 * - `mkdocs-admonition`: `!!! type "title"` + indented body, `???` / `???+` collapsibles (block)
 * - `docusaurus-directive`: `:::note` … `:::` containers, nested with longer fences (block)
 * - `hugo-shortcode`: `{{< … >}}`, `{{% … %}}` (inline; a paragraph of only shortcodes is a block)
 * - `liquid`: `{% … %}`, `{{ … }}`; `{% raw %}`/`{% comment %}`/`{% highlight %}` … `{% end… %}` pairs (block)
 * - `mdx`: `import`/`export` paragraphs, `<Component>` … `</Component>` JSX blocks (block)
 * - `wiki-link`: `[[Page]]`, `[[Page|label]]`, `![[embed]]` (inline)
 * - `html-comment`: `<!-- … -->` blocks (block) and inline comments (inline), so comments survive edits
 * - `docfx`: `> [!div class=…]` (block), `[!INCLUDE [t](p)]`, `[!code-cs[n](p)]`, `[!VIDEO url]` (inline),
 *   `:::image …:::` one-liners and `:::zone …` / `::: zone-end` pairs (block)
 *
 * Rules shared by all detectors: code (fenced, indented, inline) and math are never scanned; block ranges are
 * expanded to whole top-level blocks; inline ranges are widened so they never cut through an inline node (link,
 * emphasis, code span, HTML); all detectors are linear in the text length.
 */
export type RawSyntaxDetectorId = 'mkdocs-admonition' | 'docusaurus-directive' | 'hugo-shortcode' | 'liquid' | 'mdx' | 'wiki-link' | 'html-comment' | 'docfx';

export const BUILT_IN_RAW_DETECTORS: readonly RawSyntaxDetectorId[] = [
  'mkdocs-admonition',
  'docusaurus-directive',
  'hugo-shortcode',
  'liquid',
  'mdx',
  'wiki-link',
  'html-comment',
  'docfx',
];

/**
 * Static-site-generator profiles (Q-10: all five ship as detectors; rendering stays literal like GitHub). A repo
 * config names profiles and/or detector ids; `all` is the default.
 */
export const RAW_SYNTAX_PROFILES: Readonly<Record<string, readonly RawSyntaxDetectorId[]>> = {
  github: ['html-comment'],
  mkdocs: ['mkdocs-admonition', 'html-comment'],
  docusaurus: ['docusaurus-directive', 'mdx', 'html-comment'],
  hugo: ['hugo-shortcode', 'html-comment'],
  jekyll: ['liquid', 'html-comment'],
  liquid: ['liquid', 'html-comment'],
  docfx: ['docfx', 'html-comment'],
  wiki: ['wiki-link', 'html-comment'],
  all: BUILT_IN_RAW_DETECTORS,
};

export interface RawSyntaxDetector {
  readonly id: string;
  readonly label: string;
  /** Pure function over the parsed document; must be linear in text length. */
  detect(doc: ParsedDocument): RawRange[];
}

// ---------------------------------------------------------------------------------------------------------------
// Shared per-document context

interface Textblock {
  readonly node: Nodes;
  readonly range: Range;
  /** Source slice with inline code and math replaced by spaces (line breaks kept). */
  readonly masked: string;
  /** Inline descendants that are not text (for range widening). */
  readonly inline: readonly { readonly range: Range; readonly atom: boolean }[];
  /** Index of the top-level block, and whether the textblock *is* that block. */
  readonly top: number;
  readonly isTop: boolean;
}

interface Ctx {
  readonly doc: ParsedDocument;
  readonly text: string;
  readonly blocks: readonly BlockEntry[];
  /** Line start offsets. */
  readonly lineStarts: readonly number[];
  /** Ranges never scanned for block syntax (code blocks). */
  readonly codeBlocks: readonly Range[];
  textblocks?: Textblock[];
}

const contexts = new WeakMap<ParsedDocument, Ctx>();

function context(doc: ParsedDocument): Ctx {
  let ctx = contexts.get(doc);
  if (!ctx) {
    const text = doc.text;
    const lineStarts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    const codeBlocks = doc.blocks.filter((b) => b.node.type === 'code' || b.node.type === 'math').map((b) => b.range);
    ctx = { doc, text, blocks: doc.blocks, lineStarts, codeBlocks };
    contexts.set(doc, ctx);
  }
  return ctx;
}

const ATOMS = new Set(['inlineCode', 'inlineMath', 'html', 'image', 'imageReference', 'footnoteReference', 'break']);

function textblocks(ctx: Ctx): Textblock[] {
  if (ctx.textblocks) return ctx.textblocks;
  const out: Textblock[] = [];
  const text = ctx.text;
  const visitInline = (n: Nodes, inline: { range: Range; atom: boolean }[], mask: Range[]): void => {
    if (n.type !== 'text' && n.position) {
      const range = { from: n.position.start.offset!, to: n.position.end.offset! };
      inline.push({ range, atom: ATOMS.has(n.type) });
      if (n.type === 'inlineCode' || n.type === 'inlineMath') mask.push(range);
    }
    if ('children' in n) for (const c of n.children as Nodes[]) visitInline(c, inline, mask);
  };
  const visit = (n: Nodes, top: number, depth: number): void => {
    if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'tableCell') {
      if (!n.position) return;
      const range = { from: n.position.start.offset!, to: n.position.end.offset! };
      const inline: { range: Range; atom: boolean }[] = [];
      const mask: Range[] = [];
      for (const c of n.children as Nodes[]) visitInline(c, inline, mask);
      let masked = text.slice(range.from, range.to);
      if (mask.length > 0) {
        const chars = masked.split('');
        for (const m of mask) for (let i = m.from; i < m.to; i++) if (chars[i - range.from] !== '\n') chars[i - range.from] = ' ';
        masked = chars.join('');
      }
      out.push({ node: n, range, masked, inline, top, isTop: depth === 0 });
      return;
    }
    if (n.type === 'code' || n.type === 'math' || n.type === 'html' || n.type === 'yaml') return;
    if ('children' in n) for (const c of (n as Parent).children as Nodes[]) visit(c, top, depth + 1);
  };
  ctx.blocks.forEach((b, i) => visit(b.node as Nodes, i, 0));
  ctx.textblocks = out;
  return out;
}

function lineIndexAt(ctx: Ctx, offset: number): number {
  const s = ctx.lineStarts;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function lineAt(ctx: Ctx, index: number): { from: number; to: number; text: string } {
  const from = ctx.lineStarts[index]!;
  const next = ctx.lineStarts[index + 1];
  const to = next === undefined ? ctx.text.length : next - 1;
  return { from, to, text: ctx.text.slice(from, to) };
}

/** `offset` lies inside a top-level code block (binary search; code blocks are sorted and disjoint). */
function inCodeBlock(ctx: Ctx, offset: number): boolean {
  const list = ctx.codeBlocks;
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = list[mid]!;
    if (offset < r.from) hi = mid - 1;
    else if (offset >= r.to) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Expands `[from, to)` to whole top-level blocks. */
function blockSpan(ctx: Ctx, from: number, to: number): Range {
  let start = from;
  let end = to;
  for (const b of ctx.blocks) {
    if (b.range.to <= from) continue;
    if (b.range.from >= to) break;
    start = Math.min(start, b.range.from);
    end = Math.max(end, b.range.to);
  }
  return { from: start, to: end };
}

function blockRange(ctx: Ctx, detector: RawSyntaxDetector, from: number, to: number): RawRange {
  return { detector: detector.id, scope: 'block', range: blockSpan(ctx, from, to), label: detector.label };
}

/** Widens an inline range so it never partially overlaps an inline node of its textblock. */
function widenInline(tb: Textblock, range: Range): Range {
  let { from, to } = range;
  for (let changed = true; changed;) {
    changed = false;
    for (const n of tb.inline) {
      const r = n.range;
      if (r.to <= from || r.from >= to) continue; // disjoint
      if (r.from >= from && r.to <= to) continue; // inside
      if (!n.atom && r.from <= from && r.to >= to) continue; // inside a container's content
      const nf = Math.min(from, r.from);
      const nt = Math.max(to, r.to);
      if (nf !== from || nt !== to) {
        from = nf;
        to = nt;
        changed = true;
      }
    }
  }
  return { from: Math.max(from, tb.range.from), to: Math.min(to, tb.range.to) };
}

/**
 * Inline matches of `re` in every textblock; a top-level paragraph that consists only of matches (and
 * whitespace) becomes one block range.
 */
function inlineMatches(ctx: Ctx, detector: RawSyntaxDetector, re: RegExp, accept?: (m: RegExpExecArray) => boolean): RawRange[] {
  const out: RawRange[] = [];
  for (const tb of textblocks(ctx)) {
    const found: Range[] = [];
    re.lastIndex = 0;
    for (let m = re.exec(tb.masked); m; m = re.exec(tb.masked)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      if (accept && !accept(m)) continue;
      found.push(widenInline(tb, { from: tb.range.from + m.index, to: tb.range.from + m.index + m[0].length }));
    }
    if (found.length === 0) continue;
    if (tb.isTop && tb.node.type === 'paragraph') {
      let rest = tb.masked;
      for (const f of [...found].sort((a, b) => b.from - a.from)) rest = rest.slice(0, f.from - tb.range.from) + rest.slice(f.to - tb.range.from);
      if (rest.trim() === '') {
        out.push(blockRange(ctx, detector, tb.range.from, tb.range.to));
        continue;
      }
    }
    for (const f of found) out.push({ detector: detector.id, scope: 'inline', range: f, label: detector.label });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Detectors

const MKDOCS_OPEN = /^(?:!!!|\?\?\?\+?) ?[\w-]+(?: +[\w-]+)*(?: +"[^"\n]*")? *$/;

const mkdocsAdmonition: RawSyntaxDetector = {
  id: 'mkdocs-admonition',
  label: 'MkDocs admonition',
  detect(doc) {
    const ctx = context(doc);
    const out: RawRange[] = [];
    for (const b of ctx.blocks) {
      if (b.node.type !== 'paragraph') continue;
      const li = lineIndexAt(ctx, b.range.from);
      const first = lineAt(ctx, li);
      if (first.from !== b.range.from || !MKDOCS_OPEN.test(first.text)) continue;
      // Body: following lines indented by 4 spaces or a tab, blank lines in between.
      let end = first.to;
      for (let i = li + 1; i < ctx.lineStarts.length; i++) {
        const line = lineAt(ctx, i);
        if (line.text.trim() === '') continue;
        if (/^(?: {4}|\t)/.test(line.text)) end = line.to;
        else break;
      }
      out.push(blockRange(ctx, this, b.range.from, end));
    }
    return out;
  },
};

const DIRECTIVE_OPEN = /^ {0,3}(:{3,})[ \t]*([A-Za-z][\w-]*)(.*)$/;
const DIRECTIVE_CLOSE = /^ {0,3}(:{3,})[ \t]*$/;

/** Top-level paragraphs by the offset of their first character. */
function paragraphStarts(ctx: Ctx): Map<number, BlockEntry> {
  const map = new Map<number, BlockEntry>();
  for (const b of ctx.blocks) if (b.node.type === 'paragraph') map.set(b.range.from, b);
  return map;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

const docusaurusDirective: RawSyntaxDetector = {
  id: 'docusaurus-directive',
  label: 'Docusaurus directive',
  detect(doc) {
    const ctx = context(doc);
    const out: RawRange[] = [];
    const starts = paragraphStarts(ctx);
    // One pass with a stack (linear): a closing fence closes the innermost open container whose fence is not
    // longer than it (remark-directive). Outermost containers must start a top-level paragraph.
    const stack: { fence: number; from: number; top: boolean }[] = [];
    for (let i = 0; i < ctx.lineStarts.length; i++) {
      const line = lineAt(ctx, i);
      if (inCodeBlock(ctx, line.from)) continue;
      const close = DIRECTIVE_CLOSE.exec(line.text);
      if (close) {
        const inner = stack[stack.length - 1];
        if (inner && close[1]!.length >= inner.fence) {
          stack.pop();
          if (inner.top) out.push(blockRange(ctx, this, inner.from, line.to));
        }
        continue;
      }
      const open = DIRECTIVE_OPEN.exec(line.text);
      if (!open || /:::[ \t]*$/.test(open[3]!)) continue;
      const at = line.from + indentOf(line.text);
      const top = starts.has(at);
      if (stack.length === 0 && !top) continue;
      stack.push({ fence: open[1]!.length, from: at, top });
    }
    // Unclosed containers: keep at least their opening paragraph verbatim.
    for (const s of stack) if (s.top) out.push(blockRange(ctx, this, s.from, s.from + 1));
    return out;
  },
};

const HUGO_RE = /\{\{<[\s\S]*?>\}\}|\{\{%[\s\S]*?%\}\}/g;

const hugoShortcode: RawSyntaxDetector = {
  id: 'hugo-shortcode',
  label: 'Hugo shortcode',
  detect(doc) {
    return inlineMatches(context(doc), this, HUGO_RE);
  },
};

const LIQUID_TAG_RE = /\{%-?[\s\S]*?-?%\}|\{\{(?![<%])[\s\S]*?\}\}/g;
const LIQUID_VERBATIM_RE = /\{%-?\s*(end)?(raw|comment|highlight)\b[\s\S]*?%\}/g;

const liquid: RawSyntaxDetector = {
  id: 'liquid',
  label: 'Liquid tag',
  detect(doc) {
    const ctx = context(doc);
    const out: RawRange[] = [];
    // `{% raw %}` … `{% endraw %}` and friends: the content is not Markdown. One pass over all such tags.
    let open: { kind: string; from: number } | null = null;
    LIQUID_VERBATIM_RE.lastIndex = 0;
    for (let m = LIQUID_VERBATIM_RE.exec(ctx.text); m; m = LIQUID_VERBATIM_RE.exec(ctx.text)) {
      if (inCodeBlock(ctx, m.index)) continue;
      const kind = m[2]!;
      if (!m[1]) {
        open ??= { kind, from: m.index };
      } else if (open && open.kind === kind) {
        out.push(blockRange(ctx, this, open.from, m.index + m[0].length));
        open = null;
      }
    }
    out.push(...inlineMatches(ctx, this, LIQUID_TAG_RE));
    return out;
  },
};

const MDX_ESM = /^(?:import\s+(?:[\w$*{}\s,]+\s+from\s+)?['"]|import\s*\{|export\s+(?:const|let|var|function|class|default|async|\{|\*))/;
const JSX_OPEN = /^ {0,3}<(?:([A-Z][\w.]*)(?=[\s>/])|(?=>))/;
/** Component tags and fragments: `<Name …>`, `</Name>`, `<Name … />`, `<>`, `</>`. */
const JSX_TAG_RE = /<(\/?)([A-Z][\w.]*)?((?:\s[^<>]*?)?)(\/?)>/g;

/** For every component/fragment opening tag outside code: the end of its element (one pass, a stack per name). */
function jsxElementEnds(ctx: Ctx): Map<number, number> {
  const ends = new Map<number, number>();
  const stack: { name: string; from: number }[] = [];
  JSX_TAG_RE.lastIndex = 0;
  for (let m = JSX_TAG_RE.exec(ctx.text); m; m = JSX_TAG_RE.exec(ctx.text)) {
    const name = m[2] ?? '';
    if (name === '' && m[3] !== '') continue; // `< foo>` is not a fragment
    if (inCodeBlock(ctx, m.index)) continue;
    const end = m.index + m[0].length;
    if (m[1] === '/') {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.name !== name) continue;
        ends.set(stack[i]!.from, end);
        stack.length = i;
        break;
      }
    } else if (m[4] === '/') ends.set(m.index, end);
    else stack.push({ name, from: m.index });
  }
  return ends;
}

const mdx: RawSyntaxDetector = {
  id: 'mdx',
  label: 'MDX',
  detect(doc) {
    const ctx = context(doc);
    const out: RawRange[] = [];
    let ends: Map<number, number> | undefined;
    let skipUntil = -1;
    for (const b of ctx.blocks) {
      if (b.range.from < skipUntil) continue;
      if (b.node.type !== 'paragraph' && b.node.type !== 'html') continue;
      const source = ctx.text.slice(b.range.from, Math.min(b.range.to, b.range.from + 400));
      if (b.node.type === 'paragraph' && MDX_ESM.test(source)) {
        out.push(blockRange(ctx, this, b.range.from, b.range.to));
        continue;
      }
      const m = JSX_OPEN.exec(source);
      if (!m) continue;
      ends ??= jsxElementEnds(ctx);
      const tagFrom = b.range.from + m[0].length - (m[1]?.length ?? 0) - 1;
      const r = blockRange(ctx, this, b.range.from, ends.get(tagFrom) ?? b.range.to);
      out.push(r);
      skipUntil = r.range.to;
    }
    return out;
  },
};

const WIKI_RE = /!?\[\[[^[\]\n]+\]\]/g;

const wikiLink: RawSyntaxDetector = {
  id: 'wiki-link',
  label: 'Wiki link',
  detect(doc) {
    return inlineMatches(context(doc), this, WIKI_RE);
  },
};

const htmlComment: RawSyntaxDetector = {
  id: 'html-comment',
  label: 'HTML comment',
  detect(doc) {
    const ctx = context(doc);
    const out: RawRange[] = [];
    for (const b of ctx.blocks) {
      if (b.node.type === 'html' && /^[ \t]*<!--/.test(ctx.text.slice(b.range.from, b.range.from + 8))) {
        out.push({ detector: this.id, scope: 'block', range: b.range, label: this.label });
      }
    }
    for (const tb of textblocks(ctx)) {
      for (const n of tb.node.type === 'paragraph' || tb.node.type === 'heading' || tb.node.type === 'tableCell' ? inlineHtml(tb.node) : []) {
        if (!n.value.startsWith('<!--') || !n.position) continue;
        out.push({ detector: this.id, scope: 'inline', range: { from: n.position.start.offset!, to: n.position.end.offset! }, label: this.label });
      }
    }
    return out;
  },
};

function inlineHtml(node: Nodes): { value: string; position?: Nodes['position'] }[] {
  const out: { value: string; position?: Nodes['position'] }[] = [];
  const visit = (n: Nodes): void => {
    if (n.type === 'html') out.push(n);
    else if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(node);
  return out;
}

const DOCFX_INLINE_RE = /\[!(?:INCLUDE|include|Include|code(?:-[\w#+.-]+)?)\s*\[[^\]\n]*\]\([^)\n]*\)\]|\[!(?:VIDEO|video|Video)\s+[^\]\n]+\]/g;
const DOCFX_DIV = /^\[!div\b[^\]\n]*\][ \t]*$/i;
const DOCFX_ONE_LINE = /^ {0,3}:::[ \t]*[\w-]+[^\n]*:::[ \t]*$/;
const DOCFX_PAIR_OPEN = /^ {0,3}:::[ \t]*(zone|moniker|row|column|image)\b(?![^\n]*:::[ \t]*$)/;
const DOCFX_PAIR_CLOSE = /^ {0,3}:::[ \t]*(zone|moniker|row|column|image)-end\b/;

const docfx: RawSyntaxDetector = {
  id: 'docfx',
  label: 'DocFX extension',
  detect(doc) {
    const ctx = context(doc);
    const out: RawRange[] = [];
    const starts = paragraphStarts(ctx);
    for (const b of ctx.blocks) {
      if (b.node.type === 'blockquote') {
        const p = b.node.children[0];
        const head = p?.type === 'paragraph' ? p.children[0] : undefined;
        if (head?.type === 'text' && DOCFX_DIV.test(head.value.split('\n')[0] ?? '')) out.push(blockRange(ctx, this, b.range.from, b.range.to));
        continue;
      }
      if (b.node.type === 'paragraph' && DOCFX_ONE_LINE.test(lineAt(ctx, lineIndexAt(ctx, b.range.from)).text))
        out.push(blockRange(ctx, this, b.range.from, b.range.to));
    }
    // `:::zone …` / `::: zone-end` pairs (one pass, a stack per name); unclosed openers keep their paragraph.
    const open = new Map<string, number[]>();
    for (let i = 0; i < ctx.lineStarts.length; i++) {
      const line = lineAt(ctx, i);
      if (!line.text.includes(':::') || inCodeBlock(ctx, line.from)) continue;
      const close = DOCFX_PAIR_CLOSE.exec(line.text);
      if (close) {
        const from = open.get(close[1]!)?.pop();
        if (from !== undefined) out.push(blockRange(ctx, this, from, line.to));
        continue;
      }
      const opener = DOCFX_PAIR_OPEN.exec(line.text);
      if (!opener) continue;
      const at = line.from + indentOf(line.text);
      if (!starts.has(at)) continue;
      const list = open.get(opener[1]!) ?? [];
      list.push(at);
      open.set(opener[1]!, list);
    }
    for (const list of open.values()) for (const from of list) out.push(blockRange(ctx, this, from, from + 1));
    out.push(...inlineMatches(ctx, this, DOCFX_INLINE_RE));
    return out;
  },
};

/** The built-in detectors by id. */
export const RAW_SYNTAX_DETECTORS: Readonly<Record<RawSyntaxDetectorId, RawSyntaxDetector>> = {
  'mkdocs-admonition': mkdocsAdmonition,
  'docusaurus-directive': docusaurusDirective,
  'hugo-shortcode': hugoShortcode,
  liquid,
  mdx,
  'wiki-link': wikiLink,
  'html-comment': htmlComment,
  docfx,
};

/**
 * Detector list for a selection of detector ids, profile names (see {@link RAW_SYNTAX_PROFILES}) and custom
 * detectors (FR-MD-12 extension point). Unknown names are ignored. Order and duplicates do not matter.
 */
export function resolveRawSyntaxDetectors(selection: readonly (string | RawSyntaxDetector)[] | 'all' | 'none'): RawSyntaxDetector[] {
  if (selection === 'none') return [];
  const items = selection === 'all' ? BUILT_IN_RAW_DETECTORS : selection;
  const out = new Map<string, RawSyntaxDetector>();
  for (const item of items) {
    if (typeof item !== 'string') {
      out.set(item.id, item);
      continue;
    }
    const builtIn = RAW_SYNTAX_DETECTORS[item as RawSyntaxDetectorId];
    if (builtIn) {
      out.set(builtIn.id, builtIn);
      continue;
    }
    for (const id of RAW_SYNTAX_PROFILES[item] ?? []) out.set(id, RAW_SYNTAX_DETECTORS[id]);
  }
  return [...out.values()];
}

/** Runs the selected detectors and returns non-overlapping ranges sorted by `from` (outer ranges win). */
export function detectRawSyntax(doc: ParsedDocument, detectors: readonly (RawSyntaxDetectorId | RawSyntaxDetector | string)[] | 'all' = 'all'): RawRange[] {
  const list = resolveRawSyntaxDetectors(detectors);
  const all: RawRange[] = [];
  for (const d of list) {
    try {
      for (const r of d.detect(doc)) if (r.range.from < r.range.to && r.range.from >= 0 && r.range.to <= doc.text.length) all.push(r);
    } catch {
      // A failing (custom) detector must not break opening the file; its ranges are simply missing.
    }
  }
  all.sort((a, b) => a.range.from - b.range.from || b.range.to - a.range.to || (a.scope === 'block' ? -1 : 1));
  const out: RawRange[] = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (!last || r.range.from >= last.range.to) {
      out.push(r);
      continue;
    }
    if (r.range.to <= last.range.to) continue; // contained: the outer range wins
    // Partial overlap: union, block scope wins.
    out[out.length - 1] = {
      ...last,
      scope: last.scope === 'block' || r.scope === 'block' ? 'block' : 'inline',
      range: { from: last.range.from, to: r.range.to },
    };
  }
  return out;
}
