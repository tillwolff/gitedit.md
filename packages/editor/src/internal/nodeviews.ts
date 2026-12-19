import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { Compartment, EditorState as CMState, StateEffect, StateField, type Extension } from '@codemirror/state';
import {
  Decoration as CMDecoration,
  EditorView as CMView,
  keymap as cmKeymap,
  type DecorationSet as CMDecorationSet,
  type KeyBinding,
  type ViewUpdate,
} from '@codemirror/view';
import { BLOCK_ID_ATTR, NODE } from '@gitedit/md-bridge';
import { fromHtml } from 'hast-util-from-html';
import type { Element as HastElement } from 'hast';
import { conflictHast, regionOfText } from '@gitedit/render/conflicts';
import type { RelPath } from '@gitedit/platform';
import type { Node as PMNode } from 'prosemirror-model';
import { NodeSelection, Selection, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import type { Decoration, DecorationSource, EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import type { MermaidTemplate } from '../types';
import { MERMAID_TEMPLATES } from './commands';
import { codeHighlighting, loadLanguage, nestedTheme } from './cm';
import { isDiagramPath, remoteImageHost, remoteImageUrl, resolveRelative, type EditorContext, type ImageRegistration } from './context';
import { MOD_LABEL, h, icon, putPreview } from './dom';
import { codeProblemMarks } from './problem-decorations';

/**
 * Node views (FR-EDIT-07/08/09/14/19, FR-MD-06): code blocks, Mermaid and display math as nested CodeMirror editors,
 * raw blocks edited verbatim in a CodeMirror box, images with resize handles, inline math, task checkboxes, alerts,
 * details and front matter. Nested editors are entered with Enter (or the arrow keys) and left with Esc (FR-EDIT-18).
 */

type GetPos = () => number | undefined;

const readOnlyCompartment = new WeakMap<CMView, Compartment>();

/** The CodeMirror keymap entries a nested editor must not take: Mod-/ belongs to the global "Markdown source" command. */
const nestedDefaultKeymap: readonly KeyBinding[] = defaultKeymap.filter((b) => b.key !== 'Mod-/' && b.key !== 'Mod-Enter');

function langOf(node: PMNode): string {
  if (node.type.name === NODE.mermaid) return 'mermaid';
  if (node.type.name === NODE.mathBlock) return 'latex';
  return (
    String(node.attrs['info'] ?? '')
      .trim()
      .split(/\s+/)[0] ?? ''
  );
}

/** The problem marks of a nested editor (F34): replaced from the node view's inner decorations, mapped through typing. */
const setProblemMarks = StateEffect.define<CMDecorationSet>();
const problemMarks = StateField.define<CMDecorationSet>({
  create: () => CMDecoration.none,
  update(value, tr) {
    let v = tr.docChanged ? value.map(tr.changes) : value;
    for (const e of tr.effects) if (e.is(setProblemMarks)) v = e.value;
    return v;
  },
  provide: (f) => CMView.decorations.from(f),
});

/** A nested CodeMirror editor bound to the text of a code-like ProseMirror node. */
class NestedCode {
  readonly cm: CMView;
  updating = false;
  readonly #lang = new Compartment();
  readonly #editable = new Compartment();
  #langName: string | null = null;
  /** The problem marks shown (a key of their ranges and classes), so unchanged ones are not dispatched again. */
  #marksKey = '';

  constructor(
    private node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
    parent: HTMLElement,
    private readonly onText: (text: string) => void,
    label: string,
  ) {
    const ro = ctx.readOnly();
    this.cm = new CMView({
      parent,
      state: CMState.create({
        doc: node.textContent,
        extensions: [
          cmKeymap.of([...this.#keys(), indentWithTab, ...nestedDefaultKeymap]),
          this.#lang.of([]),
          this.#editable.of([CMState.readOnly.of(ro), CMView.editable.of(!ro)]),
          codeHighlighting,
          nestedTheme,
          CMView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
          CMView.updateListener.of((u) => this.#forward(u)),
          problemMarks,
        ] as Extension[],
      }),
    });
    readOnlyCompartment.set(this.cm, this.#editable);
    this.setLanguage(langOf(node));
  }

  /** Shows the problems ProseMirror decorates inside the node (F34): its inner decorations, in the node's text. */
  setProblems(inner: DecorationSource | undefined): void {
    const marks = codeProblemMarks(inner, this.cm.state.doc.length);
    const key = marks
      .map(
        (m) =>
          `${m.from}:${m.to}:${(m.value.spec as { class?: string }).class}:${(m.value.spec as { attributes?: Record<string, string> }).attributes?.['data-problem'] ?? ''}`,
      )
      .join(',');
    if (key === this.#marksKey) return;
    this.#marksKey = key;
    // Not a change to forward to ProseMirror (this runs inside its update).
    this.updating = true;
    try {
      this.cm.dispatch({ effects: setProblemMarks.of(CMDecoration.set(marks, true)) });
    } finally {
      this.updating = false;
    }
  }

  setLanguage(name: string): void {
    if (name === this.#langName) return;
    this.#langName = name;
    if (!name || name === 'mermaid') {
      this.cm.dispatch({ effects: this.#lang.reconfigure([]) });
      return;
    }
    void loadLanguage(name).then((support) => {
      if (this.#langName !== name || !this.cm.dom.isConnected) return;
      this.cm.dispatch({ effects: this.#lang.reconfigure(support ?? []) });
    });
  }

  setReadOnly(ro: boolean): void {
    this.cm.dispatch({ effects: this.#editable.reconfigure([CMState.readOnly.of(ro), CMView.editable.of(!ro)]) });
  }

  #keys(): KeyBinding[] {
    const esc = (unit: 'line' | 'char', dir: -1 | 1) => () => this.#maybeEscape(unit, dir);
    return [
      { key: 'ArrowUp', run: esc('line', -1) },
      { key: 'ArrowLeft', run: esc('char', -1) },
      { key: 'ArrowDown', run: esc('line', 1) },
      { key: 'ArrowRight', run: esc('char', 1) },
      { key: 'Escape', run: () => this.#leave() },
      { key: 'Mod-Enter', run: () => this.#exitBelow() },
      { key: 'Mod-z', run: () => (this.ctx.undo(), true) },
      { key: 'Mod-y', run: () => (this.ctx.redo(), true) },
      { key: 'Mod-Shift-z', run: () => (this.ctx.redo(), true) },
      { key: 'Backspace', run: () => this.#backspaceEmpty() },
      { key: 'F8', run: () => this.ctx.problemKey('next') },
      { key: 'Shift-F8', run: () => this.ctx.problemKey('previous') },
      { key: 'Mod-.', run: () => this.ctx.problemKey('open') },
    ];
  }

  #forward(update: ViewUpdate): void {
    if (this.updating || !this.cm.hasFocus) return;
    const pos = this.getPos();
    if (pos === undefined) return;
    let offset = pos + 1;
    const { main } = update.state.selection;
    const selFrom = offset + main.from;
    const selTo = offset + main.to;
    const pmSel = this.view.state.selection;
    if (!update.docChanged && pmSel.from === selFrom && pmSel.to === selTo) return;
    const tr = this.view.state.tr;
    const schema = this.view.state.schema;
    update.changes.iterChanges((fromA, toA, fromB, toB, text) => {
      if (text.length) tr.replaceWith(offset + fromA, offset + toA, schema.text(text.toString()));
      else tr.delete(offset + fromA, offset + toA);
      offset += toB - fromB - (toA - fromA);
    });
    tr.setSelection(TextSelection.create(tr.doc, selFrom, selTo));
    this.view.dispatch(tr);
    if (update.docChanged) this.onText(update.state.doc.toString());
  }

  /** ProseMirror moved the selection into this node. */
  setSelection(anchor: number, head: number): void {
    this.cm.focus();
    this.updating = true;
    const len = this.cm.state.doc.length;
    this.cm.dispatch({ selection: { anchor: Math.min(anchor, len), head: Math.min(head, len) } });
    this.updating = false;
  }

  /** The node changed from outside (undo, Source mode, corrections). */
  update(node: PMNode): void {
    this.node = node;
    this.setLanguage(langOf(node));
    if (this.updating) return;
    const next = node.textContent;
    const cur = this.cm.state.doc.toString();
    if (next === cur) return;
    let start = 0;
    let curEnd = cur.length;
    let nextEnd = next.length;
    while (start < curEnd && cur.charCodeAt(start) === next.charCodeAt(start)) start++;
    while (curEnd > start && nextEnd > start && cur.charCodeAt(curEnd - 1) === next.charCodeAt(nextEnd - 1)) {
      curEnd--;
      nextEnd--;
    }
    this.updating = true;
    this.cm.dispatch({ changes: { from: start, to: curEnd, insert: next.slice(start, nextEnd) } });
    this.updating = false;
    this.onText(next);
  }

  #maybeEscape(unit: 'line' | 'char', dir: -1 | 1): boolean {
    const { state } = this.cm;
    const main = state.selection.main;
    if (!main.empty) return false;
    let at: { from: number; to: number } = main;
    if (unit === 'line') at = state.doc.lineAt(main.head);
    if (dir < 0 ? at.from > 0 : at.to < state.doc.length) return false;
    const pos = this.getPos();
    if (pos === undefined) return false;
    const target = pos + (dir < 0 ? 0 : this.node.nodeSize);
    const sel = Selection.near(this.view.state.doc.resolve(target), dir);
    this.view.dispatch(this.view.state.tr.setSelection(sel).scrollIntoView());
    this.view.focus();
    return true;
  }

  #leave(): boolean {
    const pos = this.getPos();
    if (pos === undefined) return false;
    this.view.dispatch(this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, pos)));
    this.view.focus();
    return true;
  }

  #exitBelow(): boolean {
    const pos = this.getPos();
    if (pos === undefined) return false;
    const after = pos + this.node.nodeSize;
    const state = this.view.state;
    const $after = state.doc.resolve(after);
    const para = state.schema.nodes[NODE.paragraph]!;
    const tr = state.tr;
    if ($after.parent.canReplaceWith($after.index(), $after.index(), para)) {
      tr.insert(after, para.create());
      tr.setSelection(TextSelection.create(tr.doc, after + 1));
    } else tr.setSelection(Selection.near(tr.doc.resolve(after), 1));
    this.view.dispatch(tr.scrollIntoView());
    this.view.focus();
    return true;
  }

  #backspaceEmpty(): boolean {
    if (this.cm.state.doc.length > 0) return false;
    const pos = this.getPos();
    if (pos === undefined) return false;
    const state = this.view.state;
    const para = state.schema.nodes[NODE.paragraph]!;
    const tr = state.tr.replaceWith(pos, pos + this.node.nodeSize, para.create());
    tr.setSelection(TextSelection.create(tr.doc, pos + 1));
    this.view.dispatch(tr);
    this.view.focus();
    return true;
  }

  destroy(): void {
    this.cm.destroy();
  }
}

function ghostButton(label: string, hint: string, iconName: Parameters<typeof icon>[0] | null, onClick: () => void): HTMLButtonElement {
  return h(
    'button',
    {
      type: 'button',
      class: 'ge-ed-ghost',
      title: hint,
      onclick: (e: Event) => {
        e.preventDefault();
        onClick();
      },
    },
    iconName ? icon(iconName, 14) : null,
    label,
  );
}

/** Code blocks, Mermaid blocks and display math. */
export class CodeBlockView implements NodeView {
  readonly dom: HTMLElement;
  readonly #code: NestedCode;
  #node: PMNode;
  #langButton: HTMLButtonElement | null = null;
  #preview: HTMLElement | null = null;
  #error: HTMLElement | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #abort: AbortController | null = null;
  /** A math block's entry in the editor's math registry (`refreshMath`). */
  readonly #math = { refresh: () => this.#renderPreview() };

  constructor(
    node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
    inner?: DecorationSource,
  ) {
    this.#node = node;
    const kind = node.type.name;
    const bar = h('div', { class: 'ge-ed-code__bar', contenteditable: 'false' });
    const body = h('div', { class: 'ge-ed-code__body' });
    this.dom = h('div', { class: `ge-ed-code ge-ed-code--${kind}`, 'data-block-id': (node.attrs[BLOCK_ID_ATTR] as string | null) ?? null });
    if (kind === NODE.mermaid) {
      const label = h('span', { class: 'ge-ed-code__label' }, icon('flow', 14), 'Mermaid diagram');
      const tpl = h('select', { class: 'ge-ed-select', 'aria-label': 'Starter template', title: 'Press to replace the diagram with a starter template' });
      tpl.append(h('option', { value: '' }, 'Template…'));
      for (const [k, v] of Object.entries(MERMAID_TEMPLATES)) tpl.append(h('option', { value: k }, v.label));
      tpl.addEventListener('change', () => {
        const key = tpl.value as MermaidTemplate | '';
        tpl.value = '';
        if (key) this.#replaceText(MERMAID_TEMPLATES[key].source);
      });
      bar.append(
        label,
        h('span', { class: 'ge-ed-spacer' }),
        tpl,
        ghostButton('Copy', 'Press to copy the code', 'copy', () => ctx.copyText(this.#node.textContent)),
      );
      const split = h('div', { class: 'ge-ed-mermaid__split' });
      const codeCol = h('div', { class: 'ge-ed-mermaid__code' });
      this.#preview = h('figure', { class: 'ge-ed-mermaid__preview', role: 'img', 'aria-label': 'Mermaid diagram preview' });
      split.append(codeCol, this.#preview);
      this.#error = h('div', { class: 'ge-ed-preview-error', role: 'status', 'aria-live': 'polite' });
      body.append(split, this.#error);
      this.dom.append(bar, body);
      this.#code = new NestedCode(node, view, getPos, ctx, codeCol, () => this.#schedulePreview(), 'Mermaid source');
    } else if (kind === NODE.mathBlock) {
      bar.append(
        h('span', { class: 'ge-ed-code__label' }, icon('sigma', 14), 'Math'),
        h('span', { class: 'ge-ed-spacer' }),
        ghostButton('Copy', 'Press to copy the code', 'copy', () => ctx.copyText(this.#node.textContent)),
      );
      const codeCol = h('div', { class: 'ge-ed-math__code' });
      this.#preview = h('div', { class: 'ge-ed-math__preview', 'aria-live': 'polite' });
      this.#error = h('div', { class: 'ge-ed-preview-error', role: 'status' });
      body.append(codeCol, this.#preview, this.#error);
      this.dom.append(bar, body);
      this.#code = new NestedCode(node, view, getPos, ctx, codeCol, () => this.#schedulePreview(), 'TeX source');
      ctx.maths.add(this.#math);
    } else {
      const lang = langOf(node);
      this.#langButton = h(
        'button',
        {
          type: 'button',
          class: 'ge-ed-code__lang',
          'aria-haspopup': 'listbox',
          'aria-label': `Code language: ${lang || 'none'}`,
          title: 'Press to change the code language',
          onclick: (e: Event) => {
            e.preventDefault();
            const pos = this.getPos();
            if (pos !== undefined && this.#langButton && !ctx.readOnly()) ctx.openLanguagePicker(view, pos, this.#langButton);
          },
        },
        h('span', { class: 'ge-ed-code__lang-name' }, lang || 'Plain text'),
        icon('chevron-down', 12),
      );
      bar.append(
        this.#langButton,
        h('span', { class: 'ge-ed-spacer' }),
        ghostButton('Copy', 'Press to copy the code', 'copy', () => ctx.copyText(this.#node.textContent)),
      );
      this.dom.append(bar, body);
      this.#code = new NestedCode(node, view, getPos, ctx, body, () => {}, `Code${lang ? ` (${lang})` : ''}`);
    }
    this.#code.setProblems(inner);
    if (this.#preview) this.#renderPreview();
  }

  #replaceText(text: string): void {
    const pos = this.getPos();
    if (pos === undefined) return;
    const state = this.view.state;
    const tr = state.tr.replaceWith(pos + 1, pos + this.#node.nodeSize - 1, text ? state.schema.text(text) : []);
    this.view.dispatch(tr);
  }

  #schedulePreview(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#renderPreview(), this.#node.type.name === NODE.mermaid ? 300 : 120);
  }

  #renderPreview(): void {
    const preview = this.#preview;
    const error = this.#error;
    if (!preview || !error) return;
    const source = this.#node.textContent;
    const policy = this.ctx.host.trustedHtml?.bind(this.ctx.host);
    if (this.#node.type.name === NODE.mathBlock) {
      const render = this.ctx.host.renderMathPreview;
      if (!render) {
        preview.textContent = source ? '' : 'Type TeX above; the preview appears here.';
        return;
      }
      try {
        if (source.trim()) putPreview(preview, render.call(this.ctx.host, source, true), policy);
        else preview.textContent = 'Type TeX above; the preview appears here.';
        error.textContent = '';
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err);
      }
      return;
    }
    const host = this.ctx.host;
    if (!host.renderMermaidPreview) {
      preview.textContent = 'Preview is not available here.';
      return;
    }
    this.#abort?.abort();
    const abort = new AbortController();
    this.#abort = abort;
    preview.setAttribute('aria-busy', 'true');
    host
      .renderMermaidPreview(source, { signal: abort.signal })
      .then((res) => {
        if (abort.signal.aborted) return;
        preview.removeAttribute('aria-busy');
        if (res.error) {
          error.textContent = `Line ${res.error.line}: ${res.error.message}`;
          preview.classList.add('is-stale');
          return;
        }
        error.textContent = '';
        preview.classList.remove('is-stale');
        if (res.ariaLabel) preview.setAttribute('aria-label', res.ariaLabel);
        if (res.node) putPreview(preview, res.node, policy);
        else if (res.svg) putPreview(preview, res.svg, policy);
      })
      .catch((err: unknown) => {
        if (abort.signal.aborted) return;
        preview.removeAttribute('aria-busy');
        error.textContent = err instanceof Error ? err.message : String(err);
      });
  }

  update(node: PMNode, _outer?: readonly Decoration[], inner?: DecorationSource): boolean {
    if (node.type !== this.#node.type) return false;
    const prevLang = langOf(this.#node);
    this.#node = node;
    this.#code.update(node);
    this.#code.setProblems(inner);
    const lang = langOf(node);
    if (this.#langButton && lang !== prevLang) {
      this.#langButton.setAttribute('aria-label', `Code language: ${lang || 'none'}`);
      this.#langButton.querySelector('.ge-ed-code__lang-name')!.textContent = lang || 'Plain text';
    }
    return true;
  }

  setSelection(anchor: number, head: number): void {
    this.#code.setSelection(anchor, head);
  }

  selectNode(): void {
    this.dom.classList.add('is-selected');
  }

  deselectNode(): void {
    this.dom.classList.remove('is-selected');
  }

  /** Enter on the selected node goes into the editor (FR-EDIT-18). */
  enter(): void {
    this.#code.cm.focus();
  }

  setReadOnly(ro: boolean): void {
    this.#code.setReadOnly(ro);
  }

  stopEvent(e: Event): boolean {
    // Let ProseMirror see drags of the whole block; everything else belongs to the nested editor / bar.
    return !(e.type.startsWith('drag') || e.type === 'drop');
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#abort?.abort();
    this.#code.destroy();
    this.ctx.maths.delete(this.#math);
  }
}

/** Raw blocks (HTML, definitions, unknown dialect syntax): verbatim, edited in a CodeMirror box (FR-EDIT-14). */
export class RawBlockView implements NodeView {
  readonly dom: HTMLElement;
  #node: PMNode;
  readonly #pre: HTMLElement;
  readonly #button: HTMLButtonElement;
  #editor: CMView | null = null;

  constructor(
    node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
  ) {
    this.#node = node;
    const kind = String(node.attrs['kind'] ?? 'raw');
    const [title, rest] =
      kind === 'html'
        ? ['HTML', ' · kept exactly as written']
        : kind === 'definition'
          ? ['Link definition', ' · kept exactly as written']
          : ['Raw Markdown', ' · not standard GFM, so it is kept exactly as written'];
    this.#button = h(
      'button',
      {
        type: 'button',
        class: 'ge-ed-btn ge-ed-btn--sm',
        title: 'Press to edit this block as Markdown',
        onclick: (e: Event) => {
          e.preventDefault();
          if (this.#editor) this.commit(true);
          else this.edit();
        },
      },
      'Edit source',
    );
    this.#pre = h('pre', { class: 'ge-ed-raw__src' }, String(node.attrs['source'] ?? ''));
    this.dom = h(
      'div',
      { class: 'ge-ed-raw', 'data-kind': kind, contenteditable: 'false' },
      h('div', { class: 'ge-ed-raw__bar' }, icon('code', 14), h('span', { class: 'ge-ed-raw__label' }, h('strong', null, title), rest), this.#button),
      this.#pre,
    );
  }

  /** Opens the inline source editor ("Edit source", Enter on the selected block). */
  edit(): void {
    if (this.#editor || this.ctx.readOnly()) return;
    const source = String(this.#node.attrs['source'] ?? '');
    const box = h('div', { class: 'ge-ed-raw__editor' });
    this.#pre.replaceWith(box);
    this.#button.textContent = 'Done';
    this.#button.title = 'Press to finish editing the source';
    this.#editor = new CMView({
      parent: box,
      state: CMState.create({
        doc: source,
        extensions: [
          cmKeymap.of([
            { key: 'Escape', run: () => (this.commit(true), true) },
            { key: 'Mod-Enter', run: () => (this.commit(true), true) },
            ...nestedDefaultKeymap,
          ]),
          nestedTheme,
          CMView.contentAttributes.of({ 'aria-label': 'Raw block source', spellcheck: 'false' }),
          CMView.domEventHandlers({
            blur: () => {
              // Commit when focus leaves the box (not when it moves to the Done button).
              setTimeout(() => {
                if (this.#editor && !this.dom.contains(document.activeElement)) this.commit(false);
              }, 0);
            },
          }),
        ],
      }),
    });
    this.#editor.focus();
  }

  /** Writes the edited source back (verbatim) and closes the box. */
  commit(focusEditor: boolean): void {
    const ed = this.#editor;
    if (!ed) return;
    const source = ed.state.doc.toString();
    this.#editor = null;
    ed.destroy();
    this.#button.textContent = 'Edit source';
    this.#button.title = 'Press to edit this block as Markdown';
    const box = this.dom.querySelector('.ge-ed-raw__editor');
    this.#pre.textContent = source;
    box?.replaceWith(this.#pre);
    const pos = this.getPos();
    if (pos !== undefined && source !== this.#node.attrs['source']) {
      const tr = this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.#node.attrs, source });
      this.view.dispatch(tr);
    }
    if (focusEditor) {
      const p = this.getPos();
      if (p !== undefined && this.view.state.doc.nodeAt(p)?.type.name === NODE.rawBlock)
        this.view.dispatch(this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, p)));
      this.view.focus();
    }
  }

  get editing(): boolean {
    return this.#editor !== null;
  }

  update(node: PMNode): boolean {
    if (node.type !== this.#node.type || node.attrs['kind'] !== this.#node.attrs['kind']) return false;
    // Source edited into a single `<img>` tag: shown as an image from now on.
    if (!this.#editor && imgTagSource(node) !== null) return false;
    this.#node = node;
    if (!this.#editor) this.#pre.textContent = String(node.attrs['source'] ?? '');
    return true;
  }

  selectNode(): void {
    this.dom.classList.add('is-selected');
  }

  deselectNode(): void {
    this.dom.classList.remove('is-selected');
  }

  stopEvent(e: Event): boolean {
    if (e.type.startsWith('drag') || e.type === 'drop') return false;
    const t = e.target as Node | null;
    return this.#editor !== null || (t !== null && this.#button.contains(t));
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.#editor?.destroy();
  }
}

/**
 * git's conflict region (FR-GIT-03, FR-GIT-07; md-bridge's `raw_block` of kind `conflict`): one atomic, non-editable
 * block that shows the region as Read does, render's markup and CSS (`conflictHast`, `.ge-conflict*`) built as DOM: the
 * note, every line in mono, marker lines secondary, each version in its own frame. No buttons: the region is resolved in
 * Markdown source; selected (Backspace/Delete next to it, a click) and deleted, it goes whole.
 */
export function conflictView(node: PMNode): NodeView {
  const source = String(node.attrs['source'] ?? '');
  const dom = hastToDom(conflictHast(source, regionOfText(source), { note: 'page', offsets: 'none' }));
  dom.setAttribute('contenteditable', 'false');
  return {
    dom,
    // Other text is another region: drawn anew.
    update: (n) => n.type === node.type && n.attrs['kind'] === 'conflict' && n.attrs['source'] === source,
    selectNode: () => dom.classList.add('is-selected'),
    deselectNode: () => dom.classList.remove('is-selected'),
    ignoreMutation: () => true,
  };
}

/** Builds render's hast as DOM (no HTML strings: Trusted Types); the note's icon (a `raw` node) is the editor's own. */
function hastToDom(node: HastElement): HTMLElement {
  const el = document.createElement(node.tagName);
  for (const [k, v] of Object.entries(node.properties)) {
    if (v === undefined || v === null || v === false) continue;
    const name = k === 'className' ? 'class' : /^(aria|data)[A-Z]/.test(k) ? k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`) : k;
    el.setAttribute(name, Array.isArray(v) ? v.join(' ') : String(v));
  }
  for (const c of node.children) {
    if (c.type === 'element') el.append(hastToDom(c));
    else if (c.type === 'text') el.append(c.value);
    else if ((c as { type: string }).type === 'raw') {
      const svg = icon('alert-triangle', 16, 1.9);
      svg.setAttribute('class', 'ge-alert__icon');
      el.append(svg);
    }
  }
  return el;
}

/** Front matter: a non-editable atom (edited through the properties form, FR-EDIT-13). */
export function frontMatterView(node: PMNode): NodeView {
  const pre = h('pre', { class: 'ge-ed-fm__src' }, String(node.attrs['source'] ?? ''));
  const dom = h(
    'div',
    { class: 'ge-ed-fm', contenteditable: 'false', 'aria-label': 'Front matter' },
    h('div', { class: 'ge-ed-fm__label' }, 'Front matter'),
    pre,
  );
  return {
    dom,
    update: (n) => {
      if (n.type !== node.type) return false;
      pre.textContent = String(n.attrs['source'] ?? '');
      return true;
    },
    ignoreMutation: () => true,
    stopEvent: () => false,
  };
}

/**
 * The text a task's name reads for an inline atom: a space for a line break, the source of inline math, the alt text of
 * an image, also one written as an `<img>` tag (what resizing writes, FR-EDIT-19), and the source of syntax the editor
 * shows as written (`[[Setup guide]]`); nothing for other HTML tags (`<kbd>`). `textContent` has none of them.
 */
function leafLabel(leaf: PMNode): string {
  switch (leaf.type.name) {
    case NODE.hardBreak:
      return ' ';
    case NODE.mathInline:
      return String(leaf.attrs['tex'] ?? '');
    case NODE.image:
      return String(leaf.attrs['alt'] ?? '');
    case NODE.rawInline: {
      const img = imgTagSource(leaf);
      if (img !== null) return imgTagAttrs(img).alt ?? '';
      return leaf.attrs['kind'] === 'raw' ? String(leaf.attrs['source'] ?? '') : '';
    }
    default:
      return '';
  }
}

/** A task checkbox's name: "Done: " and the task's first line of text, so each box says which task it checks (NFR-11). */
function taskLabel(node: PMNode): string {
  const first = node.firstChild;
  const text = (first?.isTextblock ? first.textBetween(0, first.content.size, ' ', leafLabel) : '').replace(/\s+/g, ' ').trim();
  return text ? `Done: ${text.length > 80 ? `${text.slice(0, 80)}…` : text}` : 'Done';
}

/** Task list items with a real checkbox (FR-MD-01); Mod-Enter in the task checks it too (FR-EDIT-18). */
export class TaskItemView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  readonly #box: HTMLInputElement;
  #node: PMNode;

  constructor(
    node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
  ) {
    this.#node = node;
    this.#box = h('input', { type: 'checkbox', 'aria-label': taskLabel(node), title: `Press to check or uncheck the task (${MOD_LABEL} Enter)` });
    this.#box.checked = node.attrs['checked'] === true;
    this.#box.addEventListener('change', () => {
      const pos = this.getPos();
      if (pos === undefined || this.ctx.readOnly()) {
        this.#box.checked = this.#node.attrs['checked'] === true;
        return;
      }
      this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.#node.attrs, checked: this.#box.checked }));
    });
    this.contentDOM = h('div', { class: 'ge-ed-task__body' });
    this.dom = h(
      'li',
      { class: 'ge-ed-task', 'data-checked': String(this.#box.checked) },
      h('span', { class: 'ge-ed-task__check', contenteditable: 'false' }, this.#box),
      this.contentDOM,
    );
  }

  update(node: PMNode): boolean {
    if (node.type !== this.#node.type) return false;
    this.#node = node;
    this.#box.checked = node.attrs['checked'] === true;
    this.#box.setAttribute('aria-label', taskLabel(node));
    this.dom.setAttribute('data-checked', String(this.#box.checked));
    return true;
  }

  stopEvent(e: Event): boolean {
    return e.target === this.#box;
  }

  ignoreMutation(m: MutationRecord | { type: 'selection'; target: Node }): boolean {
    return m.type === 'attributes' || !this.contentDOM.contains(m.target);
  }
}

/** GitHub alerts with a type picker (FR-MD-02). */
export class AlertView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  readonly #select: HTMLSelectElement;
  #node: PMNode;

  constructor(
    node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
  ) {
    this.#node = node;
    this.#select = h('select', { class: 'ge-ed-select ge-ed-alert__type', 'aria-label': 'Alert type', title: 'Press to change the alert type' });
    for (const t of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) this.#select.append(h('option', { value: t }, t[0] + t.slice(1).toLowerCase()));
    this.#select.value = String(node.attrs['alertType'] ?? 'NOTE');
    this.#select.addEventListener('change', () => {
      const pos = this.getPos();
      if (pos === undefined || this.ctx.readOnly()) return;
      this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.#node.attrs, alertType: this.#select.value }));
    });
    this.contentDOM = h('div', { class: 'ge-ed-alert__body' });
    this.dom = h(
      'div',
      { class: 'ge-ed-alert', 'data-type': this.#select.value.toLowerCase(), role: 'note' },
      h('div', { class: 'ge-ed-alert__bar', contenteditable: 'false' }, icon('alert-triangle', 14), this.#select),
      this.contentDOM,
    );
  }

  update(node: PMNode): boolean {
    if (node.type !== this.#node.type) return false;
    this.#node = node;
    this.#select.value = String(node.attrs['alertType'] ?? 'NOTE');
    this.dom.setAttribute('data-type', this.#select.value.toLowerCase());
    return true;
  }

  stopEvent(e: Event): boolean {
    return e.target === this.#select;
  }

  ignoreMutation(m: MutationRecord | { type: 'selection'; target: Node }): boolean {
    return !this.contentDOM.contains(m.target);
  }
}

/** `<details>` groups with an editable summary (FR-EDIT-05 "Details", FR-MD-09). */
export class DetailsView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  readonly #input: HTMLInputElement;
  #node: PMNode;

  constructor(
    node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
  ) {
    this.#node = node;
    this.#input = h('input', { type: 'text', class: 'ge-ed-details__summary', 'aria-label': 'Summary', placeholder: 'Summary' });
    this.#input.value = String(node.attrs['summary'] ?? '');
    const commit = () => {
      const pos = this.getPos();
      if (pos === undefined || this.ctx.readOnly() || this.#input.value === (this.#node.attrs['summary'] ?? '')) return;
      this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.#node.attrs, summary: this.#input.value }));
    };
    this.#input.addEventListener('change', commit);
    this.#input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'Escape' || e.key === 'ArrowDown') {
        e.preventDefault();
        commit();
        const pos = this.getPos();
        if (pos !== undefined) {
          this.view.dispatch(this.view.state.tr.setSelection(Selection.near(this.view.state.doc.resolve(pos + 1), 1)));
          this.view.focus();
        }
      }
    });
    this.contentDOM = h('div', { class: 'ge-ed-details__body' });
    this.dom = h(
      'div',
      { class: 'ge-ed-details' },
      h('div', { class: 'ge-ed-details__bar', contenteditable: 'false' }, icon('chevron-down', 14), this.#input),
      this.contentDOM,
    );
  }

  update(node: PMNode): boolean {
    if (node.type !== this.#node.type) return false;
    this.#node = node;
    if (document.activeElement !== this.#input) this.#input.value = String(node.attrs['summary'] ?? '');
    return true;
  }

  stopEvent(e: Event): boolean {
    return e.target === this.#input;
  }

  ignoreMutation(m: MutationRecord | { type: 'selection'; target: Node }): boolean {
    return !this.contentDOM.contains(m.target);
  }
}

/** One attribute of a start tag, as written. */
interface TagAttr {
  /** Lower-cased, as an HTML parser reads it. */
  readonly name: string;
  /** Offset of the name. */
  readonly from: number;
  /** End of the name. */
  readonly nameEnd: number;
  /** Start of the value as written (its opening quote); `to` when there is none. */
  readonly valueFrom: number;
  /** The value without its quotes, character references not decoded; `null` for an attribute without `=`. */
  readonly value: string | null;
  /** End of the attribute (after the closing quote). */
  readonly to: number;
}

const isHtmlSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';

/** A start tag (`source` starts with its `<`), split as the HTML tokenizer splits it. */
interface StartTag {
  /** The tag name, lower-cased. */
  readonly name: string;
  /** The attributes in source order. */
  readonly attrs: readonly TagAttr[];
  /** Offset just after the `>` that ends the tag (the first one outside a quoted value); `-1` when nothing ends it. */
  readonly end: number;
}

/**
 * A start tag split as the HTML tokenizer splits it: an attribute name starts only between attributes, so text inside
 * another attribute's value (`alt="Full width banner"`, `title="see alt=x"`) is never taken for an attribute, and a `>`
 * inside a quoted value (`alt="Sales > costs"`) does not end the tag (FR-EDIT-02).
 */
function startTag(source: string): StartTag {
  const attrs: TagAttr[] = [];
  const n = source.length;
  const endsName = (c: string | undefined) => isHtmlSpace(c) || c === '/' || c === '>';
  let i = 1;
  while (i < n && !endsName(source[i])) i++;
  const tagName = source.slice(1, i).toLowerCase();
  for (;;) {
    while (i < n && (isHtmlSpace(source[i]) || source[i] === '/')) i++;
    if (i >= n || source[i] === '>') return { name: tagName, attrs, end: i < n ? i + 1 : -1 };
    const from = i++;
    while (i < n && !endsName(source[i]) && source[i] !== '=') i++;
    const nameEnd = i;
    const name = source.slice(from, nameEnd).toLowerCase();
    let j = i;
    while (j < n && isHtmlSpace(source[j])) j++;
    if (source[j] !== '=') {
      attrs.push({ name, from, nameEnd, valueFrom: nameEnd, value: null, to: nameEnd });
      continue;
    }
    j++;
    while (j < n && isHtmlSpace(source[j])) j++;
    const q = source[j];
    let value: string;
    if (q === '"' || q === "'") {
      const close = source.indexOf(q, j + 1);
      i = close < 0 ? n : close + 1;
      value = source.slice(j + 1, close < 0 ? n : close);
    } else {
      i = j;
      while (i < n && !isHtmlSpace(source[i]) && source[i] !== '>') i++;
      value = source.slice(j, i);
    }
    attrs.push({ name, from, nameEnd, valueFrom: j, value, to: i });
  }
}

function htmlAttr(source: string, name: string): string | null {
  const a = startTag(source).attrs.find((x) => x.name === name);
  return a ? (a.value ?? '') : null;
}

/** Splices `width="n"` into an `<img>` tag; only that attribute changes (FR-EDIT-19, IMPLEMENTATION 3.4). */
export function setImgWidth(source: string, width: number): string {
  return setImgAttr(source, 'width', String(width));
}

/**
 * Sets (`null`: removes) one attribute of an `<img>` tag and leaves the rest of the tag as written (FR-EDIT-02,
 * FR-EDIT-19). The value is written in double quotes with `&` and `"` as character references and every other character
 * as typed; a new attribute goes right after the tag name. Attributes are found where they start, never inside another
 * attribute's value; setting changes the first one of that name (the one an HTML parser reads), removing removes every
 * one.
 */
export function setImgAttr(source: string, name: 'src' | 'alt' | 'width' | 'height', value: string | null): string {
  const attrs = startTag(source).attrs;
  if (value === null) {
    let out = source;
    for (let k = attrs.length - 1; k >= 0; k--) {
      const a = attrs[k]!;
      if (a.name !== name) continue;
      let from = a.from;
      while (from > 0 && isHtmlSpace(out[from - 1])) from--;
      // The whitespace before it goes too, unless what follows would then run into the attribute before it
      // (`src=a width=2/>` must not become `src=a/>`, where the slash is part of the `src`).
      const next = out[a.to];
      const prev = attrs[k - 1];
      const unquoted = prev?.to === from && prev.value !== null && source[prev.valueFrom] !== '"' && source[prev.valueFrom] !== "'";
      const joins = next !== undefined && next !== '>' && !isHtmlSpace(next) && (next !== '/' || unquoted);
      out = out.slice(0, joins ? a.from : from) + out.slice(a.to);
    }
    return out;
  }
  const quoted = `"${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
  const a = attrs.find((x) => x.name === name);
  // A function, not a replacement string: `$&`, `$'` and `$$` in the alt text are text, and `<IMG` stays as written.
  if (!a) return source.replace(/^<img\b/i, (tag) => `${tag} ${name}=${quoted}`);
  if (a.value === null) return `${source.slice(0, a.nameEnd)}=${quoted}${source.slice(a.nameEnd)}`;
  return source.slice(0, a.valueFrom) + quoted + source.slice(a.to);
}

/**
 * "Download into repo" (F15, FR-ASSET-01): a transaction that points every image of the page that loads `url` at `src`
 * (the downloaded copy, relative to the page), `null` when no image does. Markdown images and `<img>` tags count when
 * they load `url` as the browser resolves them (the click-to-load gate's key, {@link remoteImageUrl}), so every
 * spelling of the address changes; a reference image becomes an inline one (its definition stays). Only `src`
 * changes: alt text, title and size stay as written.
 */
export function pointImagesAt(state: EditorState, url: string, src: string, baseURI: string): Transaction | null {
  const tr = state.tr;
  let changed = false;
  const loads = (value: string | null, markdown: boolean) => {
    const web = value === null ? null : remoteImageUrl(value, baseURI, markdown);
    return web !== null && web !== 'invalid' && web.url === url;
  };
  state.doc.descendants((node, pos) => {
    if (node.type.name === NODE.image) {
      if (loads(String(node.attrs['src'] ?? ''), true)) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, src, ref: null });
        changed = true;
      }
      return false;
    }
    const tag = imgTagSource(node);
    if (tag !== null) {
      if (loads(imgTagAttrs(tag).src, false)) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, source: setImgAttr(tag, 'src', src) });
        changed = true;
      }
      return false;
    }
    return true;
  });
  return changed ? tr : null;
}

/**
 * The source of a raw `<img>` tag node (inline HTML, or an HTML block that is only the tag), else `null` (FR-EDIT-19).
 * The tag ends at its first `>` outside a quoted value, which must be the last character: alt text with a `>` in it
 * (`alt="Sales > costs"`) is still an image, an `<img>` followed by more HTML is not.
 */
export function imgTagSource(node: PMNode): string | null {
  const name = node.type.name;
  if (name !== NODE.rawInline && !(name === NODE.rawBlock && node.attrs['kind'] === 'html')) return null;
  const source = String(node.attrs['source'] ?? '');
  if (!source.startsWith('<')) return null;
  const tag = startTag(source);
  return tag.name === 'img' && tag.end === source.length ? source : null;
}

type ImgTagAttrs = { readonly [K in 'src' | 'alt' | 'title' | 'width']: string | null };

/**
 * The attributes of an `<img>` tag as an HTML parser reads them (character references decoded: `&amp;` is `&`),
 * `null` when missing. The `src` is what Read mode's HTML pipeline loads and keys click-to-load images by. Parsed
 * inertly (no DOM, no network).
 */
export function imgTagAttrs(source: string): ImgTagAttrs {
  const read = (get: (name: keyof ImgTagAttrs) => string | null): ImgTagAttrs => ({
    src: get('src'),
    alt: get('alt'),
    title: get('title'),
    width: get('width'),
  });
  try {
    for (const c of fromHtml(source, { fragment: true }).children) {
      if (c.type !== 'element' || c.tagName !== 'img') continue;
      return read((name) => {
        const v = c.properties[name];
        return v === undefined || v === null ? null : String(v);
      });
    }
  } catch {
    /* the plain attributes below */
  }
  return read((name) => htmlAttr(source, name));
}

/**
 * Images (`image` atoms and `<img>` raw inline HTML) with alt text and resize handles (FR-EDIT-19). Embedded draw.io
 * diagrams (`.drawio.svg`, `.drawio.png`, `.drawio`) also carry an "Edit diagram" button; a click on the diagram or
 * the button asks the app to open the diagram editor (`diagram-edit-request`, FR-DIO-05), and the pointer moving onto
 * the diagram or the focus reaching the button tells the app a click may follow (`diagram-edit-intent`, T26).
 */
/** "Load all images on this page" (the same words as the Read mode placeholder, `@gitedit/render/dom`). */
export const LOAD_ALL_IMAGES_LABEL = 'Load all images on this page';

/**
 * Images (FR-EDIT-19): page-relative `src` through `host.assetUrl`, resize handle, alt text popover, draw.io diagrams
 * (FR-DIO-05). An image from another website (Q-28, NFR-08) asks `host.remoteImages`: with `click-to-load` it shows a
 * placeholder button instead ("Image from cdn.example. Press to load", with the alt text) and gets no `src` until the
 * placeholder is pressed, or Enter is pressed on the selected image.
 */
export class ImageView implements NodeView {
  readonly dom: HTMLElement;
  readonly #img: HTMLImageElement;
  readonly #edit: HTMLButtonElement;
  readonly #remote: HTMLElement;
  readonly #remoteLoad: HTMLButtonElement;
  readonly #remoteAlt: HTMLElement;
  readonly #remoteNote: HTMLElement;
  readonly #remoteAll: HTMLButtonElement;
  #node: PMNode;
  readonly #raw: boolean;
  /** The remote URL waiting behind the placeholder, `null` when the image shows. */
  #waiting: string | null = null;
  /** The decoded attributes of an `<img>` tag, for the tag they were read from. */
  #tag: { readonly source: string; readonly attrs: ImgTagAttrs } | null = null;
  readonly #registration: ImageRegistration & { assetPath: RelPath | null } = {
    assetPath: null,
    refresh: () => this.#render(),
    waitingAt: () => (this.#waiting === null ? null : (this.getPos() ?? null)),
    showLoadAll: (on) => {
      this.#remoteAll.hidden = !on;
    },
  };

  constructor(
    node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
  ) {
    this.#node = node;
    this.#raw = node.type.name !== NODE.image;
    // An `<img>` tag alone on its lines is an HTML block (what a resized image prints as): shown as a block image.
    const block = node.type.name === NODE.rawBlock;
    this.#img = h('img', { draggable: 'false' });
    const handle = h('span', { class: 'ge-ed-img__handle', 'aria-hidden': 'true', title: 'Drag to resize the image' });
    handle.addEventListener('pointerdown', (e) => this.#startResize(e));
    this.#edit = h(
      'button',
      { type: 'button', class: 'ge-ed-img__edit', title: 'Press to edit the diagram', 'aria-label': 'Edit diagram' },
      icon('shapes', 13),
      'Edit diagram',
    );
    this.#edit.addEventListener('mousedown', (e) => e.preventDefault());
    this.#edit.addEventListener('focus', () => this.#diagramIntent());
    this.#edit.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.#editDiagram();
    });
    this.#remoteAlt = h('span', { class: 'ge-ed-img__remote-alt' });
    this.#remoteNote = h('span', { class: 'ge-ed-img__remote-note' });
    this.#remoteLoad = h('button', { type: 'button', class: 'ge-ed-img__remote-load' }, icon('image', 15), this.#remoteAlt, this.#remoteNote);
    this.#remoteAll = h(
      'button',
      { type: 'button', class: 'ge-ed-img__remote-all', title: 'Press to load every image from other websites on this page', hidden: true },
      LOAD_ALL_IMAGES_LABEL,
    );
    for (const [button, all] of [
      [this.#remoteLoad, false],
      [this.#remoteAll, true],
    ] as const) {
      // A pointer press keeps the caret and the editor's focus where they are.
      button.addEventListener('mousedown', (e) => e.preventDefault());
      button.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const focused = button.ownerDocument.activeElement === button;
        if (this.loadRemote(all) && focused) this.#select();
      });
    }
    this.#remote = h('span', { class: 'ge-ed-img__remote', hidden: true }, this.#remoteLoad, this.#remoteAll);
    this.dom = h(
      block ? 'div' : 'span',
      { class: block ? 'ge-ed-img ge-ed-img--block' : 'ge-ed-img', contenteditable: 'false' },
      this.#remote,
      this.#img,
      handle,
      this.#edit,
    );
    this.dom.addEventListener('click', (e) => {
      if (e.target === this.#img && this.#registration.assetPath !== null && isDiagramPath(this.#registration.assetPath)) this.#editDiagram();
    });
    // Mouse and pen only: a touch has no hover, and its click follows at once.
    this.dom.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'touch') this.#diagramIntent();
    });
    this.dom.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (this.#remote.contains(e.target as Node | null)) return;
      if (this.#registration.assetPath !== null && isDiagramPath(this.#registration.assetPath)) return;
      const pos = this.getPos();
      if (pos !== undefined && !this.ctx.readOnly()) this.ctx.openAltText(this.view, pos);
    });
    this.ctx.images.add(this.#registration);
    this.#render();
  }

  /** With `click-to-load`, an image from another website waits until it is pressed here or loaded elsewhere (Q-28). */
  #mustWait(url: string): boolean {
    const gate = this.ctx.host.remoteImages?.();
    if (!gate || (gate.mode !== 'click-to-load' && !gate.held?.(url))) return false;
    const remote = this.ctx.remote;
    // The gate first: it hears of every image that loads (the desktop's network-level backstop learns its host there).
    return !gate.isLoaded(url) && !remote.loadedAll && !remote.loaded.has(url);
  }

  /** Whether the image waits behind its click-to-load placeholder. */
  get waiting(): boolean {
    return this.#waiting !== null;
  }

  /**
   * Loads the waiting image (every waiting image of the page with `all`) and tells the host's gate. Returns `false`
   * when this image is not waiting.
   */
  loadRemote(all = false): boolean {
    const url = this.#waiting;
    if (url === null) return false;
    if (all) this.ctx.remote.loadedAll = true;
    else this.ctx.remote.loaded.add(url);
    this.ctx.host.remoteImages?.().load(all ? null : url);
    // Other images with the same URL (or all of them) load too.
    for (const image of this.ctx.images) image.refresh();
    return true;
  }

  /** A keyboard press on the placeholder: the image becomes the selected node and the editor keeps the focus. */
  #select(): void {
    const pos = this.getPos();
    if (pos === undefined) return;
    this.view.dispatch(this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, pos)));
    this.view.focus();
  }

  /** A diagram the pointer or the focus reached (T26): the app may start the diagram editor before the click. */
  #diagramIntent(): void {
    const path = this.#registration.assetPath;
    if (path !== null && isDiagramPath(path)) this.ctx.emit({ type: 'diagram-edit-intent', assetPath: path });
  }

  #editDiagram(): void {
    const path = this.#registration.assetPath;
    if (path !== null && isDiagramPath(path)) this.ctx.emit({ type: 'diagram-edit-request', assetPath: path });
  }

  get attrs(): { src: string; alt: string; title: string | null; width: string | null } {
    if (this.#raw) {
      const s = String(this.#node.attrs['source'] ?? '');
      if (this.#tag?.source !== s) this.#tag = { source: s, attrs: imgTagAttrs(s) };
      const t = this.#tag.attrs;
      return { src: t.src ?? '', alt: t.alt ?? '', title: t.title, width: t.width };
    }
    const a = this.#node.attrs;
    return {
      src: String(a['src'] ?? ''),
      alt: String(a['alt'] ?? ''),
      title: (a['title'] as string | null) ?? null,
      width: a['width'] === null || a['width'] === undefined ? null : String(a['width']),
    };
  }

  #render(): void {
    const a = this.attrs;
    const path = resolveRelative(this.ctx.path, a.src);
    this.#registration.assetPath = path;
    const diagram = path !== null && isDiagramPath(path);
    this.dom.classList.toggle('ge-ed-img--diagram', diagram);
    this.#edit.hidden = !diagram;
    // An image from the web is decided (and loaded, and keyed) by the URL the browser resolves, as in Read mode, so no
    // spelling of an `http(s)` URL gets past the placeholder; it never goes through `imageUrl` (Q-28, NFR-08).
    const web = path === null ? remoteImageUrl(a.src, this.view.dom.ownerDocument.baseURI, !this.#raw) : null;
    const url = web === null ? this.ctx.imageUrl(a.src) : web === 'invalid' ? '' : web.url;
    const waiting = web !== null && web !== 'invalid' && this.#mustWait(web.url);
    const changed = waiting !== (this.#waiting !== null);
    this.#waiting = waiting ? url : null;
    this.dom.classList.toggle('ge-ed-img--waiting', waiting);
    this.#remote.hidden = !waiting;
    this.#img.hidden = waiting;
    if (waiting) {
      this.#img.removeAttribute('src');
      const host = remoteImageHost(url);
      const alt = a.alt.trim();
      const note = `Image from ${host}. Press to load`;
      // An explicit name: the visible alt text and note, without the hover hint.
      this.#remoteLoad.setAttribute('aria-label', alt ? `${alt}. ${note}` : note);
      this.#remoteLoad.title = `Press to load this image from ${host}`;
      this.#remoteAlt.textContent = alt;
      this.#remoteAlt.hidden = alt === '';
      const by = this.ctx.host.remoteImages?.().held?.(url) ?? null;
      this.#remoteNote.textContent = by ? `${note}. Added by ${by}; images AI adds always wait until you press them` : note;
    } else if (url === '') {
      // Nothing that can be shown (another scheme, an invalid URL): no request at all.
      this.#img.removeAttribute('src');
    } else if (this.#img.getAttribute('src') !== url) {
      this.#img.src = url;
    }
    if (changed || waiting) this.ctx.remote.placeLoadAll();
    this.#img.alt = a.alt;
    if (a.title) this.#img.title = a.title;
    else this.#img.removeAttribute('title');
    if (a.width && /^\d+$/.test(a.width)) this.#img.style.width = `${a.width}px`;
    else this.#img.style.removeProperty('width');
  }

  /** Width in CSS pixels after a resize (pointer or keyboard). */
  resizeTo(width: number): void {
    const pos = this.getPos();
    if (pos === undefined || this.ctx.readOnly()) return;
    const w = Math.max(16, Math.round(width));
    const tr = this.view.state.tr;
    if (this.#raw) tr.setNodeMarkup(pos, undefined, { ...this.#node.attrs, source: setImgWidth(String(this.#node.attrs['source'] ?? ''), w) });
    else tr.setNodeMarkup(pos, undefined, { ...this.#node.attrs, width: String(w) });
    tr.setSelection(NodeSelection.create(tr.doc, pos));
    this.view.dispatch(tr);
  }

  currentWidth(): number {
    return this.#img.getBoundingClientRect().width || this.#img.naturalWidth || 0;
  }

  #startResize(e: PointerEvent): void {
    if (this.ctx.readOnly()) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = this.currentWidth();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture?.(e.pointerId);
    let last = startW;
    const move = (ev: PointerEvent) => {
      last = Math.max(16, startW + (ev.clientX - startX));
      this.#img.style.width = `${Math.round(last)}px`;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      // Only an actual resize writes `<img width>` (FR-EDIT-19).
      if (Math.round(last) !== Math.round(startW)) this.resizeTo(last);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  }

  update(node: PMNode): boolean {
    if (node.type !== this.#node.type) return false;
    if (this.#raw && imgTagSource(node) === null) return false;
    this.#node = node;
    this.#render();
    return true;
  }

  selectNode(): void {
    this.dom.classList.add('is-selected');
  }

  deselectNode(): void {
    this.dom.classList.remove('is-selected');
  }

  stopEvent(e: Event): boolean {
    const t = e.target as HTMLElement | null;
    return t?.classList?.contains('ge-ed-img__handle') === true || t?.closest?.('.ge-ed-img__edit, .ge-ed-img__remote') != null;
  }

  destroy(): void {
    this.ctx.images.delete(this.#registration);
    if (this.#waiting !== null) this.ctx.remote.placeLoadAll();
  }

  ignoreMutation(): boolean {
    return true;
  }
}

/** Inline math: a rendered atom edited in a popover (FR-EDIT-08). */
export class MathInlineView implements NodeView {
  readonly dom: HTMLElement;
  #node: PMNode;
  /** This view's entry in the editor's math registry (`refreshMath`: the renderer loaded after the view was made). */
  readonly #math = { refresh: () => this.#render() };

  constructor(
    node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: GetPos,
    private readonly ctx: EditorContext,
  ) {
    this.#node = node;
    this.dom = h('span', {
      class: 'ge-ed-math-inline',
      contenteditable: 'false',
      role: 'button',
      'aria-label': `Math: ${String(node.attrs['tex'] ?? '')}`,
      title: 'Press to edit the formula',
    });
    this.dom.addEventListener('click', (e) => {
      e.preventDefault();
      const pos = this.getPos();
      if (pos !== undefined && !this.ctx.readOnly()) this.ctx.openMathPopover(this.view, pos);
    });
    this.#render();
    ctx.maths.add(this.#math);
  }

  #render(): void {
    const tex = String(this.#node.attrs['tex'] ?? '');
    const render = this.ctx.host.renderMathPreview;
    this.dom.setAttribute('aria-label', `Math: ${tex}`);
    if (render) {
      try {
        putPreview(this.dom, render.call(this.ctx.host, tex, false), this.ctx.host.trustedHtml?.bind(this.ctx.host));
        this.dom.classList.remove('is-error');
        return;
      } catch {
        this.dom.classList.add('is-error');
      }
    }
    this.dom.textContent = `$${tex}$`;
  }

  update(node: PMNode): boolean {
    if (node.type !== this.#node.type) return false;
    const changed = node.attrs['tex'] !== this.#node.attrs['tex'];
    this.#node = node;
    if (changed) this.#render();
    return true;
  }

  selectNode(): void {
    this.dom.classList.add('is-selected');
  }

  deselectNode(): void {
    this.dom.classList.remove('is-selected');
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.ctx.maths.delete(this.#math);
  }
}

/** All node views of the WYSIWYG view. */
export function nodeViews(ctx: EditorContext): Record<string, NodeViewConstructor> {
  const code: NodeViewConstructor = (node, view, getPos, _decos, inner) => new CodeBlockView(node, view, getPos, ctx, inner);
  return {
    [NODE.codeBlock]: code,
    [NODE.mermaid]: code,
    [NODE.mathBlock]: code,
    // An HTML block that is only an `<img>` tag (what a resized image prints as when it is alone in its paragraph) is
    // an image, with its resize handle and alt text, not raw source (FR-EDIT-19).
    // A git conflict region (FR-GIT-03) is its own atomic block, not raw source to edit.
    [NODE.rawBlock]: (node, view, getPos) =>
      node.attrs['kind'] === 'conflict'
        ? conflictView(node)
        : imgTagSource(node) !== null
          ? new ImageView(node, view, getPos, ctx)
          : new RawBlockView(node, view, getPos, ctx),
    [NODE.frontMatter]: (node) => frontMatterView(node),
    [NODE.taskItem]: (node, view, getPos) => new TaskItemView(node, view, getPos, ctx),
    [NODE.alert]: (node, view, getPos) => new AlertView(node, view, getPos, ctx),
    [NODE.details]: (node, view, getPos) => new DetailsView(node, view, getPos, ctx),
    [NODE.image]: (node, view, getPos) => new ImageView(node, view, getPos, ctx),
    [NODE.mathInline]: (node, view, getPos) => new MathInlineView(node, view, getPos, ctx),
    [NODE.rawInline]: (node, view, getPos, _decos: readonly Decoration[]) => {
      if (imgTagSource(node) !== null) return new ImageView(node, view, getPos, ctx);
      const dom = h(
        'code',
        { class: 'ge-ed-raw-inline', contenteditable: 'false', title: 'Raw HTML, kept exactly as written' },
        String(node.attrs['source'] ?? ''),
      );
      return { dom, ignoreMutation: () => true };
    },
  };
}

export function setNestedReadOnly(view: EditorView, ro: boolean): void {
  // Node views read `ctx.readOnly()` when they open editors; running nested CodeMirror views are reconfigured here.
  view.dom.querySelectorAll('.cm-editor').forEach((el) => {
    const cm = CMView.findFromDOM(el as HTMLElement);
    if (!cm) return;
    const comp = readOnlyCompartment.get(cm);
    if (comp) cm.dispatch({ effects: comp.reconfigure([CMState.readOnly.of(ro), CMView.editable.of(!ro)]) });
  });
}
