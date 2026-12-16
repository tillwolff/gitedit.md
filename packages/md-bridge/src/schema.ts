import { Schema, type AttributeSpec, type DOMOutputSpec, type MarkSpec, type NodeSpec, type TagParseRule } from 'prosemirror-model';

/**
 * The GFM-constrained ProseMirror schema (plain ProseMirror, no Tiptap). Node and mark names below are the
 * contract between md-bridge (projection/printer) and editor (node views, commands, input rules).
 *
 * - Every block node (top-level and nested, including list items and table rows) carries `blockId`. The
 *   projection assigns unique ids; the printer aligns children of edited containers by id (FR-EDIT-02). Commands
 *   that replace a node (e.g. `setBlockType`) should keep the attribute; nodes without a known id are paired by
 *   position, so a lost id costs preservation, never correctness. Pasted slices should drop ids
 *   ({@link stripBlockIds}).
 * - Style attributes (`bullet`, `delimiter`, `fence`, `style`, `markup`) only steer printing of *new* syntax; they
 *   carry no meaning (the printer keeps the original bytes of unchanged syntax anyway). `null` = repo style.
 * - Tables are GFM-only: inline-only cells without hard breaks, no spans (the `colspan`/`rowspan`/`colwidth`
 *   attributes exist only so `prosemirror-tables` works; spans are never printed), `align` per cell (the header
 *   cell's value is the column alignment) (FR-EDIT-06).
 * - Raw syntax (HTML blocks, link reference definitions, unknown dialect syntax) is an atom whose `source` is
 *   emitted byte for byte (FR-EDIT-14, FR-MD-11). Inline HTML and raw spans are inline atoms.
 * - Inline code is the `code` mark (so typing and toggling work like other marks); the printer treats a code run
 *   as one atom (a code span). Inline math, footnote references, images and raw inline spans are inline atoms.
 * - Edits without a Markdown encoding are normalized by the printer, not rejected: leading/trailing whitespace in
 *   paragraphs and table cells, empty paragraphs (printed as nothing), whitespace at emphasis edges (moved
 *   outside the delimiters). About 0.5% of random edits hit such a case (IMPLEMENTATION 3.4).
 */
export const NODE = {
  doc: 'doc',
  paragraph: 'paragraph',
  /** attrs `{ level: 1..6, style: 'atx' | 'setext' | null }`. */
  heading: 'heading',
  blockquote: 'blockquote',
  /** GitHub alert; attrs `{ alertType: 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION' }`. */
  alert: 'alert',
  /**
   * attrs `{ tight: boolean, bullet: '-' | '*' | '+' | null, forcedLoose: boolean, forcedTight: boolean }`. `forcedLoose`:
   * loose only because the printer had to write a blank line in the tight list (a correction); it prints tight again
   * where its blocks allow. `forcedTight`: the mirror, a loose list printed tight because none of its blank lines can be
   * written now (an emptied paragraph, a split that left one item); it prints loose again where a blank line can be.
   */
  bulletList: 'bullet_list',
  /** attrs `{ tight: boolean, start: number, delimiter: '.' | ')' | null, forcedLoose: boolean, forcedTight: boolean }` (see `bulletList`). */
  orderedList: 'ordered_list',
  listItem: 'list_item',
  /** List item with `checked: boolean`. */
  taskItem: 'task_item',
  /** attrs `{ info: string, fence: string | null }` (`fence` like "```" or "~~~~"; `null` = repo style). */
  codeBlock: 'code_block',
  /** A ```` ```mermaid ```` fence; same attrs as `code_block`. */
  mermaid: 'mermaid',
  /** `$$ … $$` (`syntax: 'dollar'`) or ```` ```math ```` (`syntax: 'fence'`); attrs `{ syntax, fence }`. */
  mathBlock: 'math_block',
  table: 'table',
  tableRow: 'table_row',
  tableHeader: 'table_header',
  tableCell: 'table_cell',
  /** attrs `{ markup: string | null }` (`---`, `***`, ...). */
  horizontalRule: 'horizontal_rule',
  /**
   * Raw block (HTML, link reference definitions, unknown syntax): attrs `{ source: string; label: string; kind }`,
   * emitted byte for byte. `kind` is `html`, `definition`, `raw` (a raw-syntax detector) or `unknown`.
   */
  rawBlock: 'raw_block',
  /** `<details>` HTML block with editable summary/body (FR-EDIT-05 "details"); attrs `{ summary, open, close }`. */
  details: 'details',
  /** YAML front matter, a non-editable atom (`source` includes both fences); edited through the form (FR-EDIT-13). */
  frontMatter: 'front_matter',
  /** attrs `{ label: string }` (as written, without `[^` `]`). */
  footnoteDefinition: 'footnote_definition',
  // inline
  text: 'text',
  /** attrs `{ src, alt, title, width, height, ref }` (`ref`: label of a reference image, else `null`). */
  image: 'image',
  hardBreak: 'hard_break',
  /** attrs `{ tex: string }`. */
  mathInline: 'math_inline',
  /** attrs `{ label: string }`. */
  footnoteRef: 'footnote_ref',
  /** Raw inline span (HTML, shortcodes, wiki links): attrs `{ source, label, kind }`. */
  rawInline: 'raw_inline',
} as const;

export const MARK = {
  strong: 'strong',
  em: 'em',
  code: 'code',
  strike: 'strike',
  /** attrs `{ href, title, kind, ref }`; `kind`: `inline`, `full`, `collapsed`, `shortcut`, `autolink`, `literal`, `null` (new). */
  link: 'link',
} as const;

export type NodeName = (typeof NODE)[keyof typeof NODE];
export type MarkName = (typeof MARK)[keyof typeof MARK];

/** Attribute every block node has. */
export const BLOCK_ID_ATTR = 'blockId';

/** Link kinds as found in the source (`null` for links created in the editor: printed as inline links). */
export type LinkKind = 'inline' | 'full' | 'collapsed' | 'shortcut' | 'autolink' | 'literal';

const id: Record<string, AttributeSpec> = { [BLOCK_ID_ATTR]: { default: null } };

/** Minimal structural element type for `parseDOM` rules (md-bridge has no DOM lib). */
interface ElementLike {
  getAttribute(name: string): string | null;
  readonly textContent: string | null;
}
const el = (dom: unknown): ElementLike => dom as ElementLike;

const cellAttrs: Record<string, AttributeSpec> = {
  align: { default: null },
  colspan: { default: 1 },
  rowspan: { default: 1 },
  colwidth: { default: null },
};
const cellDom =
  (tag: 'td' | 'th') =>
  (node: { attrs: Record<string, unknown> }): DOMOutputSpec => {
    const align = node.attrs['align'] as string | null;
    return align ? [tag, { style: `text-align: ${align}` }, 0] : [tag, 0];
  };
const cellParse = (tag: 'td' | 'th'): TagParseRule => ({
  tag,
  getAttrs: (dom) => {
    const style = el(dom).getAttribute('style') ?? '';
    const m = /text-align:\s*(left|right|center)/.exec(style);
    return { align: m ? m[1] : (el(dom).getAttribute('align') ?? null) };
  },
});

const CELL_CONTENT = '(text | image | math_inline | footnote_ref | raw_inline)*';

const nodes: Record<string, NodeSpec> = {
  doc: { content: 'front_matter? block+' },
  paragraph: {
    group: 'block',
    content: 'inline*',
    attrs: { ...id },
    parseDOM: [{ tag: 'p' }],
    toDOM: () => ['p', 0],
  },
  heading: {
    group: 'block',
    content: 'inline*',
    defining: true,
    attrs: { ...id, level: { default: 1 }, style: { default: null } },
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
    toDOM: (node) => [`h${node.attrs['level'] as number}`, 0],
  },
  blockquote: {
    group: 'block',
    content: 'block+',
    defining: true,
    attrs: { ...id },
    parseDOM: [{ tag: 'blockquote' }],
    toDOM: () => ['blockquote', 0],
  },
  alert: {
    group: 'block',
    content: 'block+',
    defining: true,
    attrs: { ...id, alertType: { default: 'NOTE' } },
    toDOM: (node) => ['div', { class: `markdown-alert markdown-alert-${String(node.attrs['alertType']).toLowerCase()}` }, 0],
  },
  bullet_list: {
    group: 'block',
    content: '(list_item | task_item)+',
    attrs: { ...id, tight: { default: true }, bullet: { default: null }, forcedLoose: { default: false }, forcedTight: { default: false } },
    parseDOM: [{ tag: 'ul' }],
    toDOM: () => ['ul', 0],
  },
  ordered_list: {
    group: 'block',
    content: '(list_item | task_item)+',
    attrs: {
      ...id,
      tight: { default: true },
      start: { default: 1 },
      delimiter: { default: null },
      forcedLoose: { default: false },
      forcedTight: { default: false },
    },
    parseDOM: [{ tag: 'ol', getAttrs: (dom) => ({ start: Number(el(dom).getAttribute('start') ?? 1) || 1 }) }],
    toDOM: (node) => ((node.attrs['start'] as number) === 1 ? ['ol', 0] : ['ol', { start: node.attrs['start'] as number }, 0]),
  },
  list_item: {
    content: 'block+',
    defining: true,
    attrs: { ...id },
    parseDOM: [{ tag: 'li' }],
    toDOM: () => ['li', 0],
  },
  task_item: {
    content: 'block+',
    defining: true,
    attrs: { ...id, checked: { default: false } },
    toDOM: (node) => ['li', { class: 'task-list-item', 'data-checked': String(node.attrs['checked']) }, 0],
  },
  code_block: {
    group: 'block',
    content: 'text*',
    marks: '',
    code: true,
    defining: true,
    attrs: { ...id, info: { default: '' }, fence: { default: null } },
    parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }],
    toDOM: () => ['pre', ['code', 0]],
  },
  mermaid: {
    group: 'block',
    content: 'text*',
    marks: '',
    code: true,
    defining: true,
    attrs: { ...id, info: { default: 'mermaid' }, fence: { default: null } },
    toDOM: () => ['pre', { class: 'mermaid' }, ['code', 0]],
  },
  math_block: {
    group: 'block',
    content: 'text*',
    marks: '',
    code: true,
    defining: true,
    attrs: { ...id, syntax: { default: 'dollar' }, fence: { default: null } },
    toDOM: () => ['pre', { class: 'math-display' }, ['code', 0]],
  },
  table: {
    group: 'block',
    content: 'table_row+',
    tableRole: 'table',
    isolating: true,
    attrs: { ...id },
    parseDOM: [{ tag: 'table' }],
    toDOM: () => ['table', ['tbody', 0]],
  },
  table_row: {
    content: '(table_header | table_cell)+',
    tableRole: 'row',
    attrs: { ...id },
    parseDOM: [{ tag: 'tr' }],
    toDOM: () => ['tr', 0],
  },
  table_header: {
    content: CELL_CONTENT,
    tableRole: 'header_cell',
    isolating: true,
    attrs: cellAttrs,
    parseDOM: [cellParse('th')],
    toDOM: cellDom('th'),
  },
  table_cell: {
    content: CELL_CONTENT,
    tableRole: 'cell',
    isolating: true,
    attrs: cellAttrs,
    parseDOM: [cellParse('td')],
    toDOM: cellDom('td'),
  },
  horizontal_rule: {
    group: 'block',
    attrs: { ...id, markup: { default: null } },
    parseDOM: [{ tag: 'hr' }],
    toDOM: () => ['hr'],
  },
  raw_block: {
    group: 'block',
    atom: true,
    selectable: true,
    attrs: { ...id, source: { default: '' }, label: { default: '' }, kind: { default: 'raw' } },
    toDOM: (node) => ['pre', { class: 'raw-block', 'data-kind': node.attrs['kind'] as string }, node.attrs['source'] as string],
  },
  details: {
    group: 'block',
    content: 'block+',
    defining: true,
    attrs: { ...id, summary: { default: null }, open: { default: null }, close: { default: null } },
    toDOM: (node) => ['details', ['summary', (node.attrs['summary'] as string | null) ?? ''], ['div', 0]],
  },
  front_matter: {
    atom: true,
    selectable: false,
    attrs: { ...id, source: { default: '' } },
    toDOM: (node) => ['pre', { class: 'front-matter' }, node.attrs['source'] as string],
  },
  footnote_definition: {
    group: 'block',
    content: 'block+',
    defining: true,
    attrs: { ...id, label: { default: '' } },
    toDOM: (node) => ['div', { class: 'footnote-definition', 'data-label': node.attrs['label'] as string }, 0],
  },
  text: { group: 'inline' },
  image: {
    group: 'inline',
    inline: true,
    atom: true,
    draggable: true,
    attrs: {
      src: { default: '' },
      alt: { default: '' },
      title: { default: null },
      width: { default: null },
      height: { default: null },
      ref: { default: null },
    },
    parseDOM: [
      {
        tag: 'img[src]',
        getAttrs: (dom) => ({
          src: el(dom).getAttribute('src') ?? '',
          alt: el(dom).getAttribute('alt') ?? '',
          title: el(dom).getAttribute('title'),
        }),
      },
    ],
    toDOM: (node) => {
      const a = node.attrs as { src: string; alt: string; title: string | null; width: number | null; height: number | null };
      const out: Record<string, string> = { src: a.src, alt: a.alt };
      if (a.title) out['title'] = a.title;
      if (a.width) out['width'] = String(a.width);
      if (a.height) out['height'] = String(a.height);
      return ['img', out];
    },
  },
  hard_break: {
    group: 'inline',
    inline: true,
    selectable: false,
    parseDOM: [{ tag: 'br' }],
    toDOM: () => ['br'],
  },
  math_inline: {
    group: 'inline',
    inline: true,
    atom: true,
    attrs: { tex: { default: '' } },
    toDOM: (node) => ['code', { class: 'math-inline' }, node.attrs['tex'] as string],
  },
  footnote_ref: {
    group: 'inline',
    inline: true,
    atom: true,
    attrs: { label: { default: '' } },
    toDOM: (node) => ['sup', { class: 'footnote-ref' }, node.attrs['label'] as string],
  },
  raw_inline: {
    group: 'inline',
    inline: true,
    atom: true,
    attrs: { source: { default: '' }, label: { default: '' }, kind: { default: 'html' } },
    toDOM: (node) => ['code', { class: 'raw-inline' }, node.attrs['source'] as string],
  },
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: { href: { default: '' }, title: { default: null }, kind: { default: null }, ref: { default: null } },
    inclusive: false,
    parseDOM: [{ tag: 'a[href]', getAttrs: (dom) => ({ href: el(dom).getAttribute('href') ?? '', title: el(dom).getAttribute('title') }) }],
    toDOM: (mark) => {
      const title = mark.attrs['title'] as string | null;
      return title ? ['a', { href: mark.attrs['href'] as string, title }, 0] : ['a', { href: mark.attrs['href'] as string }, 0];
    },
  },
  strong: {
    parseDOM: [{ tag: 'strong' }, { tag: 'b' }],
    toDOM: () => ['strong', 0],
  },
  em: {
    parseDOM: [{ tag: 'em' }, { tag: 'i' }],
    toDOM: () => ['em', 0],
  },
  strike: {
    parseDOM: [{ tag: 'del' }, { tag: 's' }],
    toDOM: () => ['del', 0],
  },
  code: {
    parseDOM: [{ tag: 'code' }],
    // The browser's own spellchecker (on in the editor until our checks have run, FR-CHECK-07) never underlines
    // inline code: our checks skip it too (FR-CHECK-12).
    toDOM: () => ['code', { spellcheck: 'false' }, 0],
  },
};

let cached: Schema | undefined;

/** Builds the schema (called once per realm; the result is cached). */
export function createSchema(): Schema {
  cached ??= new Schema({ nodes, marks });
  return cached;
}

/** Node types whose instances are textblocks with inline Markdown content (printed by the inline printer). */
export const INLINE_TEXTBLOCKS: ReadonlySet<string> = new Set([NODE.paragraph, NODE.heading, NODE.tableHeader, NODE.tableCell]);

/** Code-like node types (content is plain text, printed inside fences). */
export const CODE_BLOCKS: ReadonlySet<string> = new Set([NODE.codeBlock, NODE.mermaid, NODE.mathBlock]);
