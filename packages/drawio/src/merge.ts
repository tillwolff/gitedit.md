import { canonicalElement, DEFAULT_ATTRS, EMPTY_MODEL_XML, parseFile, VOLATILE_MODEL, type ParsedFile } from './diagram';
import { attr, childElements, escapeAttr, parseXml, serializeXml, type XmlElement, type XmlNode } from './xml';

/**
 * Three versions of one diagram combined (FR-REPO-09, D-38): the open editor's changes not written yet (`mine`) and
 * the file another program changed meanwhile (`theirs`), both made from `base`. Pages, cells, their attributes and the
 * keys of a cell's `style` are matched by id and name and merged three ways, so changes to different shapes, or to
 * different properties of one shape (moved here, recoloured there), combine on their own. What both changed
 * differently is a conflict the user decides ({@link DiagramConflict}). DOM-free; runs where the editor runs.
 */
export interface DiagramConflict {
  /** The key of the choice: `<page>` (a whole page), `<page>:settings`, `<page>/<cell>`, or `diagram`. */
  readonly id: string;
  /** 1-based, in page and cell order ("Overlap 2"). */
  readonly index: number;
  readonly pageId: string;
  readonly pageName: string;
  /**
   * What both changed: a shape or a connector; a page's settings (name, grid, background, size); a whole page one side
   * deleted while the other changed it; or the whole diagram, when a version could not be read as one.
   */
  readonly kind: 'shape' | 'connector' | 'settings' | 'page' | 'diagram';
  /** The shape's label, a connector's label or its ends ("Build → Staging"), the page's name; `''` when it has none. */
  readonly label: string;
  /** What each side did with it: changed (or added) it, or deleted it. */
  readonly mine: 'changed' | 'deleted';
  readonly theirs: 'changed' | 'deleted';
}

/** Which version a conflict keeps. */
export type DiagramChoice = 'mine' | 'theirs';
export type DiagramChoices = Readonly<Record<string, DiagramChoice>>;

export interface DiagramMerge {
  readonly conflicts: readonly DiagramConflict[];
  /** The combined diagram (an uncompressed `mxfile`), each conflict decided by `choices` (`mine` where none is given). */
  xml(choices?: DiagramChoices): string;
  /** One page of {@link xml} as a diagram of its own (the render instance draws the first page); `null` when gone. */
  pageXml(pageId: string, choices?: DiagramChoices): string | null;
}

/** Merges `mine` and `theirs`, both made from `base` (any of them an `mxfile` or a bare `mxGraphModel`). Never rejects. */
export async function mergeDiagrams(base: string, mine: string, theirs: string): Promise<DiagramMerge> {
  let files: [ParsedFile, ParsedFile, ParsedFile];
  try {
    files = await Promise.all([parseFile(base), parseFile(mine), parseFile(theirs)]);
  } catch {
    return wholeDiagram(mine, theirs);
  }
  const [b, m, t] = files.map(pagesOf) as [Map<string, Page>, Map<string, Page>, Map<string, Page>];
  const order = mergeOrder([...b.keys()], [...m.keys()], [...t.keys()]);
  const pages: MergedPage[] = [];
  const conflicts: DiagramConflict[] = [];
  const add = (c: Omit<DiagramConflict, 'index'>) => conflicts.push({ ...c, index: conflicts.length + 1 });
  for (const id of order) {
    const pb = b.get(id) ?? null;
    const pm = m.get(id) ?? null;
    const pt = t.get(id) ?? null;
    const name = (pm ?? pt ?? pb)!.name;
    const [km, kt, kb] = [pageKey(pm), pageKey(pt), pageKey(pb)];
    if (km === kt || kt === kb) pages.push({ id, fixed: pm });
    else if (km === kb) pages.push({ id, fixed: pt });
    else if (!pb || !pm || !pt) {
      add({ id, pageId: id, pageName: name, kind: 'page', label: name, mine: pm ? 'changed' : 'deleted', theirs: pt ? 'changed' : 'deleted' });
      pages.push({ id, choose: { mine: pm, theirs: pt } });
    } else pages.push(mergePage(pb, pm, pt, add));
  }
  const fileAttrs = files[1].root.attrs.filter(([k]) => k !== 'compressed' && k !== 'pages');
  const build = (choices: DiagramChoices, only?: string): string => {
    const out: string[] = [];
    for (const p of pages) {
      if (only !== undefined && p.id !== only) continue;
      const page = resolvePage(p, choices);
      if (page) out.push(writePage(page));
    }
    return `<mxfile${fileAttrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')}>${out.join('')}</mxfile>`;
  };
  return {
    conflicts,
    xml: (choices = {}) => build(choices),
    pageXml: (pageId, choices = {}) => {
      const p = pages.find((x) => x.id === pageId);
      return p && resolvePage(p, choices) ? build(choices, pageId) : null;
    },
  };
}

// --- pages ------------------------------------------------------------------------------------------------------------

interface Page {
  readonly id: string;
  readonly name: string;
  /** The `<diagram>` element's attributes. */
  readonly attrs: readonly (readonly [string, string])[];
  readonly model: XmlElement;
  /** The model's cells by id, and their order. */
  readonly cells: ReadonlyMap<string, XmlElement>;
  readonly order: readonly string[];
}

/** A page of the result: as one side has it (`fixed`, `null`: gone), the user's choice, or merged cell by cell. */
type MergedPage =
  | { readonly id: string; readonly fixed: Page | null }
  | { readonly id: string; readonly choose: { readonly mine: Page | null; readonly theirs: Page | null } }
  | {
      readonly id: string;
      readonly settings: Settings | { readonly conflict: string; readonly mine: Settings; readonly theirs: Settings };
      readonly cells: readonly MergedCell[];
    };

interface Settings {
  readonly attrs: readonly (readonly [string, string])[];
  readonly modelAttrs: readonly (readonly [string, string])[];
}

type MergedCell = { readonly el: XmlElement | null } | { readonly conflict: string; readonly mine: XmlElement | null; readonly theirs: XmlElement | null };

function pagesOf(f: ParsedFile): Map<string, Page> {
  const out = new Map<string, Page>();
  f.pages.forEach((p, i) => {
    const id = p.id ?? `page-${i + 1}`;
    const model = p.model ?? parseXml(EMPTY_MODEL_XML).root;
    const root = childElements(model, 'root')[0];
    const cells = new Map<string, XmlElement>();
    const order: string[] = [];
    for (const el of root ? childElements(root) : []) {
      const cid = attr(el, 'id');
      if (cid === null || cells.has(cid)) continue;
      cells.set(cid, el);
      order.push(cid);
    }
    out.set(id, { id, name: attr(p.el, 'name') ?? `Page-${i + 1}`, attrs: p.el.attrs, model, cells, order });
  });
  return out;
}

function pageKey(p: Page | null): string | null {
  if (!p) return null;
  const head = canonicalElement({ kind: 'element', name: 'diagram', attrs: p.attrs, children: [], start: 0, end: 0 });
  return head + canonicalElement(p.model, VOLATILE_MODEL);
}

function settingsOf(p: Page): Settings {
  return { attrs: p.attrs, modelAttrs: p.model.attrs };
}

function mergePage(b: Page, m: Page, t: Page, add: (c: Omit<DiagramConflict, 'index'>) => void): MergedPage {
  const name = m.name;
  // The page's name and attributes, and its model's (grid, background, size): one setting each; the viewport is mine.
  const attrs = mergeAttrs(b.attrs, m.attrs, t.attrs, 'diagram');
  const modelAttrs = mergeAttrs(b.model.attrs, m.model.attrs, t.model.attrs, 'mxGraphModel', VOLATILE_MODEL);
  let settings: Extract<MergedPage, { settings: unknown }>['settings'];
  if (attrs && modelAttrs) settings = { attrs, modelAttrs };
  else {
    const id = `${m.id}:settings`;
    add({ id, pageId: m.id, pageName: name, kind: 'settings', label: name, mine: 'changed', theirs: 'changed' });
    settings = { conflict: id, mine: settingsOf(m), theirs: settingsOf(t) };
  }
  const cells: MergedCell[] = [];
  for (const cid of mergeOrder(b.order, m.order, t.order)) {
    const [cb, cm, ct] = [b.cells.get(cid) ?? null, m.cells.get(cid) ?? null, t.cells.get(cid) ?? null];
    const merged = mergeElement(cb, cm, ct);
    if (merged) {
      cells.push(merged);
      continue;
    }
    const id = `${m.id}/${cid}`;
    const any = (cm ?? ct)!;
    const edge = attr(carrier(any), 'edge') === '1';
    add({
      id,
      pageId: m.id,
      pageName: name,
      kind: edge ? 'connector' : 'shape',
      label: labelOf(any, edge, [m, t, b]),
      mine: cm ? 'changed' : 'deleted',
      theirs: ct ? 'changed' : 'deleted',
    });
    cells.push({ conflict: id, mine: cm, theirs: ct });
  }
  return { id: m.id, settings, cells };
}

interface ResolvedPage {
  readonly attrs: readonly (readonly [string, string])[];
  readonly modelAttrs: readonly (readonly [string, string])[];
  readonly cells: readonly XmlElement[];
}

function resolvePage(p: MergedPage, choices: DiagramChoices): ResolvedPage | null {
  if ('fixed' in p || 'choose' in p) {
    const page = 'fixed' in p ? p.fixed : choices[p.id] === 'theirs' ? p.choose.theirs : p.choose.mine;
    return page ? { attrs: page.attrs, modelAttrs: page.model.attrs, cells: page.order.map((id) => page.cells.get(id)!) } : null;
  }
  const s = 'conflict' in p.settings ? (choices[p.settings.conflict] === 'theirs' ? p.settings.theirs : p.settings.mine) : p.settings;
  const cells: XmlElement[] = [];
  for (const c of p.cells) {
    const el = 'conflict' in c ? (choices[c.conflict] === 'theirs' ? c.theirs : c.mine) : c.el;
    if (el) cells.push(el);
  }
  return { attrs: s.attrs, modelAttrs: s.modelAttrs, cells: withReferences(cells) };
}

function writePage(p: ResolvedPage): string {
  const model: XmlElement = {
    kind: 'element',
    name: 'mxGraphModel',
    attrs: p.modelAttrs,
    start: 0,
    end: 0,
    children: [{ kind: 'element', name: 'root', attrs: [], start: 0, end: 0, children: p.cells }],
  };
  return serializeXml({ kind: 'element', name: 'diagram', attrs: p.attrs, start: 0, end: 0, children: [model] });
}

/**
 * Cells whose parent the merge dropped (one side deleted a group or layer the other drew into) move to the first
 * layer; connectors whose end is gone keep their route without it. draw.io would otherwise not open the page.
 */
function withReferences(cells: readonly XmlElement[]): XmlElement[] {
  const ids = new Set(cells.map((c) => attr(c, 'id')));
  const rootCell = cells.find((c) => attr(carrier(c), 'parent') === null);
  const rootId = rootCell ? attr(rootCell, 'id') : null;
  const layer = cells.find((c) => rootId !== null && attr(carrier(c), 'parent') === rootId);
  const layerId = layer ? attr(layer, 'id') : rootId;
  return cells.map((c) => {
    const inner = carrier(c);
    const fix = inner.attrs.flatMap(([k, v]): (readonly [string, string])[] => {
      if (k === 'parent' && !ids.has(v)) return layerId !== null ? [[k, layerId]] : [];
      if ((k === 'source' || k === 'target') && !ids.has(v)) return [];
      return [[k, v]];
    });
    if (fix.length === inner.attrs.length && fix.every(([k, v], i) => inner.attrs[i]![0] === k && inner.attrs[i]![1] === v)) return c;
    const fixed: XmlElement = { ...inner, attrs: fix };
    return inner === c ? fixed : { ...c, children: c.children.map((n) => (n === inner ? fixed : n)) };
  });
}

// --- elements ---------------------------------------------------------------------------------------------------------

const keyOf = (el: XmlElement | null): string | null => (el ? canonicalElement(el) : null);

/**
 * Three-way merge of one element: the side that changed it wins; when both did, attribute by attribute (the keys of
 * `style` one by one) and child by child (same names in the same order). `null` when both changed the same thing
 * differently, or one deleted what the other changed.
 */
function mergeElement(b: XmlElement | null, m: XmlElement | null, t: XmlElement | null): { readonly el: XmlElement | null } | null {
  const [kb, km, kt] = [keyOf(b), keyOf(m), keyOf(t)];
  if (km === kt || kt === kb) return { el: m };
  if (km === kb) return { el: t };
  if (!b || !m || !t || b.name !== m.name || m.name !== t.name) return null;
  const attrs = mergeAttrs(b.attrs, m.attrs, t.attrs, m.name);
  if (!attrs) return null;
  const [eb, em, et] = [childElements(b), childElements(m), childElements(t)];
  const [cb, cm, ct] = [eb, em, et].map((list) => list.map((e) => canonicalElement(e)).join(''));
  let children: XmlNode[];
  if (cm === ct || ct === cb) children = em;
  else if (cm === cb) children = et;
  else if (eb.length === em.length && em.length === et.length && em.every((e, i) => e.name === eb[i]!.name && e.name === et[i]!.name)) {
    children = [];
    for (let i = 0; i < em.length; i++) {
      const r = mergeElement(eb[i]!, em[i]!, et[i]!);
      if (!r?.el) return null;
      children.push(r.el);
    }
  } else return null;
  return { el: { ...m, attrs, children } };
}

type Attrs = readonly (readonly [string, string])[];

/**
 * Attribute by attribute (a missing attribute equals draw.io's default, as in the canonical form; the winning side's
 * attribute is kept as written); `keepMine`: taken from `m` as it is.
 */
function mergeAttrs(b: Attrs, m: Attrs, t: Attrs, element: string, keepMine: ReadonlySet<string> = new Set()): Attrs | null {
  const defaults = DEFAULT_ATTRS[element] ?? {};
  const raw = (list: Attrs, k: string) => list.find(([n]) => n === k)?.[1] ?? null;
  const out: (readonly [string, string])[] = [];
  for (const k of new Set([...m.map(([n]) => n), ...t.map(([n]) => n), ...b.map(([n]) => n)])) {
    const [rb, rm, rt] = [raw(b, k), raw(m, k), raw(t, k)];
    const [vb, vm, vt] = [rb, rm, rt].map((v) => v ?? defaults[k] ?? null);
    let v: string | null;
    if (keepMine.has(k) || vm === vt || vt === vb) v = rm;
    else if (vm === vb) v = rt;
    else if (k === 'style' && vb != null && vm != null && vt != null) {
      v = mergeStyle(vb, vm, vt);
      if (v === null) return null;
    } else return null;
    if (v !== null) out.push([k, v]);
  }
  return out;
}

/** draw.io styles (`rounded=1;fillColor=#fff;`, a leading shape name without `=`), key by key; `null` on a clash. */
function mergeStyle(b: string, m: string, t: string): string | null {
  const parse = (s: string) => new Map(s.split(';').flatMap((part): [string, string][] => (part === '' ? [] : [[part.split('=')[0]!, part]])));
  const [pb, pm, pt] = [parse(b), parse(m), parse(t)];
  const out: string[] = [];
  for (const k of new Set([...pm.keys(), ...pt.keys(), ...pb.keys()])) {
    const [vb, vm, vt] = [pb.get(k), pm.get(k), pt.get(k)];
    let v: string | undefined;
    if (vm === vt || vt === vb) v = vm;
    else if (vm === vb) v = vt;
    else return null;
    if (v !== undefined) out.push(v);
  }
  return out.length ? `${out.join(';')};` : '';
}

/**
 * The order of the result's pages or cells: the order of the side that rearranged them (`mine` when both or neither
 * did), with what the other side added put after the item it follows there. Items nobody kept are dropped later.
 */
function mergeOrder(base: readonly string[], mine: readonly string[], theirs: readonly string[]): string[] {
  const inBase = new Set(base);
  const keptOrder = (side: readonly string[]) => {
    const has = new Set(side);
    const a = side.filter((id) => inBase.has(id));
    const c = base.filter((id) => has.has(id));
    return a.every((id, i) => id === c[i]);
  };
  const [primary, other] = keptOrder(mine) && !keptOrder(theirs) ? [theirs, mine] : [mine, theirs];
  const out = [...primary];
  const placed = new Set(out);
  other.forEach((id, i) => {
    if (placed.has(id)) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.indexOf(other[j]!);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    out.splice(at, 0, id);
    placed.add(id);
  });
  return out;
}

// --- labels -----------------------------------------------------------------------------------------------------------

/** The element that carries parent, source, target and geometry: the cell, or the `mxCell` inside an `object` wrapper. */
function carrier(el: XmlElement): XmlElement {
  return el.name === 'mxCell' ? el : (childElements(el, 'mxCell')[0] ?? el);
}

function textLabel(el: XmlElement): string {
  return (attr(el, 'label') ?? attr(el, 'value') ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function labelOf(el: XmlElement, edge: boolean, pages: readonly Page[]): string {
  const own = textLabel(el);
  if (own || !edge) return own;
  const end = (k: 'source' | 'target') => {
    const id = attr(carrier(el), k);
    for (const p of pages) {
      const c = id !== null ? p.cells.get(id) : undefined;
      if (c) return textLabel(c);
    }
    return '';
  };
  const [from, to] = [end('source'), end('target')];
  return from && to ? `${from} → ${to}` : from || to;
}

/** A version that is no readable diagram: one choice, the whole of it. */
function wholeDiagram(mine: string, theirs: string): DiagramMerge {
  const conflict: DiagramConflict = { id: 'diagram', index: 1, pageId: '', pageName: '', kind: 'diagram', label: '', mine: 'changed', theirs: 'changed' };
  const xml = (choices: DiagramChoices = {}) => (choices['diagram'] === 'theirs' ? theirs : mine);
  return { conflicts: [conflict], xml, pageXml: (_page, choices) => xml(choices) };
}
