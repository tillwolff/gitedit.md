import { GitEditError } from '@gitedit/platform';
import { decompressDiagram } from './bytes';
import { canonicalElement, EMPTY_MODEL_XML } from './diagram';
import { attr, childElements, escapeAttr, parseXml, serializeXml, textOf, type XmlElement, type XmlNode } from './xml';

/**
 * Diagram XML for AI tools (FR-AI-26, FR-AI-41, D-34). DOM-free and Node-free (workspace worker, renderer, tests):
 * - the pages of a file as uncompressed `mxGraphModel` XML, and a file with one page replaced;
 * - add / update / delete operations by cell id;
 * - repair and checks of model XML written by an AI, before it reaches draw.io or a file. Errors name the cells, so the
 *   agent can fix them.
 */

/** Most characters of one page's model XML an AI may send. */
const MAX_MODEL_CHARS = 2_000_000;
/** Most cells of one page. */
const MAX_MODEL_CELLS = 20_000;

export interface DiagramModelPage {
  readonly id: string;
  readonly name: string;
  /** The page's `mxGraphModel`, uncompressed. */
  readonly xml: string;
}

/** The pages of an `mxfile` (or a bare `mxGraphModel`, one page `page-1`) with their model XML, decompressed. */
export async function diagramModelPages(fileXml: string): Promise<DiagramModelPage[]> {
  const root = parseXml(fileXml).root;
  if (root.name === 'mxGraphModel') return [onlyPage(root)];
  if (root.name !== 'mxfile') throw new GitEditError('PARSE_ERROR', `The diagram file has an unexpected root element <${root.name}>.`);
  return filePages(root);
}

/** A bare `mxGraphModel` as the one page it is. */
function onlyPage(model: XmlElement): DiagramModelPage {
  return { id: 'page-1', name: 'Page-1', xml: serializeXml(model) };
}

/** The pages of a parsed `mxfile`, decompressed. */
async function filePages(root: XmlElement): Promise<DiagramModelPage[]> {
  const out: DiagramModelPage[] = [];
  let i = 0;
  for (const el of childElements(root, 'diagram')) {
    i++;
    const id = attr(el, 'id') ?? `page-${i}`;
    const name = attr(el, 'name') ?? `Page-${i}`;
    const model = childElements(el, 'mxGraphModel')[0];
    if (model) out.push({ id, name, xml: serializeXml(model) });
    else {
      const data = textOf(el).trim();
      out.push({ id, name, xml: data ? await decompressDiagram(data) : EMPTY_MODEL_XML });
    }
  }
  return out;
}

/** A page of a diagram, by its id and name (the page a change targets). */
export interface DiagramPageRef {
  readonly id: string;
  readonly name: string;
}

/** The page of `pages` with the id `id`, else the name `name` (case-insensitive). */
function pageByIdOrName<P extends DiagramPageRef>(pages: readonly P[], id: string, name: string): P | undefined {
  const lower = name.toLowerCase();
  return pages.find((x) => x.id === id) ?? pages.find((x) => x.name.toLowerCase() === lower);
}

/** The pages for an error message: `"Overview" (id ov), …`. */
function pageList(pages: readonly DiagramPageRef[]): string {
  return pages.map((x) => `"${x.name}" (id ${x.id})`).join(', ');
}

/** The page of `pages` that `selector` names (id, then name, case-insensitive), the first one for `null`. */
export function findDiagramPage<P extends DiagramPageRef>(pages: readonly P[], selector: string | null): P {
  if (!pages.length) throw new GitEditError('NOT_FOUND', 'The diagram has no pages.');
  if (selector === null) return pages[0]!;
  const p = pageByIdOrName(pages, selector, selector);
  if (!p) throw new GitEditError('NOT_FOUND', `The diagram has no page "${selector}". Its pages: ${pageList(pages)}.`);
  return p;
}

/**
 * The pages of the diagram XML an AI sent: one for a `mxGraphModel` (`file: false`), every page of an `mxfile` with
 * its id and name (`file: true`), compressed pages inflated. The XML is repaired first ({@link repairDiagramXml}):
 * `repairs` says what was fixed, `trailing` is the text dropped after the diagram (see {@link leakedArguments}).
 * `PARSE_ERROR` when the XML cannot be read or holds no page.
 */
export async function modelPagesFromInput(xml: string): Promise<{
  readonly pages: readonly DiagramModelPage[];
  readonly file: boolean;
  readonly repairs: readonly string[];
  readonly trailing: string;
}> {
  const repaired = repairDiagramXml(xml.trim());
  const root = parseAiXml(repaired.xml);
  const out = (pages: readonly DiagramModelPage[], file: boolean) => ({ pages, file, repairs: repaired.repairs, trailing: repaired.trailing });
  if (root.name === 'mxGraphModel') return out([onlyPage(root)], false);
  if (root.name !== 'mxfile') throw new GitEditError('PARSE_ERROR', `Expected <mxGraphModel> or <mxfile>, got <${root.name}>.`);
  const pages = await filePages(root);
  if (!pages.length) throw new GitEditError('PARSE_ERROR', 'The mxfile has no <diagram> page.');
  return out(pages, true);
}

/** XML an AI wrote, parsed; `PARSE_ERROR` with what is wrong and how to write it otherwise. */
function parseAiXml(xml: string): XmlElement {
  try {
    return parseXml(xml).root;
  } catch (err) {
    throw new GitEditError('PARSE_ERROR', `${(err as Error).message} Write well-formed XML: escape <, > and & in attribute values.`);
  }
}

/**
 * The page of an AI's input (`pages`, at least one: {@link modelPagesFromInput}) that changes `target` (FR-AI-26): the
 * input page with the target's id, else the one with its name (case-insensitive), else the input's only page. A page
 * of several that matches none is refused (`INVALID_ARGUMENT`) instead of guessed, since writing the wrong page would
 * replace the target's shapes.
 */
export function pageForTarget<P extends DiagramPageRef>(pages: readonly P[], target: DiagramPageRef): P {
  if (pages.length === 1) return pages[0]!;
  const p = pageByIdOrName(pages, target.id, target.name);
  if (p) return p;
  throw new GitEditError(
    'INVALID_ARGUMENT',
    `The mxfile in xml has no page "${target.name}" (id ${target.id}), the page this change is for. Its pages: ${pageList(pages)}. Send that page as one mxGraphModel, or keep the page ids of the diagram.`,
  );
}

/** `fileXml` with page `pageId` replaced by `modelXml` (uncompressed); other pages stay as they were, byte for byte. */
export function replaceDiagramPage(fileXml: string, pageId: string, modelXml: string): string {
  const doc = parseXml(fileXml);
  const root = doc.root;
  const model = parseXml(modelXml).root;
  if (root.name === 'mxGraphModel') return serializeXml(model);
  const diagrams = childElements(root, 'diagram');
  const target = diagrams.find((d, i) => (attr(d, 'id') ?? `page-${i + 1}`) === pageId) ?? null;
  if (!target) throw new GitEditError('NOT_FOUND', `The diagram has no page with id ${pageId}.`);
  const head = fileXml.slice(target.start, fileXml.indexOf('>', target.start) + 1);
  const open = head.endsWith('/>') ? `${head.slice(0, -2)}>` : head;
  return `${fileXml.slice(0, target.start)}${open}${serializeXml(model)}</diagram>${fileXml.slice(target.end)}`;
}

// --- cells ----------------------------------------------------------------------------------------------------------

/** One cell: an `mxCell`, or an `object` / `UserObject` wrapper whose id and label are on the wrapper. */
interface Cell {
  readonly id: string;
  readonly el: XmlElement;
  /** The `mxCell` that carries parent, vertex, edge, source, target and geometry. */
  readonly cell: XmlElement;
}

function cellsOf(rootEl: XmlElement): Cell[] {
  const out: Cell[] = [];
  for (const el of childElements(rootEl)) {
    if (el.name === 'mxCell') out.push({ id: attr(el, 'id') ?? '', el, cell: el });
    else if (el.name === 'object' || el.name === 'UserObject') {
      const inner = childElements(el, 'mxCell')[0];
      out.push({ id: attr(el, 'id') ?? '', el, cell: inner ?? el });
    }
  }
  return out;
}

function modelRoot(model: XmlElement): XmlElement {
  if (model.name !== 'mxGraphModel') throw new GitEditError('PARSE_ERROR', `Expected <mxGraphModel>, got <${model.name}>.`);
  const root = childElements(model, 'root')[0];
  if (!root) throw new GitEditError('PARSE_ERROR', 'The mxGraphModel has no <root> element.');
  return root;
}

/** The cells of model XML with their ids and labels (selection reports, tests). */
export function modelCells(modelXml: string): { readonly id: string; readonly label: string; readonly edge: boolean }[] {
  return cellsOf(modelRoot(parseXml(modelXml).root)).map((c) => ({
    id: c.id,
    label: stripHtml(attr(c.el, 'label') ?? attr(c.el, 'value') ?? ''),
    edge: attr(c.cell, 'edge') === '1',
  }));
}

const LABEL_ENTITIES: Readonly<Record<string, string>> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>' };

/**
 * The text of an HTML label: line breaks become spaces, tags go, then the entities draw.io writes are decoded in one
 * pass (so `&amp;lt;` stays the text `&lt;`), and whitespace collapses.
 */
function stripHtml(s: string): string {
  return withoutTags(s.replace(/<br\s*\/?>/gi, ' '))
    .replace(/&(?:nbsp|amp|lt|gt);/g, (entity) => LABEL_ENTITIES[entity] ?? entity)
    .replace(/\s+/g, ' ')
    .trim();
}

/** `s` without its tags: each `<` up to the next `>`. A `<` with no `>` after it stays, with the rest of `s`. */
function withoutTags(s: string): string {
  let out = '';
  let at = 0;
  for (let open = s.indexOf('<'); open >= 0; open = s.indexOf('<', at)) {
    const close = s.indexOf('>', open + 1);
    if (close < 0) break;
    out += s.slice(at, open);
    at = close + 1;
  }
  return out + s.slice(at);
}

export interface CellOperation {
  readonly op: 'add' | 'update' | 'delete';
  readonly id: string;
  /** `add` / `update`: the cell as XML (`<mxCell …>` or an `<object>` wrapper). */
  readonly cell?: string;
}

/**
 * Applies operations by cell id to model XML. `delete` also removes the cell's children and the edges connected to it;
 * `update` replaces the cell; `add` appends it (refused when the id exists). Returns the new model XML.
 */
export function applyCellOperations(modelXml: string, ops: readonly CellOperation[]): string {
  const model = parseXml(modelXml).root;
  const root = modelRoot(model);
  let cells: XmlNode[] = [...root.children];
  const idOf = (n: XmlNode): string | null =>
    n.kind === 'element' && (n.name === 'mxCell' || n.name === 'object' || n.name === 'UserObject') ? attr(n, 'id') : null;
  const innerOf = (n: XmlElement): XmlElement => (n.name === 'mxCell' ? n : (childElements(n, 'mxCell')[0] ?? n));
  for (const [i, o] of ops.entries()) {
    const at = cells.findIndex((n) => idOf(n) === o.id);
    if (o.op === 'delete') {
      if (at < 0) throw new GitEditError('NOT_FOUND', `Operation ${i + 1}: there is no cell with id ${o.id}.`);
      if (o.id === '0') throw new GitEditError('INVALID_ARGUMENT', 'The root cell 0 can not be deleted.');
      const gone = new Set([o.id]);
      // Children (recursively) and edges that end at a deleted cell go too.
      for (let changed = true; changed;) {
        changed = false;
        for (const n of cells) {
          const id = idOf(n);
          if (!id || gone.has(id) || n.kind !== 'element') continue;
          const c = innerOf(n);
          if (gone.has(attr(c, 'parent') ?? '') || gone.has(attr(c, 'source') ?? '') || gone.has(attr(c, 'target') ?? '')) {
            gone.add(id);
            changed = true;
          }
        }
      }
      cells = cells.filter((n) => !gone.has(idOf(n) ?? ''));
      continue;
    }
    if (!o.cell) throw new GitEditError('INVALID_ARGUMENT', `Operation ${i + 1} (${o.op} ${o.id}) needs cell.`);
    const parsed = parseXml(repairDiagramXml(o.cell.trim()).xml).root;
    if (!['mxCell', 'object', 'UserObject'].includes(parsed.name))
      throw new GitEditError('PARSE_ERROR', `Operation ${i + 1}: cell must be an <mxCell>, <object> or <UserObject> element.`);
    const el = withId(parsed, o.id);
    if (o.op === 'add') {
      if (at >= 0) throw new GitEditError('ALREADY_EXISTS', `Operation ${i + 1}: a cell with id ${o.id} exists already; use update.`);
      cells.push(el);
    } else {
      if (at < 0) throw new GitEditError('NOT_FOUND', `Operation ${i + 1}: there is no cell with id ${o.id}; use add.`);
      cells[at] = el;
    }
  }
  const newRoot: XmlElement = { ...root, children: cells };
  return serializeXml({ ...model, children: model.children.map((c) => (c === root ? newRoot : c)) });
}

function withId(el: XmlElement, id: string): XmlElement {
  const attrs = el.attrs.filter(([k]) => k !== 'id');
  return { ...el, attrs: [['id', id], ...attrs] };
}

// --- repair and checks ------------------------------------------------------------------------------------------------

/** An `&` that starts neither one of XML's five entities nor a character reference. */
const BARE_AMPERSAND = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/g;
/**
 * A whole HTML tag that labels use, at `lastIndex` (sticky): its name, its attributes (quoted values hold no `<` or
 * `>`) and the closing `>`. Only such a tag is skipped inside an attribute value; `a<b?` or `n<p` is ordinary text. No
 * part of it matches `<` or `>`, so one attempt reads no further than the next of them, however long the tag (a
 * `data:` image).
 */
const HTML_TAG =
  /<\/?(?:a|b|br|div|em|font|h[1-6]|hr|i|img|li|ol|p|small|span|strike|strong|sub|sup|table|td|th|tr|u|ul)(?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>=`]+))?)*\s*\/?>/iy;

/**
 * Fixes the mechanical slips models make in diagram XML, before anything parses it (ported from jgraph/drawio-mcp's
 * `shared/repair-xml.js` at 1feb159, Apache-2.0, see `webapp/gitedit/ai/LICENSE.drawio-mcp.txt`; modified: TypeScript,
 * edits applied in document order, only a whole HTML tag skipped inside a value, one root per page; D-43). In
 * drawio-mcp's tests these slips caused every broken diagram:
 * - text around the diagram (a Markdown fence, a sentence, a leaked tool-call tag): everything outside the first
 *   `<mxfile>` / `<mxGraphModel>` element goes (a leading XML declaration stays) and is returned as `trailing`, which
 *   can hold arguments the model meant to pass ({@link leakedArguments});
 * - `<`, a stray `&` and quotes inside attribute values (unescaped HTML labels, "R&D", `&nbsp;`), escaped as draw.io
 *   writes them; a quote inside an HTML tag of an unescaped label belongs to the label, not to the XML;
 * - the default layer written as its own parent, which hides the whole diagram: re-parented to its page's root.
 *
 * A well-formed diagram comes back byte for byte; markup too broken to scan keeps its attributes as they were.
 */
export function repairDiagramXml(xml: string): { readonly xml: string; readonly repairs: readonly string[]; readonly trailing: string } {
  const repairs: string[] = [];
  const trimmed = trimToDiagram(xml);
  if (trimmed.xml !== xml) repairs.push('text around the diagram removed');
  return { xml: repairAttributes(trimmed.xml, repairs), repairs, trailing: trimmed.trailing };
}

/**
 * Tool arguments a model wrote into the XML text instead of passing them (it closed the XML argument inside the string
 * and went on with the next one: `</content>\n<parameter name="postLayout">elk`). Only the names and values in `allowed`.
 */
export function leakedArguments<A extends Readonly<Record<string, readonly string[]>>>(
  trailing: string,
  allowed: A,
): { -readonly [K in keyof A]?: A[K][number] } {
  const found: Record<string, string> = {};
  const re = /<parameter name="([A-Za-z_]+)">\s*([A-Za-z_-]+)/g;
  for (let m = re.exec(trailing); m; m = re.exec(trailing)) {
    const name = m[1]!;
    const value = m[2]!;
    if (Object.hasOwn(allowed, name) && allowed[name]!.includes(value) && !Object.hasOwn(found, name)) found[name] = value;
  }
  return found as { -readonly [K in keyof A]?: A[K][number] };
}

/**
 * Whether `text` holds draw.io XML (an `<mxfile>` or `<mxGraphModel>` the repair can cut out; drawio-mcp's
 * `normalizeDiagramXml(…) != null`). A Mermaid label may mention them too: see `isMermaidSource`.
 */
export function hasDiagramXml(text: string): boolean {
  return /<(mxfile|mxGraphModel)\b/.test(text);
}

/** `xml` cut down to its first `<mxfile>` or `<mxGraphModel>` element, and the text dropped after it. */
function trimToDiagram(xml: string): { xml: string; trailing: string } {
  const file = xml.indexOf('<mxfile');
  const model = xml.indexOf('<mxGraphModel');
  const isFile = file !== -1 && (model === -1 || file < model);
  const start = isFile ? file : model;
  const endTag = isFile ? '</mxfile>' : '</mxGraphModel>';
  let end = start === -1 ? -1 : xml.indexOf(endTag, start);
  if (end === -1) return { xml, trailing: '' };
  end += endTag.length;
  let prefix = xml.slice(0, start);
  let suffix = xml.slice(end);
  let trailing = '';
  if (!/^\s*(<\?xml[^>]*\?>\s*)?$/.test(prefix)) prefix = '';
  if (!/^\s*$/.test(suffix)) {
    trailing = suffix;
    suffix = '';
  }
  return { xml: prefix + xml.slice(start, end) + suffix, trailing };
}

interface AttrSpan {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly quote: string;
}

/**
 * Where the attribute value starting at `from` ends, or -1. A whole HTML tag of an unescaped label is skipped, so its
 * quotes belong to the label; a `<` that starts no such tag (`a<b?`) is a character of the value.
 */
function valueEnd(xml: string, from: number, quote: string): number {
  for (let k = from; k < xml.length; k++) {
    const ch = xml.charAt(k);
    if (ch === quote) return k;
    if (ch === '<') {
      HTML_TAG.lastIndex = k;
      const tag = HTML_TAG.exec(xml);
      if (tag) k += tag[0].length - 1;
    }
  }
  return -1;
}

/** The start tags of `xml` with the position of each attribute value, or `null` when the markup cannot be scanned safely. */
function scanTags(xml: string): { readonly name: string; readonly attrs: AttrSpan[] }[] | null {
  const tags: { name: string; attrs: AttrSpan[] }[] = [];
  const skipTo = (marker: string, from: number) => {
    const at = xml.indexOf(marker, from);
    return at === -1 ? -1 : at + marker.length;
  };
  let i = 0;
  for (;;) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) return tags;
    if (xml.startsWith('<!--', lt)) i = skipTo('-->', lt + 4);
    else if (xml.startsWith('<![CDATA[', lt)) i = skipTo(']]>', lt + 9);
    else if (xml.startsWith('<?', lt) || xml.startsWith('</', lt) || xml.startsWith('<!', lt)) i = skipTo('>', lt + 2);
    else {
      const name = /^[A-Za-z_][\w.:-]*/.exec(xml.slice(lt + 1, lt + 200));
      if (!name) return null;
      const tag = { name: name[0], attrs: [] as AttrSpan[] };
      let j = lt + 1 + name[0].length;
      for (;;) {
        while (j < xml.length && /\s/.test(xml.charAt(j))) j++;
        if (xml.charAt(j) === '>' || xml.startsWith('/>', j)) break;
        const key = /^[^\s=/>"']+/.exec(xml.slice(j, j + 200));
        if (!key) return null;
        j += key[0].length;
        while (/\s/.test(xml.charAt(j))) j++;
        if (xml.charAt(j) !== '=') return null;
        j++;
        while (/\s/.test(xml.charAt(j))) j++;
        const quote = xml.charAt(j);
        if (quote !== '"' && quote !== "'") return null;
        const close = valueEnd(xml, j + 1, quote);
        if (close === -1) return null;
        tag.attrs.push({ name: key[0], start: j + 1, end: close, quote });
        j = close + 1;
      }
      tags.push(tag);
      i = j + 1;
    }
    if (i <= 0) return null;
  }
}

/** Escapes `<`, stray `&` and quotes in attribute values and re-parents a layer that is its own parent. */
function repairAttributes(xml: string, repairs: string[]): string {
  const tags = scanTags(xml);
  if (!tags) return xml;
  const edits: { start: number; end: number; text: string }[] = [];
  let escaped = false;
  let rootId: string | null = null;
  for (const tag of tags) {
    const value = (name: string) => tag.attrs.find((a) => a.name === name) ?? null;
    for (const span of tag.attrs) {
      const text = xml.slice(span.start, span.end);
      const fixed = text
        .replace(/</g, '&lt;')
        .replace(BARE_AMPERSAND, '&amp;')
        .replace(span.quote === "'" ? /'/g : /"/g, span.quote === "'" ? '&apos;' : '&quot;');
      if (fixed !== text) {
        edits.push({ start: span.start, end: span.end, text: fixed });
        escaped = true;
      }
    }
    // Each page's model has its own root cell (an mxfile holds several): a layer goes back to its own page's root.
    if (tag.name === 'mxGraphModel') rootId = null;
    if (tag.name !== 'mxCell') continue;
    const id = value('id');
    const parent = value('parent');
    if (rootId === null && id && !parent) rootId = xml.slice(id.start, id.end);
    else if (rootId !== null && id && parent && !value('vertex') && !value('edge') && xml.slice(id.start, id.end) === xml.slice(parent.start, parent.end)) {
      edits.push({ start: parent.start, end: parent.end, text: rootId });
      repairs.push('layer re-parented to the root');
    }
  }
  if (escaped) repairs.push('attribute values escaped');
  // Back to front, so earlier offsets stay valid (a layer's parent can come before its other attributes).
  edits.sort((a, b) => a.start - b.start);
  let out = xml;
  for (let e = edits.length - 1; e >= 0; e--) out = out.slice(0, edits[e]!.start) + edits[e]!.text + out.slice(edits[e]!.end);
  return out;
}

/** Characters XML 1.0 does not allow (a browser's XML parser stops there and drops the rest of the page). */
// oxlint-disable-next-line no-control-regex -- matching the control characters XML forbids is the point
const NOT_XML_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;

/**
 * What a browser's XML parser refuses although our lenient parser reads it: a repeated attribute, a name with an
 * undeclared prefix, a character XML does not allow. draw.io parses with the browser, which keeps only what comes
 * before such an error, so a page with one would lose its later cells without a word (D-43).
 */
function strictXmlProblems(el: XmlElement, declared: ReadonlySet<string>, problems: string[]): void {
  const prefixes = new Set(declared);
  for (const [k] of el.attrs) if (k.startsWith('xmlns:')) prefixes.add(k.slice(6));
  const where = () => {
    const id = attr(el, 'id');
    return `<${el.name}${id !== null ? ` id="${id}"` : ''}>`;
  };
  const prefixed = (name: string) => {
    const at = name.indexOf(':');
    if (at <= 0) return;
    const p = name.slice(0, at);
    if (p !== 'xml' && p !== 'xmlns' && !prefixes.has(p))
      problems.push(`${where()} uses the prefix ${p}: in ${name}, which is not declared (write the name without it)`);
  };
  prefixed(el.name);
  const seen = new Set<string>();
  for (const [k, v] of el.attrs) {
    if (seen.has(k)) problems.push(`${where()} has the attribute ${k} twice`);
    seen.add(k);
    prefixed(k);
    if (NOT_XML_CHARS.test(v)) problems.push(`${where()} has a character XML does not allow in ${k}`);
  }
  for (const c of el.children) {
    if (c.kind === 'element') strictXmlProblems(c, prefixes, problems);
    else if (NOT_XML_CHARS.test(c.text)) problems.push(`${where()} holds a character XML does not allow`);
  }
}

/** Most steps of the check for edges draw.io would move into themselves (a page nests cells in edges a few levels deep). */
const MAX_EDGE_CHECK_STEPS = 2_000_000;

/**
 * A flag attribute as draw.io's codec reads it (mxObjectCodec.convertAttributeFromXml): a number when it looks like one,
 * otherwise the text. `edge` counts as `edge != 0` (so `edge="true"` is an edge), other flags when truthy (so
 * `relative="true"`, and even `"false"`, is relative). Absent: false.
 */
function codecFlag(value: string | null, kind: 'edge' | 'truthy'): boolean {
  if (value === null) return false;
  const numeric = !Number.isNaN(parseFloat(value)) && Number.isFinite(Number(value)) && !value.toLowerCase().includes('0x');
  if (numeric) return parseFloat(value) !== 0;
  return kind === 'edge' ? Number(value) !== 0 : value !== '';
}

/**
 * Whether a cell's geometry is relative, as draw.io decodes it: only `mxGeometry` children with `as="geometry"` are the
 * cell's geometry, decoded one into the other, so the last one that says `relative` decides.
 */
function relativeGeometry(cell: XmlElement): boolean {
  let relative: string | null = null;
  for (const g of childElements(cell, 'mxGeometry')) if (attr(g, 'as') === 'geometry' && attr(g, 'relative') !== null) relative = attr(g, 'relative');
  return codecFlag(relative, 'truthy');
}

/**
 * Repairs and checks one page's model XML (FR-AI-26, D-34): well-formed for a browser's XML parser too (no repeated
 * attributes, undeclared prefixes or characters XML does not allow), within the size limits, a root cell `0` with at
 * least one layer, unique ids, existing parents (no cycles), sources and targets, no edge that draw.io could move into
 * a cell inside itself and hang on (its ends both in one cell inside it, now or after draw.io moved other edges, in
 * any order), cells that are a vertex or an edge but not both, and finite geometry. Throws `PARSE_ERROR` naming what is wrong; returns
 * the repaired XML otherwise.
 */
export function checkModelXml(xml: string): { readonly xml: string; readonly repaired: readonly string[]; readonly cells: number } {
  if (xml.length > MAX_MODEL_CHARS)
    throw new GitEditError('PARSE_ERROR', `The diagram XML is too large (${xml.length} characters, at most ${MAX_MODEL_CHARS}). Split it over several pages.`);
  const { xml: fixed, repairs } = repairDiagramXml(xml);
  const model = parseAiXml(fixed);
  const root = modelRoot(model);
  const cells = cellsOf(root);
  const problems: string[] = [];
  strictXmlProblems(model, new Set(), problems);
  if (cells.length > MAX_MODEL_CELLS) problems.push(`it has ${cells.length} cells, at most ${MAX_MODEL_CELLS} are allowed`);
  const byId = new Map<string, Cell>();
  for (const c of cells) {
    if (!c.id) problems.push('a cell has no id');
    else if (byId.has(c.id)) problems.push(`the id ${c.id} is used twice`);
    else byId.set(c.id, c);
  }
  const roots = cells.filter((c) => attr(c.cell, 'parent') === null);
  if (roots.length !== 1 || roots[0]!.id !== '0') problems.push('it needs exactly one root cell, <mxCell id="0"/>, without a parent');
  if (!cells.some((c) => attr(c.cell, 'parent') === '0' && attr(c.cell, 'vertex') !== '1' && attr(c.cell, 'edge') !== '1'))
    problems.push('it needs a layer, <mxCell id="1" parent="0"/>');
  for (const c of cells) {
    const parent = attr(c.cell, 'parent');
    if (parent !== null && !byId.has(parent)) problems.push(`cell ${c.id} has parent ${parent}, which does not exist`);
    for (const end of ['source', 'target'] as const) {
      const v = attr(c.cell, end);
      if (v !== null && !byId.has(v)) problems.push(`edge ${c.id} has ${end} ${v}, which does not exist`);
    }
    const vertex = attr(c.cell, 'vertex') === '1';
    const edge = attr(c.cell, 'edge') === '1';
    if (vertex && edge) problems.push(`cell ${c.id} is marked both vertex and edge`);
    if (vertex) {
      const g = childElements(c.cell, 'mxGeometry')[0];
      if (!g) problems.push(`vertex ${c.id} has no <mxGeometry>`);
      else
        for (const k of ['x', 'y', 'width', 'height']) {
          const v = attr(g, k);
          if (v === null) continue;
          const n = Number(v);
          if (!Number.isFinite(n) || ((k === 'width' || k === 'height') && n < 0)) problems.push(`vertex ${c.id} has an invalid ${k} (${v})`);
        }
    }
  }
  // Parent cycles: a cell in one or below one. Each cell is walked once (`seen`), so deep nesting costs no more.
  const cyclic = new Set<string>();
  const seen = new Map<string, 'walking' | 'ok' | 'cycle'>();
  for (const c of cells) {
    const path: string[] = [];
    let cycle = false;
    for (let cur: string | null = c.id; cur !== null;) {
      const state = seen.get(cur);
      if (state === 'ok') break;
      if (state === 'walking' || state === 'cycle') {
        cycle = true;
        break;
      }
      seen.set(cur, 'walking');
      path.push(cur);
      const next = byId.get(cur);
      cur = next ? attr(next.cell, 'parent') : null;
    }
    for (const id of path) {
      seen.set(id, cycle ? 'cycle' : 'ok');
      if (cycle) cyclic.add(id);
    }
  }
  for (const c of cells) if (cyclic.has(c.id)) problems.push(`cell ${c.id} is inside itself (a parent cycle)`);
  // A cell draw.io could move into a cell inside itself, which loops forever (in the open editor too). draw.io's
  // mxGraphModel.updateEdgeParent (draw.io 32.6.1) moves every cell with a source and a target, edge or not, into the
  // parent of its end when both ends are one cell, else into their nearest common ancestor; a source with a relative
  // geometry (a label) counts as its parent, the target as itself (draw.io's Graph). Each move makes draw.io move the
  // edges of the moved cells again, in an order that depends on the page and on the path (a new page, a live patch), so
  // the rule holds for every order: which cells could ever be inside an edge E (its own cells, then every cell with
  // both ends there or on E, which draw.io would move in, with its own cells), and whether E's ends are both among
  // them. Their nearest common cell is fixed, and checked, when no cell on their way up to E moves; otherwise the
  // edge is refused, as draw.io could move it either way. Only cells inside an edge take part, so ordinary pages cost
  // nothing.
  const written = (c: Cell) => byId.get(attr(c.cell, 'parent') ?? '');
  const isEdge = (c: Cell) => codecFlag(attr(c.cell, 'edge'), 'edge');
  const live = cells.filter((c) => !cyclic.has(c.id));
  const children = new Map<Cell, Cell[]>();
  for (const c of live) {
    const p = written(c);
    if (!p) continue;
    const list = children.get(p);
    if (list) list.push(c);
    else children.set(p, [c]);
  }
  // Steps of the walks below: pages nest cells inside edges a few levels deep at most; thousands of levels are refused
  // instead of checked, which would take seconds.
  let work = 0;
  const step = () => ++work <= MAX_EDGE_CHECK_STEPS;
  const inside = (c: Cell) => {
    const out: Cell[] = [];
    for (let todo = [...(children.get(c) ?? [])], x = todo.pop(); x && step(); x = todo.pop()) {
      out.push(x);
      todo.push(...(children.get(x) ?? []));
    }
    return out;
  };
  const climbed = (c: Cell | undefined) => {
    let s = c;
    while (s && !isEdge(s) && relativeGeometry(s.cell) && !cyclic.has(s.id)) s = written(s);
    return s;
  };
  const ends = live.filter((c) => attr(c.cell, 'source') !== null || attr(c.cell, 'target') !== null);
  const moves = new Set(ends);
  /** Whether `x` or a cell above it has ends, so that draw.io may move it (memoized up the tree). */
  const movable = new Map<Cell, boolean>();
  const mayMove = (x: Cell): boolean => {
    const path: Cell[] = [];
    let found = false;
    for (let cur: Cell | undefined = x; cur && step(); cur = written(cur)) {
      const known = movable.get(cur);
      if (known !== undefined) {
        found = known;
        break;
      }
      path.push(cur);
      if (moves.has(cur)) {
        found = true;
        break;
      }
    }
    for (const c of path) movable.set(c, found);
    return found;
  };
  const under = (x: Cell, e: Cell) => {
    for (let cur = written(x); cur && step(); cur = written(cur)) if (cur === e) return true;
    return false;
  };
  /** The ends of each cell with ends: its source, the source as draw.io takes it (climbed) and its target. */
  const endsOf = new Map<Cell, { readonly source?: Cell; readonly climbed?: Cell; readonly target?: Cell }>();
  for (const f of ends) {
    const source = byId.get(attr(f.cell, 'source') ?? '');
    endsOf.set(f, { source, climbed: climbed(source), target: byId.get(attr(f.cell, 'target') ?? '') });
  }
  /** The cells with ends by each cell an end of theirs names. */
  const byEnd = new Map<Cell, Cell[]>();
  for (const [f, fe] of endsOf) {
    for (const x of new Set([fe.source, fe.climbed, fe.target])) {
      if (!x) continue;
      const list = byEnd.get(x);
      if (list) list.push(f);
      else byEnd.set(x, [f]);
    }
  }
  for (const e of ends) {
    const sv = attr(e.cell, 'source');
    const tv = attr(e.cell, 'target');
    if (sv === e.id || tv === e.id) {
      problems.push(`edge ${e.id} ends on itself`);
      continue;
    }
    const { climbed: s, target: t } = endsOf.get(e)!;
    if (!s || !t || s === e || cyclic.has(s.id) || cyclic.has(t.id) || !children.has(e)) continue;
    // An end that never moves is inside e only where it is written.
    if (!(under(s, e) || mayMove(s)) || !(under(t, e) || mayMove(t))) continue;
    // Every cell that could ever be inside e, and those of them only a move would bring in.
    const could = new Set(inside(e));
    const brought = new Set<Cell>();
    const there = (y: Cell | undefined) => y !== undefined && (y === e || could.has(y));
    for (let todo = [e, ...could], x = todo.pop(); x && step(); x = todo.pop())
      for (const f of byEnd.get(x) ?? []) {
        if (f === e || could.has(f)) continue;
        const fe = endsOf.get(f)!;
        if (!(there(fe.source) || there(fe.climbed)) || !there(fe.target) || (fe.source === e && fe.target === e)) continue;
        for (const y of [f, ...inside(f)])
          if (!could.has(y)) {
            could.add(y);
            brought.add(y);
            todo.push(y);
          }
      }
    if (work > MAX_EDGE_CHECK_STEPS) break;
    if (!could.has(s) || !could.has(t)) continue;
    /** Whether `x` stays where it is inside e: no cell on its way up to e moves or is brought in. */
    const settled = (x: Cell) => {
      for (let cur: Cell | undefined = x; cur && step(); cur = written(cur)) {
        if (cur === e) return true;
        if (moves.has(cur) || brought.has(cur)) return false;
      }
      return false;
    };
    if (!settled(s) || !settled(t)) {
      problems.push(
        `edge ${e.id} connects ${sv} and ${tv}, which can end up inside the edge as draw.io moves edges (it could then move the edge into one of its own cells and hang)`,
      );
      continue;
    }
    const above = new Set<Cell>();
    for (let cur: Cell | undefined = s; cur && step(); cur = written(cur)) above.add(cur);
    let into: Cell | undefined = s === t ? written(s) : undefined;
    for (let cur: Cell | undefined = t; !into && cur && step(); cur = written(cur)) if (above.has(cur)) into = cur;
    if (into && into !== e && could.has(into))
      problems.push(
        `edge ${e.id} connects ${sv} and ${tv}, whose nearest common cell ${into.id} is inside the edge (draw.io would move the edge into it and hang)`,
      );
  }
  if (work > MAX_EDGE_CHECK_STEPS)
    problems.push('cells are nested inside edges too deeply to check whether draw.io would hang on them (put shapes on a layer or in a container)');
  if (problems.length) {
    const shown = [...new Set(problems)].slice(0, 20);
    throw new GitEditError('PARSE_ERROR', `The diagram XML can not be used: ${shown.join('; ')}${problems.length > shown.length ? '; …' : ''}.`);
  }
  return { xml: serializeXml(model), repaired: repairs, cells: cells.length };
}

/** A page's cells by id, each in its canonical form ({@link modelCellIndex}); build it once to diff one page several times. */
export type ModelCellIndex = ReadonlyMap<string, string>;

/** The cells of a page's model XML by id, in their canonical form (attribute order and default geometry values ignored). */
export function modelCellIndex(modelXml: string): ModelCellIndex {
  const map = new Map<string, string>();
  for (const c of cellsOf(modelRoot(parseXml(modelXml).root))) map.set(c.id, canonicalElement(c.el));
  return map;
}

/**
 * How a page's cells changed from `base` to `next` (model XML or a {@link modelCellIndex}): `changed` cells were added
 * or differ (compared in their canonical form: attribute order and default geometry values, which draw.io's codec leaves
 * out, do not count), `removed` ones are gone. Ids identify cells.
 */
export function diffModelCells(
  base: string | ModelCellIndex,
  next: string | ModelCellIndex,
): { readonly changed: number; readonly removed: number; readonly changedIds: readonly string[] } {
  const a = typeof base === 'string' ? modelCellIndex(base) : base;
  const b = typeof next === 'string' ? modelCellIndex(next) : next;
  const changedIds: string[] = [];
  for (const [id, xml] of b) if (a.get(id) !== xml) changedIds.push(id);
  let removed = 0;
  for (const id of a.keys()) if (!b.has(id)) removed++;
  return { changed: changedIds.length, removed, changedIds };
}

/** A version token of a diagram's pages (what `edit_diagram` checks against). */
export function diagramVersion(pages: readonly { readonly id: string; readonly xml: string }[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const p of pages)
    for (const ch of `${p.id}\u0000${p.xml}\u0001`) {
      const c = ch.charCodeAt(0);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x5bd1e995);
    }
  return `d${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Wraps model XML pages into a new `mxfile`. */
export function mxfileOf(pages: readonly { readonly id: string; readonly name: string; readonly xml: string }[]): string {
  return `<mxfile host="GitEdit.md">${pages.map((p) => `<diagram id="${escapeAttr(p.id)}" name="${escapeAttr(p.name)}">${p.xml}</diagram>`).join('')}</mxfile>`;
}
