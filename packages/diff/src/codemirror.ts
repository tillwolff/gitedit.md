import { Change, MergeView, getChunks, unifiedMergeView, type Chunk, type DiffConfig } from '@codemirror/merge';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import { Interner } from './internal/hash';
import { xdiff } from './internal/xdiff';

/**
 * Source-diff view on `@codemirror/merge` (FR-DIFF-04, FR-DIFF-11; IMPLEMENTATION 3.6). DOM side: import from
 * `@gitedit/diff/codemirror` in the renderer only.
 *
 * - `inline` layout uses `unifiedMergeView`, `split` uses `MergeView` (side by side, unchanged lines aligned).
 * - `highlightChanges` gives word-level highlights; `collapseUnchanged` folds long unchanged runs (margin 3, min 4).
 * - Ignore-whitespace uses `DiffConfig.override` with a whitespace-insensitive token comparison
 *   ({@link whitespaceInsensitiveDiff}): lines that differ only in whitespace are not changes.
 * - Chunk navigation drives next/previous and the "1 of 3" counter.
 * - Styling follows the design tokens (add `#E6FFEC`/`#CCFFD8` gutter, del `#FFEBE9`/`#FFD7D5`, word `#ABF2BC`/
 *   `#FFCECB`, folds `#F1F8FF`/`#0550AE`), through the `--ge-diff-*` variables so dark mode follows.
 */
export interface SourceDiffOptions {
  readonly layout: 'inline' | 'split';
  readonly ignoreWhitespace: boolean;
  readonly collapseUnchanged: boolean;
  readonly readOnly: boolean;
}

export interface SourceDiffController {
  readonly changeCount: number;
  /** 1-based; 0 before the first navigation. */
  readonly currentChange: number;
  next(): void;
  previous(): void;
  /** Go to a change by 1-based index. */
  goTo(index: number): void;
  update(o: Partial<SourceDiffOptions>): void;
  setDocuments(oldText: string, newText: string): void;
  destroy(): void;
}

const TOKEN = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

/**
 * Whitespace-insensitive diff for `DiffConfig.override`: compares the non-whitespace tokens of both documents (the
 * xdiff port) and reports token ranges, so changes that only add, remove or move whitespace disappear.
 */
export function whitespaceInsensitiveDiff(a: string, b: string): readonly Change[] {
  const tok = (s: string) => Array.from(s.matchAll(TOKEN), (m) => ({ from: m.index, to: m.index + m[0].length, text: m[0] }));
  const ta = tok(a);
  const tb = tok(b);
  const interner = new Interner();
  const ia = Int32Array.from(ta, (t) => interner.id(t.text));
  const ib = Int32Array.from(tb, (t) => interner.id(t.text));
  const out: Change[] = [];
  for (const c of xdiff(ia, ib)) {
    const fromA = c.chg1 ? ta[c.i1]!.from : (ta[c.i1 - 1]?.to ?? 0);
    const toA = c.chg1 ? ta[c.i1 + c.chg1 - 1]!.to : fromA;
    const fromB = c.chg2 ? tb[c.i2]!.from : (tb[c.i2 - 1]?.to ?? 0);
    const toB = c.chg2 ? tb[c.i2 + c.chg2 - 1]!.to : fromB;
    const last = out[out.length - 1];
    if (last && /^\s*$/.test(a.slice(last.toA, fromA)) && /^\s*$/.test(b.slice(last.toB, fromB)))
      out[out.length - 1] = new Change(last.fromA, toA, last.fromB, toB);
    else out.push(new Change(fromA, toA, fromB, toB));
  }
  return out;
}

const diffTheme = EditorView.theme({
  '&': {
    fontFamily: "var(--ge-font-mono, 'Geist Mono', ui-monospace, monospace)",
    fontSize: '12.5px',
    backgroundColor: 'var(--ge-paper, #FFFFFF)',
    color: 'var(--ge-text-strong, #262626)',
  },
  '.cm-content': { lineHeight: '22px', fontFamily: 'inherit' },
  '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'var(--ge-text-tertiary, #6B6B6B)' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '42px', paddingRight: '10px' },
  '&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine': { backgroundColor: 'var(--ge-diff-add-bg, #E6FFEC)' },
  '&.cm-merge-a .cm-changedLine, .cm-deletedChunk': { backgroundColor: 'var(--ge-diff-del-bg, #FFEBE9)' },
  '&.cm-merge-b .cm-changedText': { background: 'var(--ge-diff-add-word, #ABF2BC)', borderRadius: '3px' },
  '&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText': { background: 'var(--ge-diff-del-word, #FFCECB)', borderRadius: '3px' },
  '&.cm-merge-b .cm-deletedText': { background: 'var(--ge-diff-del-word, #FFCECB)' },
  '&.cm-merge-b .cm-changedLineGutter': { background: 'var(--ge-diff-add-gutter, #CCFFD8)' },
  '&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter': { background: 'var(--ge-diff-del-gutter, #FFD7D5)' },
  '.cm-changeGutter': { width: '4px', paddingLeft: '0' },
  '.cm-collapsedLines': {
    backgroundColor: 'var(--ge-diff-fold-bg, #F1F8FF)',
    background: 'var(--ge-diff-fold-bg, #F1F8FF)',
    color: 'var(--ge-diff-hunk-fg, #0550AE)',
    borderTop: '1px solid var(--ge-diff-hunk-border, #D0E4F7)',
    borderBottom: '1px solid var(--ge-diff-hunk-border, #D0E4F7)',
    fontFamily: 'var(--ge-font-sans, Geist, system-ui, sans-serif)',
    fontSize: '12px',
    padding: '6px 20px',
  },
});

const COLLAPSE = { margin: 3, minSize: 4 };

function baseExtensions(o: SourceDiffOptions, label: string): Extension[] {
  return [
    lineNumbers(),
    diffTheme,
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': label }),
    ...(o.readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
  ];
}

function diffConfig(o: SourceDiffOptions): DiffConfig {
  return o.ignoreWhitespace ? { scanLimit: 500, override: whitespaceInsensitiveDiff } : { scanLimit: 500 };
}

export function createSourceDiffView(
  parent: HTMLElement,
  oldText: string,
  newText: string,
  options: SourceDiffOptions,
  onChange?: (s: { changeCount: number; currentChange: number }) => void,
): SourceDiffController {
  let opts = { ...options };
  let docs = { oldText, newText };
  let merge: MergeView | null = null;
  let unified: EditorView | null = null;
  let current = 0;

  const chunks = (): readonly Chunk[] => (merge ? merge.chunks : unified ? (getChunks(unified.state)?.chunks ?? []) : []);
  const notify = () => onChange?.({ changeCount: chunks().length, currentChange: current });

  const build = () => {
    merge?.destroy();
    unified?.destroy();
    merge = null;
    unified = null;
    const collapse = opts.collapseUnchanged ? { collapseUnchanged: COLLAPSE } : {};
    if (opts.layout === 'split') {
      merge = new MergeView({
        a: { doc: docs.oldText, extensions: baseExtensions(opts, 'Old version') },
        b: { doc: docs.newText, extensions: baseExtensions(opts, 'New version') },
        parent,
        highlightChanges: true,
        gutter: true,
        diffConfig: diffConfig(opts),
        ...collapse,
      });
    } else {
      unified = new EditorView({
        parent,
        state: EditorState.create({
          doc: docs.newText,
          extensions: [
            ...baseExtensions(opts, 'Changes'),
            unifiedMergeView({
              original: docs.oldText,
              highlightChanges: true,
              gutter: true,
              mergeControls: false,
              syntaxHighlightDeletions: false,
              diffConfig: diffConfig(opts),
              ...collapse,
            }),
          ],
        }),
      });
    }
    current = Math.min(current, chunks().length);
    notify();
  };

  const goTo = (index: number) => {
    const list = chunks();
    if (!list.length) return;
    current = Math.max(1, Math.min(list.length, index));
    const c = list[current - 1]!;
    if (merge) {
      merge.b.dispatch({
        selection: { anchor: Math.min(c.fromB, merge.b.state.doc.length) },
        effects: EditorView.scrollIntoView(Math.min(c.fromB, merge.b.state.doc.length), { y: 'center' }),
      });
      merge.a.dispatch({ effects: EditorView.scrollIntoView(Math.min(c.fromA, merge.a.state.doc.length), { y: 'center' }) });
    } else if (unified) {
      const pos = Math.min(c.fromB, unified.state.doc.length);
      unified.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    }
    notify();
  };

  build();

  return {
    get changeCount() {
      return chunks().length;
    },
    get currentChange() {
      return current;
    },
    next: () => goTo(current + 1),
    previous: () => goTo(Math.max(1, current - 1)),
    goTo,
    update(o) {
      const nextOpts = { ...opts, ...o };
      if (JSON.stringify(nextOpts) === JSON.stringify(opts)) return;
      opts = nextOpts;
      build();
    },
    setDocuments(a, b) {
      docs = { oldText: a, newText: b };
      current = 0;
      build();
    },
    destroy() {
      merge?.destroy();
      unified?.destroy();
      merge = null;
      unified = null;
    },
  };
}
