import type { Node as PMNode, Schema } from 'prosemirror-model';
import type { Nodes, RootContent } from 'mdast';
import type { BlockKind, ParsedDocument, RawRange } from '@gitedit/markdown';
import type { BlockId, BlockIndex, BlockRecord, BlockStyle, ConflictOptions, InlineAtom } from '../types';
import { collectDefs, EMPTY_DEFS, type Defs } from './defs';
import type { SrcNode } from './model';
import { makeProjectCtx, projectChildren, type Projected } from './project';
import { conflictsUnstable, parseFragment, fragmentNodes } from './parser';

/**
 * Top-level block records and the block index (IMPLEMENTATION 3.4 `BlockRecord`, `BlockIndex`).
 */
export class Record implements BlockRecord {
  readonly id: BlockId;
  readonly range: { readonly from: number; readonly to: number };
  readonly kind: BlockKind;
  readonly style: BlockStyle;
  readonly raw: boolean;
  readonly pm: PMNode;
  /** Source tree of the block (offsets relative to `range.from`). */
  readonly src: SrcNode;
  /** Empty paragraph without bytes. */
  readonly phantom: boolean;
  /** mdast nodes (positions absolute in the parse they came from) and the record start in that parse. */
  readonly #nodes: readonly RootContent[];
  readonly #nodesBase: number;
  /** Set when the nodes are older than the bytes (fast path): the block's current text, parsed on demand. */
  readonly #staleText: string | null;
  #mdast: RootContent | undefined;

  constructor(init: {
    id: BlockId;
    range: { from: number; to: number };
    kind: BlockKind;
    style: BlockStyle;
    raw: boolean;
    pm: PMNode;
    src: SrcNode;
    nodes: readonly RootContent[];
    nodesBase: number;
    phantom?: boolean;
    staleText?: string | null;
  }) {
    this.id = init.id;
    this.range = init.range;
    this.kind = init.kind;
    this.style = init.style;
    this.raw = init.raw;
    this.pm = init.pm;
    this.src = init.src;
    this.#nodes = init.nodes;
    this.#nodesBase = init.nodesBase;
    this.phantom = init.phantom ?? false;
    this.#staleText = init.staleText ?? null;
  }

  /** mdast node with positions relative to the record start (computed on first access). */
  get mdast(): RootContent {
    if (!this.#mdast) {
      if (this.#staleText !== null) {
        const f = parseFragment(this.#staleText);
        const n = fragmentNodes(f)[0];
        this.#mdast = n ? (relativeClone(n as Nodes, f.start) as RootContent) : ({ type: 'paragraph', children: [] } as RootContent);
      } else {
        const first = this.#nodes[0];
        this.#mdast = first ? (relativeClone(first as Nodes, this.#nodesBase) as RootContent) : ({ type: 'paragraph', children: [] } as RootContent);
      }
    }
    return this.#mdast;
  }

  /** The mdast nodes of the block (absolute positions in their parse; may predate inline edits). */
  mdastNodes(): readonly RootContent[] {
    return this.#nodes;
  }

  get atoms(): readonly InlineAtom[] | undefined {
    return this.src.kind === 'text' ? this.src.atoms : undefined;
  }

  /** Same record moved by `delta`. */
  shifted(delta: number): Record {
    if (delta === 0) return this;
    return this.with({ range: { from: this.range.from + delta, to: this.range.to + delta } });
  }

  with(patch: Partial<{ range: { from: number; to: number }; pm: PMNode; src: SrcNode; id: BlockId; staleText: string }>): Record {
    const r = new Record({
      id: patch.id ?? this.id,
      range: patch.range ?? this.range,
      kind: this.kind,
      style: this.style,
      raw: this.raw,
      pm: patch.pm ?? this.pm,
      src: patch.src ?? this.src,
      nodes: this.#nodes,
      nodesBase: this.#nodesBase,
      phantom: this.phantom,
      staleText: patch.staleText ?? this.#staleText,
    });
    if (patch.staleText === undefined && patch.src === undefined) r.#mdast = this.#mdast;
    return r;
  }
}

function relativeClone(n: Nodes, base: number): Nodes {
  const out: { [k: string]: unknown } = {};
  for (const [k, v] of Object.entries(n)) {
    if (k === 'position' && v) {
      const p = v as { start: { line: number; column: number; offset?: number }; end: { line: number; column: number; offset?: number } };
      out[k] = {
        start: { ...p.start, offset: (p.start.offset ?? 0) - base },
        end: { ...p.end, offset: (p.end.offset ?? 0) - base },
      };
    } else if (k === 'children' && Array.isArray(v)) out[k] = (v as Nodes[]).map((c) => relativeClone(c, base));
    else out[k] = v;
  }
  return out as unknown as Nodes;
}

export class Index implements BlockIndex {
  readonly records: readonly Record[];
  /** Definitions the projection resolved references with (fragment parses append them). */
  readonly defs: Defs;
  /** id → position of its first record (shared between indexes whose ids sit at the same positions). */
  /** git's conflict regions of the page (every parse of it, the document and its block windows, uses them). */
  readonly conflicts: ConflictOptions | null;
  /** A region the finder found is left to Markdown (`conflictsUnstable`): every change re-projects the whole page. */
  readonly conflictsUnstable: boolean;
  #idPos: Map<BlockId, number> | undefined;
  #phantoms: number | undefined;
  #hasConflict: boolean | undefined;

  /** `phantoms`: how many records are phantoms, when the creator knows (the printer carries it over per keystroke). */
  constructor(
    records: readonly Record[],
    defs: Defs = EMPTY_DEFS,
    sameIdsAs?: Index,
    phantoms?: number,
    conflicts: ConflictOptions | null = null,
    unstable = false,
  ) {
    this.records = records;
    this.defs = defs;
    this.conflicts = conflicts;
    this.conflictsUnstable = unstable;
    if (sameIdsAs) this.#idPos = sameIdsAs.#idPos;
    this.#phantoms = phantoms;
  }

  byId(id: BlockId): Record | undefined {
    if (!this.#idPos) {
      const m = new Map<BlockId, number>();
      this.records.forEach((r, i) => {
        if (!m.has(r.id)) m.set(r.id, i);
      });
      this.#idPos = m;
    }
    const i = this.#idPos.get(id);
    return i === undefined ? undefined : this.records[i];
  }

  /** Index of `id`'s first record, or -1. */
  positionOf(id: BlockId): number {
    const r = this.byId(id);
    return r ? (this.#idPos!.get(id) ?? -1) : -1;
  }

  /** Some record is a git conflict region (FR-GIT-03). */
  get hasConflict(): boolean {
    this.#hasConflict ??= this.conflicts !== null && this.records.some((r) => r.raw && r.pm.attrs['kind'] === 'conflict');
    return this.#hasConflict;
  }

  /** Some record is a phantom (an empty paragraph without bytes). */
  get hasPhantom(): boolean {
    return this.phantoms > 0;
  }

  /** How many records are phantoms. */
  get phantoms(): number {
    this.#phantoms ??= this.records.reduce((n, r) => n + (r.phantom ? 1 : 0), 0);
    return this.#phantoms;
  }

  at(offset: number): Record | undefined {
    const rs = this.records;
    let lo = 0;
    let hi = rs.length - 1;
    let best: Record | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = rs[mid]!;
      if (r.range.from <= offset) {
        best = r;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return best ?? rs[0];
  }
}

/** A record from a projected top-level group; `shift` maps parse offsets to canonical offsets (`canonical = parse + shift`). */
export function recordFromProjected(p: Projected, shift: number, style: BlockStyle): Record {
  return new Record({
    id: p.src.id,
    range: { from: shift + p.src.from, to: shift + p.src.to },
    kind: p.kind,
    style,
    raw: p.raw,
    pm: p.pm,
    src: p.src,
    nodes: p.nodes,
    nodesBase: p.src.from,
  });
}

/** Projects the top-level nodes of a parse (`text` is the parsed text). */
export function projectTopLevel(
  text: string,
  nodes: readonly RootContent[],
  schema: Schema,
  defs: Defs,
  raw: readonly RawRange[],
): { projected: Projected[]; styles: BlockStyle[] } {
  const ctx = makeProjectCtx(text, schema, defs, raw);
  const projected = projectChildren(ctx, nodes, 0, [], true);
  return { projected, styles: projected.map((p) => p.style ?? {}) };
}

/** Phantom top-level paragraph (empty document, document with only front matter, an empty paragraph). */
export function phantomRecord(schema: Schema, at: number, id: BlockId, pm?: PMNode): Record {
  const node = pm ?? schema.nodes['paragraph']!.create({ blockId: id });
  return new Record({
    id,
    range: { from: at, to: at },
    kind: 'paragraph',
    style: {},
    raw: false,
    pm: node,
    src: { kind: 'text', id, pm: node, from: 0, to: 0, cFrom: 0, cTo: 0, atoms: [], phantom: true },
    nodes: [],
    nodesBase: at,
    phantom: true,
  });
}

/** A projected document: doc, records and the definitions references were resolved with. */
export interface DocProjection {
  readonly doc: PMNode;
  readonly index: Index;
  readonly defs: Defs;
}

/** Full projection of a parsed document. */
export function projectParsedDocument(
  parsed: ParsedDocument,
  raw: readonly RawRange[],
  schema: Schema,
  newId: () => BlockId,
  conflicts: ConflictOptions | null = null,
): DocProjection {
  const defs = collectDefs(parsed.mdast.children as Nodes[]);
  const { projected, styles } = projectTopLevel(parsed.text, parsed.mdast.children, schema, defs, raw);
  const records: Record[] = projected.map((p, i) => recordFromProjected(p, 0, styles[i]!));
  if (!records.some((r) => r.pm.type.name !== 'front_matter')) {
    const at = records.length ? records[records.length - 1]!.range.to : 0;
    records.push(phantomRecord(schema, at, newId()));
  }
  const doc = schema.nodes['doc']!.create(
    null,
    records.map((r) => r.pm),
  );
  return { doc, index: new Index(records, defs, undefined, undefined, conflicts, conflictsUnstable(parsed)), defs };
}
