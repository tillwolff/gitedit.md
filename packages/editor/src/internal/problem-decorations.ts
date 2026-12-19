import { StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration as CMDecoration, EditorView as CMView, type DecorationSet as CMDecorationSet } from '@codemirror/view';
import { BRIDGE_META, offsetRangeToPm, offsetToPm, pmToOffset, type Projection } from '@gitedit/md-bridge';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, type DecorationSource } from 'prosemirror-view';
import type { LiveProblem, ProblemStore } from './problems';

/**
 * Problem decorations (FR-CHECK-07). WYSIWYG: a ProseMirror plugin whose `DecorationSet` is built from the store's
 * canonical ranges (`offsetRangeToPm`) and mapped through ordinary typing; transactions that adopt the canonical
 * projection (`BRIDGE_META`: undo/redo, Source edits, fixes, reloads, corrective prints) and plugin-state resets
 * rebuild it, because `syncTransaction` replaces whole blocks and mapping would lose their decorations. Inline
 * decorations underline text, also inside code, Mermaid and math blocks, whose nested editors draw them at their spot
 * (F34, `codeProblemMarks`); node decorations mark the blocks whose node views show no text to underline (raw blocks,
 * front matter, rules) and problems that cover a code block's fences. Source: a
 * CodeMirror `StateField` of mark decorations mapped through every change (Source mirrors every canonical change).
 * The active problem (card open or just revealed) gets a second, highlighted decoration.
 */

interface ProblemSpec {
  readonly problem: string;
  readonly severity: string;
  readonly block: boolean;
}

/** The spec of the active problem's highlight. */
interface ActiveSpec {
  readonly active: true;
  readonly severity: string;
}

// ------------------------------------------------------------------------------------------------ WYSIWYG

export interface PMProblemsState {
  readonly set: DecorationSet;
  readonly active: string | null;
  readonly activeSet: DecorationSet;
  /** Store version this set reflects (-1: built against a document that was not the projection). */
  readonly version: number;
}

export type PMProblemsMeta =
  | { readonly rebuild: true; readonly active?: string | null }
  | { readonly patch: { readonly remove: ReadonlySet<string>; readonly add: readonly LiveProblem[] } }
  | { readonly active: string | null };

export const problemsKey = new PluginKey<PMProblemsState>('gitedit-problems');

const problemSpec = (p: LiveProblem, block: boolean): ProblemSpec => ({ problem: p.id, severity: p.severity, block });

/** The decoration that shows `p` in `doc` (the projection's document, or one equal to it). */
export function pmDecoration(doc: PMNode, projection: Projection, p: LiveProblem): Decoration | null {
  let r: { from: number; to: number; node: boolean };
  try {
    r = offsetRangeToPm(projection, p.from, p.to);
  } catch {
    return null;
  }
  if (r.from < 0 || r.to > doc.content.size || r.from >= r.to) return null;
  if (r.node) {
    const n = doc.nodeAt(r.from);
    if (!n || r.from + n.nodeSize !== r.to) return null;
    const inner = n.isTextblock && n.type.spec.code ? codeRange(projection, r.from, n, p) : null;
    if (!inner)
      return Decoration.node(r.from, r.to, { class: `ge-ed-problem-block ge-ed-problem-block--${p.severity}`, 'data-problem': p.id }, problemSpec(p, true));
    r = { ...inner, node: false };
  }
  // `nodeName` gives every problem its own wrapper, so overlapping problems keep their own `data-problem`.
  return Decoration.inline(
    r.from,
    r.to,
    { nodeName: 'span', class: `ge-ed-problem ge-ed-problem--${p.severity}`, 'data-problem': p.id },
    problemSpec(p, false),
  );
}

/**
 * The text range inside code block `n` (at `pos`) that shows `p`, when `p` lies within the block's code (not on a
 * fence line): an inline decoration there reaches the block's nested editor as an inner decoration (F34).
 */
function codeRange(projection: Projection, pos: number, n: PMNode, p: LiveProblem): { from: number; to: number } | null {
  const start = pos + 1;
  const end = pos + 1 + n.content.size;
  if (start >= end) return null;
  if (p.from < pmToOffset(projection, start) || p.to > pmToOffset(projection, end)) return null;
  const from = offsetToPm(projection, p.from, 1);
  const to = offsetToPm(projection, p.to, -1);
  return from >= start && to <= end && from < to ? { from, to } : null;
}

/**
 * The problem marks of a code, Mermaid or math block's nested editor (F34): the inline decorations ProseMirror gives
 * its node view (`innerDecorations`, offsets in the block's text), as CodeMirror mark decorations with the same classes
 * and `data-problem` attributes as in the text (underline, active highlight, hover card).
 */
export function codeProblemMarks(inner: DecorationSource | undefined, length: number): Range<CMDecoration>[] {
  const out: Range<CMDecoration>[] = [];
  if (!inner) return out;
  inner.forEachSet((set) => {
    for (const d of set.find()) {
      const from = Math.max(0, Math.min(length, d.from));
      const to = Math.max(0, Math.min(length, d.to));
      if (from >= to) continue;
      const spec = d.spec as Partial<ProblemSpec & ActiveSpec>;
      if (typeof spec.problem === 'string' && !spec.block)
        out.push(CMDecoration.mark({ class: `ge-ed-problem ge-ed-problem--${spec.severity}`, attributes: { 'data-problem': spec.problem } }).range(from, to));
      else if (spec.active === true) out.push(CMDecoration.mark({ class: `ge-ed-problem-active ge-ed-problem-active--${spec.severity}` }).range(from, to));
    }
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/**
 * The problems plugin: `store` holds the canonical ranges, `projection()` the canonical projection (built against
 * it when the plugin state is (re)created or a bridge transaction adopted it).
 */
export function problemsPlugins(store: ProblemStore, projection: () => Projection): Plugin[] {
  const build = (doc: PMNode, active: string | null): PMProblemsState => {
    const proj = projection();
    if (proj.doc !== doc && proj.doc.content.size !== doc.content.size)
      return { set: DecorationSet.empty, active, activeSet: DecorationSet.empty, version: -1 };
    const decos: Decoration[] = [];
    for (const p of store.list) {
      const d = pmDecoration(doc, proj, p);
      if (d) decos.push(d);
    }
    const set = DecorationSet.create(doc, decos);
    return { set, active, activeSet: activeFor(doc, set, active), version: store.version };
  };
  const activeFor = (doc: PMNode, set: DecorationSet, id: string | null): DecorationSet => {
    if (id === null) return DecorationSet.empty;
    const d = set.find(undefined, undefined, (s: ProblemSpec) => s.problem === id)[0];
    if (!d) return DecorationSet.empty;
    const spec = d.spec as ProblemSpec;
    return DecorationSet.create(doc, [
      spec.block
        ? Decoration.node(d.from, d.to, { class: 'ge-ed-problem-block-active' }, { active: true })
        : Decoration.inline(d.from, d.to, { class: `ge-ed-problem-active ge-ed-problem-active--${spec.severity}` }, {
            active: true,
            severity: spec.severity,
          } satisfies ActiveSpec),
    ]);
  };
  const main = new Plugin<PMProblemsState>({
    key: problemsKey,
    state: {
      init: (_config, state) => build(state.doc, null),
      apply(tr: Transaction, value: PMProblemsState, _old: EditorState, next: EditorState): PMProblemsState {
        const meta = tr.getMeta(problemsKey) as PMProblemsMeta | undefined;
        let v = value;
        if (meta && 'rebuild' in meta) return build(next.doc, meta.active === undefined ? v.active : meta.active);
        if (tr.docChanged) {
          // Adopting the canonical projection replaces whole blocks: rebuild from canonical ranges.
          if (tr.getMeta(BRIDGE_META)) return build(next.doc, v.active);
          v = { ...v, set: v.set.map(tr.mapping, tr.doc), activeSet: v.activeSet.map(tr.mapping, tr.doc) };
        }
        if (!meta) return v;
        if ('patch' in meta) {
          const { remove, add } = meta.patch;
          let set = v.set;
          if (remove.size) set = set.remove(set.find(undefined, undefined, (s: ProblemSpec) => remove.has(s.problem)));
          if (add.length) {
            const proj = projection();
            const decos: Decoration[] = [];
            for (const p of add) {
              const d = pmDecoration(next.doc, proj, p);
              if (d) decos.push(d);
            }
            set = set.add(next.doc, decos);
          }
          const active = v.active !== null && store.has(v.active) ? v.active : null;
          return { set, active, activeSet: activeFor(next.doc, set, active), version: store.version };
        }
        return { ...v, active: meta.active, activeSet: activeFor(next.doc, v.set, meta.active) };
      },
    },
    props: {
      decorations: (state) => problemsKey.getState(state)?.set ?? null,
    },
  });
  const highlight = new Plugin({
    props: {
      decorations: (state) => problemsKey.getState(state)?.activeSet ?? null,
    },
  });
  return [main, highlight];
}

/** Tags a transaction with a problems update (and `BRIDGE_META`, so it is never printed). */
export function problemsMeta(tr: Transaction, meta: PMProblemsMeta): Transaction {
  return tr.setMeta(problemsKey, meta).setMeta(BRIDGE_META, true).setMeta('addToHistory', false);
}

/** Ids of the problems shown at `pos` (touching it), in the plugin state. */
export function pmProblemsAt(state: EditorState, pos: number): string[] {
  const s = problemsKey.getState(state);
  if (!s) return [];
  return s.set.find(pos, pos).map((d) => (d.spec as ProblemSpec).problem);
}

/** The decoration of a problem in the plugin state (its shown range). */
export function pmProblemRange(state: EditorState, id: string): { from: number; to: number; block: boolean } | null {
  const s = problemsKey.getState(state);
  const d = s?.set.find(undefined, undefined, (spec: ProblemSpec) => spec.problem === id)[0];
  return d ? { from: d.from, to: d.to, block: (d.spec as ProblemSpec).block } : null;
}

// ------------------------------------------------------------------------------------------------ Source

interface CMProblemsState {
  readonly set: CMDecorationSet;
  readonly active: string | null;
  readonly activeSet: CMDecorationSet;
  /** Store version the set reflects; a newer version without an effect means edits removed problems. */
  readonly version: number;
}

const replaceProblems = StateEffect.define<{ readonly version: number }>();
const patchProblems = StateEffect.define<{ readonly remove: ReadonlySet<string>; readonly add: readonly LiveProblem[]; readonly version: number }>();
const setActiveProblem = StateEffect.define<string | null>();

function cmMark(p: LiveProblem, len: number): Range<CMDecoration> | null {
  const from = Math.max(0, Math.min(len, p.from));
  const to = Math.max(0, Math.min(len, p.to));
  if (from >= to) return null;
  return CMDecoration.mark({
    class: `ge-ed-problem ge-ed-problem--${p.severity}`,
    attributes: { 'data-problem': p.id },
    problem: p.id,
    severity: p.severity,
  }).range(from, to);
}

function cmBuild(store: ProblemStore, len: number): CMDecorationSet {
  const ranges: Range<CMDecoration>[] = [];
  for (const p of store.list) {
    const r = cmMark(p, len);
    if (r) ranges.push(r);
  }
  return CMDecoration.set(ranges, true);
}

function cmActive(set: CMDecorationSet, id: string | null): CMDecorationSet {
  if (id === null) return CMDecoration.none;
  let found: Range<CMDecoration> | null = null;
  const cursor = set.iter();
  for (; cursor.value && !found; cursor.next()) {
    const spec = cursor.value.spec as ProblemSpec;
    if (spec.problem === id) found = CMDecoration.mark({ class: `ge-ed-problem-active ge-ed-problem-active--${spec.severity}` }).range(cursor.from, cursor.to);
  }
  return found ? CMDecoration.set([found]) : CMDecoration.none;
}

export type CMProblemsField = StateField<CMProblemsState>;

/** The Source view's problems field (initialised from `store`). */
export function cmProblems(store: ProblemStore): { readonly extension: Extension; readonly field: CMProblemsField } {
  const field = StateField.define<CMProblemsState>({
    create: (state) => ({ set: cmBuild(store, state.doc.length), active: null, activeSet: CMDecoration.none, version: store.version }),
    update(value, tr) {
      let v = value;
      if (tr.docChanged) v = { ...v, set: v.set.map(tr.changes), activeSet: v.activeSet.map(tr.changes) };
      let explicit = false;
      for (const e of tr.effects) {
        if (e.is(replaceProblems)) {
          explicit = true;
          const set = cmBuild(store, tr.state.doc.length);
          v = { set, active: v.active, activeSet: cmActive(set, v.active), version: e.value.version };
        } else if (e.is(patchProblems)) {
          explicit = true;
          const { remove, add, version } = e.value;
          const len = tr.state.doc.length;
          const ranges: Range<CMDecoration>[] = [];
          for (const p of add) {
            const r = cmMark(p, len);
            if (r) ranges.push(r);
          }
          const set = v.set.update({ filter: (_f, _t, d) => !remove.has((d.spec as ProblemSpec).problem), add: ranges, sort: true });
          v = { set, active: v.active, activeSet: cmActive(set, v.active), version };
        } else if (e.is(setActiveProblem)) v = { ...v, active: e.value, activeSet: cmActive(v.set, e.value) };
      }
      if (!explicit && v.version !== store.version) {
        // Edits removed problems from the store (it is updated before the view): drop their marks.
        const set = v.set.update({ filter: (_f, _t, d) => store.has((d.spec as ProblemSpec).problem) });
        const active = v.active !== null && store.has(v.active) ? v.active : null;
        v = { set, active, activeSet: active === v.active ? v.activeSet : CMDecoration.none, version: store.version };
      }
      return v;
    },
    provide: (f) => [CMView.decorations.from(f, (v) => v.set), CMView.decorations.from(f, (v) => v.activeSet)],
  });
  return { extension: field, field };
}

/** Effects for the Source view. */
export const cmProblemEffects = {
  replace: (version: number) => replaceProblems.of({ version }),
  patch: (remove: ReadonlySet<string>, add: readonly LiveProblem[], version: number) => patchProblems.of({ remove, add, version }),
  active: (id: string | null) => setActiveProblem.of(id),
};

/** Ids of the problems the Source view shows (tests, sanity checks). */
export function cmProblemIds(view: CMView, field: CMProblemsField): string[] {
  const out: string[] = [];
  const v = view.state.field(field, false);
  if (v) for (const cursor = v.set.iter(); cursor.value; cursor.next()) out.push((cursor.value.spec as ProblemSpec).problem);
  return out;
}
