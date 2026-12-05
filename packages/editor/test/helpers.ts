import { createCanonicalDocument, DEFAULT_REPO_STYLE, type CanonicalDocument, type ConflictOptions, type RepoStyle } from '@gitedit/md-bridge';
import { decode } from '@gitedit/text';
import type { EditorView } from 'prosemirror-view';
import { TextSelection } from 'prosemirror-state';
import { createEditor, type EditorController, type EditorHost, type EditorMode, type EditorOptions } from '../src/index';
import type { Controller } from '../src/internal/controller';

/** jsdom has no layout: give ranges and elements empty rects so ProseMirror/CodeMirror measuring works. */
export function installLayoutStubs(): void {
  const proto = (globalThis as unknown as { Range?: { prototype: Record<string, unknown> } }).Range?.prototype;
  const rect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) });
  if (proto && !proto['getClientRects']) {
    proto['getClientRects'] = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} });
    proto['getBoundingClientRect'] = rect;
  }
  const el = (globalThis as unknown as { Element?: { prototype: Record<string, unknown> } }).Element?.prototype;
  if (el && !el['scrollIntoView']) el['scrollIntoView'] = () => {};
  if (!document.elementFromPoint) (document as unknown as Record<string, unknown>)['elementFromPoint'] = () => null;
}

export function testHost(over: Partial<EditorHost> = {}): EditorHost & { inserted: string[] } {
  const inserted: string[] = [];
  return {
    inserted,
    suggestLinks: async (q) => [
      { label: 'Deploy to production', detail: 'guides/deploy.md', href: 'guides/deploy.md' },
      { label: `Search: ${q}`, detail: 'heading', href: `guides/deploy.md#${q}` },
    ],
    insertAsset: async (file) => {
      inserted.push(file.name);
      return { markdown: `![${file.name}](assets/${file.name})` };
    },
    assetUrl: (p) => `asset://${p}`,
    copyText: () => {},
    ...over,
  };
}

export interface Opened {
  readonly doc: CanonicalDocument;
  readonly editor: EditorController;
  readonly ctl: Controller;
  readonly parent: HTMLElement;
  readonly view: EditorView;
  readonly host: ReturnType<typeof testHost>;
  destroy(): void;
}

export function open(
  text: string,
  o: {
    mode?: EditorMode;
    style?: RepoStyle;
    host?: Partial<EditorHost>;
    bytes?: Uint8Array;
    options?: Partial<Pick<EditorOptions, 'chrome' | 'spellcheck' | 'readOnly'>>;
    /** Runs before the editor exists (an app listener on the document that hears every change first). */
    beforeEditor?: (doc: CanonicalDocument) => void;
    /** git's conflict regions of the page (md-bridge `ConflictOptions`, FR-GIT-03). */
    conflicts?: ConflictOptions;
  } = {},
): Opened {
  installLayoutStubs();
  const dec = o.bytes ? decode(o.bytes) : { text, encoding: decode(new TextEncoder().encode(text)).encoding };
  const doc = createCanonicalDocument({ text: dec.text, encoding: dec.encoding, baseBlobOid: 'base', ...(o.conflicts ? { conflicts: o.conflicts } : {}) });
  o.beforeEditor?.(doc);
  const parent = document.createElement('div');
  document.body.append(parent);
  const host = testHost(o.host);
  const editor = createEditor({
    parent,
    document: doc,
    mode: o.mode ?? 'wysiwyg',
    path: 'docs/guides/deploy.md' as never,
    style: o.style ?? DEFAULT_REPO_STYLE,
    host,
    ...o.options,
  });
  const ctl = editor as unknown as Controller;
  return {
    doc,
    editor,
    ctl,
    parent,
    host,
    get view() {
      return ctl.pmView!;
    },
    destroy() {
      editor.destroy();
      parent.remove();
    },
  };
}

/** Puts the caret after the first occurrence of `needle` (or at its start with `before`). */
export function caretAt(view: EditorView, needle: string, o: { before?: boolean } = {}): number {
  let at = -1;
  view.state.doc.descendants((n, pos) => {
    if (at >= 0) return false;
    if (n.isText && n.text!.includes(needle)) at = pos + n.text!.indexOf(needle) + (o.before ? 0 : needle.length);
    return at < 0;
  });
  if (at < 0) throw new Error(`not found: ${needle}`);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)));
  return at;
}

export function selectText(view: EditorView, needle: string): void {
  const from = caretAt(view, needle, { before: true });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, from + needle.length)));
}

/** Types like the user (input rules and the slash trigger see every character). */
export function type(view: EditorView, text: string): void {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const deflt = () => view.state.tr.insertText(ch, from, to);
    const handled = view.someProp('handleTextInput', (f) => f(view, from, to, ch, deflt));
    if (!handled) view.dispatch(deflt());
  }
}

/** Presses a key through ProseMirror's keydown handlers (keymaps, slash menu). */
export function press(view: EditorView, key: string, mods: { shift?: boolean; mod?: boolean; alt?: boolean } = {}): boolean {
  const ev = new KeyboardEvent('keydown', {
    key,
    shiftKey: mods.shift === true,
    ctrlKey: mods.mod === true,
    altKey: mods.alt === true,
    bubbles: true,
    cancelable: true,
  });
  return view.someProp('handleKeyDown', (f) => f(view, ev)) === true;
}
