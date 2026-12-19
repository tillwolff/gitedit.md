import { GitEditError } from '@gitedit/platform';
import { compressDiagram, decompressDiagram, toUtf8, utf8 } from './bytes';
import { isPng, pngSize, readPngDiagram, writePngDiagram } from './png';
import { attr, childElements, decodeEntities, escapeAttr, parseXml, prettyXml, serializeXml, textOf, type XmlElement } from './xml';

/** The three draw.io file formats (REQUIREMENTS §8). */
export type DiagramFormat = 'drawio' | 'drawio.svg' | 'drawio.png';

/** Format of a diagram path by its (compound) extension, `null` for anything else. Case-insensitive. */
export function diagramFormatOf(path: string): DiagramFormat | null {
  const p = path.toLowerCase();
  if (p.endsWith('.drawio.svg')) return 'drawio.svg';
  if (p.endsWith('.drawio.png')) return 'drawio.png';
  if (p.endsWith('.drawio')) return 'drawio';
  return null;
}

export function isDiagramPath(path: string): boolean {
  return diagramFormatOf(path) !== null;
}

/** MIME type of a diagram file (`.drawio` is XML). */
export function diagramMime(format: DiagramFormat): string {
  return format === 'drawio.svg' ? 'image/svg+xml' : format === 'drawio.png' ? 'image/png' : 'application/vnd.jgraph.mxfile';
}

/** An empty one-page diagram (what "New diagram" starts from, FR-DIO-03). */
export function blankDiagramXml(): string {
  return '<mxfile host="GitEdit">\n  <diagram id="page-1" name="Page-1">\n    <mxGraphModel>\n      <root>\n        <mxCell id="0" />\n        <mxCell id="1" parent="0" />\n      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>';
}

// --- reading --------------------------------------------------------------------------------------------------------

/**
 * The `mxfile` XML stored in a diagram file (FR-DIO-01): `.drawio` text, the `content` attribute of a `.drawio.svg`,
 * or the `mxfile` text chunk of a `.drawio.png`. Compressed pages stay compressed (draw.io loads both). `null` when
 * the file holds no diagram (a plain SVG or PNG); an empty file counts as a blank diagram.
 */
export async function extractDiagramXml(bytes: Uint8Array, format: DiagramFormat): Promise<string | null> {
  if (bytes.length === 0) return blankDiagramXml();
  if (format === 'drawio.png') return isPng(bytes) ? readPngDiagram(bytes) : null;
  const text = utf8(bytes);
  if (format === 'drawio') return text.trim() === '' ? blankDiagramXml() : text;
  const root = svgRootTag(text);
  const content = root ? root.attrs.get('content') : undefined;
  if (content === undefined) return null;
  const value = decodeEntities(content.value);
  if (value.trimStart().startsWith('<')) return value;
  // Very old exports stored the whole file compressed.
  try {
    return await decompressDiagram(value);
  } catch {
    return null;
  }
}

/** The root `<svg …>` start tag of an SVG document: its offsets and raw (undecoded) attribute values. */
export function svgRootTag(svg: string): { start: number; end: number; attrs: Map<string, { value: string; start: number; end: number }> } | null {
  const m = /<svg[\s>/]/.exec(svg);
  if (!m) return null;
  const attrs = new Map<string, { value: string; start: number; end: number }>();
  // Scanned by hand: a regex with leading `\s*` and a name run backtracks polynomially on long runs of either.
  const skipSpace = (k: number): number => {
    while (k < svg.length && /\s/.test(svg[k]!)) k++;
    return k;
  };
  let i = m.index + 4;
  for (;;) {
    const nameStart = skipSpace(i);
    if (!/[A-Za-z_:]/.test(svg[nameStart] ?? '')) break;
    let nameEnd = nameStart + 1;
    while (nameEnd < svg.length && /[\w:.-]/.test(svg[nameEnd]!)) nameEnd++;
    const eq = skipSpace(nameEnd);
    if (svg[eq] !== '=') break;
    const open = skipSpace(eq + 1);
    const quote = svg[open];
    if (quote !== '"' && quote !== "'") break;
    const end = svg.indexOf(quote, open + 1);
    if (end < 0) break;
    attrs.set(svg.slice(nameStart, nameEnd), { value: svg.slice(open + 1, end), start: open + 1, end });
    i = end + 1;
  }
  i = skipSpace(i);
  if (svg[i] === '/') i++;
  if (svg[i] !== '>') return null;
  return { start: m.index, end: i + 1, attrs };
}

// --- pages ----------------------------------------------------------------------------------------------------------

/** One page (`<diagram>`) of an `mxfile`, as far as it can be read without decompressing it. */
export interface DiagramPageInfo {
  /** draw.io's page id (what the embed `export` action's `pageId` takes); `null` if the page has none. */
  readonly id: string | null;
  readonly name: string | null;
  /** The page's `mxGraphModel@background` colour; `null` when it has none or the page is compressed. */
  readonly background: string | null;
}

/**
 * The pages of an `mxfile` in order (FR-DIO-07: which page the image of a `.drawio.svg` / `.drawio.png` shows). A
 * bare `mxGraphModel` is one page without an id. Throws `PARSE_ERROR` for malformed XML.
 */
export function diagramPages(xml: string): DiagramPageInfo[] {
  const root = parseXml(xml).root;
  if (root.name === 'mxGraphModel') return [{ id: null, name: null, background: backgroundOf(root) }];
  if (root.name !== 'mxfile') throw new GitEditError('PARSE_ERROR', `The diagram file has an unexpected root element <${root.name}>.`);
  return childElements(root, 'diagram').map((el) => {
    const model = childElements(el, 'mxGraphModel')[0];
    return { id: attr(el, 'id'), name: attr(el, 'name'), background: model ? backgroundOf(model) : null };
  });
}

/**
 * `mxfile` attribute of GitEdit.md (F22, FR-DIO-07): the id of the page the image of a `.drawio.svg` / `.drawio.png`
 * shows, chosen in the diagram editor for this file. draw.io does not know it and leaves it out when it saves; the
 * normalizer keeps it on every write ({@link DiagramSaveInput.imagePageId}). Without it the image shows the export page
 * of the settings (`diagrams.exportPage`, or the page open when saving).
 */
export const IMAGE_PAGE_ATTR = 'gitedit-image-page';

/**
 * The page chosen for the image of this diagram ({@link IMAGE_PAGE_ATTR}): its id, when the file names one of its own
 * pages; `null` otherwise (none chosen, the page was deleted, or the XML cannot be read).
 */
export function diagramImagePageId(xml: string): string | null {
  try {
    const root = parseXml(xml).root;
    if (root.name !== 'mxfile') return null;
    const id = attr(root, IMAGE_PAGE_ATTR);
    return id !== null && childElements(root, 'diagram').some((d) => attr(d, 'id') === id) ? id : null;
  } catch {
    return null;
  }
}

function backgroundOf(model: XmlElement): string | null {
  const bg = attr(model, 'background');
  return bg && bg !== 'none' ? bg : null;
}

/** `true` if the model draws anything: a vertex or an edge (the root cell and layers draw nothing). */
function hasDrawableCells(model: XmlElement | null): boolean {
  if (!model) return false;
  const visit = (el: XmlElement): boolean =>
    el.children.some((c) => c.kind === 'element' && ((c.name === 'mxCell' && (attr(c, 'vertex') === '1' || attr(c, 'edge') === '1')) || visit(c)));
  return visit(model);
}

// --- canonical form -------------------------------------------------------------------------------------------------

/** The model of an empty page: the root cell and its default layer. */
export const EMPTY_MODEL_XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';

/** `mxfile` attributes that change on every save without meaning anything (IMPLEMENTATION 3.9 rule 1). */
export const VOLATILE_FILE = new Set(['host', 'modified', 'agent', 'etag', 'version', 'type', 'pages', 'userAgent', 'editor', 'compressed']);
/** `mxGraphModel` attributes that follow the viewport. */
export const VOLATILE_MODEL = new Set(['dx', 'dy']);
/**
 * Attributes draw.io leaves out when they have their default value (its codec skips what equals a fresh object), so a
 * file written elsewhere with `y="0"` is the same diagram as draw.io's copy without it (undo back to the saved state).
 */
export const DEFAULT_ATTRS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  mxGeometry: { x: '0', y: '0', width: '0', height: '0', relative: '0' },
  mxPoint: { x: '0', y: '0' },
};

export interface ParsedFile {
  readonly src: string;
  readonly root: XmlElement;
  /** Per `<diagram>` (in order): the element and its model (decompressed when the page was compressed). */
  readonly pages: readonly { readonly el: XmlElement; readonly id: string | null; readonly model: XmlElement | null; readonly compressed: boolean }[];
}

/** Parses an `mxfile` (or a bare `mxGraphModel`, which becomes a one-page file) and decompresses its pages. */
export async function parseFile(xml: string): Promise<ParsedFile> {
  const doc = parseXml(xml);
  let root = doc.root;
  if (root.name === 'mxGraphModel') {
    root = {
      kind: 'element',
      name: 'mxfile',
      attrs: [],
      start: 0,
      end: 0,
      children: [{ kind: 'element', name: 'diagram', attrs: [], start: root.start, end: root.end, children: [root] }],
    };
  }
  if (root.name !== 'mxfile') throw new GitEditError('PARSE_ERROR', `The diagram file has an unexpected root element <${root.name}>.`);
  const pages: ParsedFile['pages'][number][] = [];
  for (const el of childElements(root, 'diagram')) {
    const model = childElements(el, 'mxGraphModel')[0] ?? null;
    if (model) {
      pages.push({ el, id: attr(el, 'id'), model, compressed: false });
      continue;
    }
    const data = textOf(el).trim();
    if (data === '') {
      pages.push({ el, id: attr(el, 'id'), model: null, compressed: false });
      continue;
    }
    const inner = parseXml(await decompressDiagram(data)).root;
    pages.push({ el, id: attr(el, 'id'), model: inner.name === 'mxGraphModel' ? inner : null, compressed: true });
  }
  return { src: xml, root, pages };
}

export function canonicalElement(el: XmlElement, drop: ReadonlySet<string> = new Set()): string {
  const defaults = DEFAULT_ATTRS[el.name];
  const attrs = el.attrs
    .filter(([k, v]) => !drop.has(k) && defaults?.[k] !== v)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
    .join('');
  const children = el.children
    .map((c) => {
      if (c.kind === 'text') return c.text.trim() === '' ? '' : escapeAttr(c.text);
      return canonicalElement(c, c.name === 'mxGraphModel' ? VOLATILE_MODEL : new Set());
    })
    .join('');
  return `<${el.name}${attrs}>${children}</${el.name}>`;
}

function canonicalPage(p: ParsedFile['pages'][number]): string {
  const head = canonicalElement({ ...p.el, children: [] });
  return head.slice(0, -'</diagram>'.length) + (p.model ? canonicalElement(p.model, VOLATILE_MODEL) : '') + '</diagram>';
}

/** What the canonical form leaves out of `mxfile`: volatile attributes and GitEdit's image page (compared on its own). */
const CANONICAL_FILE_DROP = new Set([...VOLATILE_FILE, IMAGE_PAGE_ATTR]);

function canonicalFile(f: ParsedFile): string {
  const head = canonicalElement({ ...f.root, children: [] }, CANONICAL_FILE_DROP);
  return head.slice(0, -'</mxfile>'.length) + f.pages.map(canonicalPage).join('') + '</mxfile>';
}

/**
 * The canonical form of a diagram (IMPLEMENTATION 3.9 rule 1): pages decompressed, attributes sorted, volatile
 * attributes (`host`, `modified`, `agent`, `etag`, `version`, `dx`, `dy`, …) and formatting whitespace ignored. Two
 * files with the same canonical form show the same diagram. Dirty tracking compares canonical forms, never draw.io's
 * own `modified` flag.
 */
export async function canonicalDiagramXml(xml: string): Promise<string> {
  return canonicalFile(await parseFile(xml));
}

// --- normalized save ------------------------------------------------------------------------------------------------

export interface DiagramSaveInput {
  readonly format: DiagramFormat;
  /** Repository path (stable SVG ids for new files). */
  readonly path: string;
  /** The file as it is on disk now; `null` for a new file. */
  readonly baseline: Uint8Array | null;
  /** draw.io's uncompressed `mxfile` XML of the edited diagram (export format `xml`). */
  readonly xml: string;
  /** The image draw.io exported: SVG text (`xmlsvg`) for `.drawio.svg`, PNG bytes (`xmlpng`) for `.drawio.png`. */
  readonly image?: string | Uint8Array;
  /**
   * Index of the page the image shows (default 0, the first page; FR-DIO-07). Only the blank-image guard reads it: an
   * empty page legitimately exports as a 1×1 image.
   */
  readonly imagePage?: number;
  /**
   * The page chosen for the image of this file (F22, {@link IMAGE_PAGE_ATTR}): a page id to store, `null` to remove
   * the choice. Without it the choice stays as it is (the XML's own, else the baseline's). A choice that names no page
   * of the diagram (the page was deleted) is dropped. Changing it alone is a change, written like any other.
   */
  readonly imagePageId?: string | null;
}

export interface DiagramSaveOutput {
  /** Bytes to write, or `null` when the diagram did not change (a no-op save writes nothing). */
  readonly bytes: Uint8Array | null;
  /** The normalized `mxfile` XML that went into the file (the new baseline for dirty tracking). */
  readonly xml: string;
}

/**
 * `DrawioNormalizer` (IMPLEMENTATION 3.9 "Deterministic output", FR-DIO-02): turns what draw.io exported into the
 * bytes to write, so diagram files stay editable, render on GitHub and change only where they were edited.
 *
 * 1. No-op saves write nothing (canonical forms equal).
 * 2. `mxfile` volatile attributes keep the baseline's values (`host`, `agent`, `version`, …); new files get
 *    `host="GitEdit"` only. `mxGraphModel@dx/dy` keep the baseline's values or are dropped.
 * 3. Pages that did not change are spliced back verbatim (compressed pages stay compressed). Changed pages are
 *    written as pretty, uncompressed XML, unless the page was compressed before: then it is compressed again, as
 *    draw.io compresses it (Q-37: existing compressed files stay compressed). A new page in a file whose pages are all
 *    compressed is compressed too; new files are uncompressed.
 * 4. `.drawio.svg`: draw.io's SVG with `content` replaced by the normalized XML (newlines as `&#10;`), the random
 *    `ge-svg-…` id replaced by a stable one, and the baseline's XML declaration / DOCTYPE kept.
 * 5. `.drawio.png`: the exported image (validated: not draw.io's 1×1 blank unless the image's page is empty) with the
 *    `mxfile` chunk rewritten. The pixels are kept as exported (scale 1, no `pHYs`; D-27).
 * 6. `.drawio`: the pretty XML, with the baseline's line endings, BOM and final newline.
 * 7. GitEdit's image page (`gitedit-image-page`, F22) is kept from the baseline when draw.io left it out, set or removed
 *    by `imagePageId`, and dropped when its page is gone.
 */
export async function normalizeDiagramSave(input: DiagramSaveInput): Promise<DiagramSaveOutput> {
  const baselineXml = input.baseline ? await extractDiagramXml(input.baseline, input.format) : null;
  const next = await parseFile(input.xml);
  let base: ParsedFile | null = null;
  if (baselineXml) {
    try {
      base = await parseFile(baselineXml);
    } catch {
      base = null; // An unreadable baseline is replaced as a whole.
    }
  }
  const pageIds = new Set(next.pages.map((p) => p.id).filter((id) => id !== null));
  const chosen = input.imagePageId !== undefined ? input.imagePageId : (attr(next.root, IMAGE_PAGE_ATTR) ?? (base ? attr(base.root, IMAGE_PAGE_ATTR) : null));
  const imagePageId = chosen !== null && pageIds.has(chosen) ? chosen : null;
  const baseImagePage = base ? attr(base.root, IMAGE_PAGE_ATTR) : null;
  if (base && canonicalFile(base) === canonicalFile(next) && baseImagePage === imagePageId) return { bytes: null, xml: baselineXml! };
  const xml = await mxfileText(next, base, imagePageId);
  switch (input.format) {
    case 'drawio':
      return { bytes: textBytesLike(xml, input.baseline), xml };
    case 'drawio.svg':
      return { bytes: toUtf8(svgWithContent(svgExport(input.image), xml, input.path, input.baseline ? utf8(input.baseline) : null)), xml };
    case 'drawio.png':
      return { bytes: pngWithContent(pngExport(input.image, next.pages[input.imagePage ?? 0] ?? next.pages[0]), xml), xml };
  }
}

/** The `mxfile` text to store (rules 2 and 3). */
async function mxfileText(next: ParsedFile, base: ParsedFile | null, imagePageId: string | null): Promise<string> {
  const basePages = new Map<string, ParsedFile['pages'][number]>();
  for (const p of base?.pages ?? []) if (p.id !== null) basePages.set(p.id, p);
  // Q-37: a file whose pages are all compressed keeps writing compressed pages (new pages included).
  const baseCompressed = !!base && base.pages.length > 0 && base.pages.every((p) => p.compressed || p.model === null);
  const baseHasCompressed = !!base && base.pages.some((p) => p.compressed);
  const compress = (old: ParsedFile['pages'][number] | undefined): boolean => (old ? old.compressed : baseCompressed && baseHasCompressed);
  // Decided before the attributes are copied: `compressed="true"` stays only while every written page is compressed.
  const written = next.pages.map((p) => {
    const old = p.id !== null ? basePages.get(p.id) : undefined;
    const same = !!old && canonicalPage(old) === canonicalPage(p);
    return { p, old, same, compressed: same ? old!.compressed : !!p.model && compress(old) };
  });
  const allCompressed = written.length > 0 && written.every((w) => w.compressed || w.p.model === null);
  const fileAttrs: (readonly [string, string])[] = [];
  const nextAttrs = new Map(next.root.attrs);
  if (base) {
    for (const [k, v] of base.root.attrs) {
      if (k === 'pages') fileAttrs.push([k, String(next.pages.length)]);
      else if (k === IMAGE_PAGE_ATTR) {
        if (imagePageId !== null) fileAttrs.push([k, imagePageId]);
      } else if (k === 'compressed') {
        if ((v === 'true') === allCompressed) fileAttrs.push([k, v]);
      } else if (VOLATILE_FILE.has(k)) fileAttrs.push([k, v]);
      else if (nextAttrs.has(k)) fileAttrs.push([k, nextAttrs.get(k)!]);
    }
    const seen = new Set(base.root.attrs.map(([k]) => k));
    for (const [k, v] of next.root.attrs) if (!seen.has(k) && !VOLATILE_FILE.has(k) && k !== IMAGE_PAGE_ATTR) fileAttrs.push([k, v]);
  } else {
    fileAttrs.push(['host', 'GitEdit']);
    for (const [k, v] of next.root.attrs) if (!VOLATILE_FILE.has(k) && k !== IMAGE_PAGE_ATTR) fileAttrs.push([k, v]);
  }
  // The image page goes last when it is new (an existing one keeps its place).
  if (imagePageId !== null && !fileAttrs.some(([k]) => k === IMAGE_PAGE_ATTR)) fileAttrs.push([IMAGE_PAGE_ATTR, imagePageId]);
  const verbatim = new Map<XmlElement, string>();
  const pages: XmlElement[] = [];
  for (const { p, old, same, compressed } of written) {
    if (old && same) {
      // LF like the rest of the text (XML reads CRLF as LF): `textBytesLike` restores the baseline's CRLF once.
      verbatim.set(p.el, base!.src.slice(old.el.start, old.el.end).replace(/\r\n/g, '\n'));
      pages.push(p.el);
      continue;
    }
    let model = p.model;
    if (model) {
      const keep = old?.model ? new Map(old.model.attrs.filter(([k]) => VOLATILE_MODEL.has(k))) : new Map<string, string>();
      const attrs: (readonly [string, string])[] = [];
      for (const [k, v] of model.attrs) {
        if (!VOLATILE_MODEL.has(k)) attrs.push([k, v]);
        else if (keep.has(k)) attrs.push([k, keep.get(k)!]);
      }
      model = { ...model, attrs };
    }
    if (model && compressed) {
      // draw.io's `Graph.compress` of the model as one line (`mxUtils.getXml`), the page element keeping its attributes.
      pages.push({ ...p.el, children: [{ kind: 'text', text: await compressDiagram(serializeXml(model)) }] });
      continue;
    }
    pages.push({ ...p.el, children: model ? [model] : p.compressed ? [] : p.el.children });
  }
  const root: XmlElement = { ...next.root, attrs: fileAttrs, children: pages };
  return prettyXml(root, { verbatim: (el) => verbatim.get(el) ?? null });
}

function textBytesLike(xml: string, baseline: Uint8Array | null): Uint8Array {
  let text = xml;
  let bom = false;
  if (baseline) {
    const old = new TextDecoder('utf-8', { ignoreBOM: true }).decode(baseline);
    bom = old.charCodeAt(0) === 0xfeff;
    if (/\r\n/.test(old)) text = text.replace(/\n/g, '\r\n');
    if (/\r?\n$/.test(old)) text += /\r\n/.test(old) ? '\r\n' : '\n';
  } else text += '\n';
  const bytes = toUtf8(text);
  if (!bom) return bytes;
  const out = new Uint8Array(bytes.length + 3);
  out.set([0xef, 0xbb, 0xbf], 0);
  out.set(bytes, 3);
  return out;
}

function svgExport(image: string | Uint8Array | undefined): string {
  if (typeof image !== 'string' || !svgRootTag(image)) throw new GitEditError('INVALID_ARGUMENT', 'The diagram editor did not return an SVG image.');
  return image;
}

function pngExport(image: string | Uint8Array | undefined, page: ParsedFile['pages'][number] | undefined): Uint8Array {
  if (!(image instanceof Uint8Array) || !isPng(image)) throw new GitEditError('INVALID_ARGUMENT', 'The diagram editor did not return a PNG image.');
  const { width, height } = pngSize(image);
  // draw.io returns a 1×1 blank image when canvas export is unavailable (IMPLEMENTATION 3.9 "Known bugs"). An empty
  // page exports as 1×1 too, so that one is accepted; the smallest real shape (a 10×10 dot) already exports as 12×12.
  if (width <= 1 && height <= 1 && hasDrawableCells(page?.model ?? null))
    throw new GitEditError('INTERNAL', 'The diagram editor returned a blank image. The file was not changed.');
  return image;
}

/** Replaces the SVG's `content` with `xml`, pins the adaptive-colour id and keeps the baseline's prolog (rule 4). */
export function svgWithContent(svg: string, xml: string, path: string, baseline: string | null): string {
  const root = svgRootTag(svg);
  if (!root) throw new GitEditError('INVALID_ARGUMENT', 'The diagram editor did not return an SVG image.');
  const content = root.attrs.get('content');
  let out = content
    ? svg.slice(0, content.start) + escapeAttr(xml) + svg.slice(content.end)
    : svg.slice(0, root.end - (svg[root.end - 2] === '/' ? 2 : 1)) +
      ` content="${escapeAttr(xml)}"` +
      svg.slice(root.end - (svg[root.end - 2] === '/' ? 2 : 1));
  const id = svgRootTag(out)?.attrs.get('id')?.value;
  if (id && /^ge-svg-[\w-]+$/.test(id)) {
    const baseId = baseline ? svgRootTag(baseline)?.attrs.get('id')?.value : undefined;
    const stable = baseId && /^ge-svg-[\w-]+$/.test(baseId) ? baseId : `ge-svg-${fnv1a(path)}`;
    out = out.split(id).join(stable);
  }
  if (baseline !== null) {
    const oldRoot = svgRootTag(baseline);
    const newRoot = svgRootTag(out);
    if (oldRoot && newRoot) out = baseline.slice(0, oldRoot.start) + out.slice(newRoot.start);
    if (baseline.endsWith('\n') && !out.endsWith('\n')) out += '\n';
  }
  return out;
}

function pngWithContent(png: Uint8Array, xml: string): Uint8Array {
  return writePngDiagram(png, xml);
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
