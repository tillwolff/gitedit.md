import { NodeSelection, TextSelection, type EditorState } from 'prosemirror-state';
import { isInTable } from 'prosemirror-tables';
import type { EditorView } from 'prosemirror-view';
import type { EditorView as SourceView } from '@codemirror/view';
import { NODE } from '@gitedit/md-bridge';
import type { BlockType, EditorCommand, EditorMode, EditorSelectionAction, FindController, MarkType, SlashItem, TableOp } from '../types';
import { activeMarks, blockTypeAt, linkAt, topLevelAt } from './commands';
import { remoteImageHost, remoteImageUrl, type EditorContext } from './context';
import { MOD_LABEL, clamp, h, icon, kbd, putPreview, type IconName } from './dom';
import { languageIndex, languageList, matchLanguages } from './cm';
import { getSlash, slashColumns, slashMeta } from './slash';
import { imgTagAttrs, imgTagSource, pointImagesAt, setImgAttr } from './nodeviews';

/**
 * The editor chrome of Edit.md (FR-EDIT-05, 09, 10, 17, 18): floating selection toolbar (roving tabindex), block
 * handle ("+" and grip), slash menu (ARIA listbox driven by the editor: combobox pattern), block-type and block menus,
 * searchable language picker, link picker, inline math popover, alt text, table toolbar and the find bar. Plain DOM in
 * a popover layer above the scroller, so `overflow` never clips it. Black and white only.
 */

export interface ChromeHost {
  readonly ctx: EditorContext;
  mode(): EditorMode;
  view(): EditorView | null;
  /** Source mode's CodeMirror view while Source mode shows (the selection toolbar's app actions, FR-AI-32). */
  sourceView(): SourceView | null;
  exec(command: EditorCommand): boolean;
  readonly find: FindController;
  chooseSlash(item: SlashItem): void;
  closeSlash(): void;
  setSlashIndex(index: number): void;
  slashItems(): readonly SlashItem[];
}

type Rect = { left: number; top: number; right: number; bottom: number };

const BLOCK_TYPES: readonly { type: BlockType; label: string }[] = [
  { type: 'paragraph', label: 'Text' },
  { type: 'heading1', label: 'Heading 1' },
  { type: 'heading2', label: 'Heading 2' },
  { type: 'heading3', label: 'Heading 3' },
  { type: 'bulletList', label: 'Bulleted list' },
  { type: 'orderedList', label: 'Numbered list' },
  { type: 'taskList', label: 'Task list' },
  { type: 'quote', label: 'Quote' },
];

function labelOfBlockType(t: BlockType | null): string {
  return BLOCK_TYPES.find((b) => b.type === t)?.label ?? 'Text';
}

/** Roving tabindex over the buttons of a toolbar (← → Home End). */
function roving(el: HTMLElement, onEscape: () => void): void {
  el.addEventListener('keydown', (e) => {
    const items = Array.from(el.querySelectorAll<HTMLElement>('button:not([disabled]):not([hidden]), select'));
    const i = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % items.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Escape') {
      e.preventDefault();
      onEscape();
      return;
    }
    if (next >= 0) {
      e.preventDefault();
      items.forEach((b, k) => b.setAttribute('tabindex', k === next ? '0' : '-1'));
      items[next]!.focus();
    }
  });
}

function toolbarButton(o: {
  label: string;
  hint: string;
  content: (Node | string)[];
  pressed?: boolean;
  cls?: string;
  onPress: () => void;
}): HTMLButtonElement {
  const b = h(
    'button',
    {
      type: 'button',
      class: `ge-ed-tb__btn ${o.cls ?? ''}`,
      'aria-label': o.label,
      title: o.hint,
      tabindex: '-1',
      onmousedown: (e: Event) => e.preventDefault(),
      onclick: (e: Event) => {
        e.preventDefault();
        o.onPress();
      },
    },
    ...o.content,
  );
  if (o.pressed !== undefined) b.setAttribute('aria-pressed', String(o.pressed));
  return b;
}

/** A positioned popover in the chrome layer that closes on Escape and outside clicks. */
export class Popover {
  readonly el: HTMLElement;
  #onClose: (() => void) | null = null;
  #outside = (e: MouseEvent) => {
    if (!this.el.contains(e.target as Node)) this.close();
  };

  constructor(
    private readonly layer: HTMLElement,
    private readonly root: HTMLElement,
    cls: string,
    attrs: Record<string, string> = {},
  ) {
    this.el = h('div', { class: `ge-ed-pop ${cls}`, hidden: true, ...attrs });
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
    });
    layer.append(this.el);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  open(anchor: Rect, o: { onClose?: () => void; above?: boolean; width?: number } = {}): void {
    this.#onClose = o.onClose ?? null;
    this.el.hidden = false;
    this.place(anchor, o.above ?? false, o.width);
    setTimeout(() => document.addEventListener('mousedown', this.#outside, true), 0);
  }

  place(anchor: Rect, above: boolean, width?: number): void {
    const r = this.root.getBoundingClientRect();
    const w = width ?? this.el.offsetWidth ?? 280;
    if (width) this.el.style.width = `${width}px`;
    const left = clamp(anchor.left - r.left, 8, Math.max(8, r.width - w - 8));
    const hgt = this.el.offsetHeight || 0;
    let top = anchor.bottom - r.top + 6;
    if (above || (hgt && anchor.bottom + hgt + 12 > window.innerHeight && anchor.top - hgt - 6 > r.top)) top = anchor.top - r.top - hgt - 6;
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    document.removeEventListener('mousedown', this.#outside, true);
    const cb = this.#onClose;
    this.#onClose = null;
    cb?.();
  }

  destroy(): void {
    document.removeEventListener('mousedown', this.#outside, true);
    this.el.remove();
  }
}

/** A popover menu with ↑ ↓ / Enter / Esc (block-type menu, block menu, Mermaid templates). */
class MenuPopover extends Popover {
  #items: HTMLButtonElement[] = [];

  constructor(layer: HTMLElement, root: HTMLElement, label: string) {
    super(layer, root, 'ge-ed-menu', { role: 'menu', 'aria-label': label });
    this.el.addEventListener('keydown', (e) => {
      const i = this.#items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = this.#items.length;
        const next = e.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n;
        this.#items[next]?.focus();
      }
    });
  }

  show(
    anchor: Rect,
    entries: readonly ({ label: string; hint?: string; checked?: boolean; danger?: boolean; run: () => void } | 'sep')[],
    onClose?: () => void,
  ): void {
    this.el.replaceChildren();
    this.#items = [];
    for (const e of entries) {
      if (e === 'sep') {
        this.el.append(h('div', { class: 'ge-ed-menu__sep', role: 'separator' }));
        continue;
      }
      const b = h(
        'button',
        {
          type: 'button',
          class: `ge-ed-menu__item${e.danger ? ' is-danger' : ''}`,
          role: e.checked === undefined ? 'menuitem' : 'menuitemradio',
          ...(e.checked !== undefined ? { 'aria-checked': String(e.checked) } : {}),
          tabindex: '-1',
          onclick: (ev: Event) => {
            ev.preventDefault();
            this.close();
            e.run();
          },
          onmouseenter: (ev: Event) => (ev.currentTarget as HTMLElement).focus(),
        },
        h('span', { class: 'ge-ed-menu__label' }, e.label),
        e.hint ? h('span', { class: 'ge-ed-menu__hint' }, e.hint) : null,
      );
      this.#items.push(b);
      this.el.append(b);
    }
    this.open(anchor, onClose ? { onClose } : {});
    (this.#items.find((b) => b.getAttribute('aria-checked') === 'true') ?? this.#items[0])?.focus();
  }
}

export class Chrome {
  readonly #ctx: EditorContext;
  readonly #layer: HTMLElement;
  readonly #root: HTMLElement;
  // Selection toolbar
  readonly #toolbar: HTMLElement;
  readonly #tbType: HTMLButtonElement;
  readonly #tbMarks: Record<Exclude<MarkType, 'link'>, HTMLButtonElement>;
  readonly #tbLink: HTMLButtonElement;
  /** The app's buttons after the formatting ones (Agent, FR-AI-32). */
  readonly #tbExtra: HTMLElement;
  /** The formatting part (WYSIWYG only): Source mode's toolbar holds the app's buttons alone. */
  readonly #tbFormatting: readonly HTMLElement[];
  #toolbarSuppressed = false;
  /** Source mode's last selection (`from:to`): Esc hides the toolbar until it changes. */
  #sourceSel = '';
  // Block handle
  readonly #handle: HTMLElement;
  #handleBlock: { index: number; pos: number } | null = null;
  #hoverIndex: number | null = null;
  // Slash menu
  readonly #slash: HTMLElement;
  readonly #slashCols: HTMLElement;
  readonly #slashEmpty: HTMLElement;
  /** The item ids the slash menu's options were built for, and the options in item order. */
  #slashBuilt: string | null = null;
  #slashOptions: HTMLElement[] = [];
  // Popovers
  readonly #menu: MenuPopover;
  readonly #lang: Popover;
  readonly #link: Popover;
  readonly #math: Popover;
  /** The open math popover's preview in the editor's math registry (`refreshMath` renders it again too). */
  #mathPreview: { refresh(): void } | null = null;
  readonly #alt: Popover;
  // Table toolbar
  readonly #table: HTMLElement;
  // Find bar
  readonly #find: HTMLElement;
  readonly #findInput: HTMLInputElement;
  readonly #replaceInput: HTMLInputElement;
  readonly #findCount: HTMLElement;
  readonly #replaceRow: HTMLElement;
  readonly #caseBtn: HTMLButtonElement;
  readonly #regexBtn: HTMLButtonElement;
  #raf = 0;

  constructor(private readonly host: ChromeHost) {
    const ctx = host.ctx;
    this.#ctx = ctx;
    this.#layer = ctx.layer;
    this.#root = ctx.root;

    // ---------------------------------------------------------------- selection toolbar (Edit.md §2.3 e)
    this.#tbType = toolbarButton({
      label: 'Text',
      hint: 'Press to change the block type',
      cls: 'ge-ed-tb__type',
      content: [h('span', { class: 'ge-ed-tb__type-label' }, 'Text'), icon('chevron-down', 12)],
      onPress: () => this.openBlockTypeMenu(this.#tbType.getBoundingClientRect()),
    });
    this.#tbType.setAttribute('aria-haspopup', 'menu');
    this.#tbType.setAttribute('tabindex', '0');
    const mark = (m: Exclude<MarkType, 'link'>, label: string, hint: string, content: (Node | string)[], cls: string) =>
      toolbarButton({ label, hint, content, cls, pressed: false, onPress: () => host.exec({ type: 'toggleMark', mark: m }) });
    this.#tbMarks = {
      bold: mark('bold', 'Bold', `Press to make the text bold (${MOD_LABEL} B)`, ['B'], 'ge-ed-tb__b'),
      italic: mark('italic', 'Italic', `Press to make the text italic (${MOD_LABEL} I)`, ['I'], 'ge-ed-tb__i'),
      strike: mark('strike', 'Strikethrough', 'Press to strike through the text', ['S'], 'ge-ed-tb__s'),
      code: mark('code', 'Inline code', `Press to format as inline code (${MOD_LABEL} E)`, [icon('code', 15)], 'ge-ed-tb__icon'),
    };
    this.#tbLink = toolbarButton({
      label: 'Link',
      hint: `Press to add a link (${MOD_LABEL} K)`,
      content: [icon('link', 15)],
      cls: 'ge-ed-tb__icon',
      onPress: () => this.openLinkPicker(),
    });
    this.#tbExtra = h('span', { class: 'ge-ed-tb__extra', hidden: true });
    this.#tbFormatting = [
      h('span', { class: 'ge-ed-tb__sep', 'aria-hidden': 'true' }),
      this.#tbMarks.bold,
      this.#tbMarks.italic,
      this.#tbMarks.strike,
      this.#tbMarks.code,
      this.#tbLink,
    ];
    this.#toolbar = h(
      'div',
      { class: 'ge-ed-toolbar', role: 'toolbar', 'aria-label': 'Text formatting', hidden: true },
      this.#tbType,
      ...this.#tbFormatting,
      this.#tbExtra,
    );
    roving(this.#toolbar, () => this.#returnFocus());
    this.#layer.append(this.#toolbar);
    // Source mode's toolbar follows its selection while CodeMirror scrolls (the WYSIWYG one moves on its updates).
    this.#root.addEventListener('scroll', this.#onScroll, true);

    // ---------------------------------------------------------------- block handle (Edit.md §2.3 a)
    const plus = h(
      'button',
      {
        type: 'button',
        class: 'ge-ed-handle__plus',
        'aria-label': 'Insert block below',
        title: 'Press to insert a block below',
        tabindex: '-1',
        onmousedown: (e: Event) => e.preventDefault(),
        onclick: (e: Event) => {
          e.preventDefault();
          this.#insertBelow();
        },
      },
      icon('plus', 15),
    );
    const grip = h(
      'button',
      {
        type: 'button',
        class: 'ge-ed-handle__grip',
        'aria-label': 'Drag to move block, click for block menu',
        title: 'Press to open the block menu, or drag to move the block',
        draggable: 'true',
        tabindex: '-1',
        onclick: (e: Event) => {
          e.preventDefault();
          this.openBlockMenu(grip.getBoundingClientRect());
        },
      },
      icon('grip', 16),
    );
    grip.addEventListener('dragstart', (e) => this.#dragStart(e));
    this.#handle = h('div', { class: 'ge-ed-handle', hidden: true, role: 'toolbar', 'aria-label': 'Block' }, plus, grip);
    roving(this.#handle, () => this.#returnFocus());
    this.#handle.addEventListener('mouseleave', () => {
      this.#hoverIndex = null;
    });
    this.#layer.append(this.#handle);

    // ---------------------------------------------------------------- slash menu (Edit.md §2.3 f)
    this.#slashCols = h('div', { class: 'ge-ed-slash__cols' });
    this.#slashEmpty = h('div', { class: 'ge-ed-slash__empty', hidden: true }, 'No matching blocks');
    this.#slash = h(
      'div',
      { class: 'ge-ed-slash', id: `ge-ed-slash-${uid()}`, role: 'listbox', 'aria-label': 'Insert block', hidden: true },
      this.#slashCols,
      this.#slashEmpty,
      h(
        'div',
        { class: 'ge-ed-slash__foot', 'aria-hidden': 'true' },
        h('span', null, kbd('↑↓←→'), 'Navigate'),
        h('span', null, kbd('↵'), 'Insert'),
        h('span', null, kbd('Esc'), 'Close'),
        h('span', { class: 'ge-ed-slash__filter' }, 'Type to filter'),
      ),
    );
    this.#slash.addEventListener('mousedown', (e) => e.preventDefault());
    this.#layer.append(this.#slash);

    // ---------------------------------------------------------------- popovers
    this.#menu = new MenuPopover(this.#layer, this.#root, 'Menu');
    this.#lang = new Popover(this.#layer, this.#root, 'ge-ed-picker', { role: 'dialog', 'aria-label': 'Code language' });
    this.#link = new Popover(this.#layer, this.#root, 'ge-ed-picker ge-ed-linkpicker', { role: 'dialog', 'aria-label': 'Link' });
    this.#math = new Popover(this.#layer, this.#root, 'ge-ed-picker ge-ed-mathpop', { role: 'dialog', 'aria-label': 'Edit formula' });
    this.#alt = new Popover(this.#layer, this.#root, 'ge-ed-picker ge-ed-altpop', { role: 'dialog', 'aria-label': 'Image' });

    // ---------------------------------------------------------------- table toolbar (FR-EDIT-06)
    const tb = (op: TableOp, label: string, ic: IconName | null, text?: string) =>
      toolbarButton({
        label,
        hint: `Press to ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
        content: [ic ? icon(ic, 14) : '', text ?? ''],
        cls: 'ge-ed-tt__btn',
        onPress: () => host.exec({ type: 'table', op }),
      });
    const sep = () => h('span', { class: 'ge-ed-tt__sep', 'aria-hidden': 'true' });
    this.#table = h(
      'div',
      { class: 'ge-ed-tabletools', role: 'toolbar', 'aria-label': 'Table', hidden: true },
      tb('addRowBefore', 'Add a row above', 'row-add', '↑'),
      tb('addRowAfter', 'Add a row below', 'row-add', '↓'),
      tb('addColumnBefore', 'Add a column on the left', 'column-add', '←'),
      tb('addColumnAfter', 'Add a column on the right', 'column-add', '→'),
      sep(),
      tb('moveRowUp', 'Move the row up', 'arrow-up'),
      tb('moveRowDown', 'Move the row down', 'arrow-down'),
      tb('moveColumnLeft', 'Move the column left', 'arrow-left'),
      tb('moveColumnRight', 'Move the column right', 'arrow-right'),
      sep(),
      tb('alignLeft', 'Align the column left', 'align-left'),
      tb('alignCenter', 'Center the column', 'align-center'),
      tb('alignRight', 'Align the column right', 'align-right'),
      sep(),
      tb('formatTable', 'Format the table (align the columns)', 'format'),
      tb('deleteRow', 'Delete the row', 'trash', 'Row'),
      tb('deleteColumn', 'Delete the column', 'trash', 'Col'),
      tb('deleteTable', 'Delete the table', 'trash', 'Table'),
    );
    this.#table.querySelector('button')?.setAttribute('tabindex', '0');
    roving(this.#table, () => this.#returnFocus());
    this.#layer.append(this.#table);

    // ---------------------------------------------------------------- find bar (FR-EDIT-17)
    this.#findInput = h('input', { type: 'search', class: 'ge-ed-find__input', 'aria-label': 'Find', placeholder: 'Find', spellcheck: 'false' });
    this.#replaceInput = h('input', { type: 'text', class: 'ge-ed-find__input', 'aria-label': 'Replace with', placeholder: 'Replace', spellcheck: 'false' });
    this.#findCount = h('span', { class: 'ge-ed-find__count', 'aria-live': 'polite' }, '');
    const fbtn = (label: string, hint: string, content: (Node | string)[], run: () => void) =>
      h(
        'button',
        {
          type: 'button',
          class: 'ge-ed-find__btn',
          'aria-label': label,
          title: hint,
          onclick: (e: Event) => {
            e.preventDefault();
            run();
          },
        },
        ...content,
      );
    this.#caseBtn = fbtn('Match case', 'Press to match upper and lower case', ['Aa'], () => this.#toggleFindOpt('caseSensitive'));
    this.#regexBtn = fbtn('Regular expression', 'Press to search with a regular expression', ['.*'], () => this.#toggleFindOpt('regexp'));
    this.#caseBtn.setAttribute('aria-pressed', 'false');
    this.#regexBtn.setAttribute('aria-pressed', 'false');
    this.#replaceRow = h(
      'div',
      { class: 'ge-ed-find__row', hidden: true },
      this.#replaceInput,
      fbtn('Replace', 'Press to replace this match', ['Replace'], () => host.find.replace(this.#replaceInput.value)),
      fbtn('Replace all', 'Press to replace every match', ['All'], () => host.find.replaceAll(this.#replaceInput.value)),
    );
    this.#find = h(
      'div',
      { class: 'ge-ed-find', role: 'search', 'aria-label': 'Find in page', hidden: true },
      h(
        'div',
        { class: 'ge-ed-find__row' },
        this.#findInput,
        this.#findCount,
        fbtn('Previous match', 'Press to go to the previous match (Shift Enter)', [icon('arrow-up', 14)], () => host.find.previous()),
        fbtn('Next match', 'Press to go to the next match (Enter)', [icon('arrow-down', 14)], () => host.find.next()),
        this.#caseBtn,
        this.#regexBtn,
        fbtn('Toggle replace', 'Press to show or hide replace', ['⇄'], () => {
          this.#replaceRow.hidden = !this.#replaceRow.hidden;
        }),
        fbtn('Close find', 'Press to close find (Esc)', [icon('close', 12)], () => host.find.close()),
      ),
      this.#replaceRow,
    );
    this.#findInput.addEventListener('input', () => this.#pushQuery());
    this.#findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) host.find.previous();
        else host.find.next();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        host.find.close();
      }
    });
    this.#replaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) host.find.replaceAll(this.#replaceInput.value);
        else host.find.replace(this.#replaceInput.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        host.find.close();
      }
    });
    // Escape from any control of the bar (its buttons too, NFR-11); the fields above already took theirs.
    this.#find.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      host.find.close();
    });
    this.#layer.append(this.#find);
    host.find.state.subscribe((s) => {
      this.#find.hidden = !s.open;
      this.#findCount.textContent = s.query ? (s.matches ? `${s.current || '–'} of ${s.matches}` : 'No results') : '';
      this.#caseBtn.setAttribute('aria-pressed', String(s.caseSensitive));
      this.#regexBtn.setAttribute('aria-pressed', String(s.regexp));
    });
  }

  // ---------------------------------------------------------------------------------------------- updates

  /** Called after every WYSIWYG update (cheap; positions are measured in the next frame). */
  /** The app's buttons at the end of the selection toolbar (FR-AI-32). */
  setSelectionActions(actions: readonly EditorSelectionAction[]): void {
    const buttons = actions.map((a) => {
      const b = toolbarButton({
        label: a.label,
        hint: a.hint,
        content: a.icon ? [icon(a.icon, 14), h('span', { class: 'ge-ed-tb__extra-label' }, a.label)] : [a.label],
        cls: 'ge-ed-tb__action',
        onPress: () => this.#selectionAction(a.id),
      });
      b.removeAttribute('aria-label');
      if (a.popup) b.setAttribute('aria-haspopup', 'dialog');
      b.dataset['action'] = a.id;
      return b;
    });
    this.#tbExtra.replaceChildren(...(buttons.length ? [h('span', { class: 'ge-ed-tb__sep', 'aria-hidden': 'true' }), ...buttons] : []));
    this.#tbExtra.hidden = buttons.length === 0;
    this.update();
  }

  #selectionAction(id: string): void {
    // The canonical selection follows the view's (the controller keeps it in sync on every selection change).
    const s = this.#ctx.doc.selection;
    // The selected text's rect (a popover opens under it, leaving the text visible); the toolbar's as a fallback.
    const t = this.#toolbar.getBoundingClientRect();
    let rect = { left: t.left, top: t.top, right: t.right, bottom: t.bottom };
    const view = this.host.view();
    const src = this.host.sourceView();
    if (src) {
      const sel = src.state.selection.main;
      const a = src.coordsAtPos(sel.from, 1);
      const b = src.coordsAtPos(sel.to, -1);
      if (a && b) rect = { left: Math.min(a.left, b.left), top: a.top, right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };
    } else if (view) {
      try {
        const a = view.coordsAtPos(view.state.selection.from, 1);
        const b = view.coordsAtPos(view.state.selection.to, -1);
        rect = { left: Math.min(a.left, b.left), top: a.top, right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };
      } catch {
        // keep the toolbar's rect
      }
    }
    this.#ctx.emit({ type: 'selection-action', id, selection: { from: Math.min(s.anchor, s.head), to: Math.max(s.anchor, s.head) }, rect });
  }

  update(): void {
    if (this.#raf) return;
    this.#raf = requestAnimationFrame(() => {
      this.#raf = 0;
      this.#layout();
    });
  }

  /** Synchronous variant (tests, mode switches). */
  layoutNow(): void {
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.#raf = 0;
    this.#layout();
  }

  #layout(): void {
    const view = this.host.view();
    if (!view || this.host.mode() !== 'wysiwyg') {
      this.#handle.hidden = true;
      this.#slash.hidden = true;
      this.#table.hidden = true;
      const src = this.host.sourceView();
      if (src && this.host.mode() === 'source') this.#layoutSourceToolbar(src);
      else this.#toolbar.hidden = true;
      return;
    }
    const state = view.state;
    this.#toolbarKind('formatting');
    this.#layoutToolbar(view, state);
    this.#layoutHandle(view, state);
    this.#layoutSlash(view);
    this.#layoutTable(view, state);
  }

  #rel(r: Rect): { left: number; top: number; right: number; bottom: number } {
    const b = this.#root.getBoundingClientRect();
    return { left: r.left - b.left, top: r.top - b.top, right: r.right - b.left, bottom: r.bottom - b.top };
  }

  #layoutToolbar(view: EditorView, state: EditorState): void {
    const sel = state.selection;
    const focused = view.hasFocus() || this.#toolbar.contains(document.activeElement) || this.#menu.isOpen;
    const show =
      !this.#toolbarSuppressed &&
      focused &&
      !this.#ctx.readOnly() &&
      sel instanceof TextSelection &&
      !sel.empty &&
      !sel.$from.parent.type.spec.code &&
      this.host.slashItems().length === 0;
    if (!show) {
      if (!this.#toolbar.contains(document.activeElement)) this.#toolbar.hidden = true;
      return;
    }
    const marks = activeMarks(state);
    for (const [k, b] of Object.entries(this.#tbMarks)) b.setAttribute('aria-pressed', String(marks[k as Exclude<MarkType, 'link'>]));
    this.#tbLink.classList.toggle('is-on', marks.link);
    this.#tbType.querySelector('.ge-ed-tb__type-label')!.textContent = labelOfBlockType(blockTypeAt(state));
    const inTable = isInTable(state);
    this.#tbType.hidden = inTable;
    this.#toolbar.hidden = false;
    let start: Rect;
    try {
      start = view.coordsAtPos(sel.from, 1);
    } catch {
      this.#toolbar.hidden = true;
      return;
    }
    const s = this.#rel(start);
    const w = this.#toolbar.offsetWidth || 222;
    const hgt = this.#toolbar.offsetHeight || 36;
    const rootW = this.#root.clientWidth;
    let top = s.top - hgt - 8;
    if (top < 4) {
      const end = this.#rel(view.coordsAtPos(sel.to, -1));
      top = end.bottom + 8;
    }
    this.#toolbar.style.left = `${clamp(s.left - 22, 4, Math.max(4, rootW - w - 4))}px`;
    this.#toolbar.style.top = `${top}px`;
  }

  /** WYSIWYG's toolbar formats and ends with the app's buttons; Source mode's holds the app's buttons alone. */
  #toolbarKind(kind: 'formatting' | 'actions'): void {
    const actions = kind === 'actions';
    if (this.#toolbar.dataset['kind'] === kind) return;
    this.#toolbar.dataset['kind'] = kind;
    this.#toolbar.setAttribute('aria-label', actions ? 'Selection' : 'Text formatting');
    if (actions) this.#tbType.hidden = true;
    for (const el of this.#tbFormatting) el.hidden = actions;
  }

  /**
   * Source mode (FR-AI-32): the app's buttons (Agent) over a non-empty selection while the source has the focus, like
   * WYSIWYG's toolbar: above the selection's start, below its end when there is no room above; hidden while the
   * selection is scrolled out of view, and after Esc until the selection changes.
   */
  #layoutSourceToolbar(view: SourceView): void {
    this.#toolbarKind('actions');
    const sel = view.state.selection.main;
    const key = `${sel.from}:${sel.to}`;
    if (key !== this.#sourceSel) {
      this.#sourceSel = key;
      this.#toolbarSuppressed = false;
    }
    const focused = view.hasFocus || this.#toolbar.contains(document.activeElement);
    const show = !this.#toolbarSuppressed && focused && !this.#ctx.readOnly() && !sel.empty && !this.#tbExtra.hidden;
    const start = show ? view.coordsAtPos(sel.from, 1) : null;
    const end = show ? view.coordsAtPos(sel.to, -1) : null;
    const box = view.scrollDOM.getBoundingClientRect();
    const visible = (r: Rect | null) => !!r && r.bottom > box.top && r.top < box.bottom;
    if (!show || !start || !end || (!visible(start) && !visible(end))) {
      if (!this.#toolbar.contains(document.activeElement)) this.#toolbar.hidden = true;
      return;
    }
    this.#toolbar.hidden = false;
    const s = this.#rel(start);
    const w = this.#toolbar.offsetWidth || 96;
    const hgt = this.#toolbar.offsetHeight || 36;
    const rootW = this.#root.clientWidth;
    const pane = this.#rel(box);
    let top = s.top - hgt - 8;
    if (top < pane.top + 4) top = this.#rel(end).bottom + 8;
    // A selection taller than the pane: keep the toolbar inside it (Alt-F10 must focus something visible).
    top = clamp(top, pane.top + 4, Math.max(pane.top + 4, pane.bottom - hgt - 4));
    this.#toolbar.style.left = `${clamp(s.left - 22, 4, Math.max(4, rootW - w - 4))}px`;
    this.#toolbar.style.top = `${top}px`;
  }

  readonly #onScroll = (): void => {
    if (this.host.mode() === 'source' && !this.#tbExtra.hidden) this.update();
  };

  #layoutHandle(view: EditorView, state: EditorState): void {
    if (this.#ctx.readOnly() || (!view.hasFocus() && this.#hoverIndex === null && !this.#handle.contains(document.activeElement) && !this.#menu.isOpen)) {
      if (!this.#handle.contains(document.activeElement) && !this.#menu.isOpen) this.#handle.hidden = true;
      return;
    }
    const doc = state.doc;
    const index = this.#hoverIndex ?? topLevelAt(doc, state.selection.from)?.index ?? null;
    if (index === null || index >= doc.childCount) {
      this.#handle.hidden = true;
      return;
    }
    const node = doc.child(index);
    if (node.type.name === NODE.frontMatter) {
      this.#handle.hidden = true;
      return;
    }
    let pos = 0;
    for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
    const dom = view.nodeDOM(pos) as HTMLElement | null;
    if (!dom || !dom.getBoundingClientRect) {
      this.#handle.hidden = true;
      return;
    }
    this.#handleBlock = { index, pos };
    const r = this.#rel(dom.getBoundingClientRect());
    const content = this.#rel(view.dom.getBoundingClientRect());
    const lh = firstLineHeight(dom);
    this.#handle.hidden = false;
    this.#handle.style.left = `${content.left - 56}px`;
    this.#handle.style.top = `${r.top + Math.max(0, (lh - 26) / 2)}px`;
  }

  #layoutSlash(view: EditorView): void {
    const items = this.host.slashItems();
    const slash = getSlash(view.state);
    if (!slash) {
      if (!this.#slash.hidden) {
        this.#slash.hidden = true;
        view.dom.removeAttribute('aria-activedescendant');
        view.dom.setAttribute('aria-expanded', 'false');
      }
      return;
    }
    this.#renderSlash(items, slash.index);
    this.#slash.hidden = false;
    this.#slashEmpty.hidden = items.length > 0;
    let at: Rect;
    try {
      at = view.coordsAtPos(slash.from);
    } catch {
      return;
    }
    const r = this.#rel(at);
    const rootW = this.#root.clientWidth;
    const w = Math.min(560, rootW - 16);
    this.#slash.style.width = `${w}px`;
    this.#slash.style.left = `${clamp(r.left - 8, 8, Math.max(8, rootW - w - 8))}px`;
    const below = r.bottom + 7;
    const hgt = this.#slash.offsetHeight || 357;
    const rootRect = this.#root.getBoundingClientRect();
    const fitsBelow = rootRect.top + below + hgt <= Math.max(window.innerHeight, rootRect.top + this.#root.clientHeight);
    this.#slash.style.top = `${fitsBelow || r.top - hgt - 7 < 0 ? below : r.top - hgt - 7}px`;
    view.dom.setAttribute('aria-controls', this.#slash.id);
    view.dom.setAttribute('aria-expanded', 'true');
    view.dom.setAttribute('aria-autocomplete', 'list');
    const active = this.#slash.querySelector('[aria-selected="true"]');
    if (active) view.dom.setAttribute('aria-activedescendant', active.id);
  }

  /**
   * Builds the options only when the items changed; otherwise only the active option moves. Options rebuilt under a
   * resting pointer fire `mouseenter` again, and each one dispatched a transaction that rebuilt them in the next frame:
   * the menu re-rendered every frame and its options could not be clicked.
   */
  #renderSlash(items: readonly SlashItem[], index: number): void {
    const built = items.map((item) => item.id).join(' ');
    if (built === this.#slashBuilt) {
      this.#slashOptions.forEach((opt, i) => {
        opt.classList.toggle('is-active', i === index);
        opt.setAttribute('aria-selected', String(i === index));
      });
      return;
    }
    this.#slashBuilt = built;
    this.#slashOptions = [];
    this.#slashCols.replaceChildren();
    const cols = slashColumns(items);
    for (const col of cols) {
      const group = h('div', { class: 'ge-ed-slash__col', role: 'group', 'aria-label': col[0]!.group });
      group.append(h('div', { class: 'ge-ed-slash__group', 'aria-hidden': 'true' }, col[0]!.group));
      for (const item of col) {
        const i = items.indexOf(item);
        const tile = h('span', { class: 'ge-ed-slash__tile' });
        if (item.icon.kind === 'glyph') tile.append(h('span', { class: item.icon.mono ? 'ge-ed-slash__glyph is-mono' : 'ge-ed-slash__glyph' }, item.icon.text));
        else tile.append(icon(item.icon.name as IconName, 14));
        const opt = h(
          'div',
          {
            class: `ge-ed-slash__item${i === index ? ' is-active' : ''}`,
            role: 'option',
            id: `${this.#slash.id}-${item.id}`,
            'aria-selected': String(i === index),
            onmouseenter: () => this.host.setSlashIndex(i),
            onclick: (e: Event) => {
              e.preventDefault();
              this.host.chooseSlash(item);
            },
          },
          tile,
          h('span', { class: 'ge-ed-slash__label' }, item.label),
          h('span', { class: 'ge-ed-slash__hint' }, item.hint),
        );
        this.#slashOptions[i] = opt;
        group.append(opt);
      }
      this.#slashCols.append(group);
    }
    this.#slashCols.style.gridTemplateColumns = cols.length > 1 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)';
  }

  #layoutTable(view: EditorView, state: EditorState): void {
    if (this.#ctx.readOnly() || !isInTable(state) || (!view.hasFocus() && !this.#table.contains(document.activeElement))) {
      if (!this.#table.contains(document.activeElement)) this.#table.hidden = true;
      return;
    }
    const $from = state.selection.$from;
    let tablePos = -1;
    for (let d = $from.depth; d > 0; d--)
      if ($from.node(d).type.name === NODE.table) {
        tablePos = $from.before(d);
        break;
      }
    const dom = tablePos >= 0 ? (view.nodeDOM(tablePos) as HTMLElement | null) : null;
    if (!dom) {
      this.#table.hidden = true;
      return;
    }
    const r = this.#rel(dom.getBoundingClientRect());
    this.#table.hidden = false;
    const hgt = this.#table.offsetHeight || 32;
    let top = r.top - hgt - 6;
    // Above the formatting toolbar when both show (a selection in the first rows).
    if (!this.#toolbar.hidden) {
      const tbTop = parseFloat(this.#toolbar.style.top) || 0;
      const tbBottom = tbTop + (this.#toolbar.offsetHeight || 36);
      if (top + hgt > tbTop - 4 && top < tbBottom + 4) top = tbTop - hgt - 6;
    }
    this.#table.style.left = `${Math.max(4, r.left)}px`;
    this.#table.style.top = `${Math.max(4, top)}px`;
  }

  // ---------------------------------------------------------------------------------------------- actions

  onPointerMove(e: MouseEvent): void {
    const view = this.host.view();
    if (!view) return;
    const at = view.posAtCoords({ left: Math.min(e.clientX, view.dom.getBoundingClientRect().right - 4), top: e.clientY });
    if (!at) return;
    const top = topLevelAt(view.state.doc, at.inside >= 0 ? at.inside : at.pos);
    const idx = top?.index ?? null;
    if (idx !== this.#hoverIndex) {
      this.#hoverIndex = idx;
      this.update();
    }
  }

  onSelectionChange(): void {
    this.#toolbarSuppressed = false;
  }

  /** A mode switch: Esc's hiding was for the other view's selection. */
  onModeChange(): void {
    this.#toolbarSuppressed = false;
    this.#sourceSel = '';
  }

  /** Esc hides the toolbar until the selection changes. */
  suppressToolbar(): void {
    this.#toolbarSuppressed = true;
    this.#toolbar.hidden = true;
  }

  /** Source mode's Esc: hides the toolbar if it shows (`true`), else leaves Esc to others. */
  escapeSourceToolbar(): boolean {
    this.layoutNow();
    if (this.#toolbar.hidden) return false;
    this.suppressToolbar();
    return true;
  }

  /** Alt-F10: focus the selection toolbar, else the table toolbar, else the block handle (FR-EDIT-18). */
  focusToolbar(): void {
    this.layoutNow();
    // Source mode has the selection toolbar only (its app actions, FR-AI-32).
    if (this.host.mode() === 'source' && this.#toolbar.hidden) return;
    const target = !this.#toolbar.hidden ? this.#toolbar : !this.#table.hidden ? this.#table : this.#handle;
    if (target === this.#handle) {
      this.#hoverIndex = null;
      this.layoutNow();
      if (this.#handle.hidden) return;
    }
    const first = target.querySelector<HTMLElement>('button:not([hidden])');
    target.querySelectorAll('button').forEach((b) => b.setAttribute('tabindex', b === first ? '0' : '-1'));
    first?.focus();
  }

  #returnFocus(): void {
    this.#menu.close();
    const src = this.host.sourceView();
    if (src) src.focus();
    else this.host.view()?.focus();
  }

  #insertBelow(): void {
    const view = this.host.view();
    const block = this.#handleBlock;
    if (!view || !block) return;
    const node = view.state.doc.child(block.index);
    const at = block.pos + node.nodeSize;
    const para = view.state.schema.nodes[NODE.paragraph]!;
    const tr = view.state.tr.insert(at, para.create(null, view.state.schema.text('/')));
    tr.setSelection(TextSelection.create(tr.doc, at + 2));
    slashMeta(tr, { open: at + 1 });
    view.dispatch(tr.scrollIntoView());
    view.focus();
  }

  #dragStart(e: DragEvent): void {
    const view = this.host.view();
    const block = this.#handleBlock;
    if (!view || !block || !e.dataTransfer) return;
    const sel = NodeSelection.create(view.state.doc, block.pos);
    view.dispatch(view.state.tr.setSelection(sel));
    const slice = sel.content();
    (view as unknown as { dragging: { slice: typeof slice; move: boolean } | null }).dragging = { slice, move: true };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', sel.node.textContent);
    const dom = view.nodeDOM(block.pos) as HTMLElement | null;
    if (dom) e.dataTransfer.setDragImage(dom, 0, 0);
  }

  openBlockTypeMenu(anchor: Rect): void {
    const view = this.host.view();
    if (!view) return;
    const current = blockTypeAt(view.state);
    this.#menu.show(
      anchor,
      BLOCK_TYPES.map((b) => ({
        label: b.label,
        checked: b.type === current,
        run: () => (this.host.exec({ type: 'setBlockType', blockType: b.type }), view.focus()),
      })),
      () => view.focus(),
    );
  }

  openBlockMenu(anchor: Rect): void {
    const view = this.host.view();
    const block = this.#handleBlock;
    if (!view || !block) return;
    const node = view.state.doc.child(block.index);
    const id = (node.attrs['blockId'] as string | null) ?? '';
    if (id) this.#ctx.emit({ type: 'block-menu-request', blockId: id });
    const select = () => {
      const inner = TextSelection.findFrom(view.state.doc.resolve(block.pos), 1);
      if (inner) view.dispatch(view.state.tr.setSelection(inner));
    };
    const turnable = node.isTextblock || ['bullet_list', 'ordered_list', 'blockquote'].includes(node.type.name);
    const entries: Parameters<MenuPopover['show']>[1][number][] = [];
    if (turnable) {
      for (const b of BLOCK_TYPES)
        entries.push({
          label: `Turn into ${b.label.toLowerCase()}`,
          run: () => {
            select();
            this.host.exec({ type: 'setBlockType', blockType: b.type });
            view.focus();
          },
        });
      entries.push('sep');
    }
    entries.push(
      {
        label: 'Move up',
        hint: 'Alt ↑',
        run: () => (this.host.exec({ type: 'moveBlock', blockId: id || `#${block.index}`, toIndex: block.index - 1 }), view.focus()),
      },
      {
        label: 'Move down',
        hint: 'Alt ↓',
        run: () => (this.host.exec({ type: 'moveBlock', blockId: id || `#${block.index}`, toIndex: block.index + 1 }), view.focus()),
      },
      'sep',
      { label: 'Delete block', danger: true, run: () => (this.host.exec({ type: 'deleteBlock', blockId: id || `#${block.index}` }), view.focus()) },
    );
    this.#menu.show(anchor, entries, () => view.focus());
  }

  /** The searchable language listbox of a code block (FR-EDIT-09). */
  openLanguagePicker(view: EditorView, pos: number, anchor: HTMLElement | Rect): void {
    const node = view.state.doc.nodeAt(pos);
    if (!node) return;
    const lang = node.type.name === NODE.mermaid ? 'mermaid' : (String(node.attrs['info'] ?? '').split(/\s+/)[0] ?? '');
    const all = this.#ctx.host.codeLanguages?.() ?? languageList();
    // The block's language however it is written (```bash is Shell, `shell`), not only as the picker writes it.
    const at = languageIndex(all, lang);
    const current = all[at]?.id ?? null;
    const input = h('input', {
      type: 'text',
      class: 'ge-ed-picker__input',
      role: 'combobox',
      'aria-label': 'Search languages',
      'aria-expanded': 'true',
      'aria-autocomplete': 'list',
      placeholder: 'Search languages',
      spellcheck: 'false',
    });
    const list = h('div', { class: 'ge-ed-picker__list', role: 'listbox', id: `ge-ed-langs-${uid()}`, 'aria-label': 'Languages' });
    input.setAttribute('aria-controls', list.id);
    let shown: { id: string; label: string }[] = [];
    // The index into `shown`; -1 is "Plain text (no language)" above them, so the keyboard reaches it too (FR-EDIT-18).
    let active = 0;
    const choose = (id: string | null) => {
      this.#lang.close();
      const p = this.#codePosNear(view, pos);
      const n = p === null ? null : view.state.doc.nodeAt(p);
      // Choosing the block's own language keeps its info string as written (```bash stays; FR-EDIT-02).
      if (id === null || id !== current) {
        if (n && n.attrs['blockId']) this.host.exec({ type: 'setCodeLanguage', blockId: String(n.attrs['blockId']), language: id });
        else if (p !== null) this.host.exec({ type: 'setCodeLanguage', blockId: `@${p}`, language: id });
      }
      // Back into the code.
      const q = this.#codePosNear(view, pos);
      if (q !== null) {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, q + 1)));
        view.focus();
      }
    };
    const render = () => {
      const q = input.value.trim().toLowerCase();
      shown = matchLanguages(all, q).slice(0, 200);
      if (q && !shown.some((l) => l.id === q)) shown.push({ id: q, label: `Use "${q}"` });
      active = clamp(active, -1, shown.length - 1);
      list.replaceChildren(
        h(
          'div',
          {
            class: `ge-ed-picker__opt${active === -1 ? ' is-active' : ''}`,
            role: 'option',
            id: `${list.id}-none`,
            'aria-selected': String(active === -1),
            onmousedown: (e: Event) => e.preventDefault(),
            onclick: () => choose(null),
          },
          'Plain text (no language)',
        ),
        ...shown.map((l, i) =>
          h(
            'div',
            {
              class: `ge-ed-picker__opt${i === active ? ' is-active' : ''}${l.id === current ? ' is-current' : ''}`,
              role: 'option',
              id: `${list.id}-${i}`,
              'aria-selected': String(i === active),
              onmousedown: (e: Event) => e.preventDefault(),
              onclick: () => choose(l.id),
            },
            h('span', null, l.label),
            h('span', { class: 'ge-ed-picker__meta' }, l.id),
          ),
        ),
      );
      input.setAttribute('aria-activedescendant', active === -1 ? `${list.id}-none` : `${list.id}-${active}`);
      list.querySelector('.is-active')?.scrollIntoView?.({ block: 'nearest' });
    };
    input.addEventListener('input', () => {
      active = 0;
      render();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        active = clamp(active + (e.key === 'ArrowDown' ? 1 : -1), -1, shown.length - 1);
        render();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const pick = shown[active];
        choose(active === -1 ? null : pick ? pick.id : input.value.trim() || null);
      }
    });
    this.#lang.el.replaceChildren(input, list);
    active = at >= 0 ? at : 0;
    render();
    const rect = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor;
    this.#lang.open(rect, { width: 260, onClose: () => undefined });
    input.focus();
  }

  #codePosNear(view: EditorView, pos: number): number | null {
    const n = view.state.doc.nodeAt(pos);
    if (n && n.type.spec.code) return pos;
    const $p = view.state.doc.resolve(Math.min(pos, view.state.doc.content.size));
    for (let d = $p.depth; d > 0; d--) if ($p.node(d).type.spec.code) return $p.before(d);
    return null;
  }

  /** The link picker (FR-EDIT-10): search pages and headings through the host, or type a URL. */
  openLinkPicker(): void {
    const view = this.host.view();
    if (!view || this.#ctx.readOnly()) return;
    const state = view.state;
    const existing = linkAt(state);
    const selText = state.doc.textBetween(state.selection.from, state.selection.to, ' ');
    const initial = existing ? String(existing.mark.attrs['href'] ?? '') : '';
    this.#ctx.emit({ type: 'link-picker-request', initialQuery: initial || selText });
    if (!this.#ctx.chrome) return;
    const input = h('input', {
      type: 'text',
      class: 'ge-ed-picker__input',
      role: 'combobox',
      'aria-label': 'Link to a page, heading or URL',
      'aria-expanded': 'true',
      'aria-autocomplete': 'list',
      placeholder: 'Search pages or paste a URL',
      spellcheck: 'false',
    });
    input.value = initial;
    const textInput =
      state.selection.empty && !existing
        ? h('input', { type: 'text', class: 'ge-ed-picker__input', 'aria-label': 'Link text', placeholder: 'Text to show' })
        : null;
    const list = h('div', { class: 'ge-ed-picker__list', role: 'listbox', id: `ge-ed-links-${uid()}`, 'aria-label': 'Suggestions' });
    input.setAttribute('aria-controls', list.id);
    let shown: { label: string; detail: string; href: string }[] = [];
    let active = -1;
    let seq = 0;
    const apply = (href: string) => {
      const value = href.trim();
      this.#link.close();
      if (!value) return;
      this.host.exec({ type: 'setLink', href: value, ...(textInput && textInput.value ? { text: textInput.value } : {}) });
      view.focus();
    };
    const render = () => {
      list.replaceChildren(
        ...shown.map((s, i) =>
          h(
            'div',
            {
              class: `ge-ed-picker__opt${i === active ? ' is-active' : ''}`,
              role: 'option',
              id: `${list.id}-${i}`,
              'aria-selected': String(i === active),
              onmousedown: (e: Event) => e.preventDefault(),
              onclick: () => apply(s.href),
            },
            h('span', null, s.label),
            h('span', { class: 'ge-ed-picker__meta' }, s.detail),
          ),
        ),
      );
      if (active >= 0) input.setAttribute('aria-activedescendant', `${list.id}-${active}`);
      else input.removeAttribute('aria-activedescendant');
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const query = () => {
      const q = input.value.trim();
      const mine = ++seq;
      if (/^(https?:|mailto:)/i.test(q)) {
        shown = [];
        active = -1;
        render();
        return;
      }
      this.#ctx.host
        .suggestLinks(q)
        .then((res) => {
          if (mine !== seq) return;
          shown = res.slice(0, 50);
          active = shown.length ? 0 : -1;
          render();
        })
        .catch(() => undefined);
    };
    input.addEventListener('input', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(query, 80);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!shown.length) return;
        active = clamp(active + (e.key === 'ArrowDown' ? 1 : -1), 0, shown.length - 1);
        render();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const pick = active >= 0 ? shown[active] : undefined;
        apply(pick ? pick.href : input.value);
      }
    });
    const remove = existing
      ? h(
          'button',
          {
            type: 'button',
            class: 'ge-ed-btn ge-ed-btn--sm',
            title: 'Press to remove the link',
            onclick: (e: Event) => {
              e.preventDefault();
              this.#link.close();
              this.host.exec({ type: 'setLink', href: null });
              view.focus();
            },
          },
          'Remove link',
        )
      : null;
    this.#link.el.replaceChildren(...[textInput, input, list, remove].filter((x): x is HTMLInputElement | HTMLDivElement | HTMLButtonElement => x !== null));
    let anchor: Rect;
    try {
      anchor = view.coordsAtPos(state.selection.from);
    } catch {
      anchor = view.dom.getBoundingClientRect();
    }
    this.#link.open(anchor, { width: 340, onClose: () => undefined });
    (textInput ?? input).focus();
    query();
  }

  /** Inline math popover with live preview (FR-EDIT-08). */
  openMathPopover(view: EditorView, pos: number): void {
    const node = view.state.doc.nodeAt(pos);
    if (!node || node.type.name !== NODE.mathInline) return;
    const area = h('textarea', { class: 'ge-ed-picker__input ge-ed-mathpop__tex', 'aria-label': 'TeX', rows: '2', spellcheck: 'false' });
    area.value = String(node.attrs['tex'] ?? '');
    const preview = h('div', { class: 'ge-ed-mathpop__preview', 'aria-live': 'polite' });
    const error = h('div', { class: 'ge-ed-preview-error', role: 'status' });
    const render = () => {
      const fn = this.#ctx.host.renderMathPreview;
      if (!fn) {
        preview.textContent = `$${area.value}$`;
        return;
      }
      try {
        putPreview(preview, fn.call(this.#ctx.host, area.value, false), this.#ctx.host.trustedHtml?.bind(this.#ctx.host));
        error.textContent = '';
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err);
      }
    };
    const commit = () => {
      const p = pos;
      const n = view.state.doc.nodeAt(p);
      this.#math.close();
      if (n && n.type.name === NODE.mathInline && area.value !== n.attrs['tex']) {
        const tr = view.state.tr;
        if (area.value.trim()) tr.setNodeMarkup(p, undefined, { ...n.attrs, tex: area.value });
        else tr.delete(p, p + n.nodeSize);
        view.dispatch(tr);
      }
      view.focus();
    };
    area.addEventListener('input', render);
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        commit();
      }
    });
    const done = h(
      'button',
      { type: 'button', class: 'ge-ed-btn ge-ed-btn--sm', title: 'Press to apply the formula', onclick: (e: Event) => (e.preventDefault(), commit()) },
      'Done',
    );
    this.#math.el.replaceChildren(area, preview, error, done);
    const dom = view.nodeDOM(pos) as HTMLElement | null;
    // The host may finish a formula later (MathJax for one KaTeX rejects, F26) and ask for `refreshMath`.
    if (this.#mathPreview) this.#ctx.maths.delete(this.#mathPreview);
    const entry = { refresh: render };
    this.#mathPreview = entry;
    this.#ctx.maths.add(entry);
    this.#math.open(dom?.getBoundingClientRect() ?? view.coordsAtPos(pos), {
      width: 320,
      onClose: () => {
        this.#ctx.maths.delete(entry);
        if (this.#mathPreview === entry) this.#mathPreview = null;
        view.focus();
      },
    });
    render();
    area.focus();
  }

  /** Alt text of an image (FR-EDIT-19 / NFR-11). */
  openAltText(view: EditorView, pos: number): void {
    // A download still running for the image this popover showed before stops: nobody sees it any more.
    this.#altAbort?.abort();
    this.#altAbort = null;
    const node = view.state.doc.nodeAt(pos);
    // An `<img>` tag (a resized image) keeps its other attributes as written; only `alt` / `width` / `height` change.
    const tag = node ? imgTagSource(node) : null;
    if (!node || (node.type.name !== NODE.image && tag === null)) return;
    const attrs = tag !== null ? imgTagAttrs(tag) : null;
    const input = h('input', { type: 'text', class: 'ge-ed-picker__input', 'aria-label': 'Alt text', placeholder: 'Describe the image' });
    input.value = attrs ? (attrs.alt ?? '') : String(node.attrs['alt'] ?? '');
    const commit = () => {
      const n = view.state.doc.nodeAt(pos);
      this.#alt.close();
      const source = n ? imgTagSource(n) : null;
      if (n && source !== null && input.value !== (imgTagAttrs(source).alt ?? ''))
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...n.attrs, source: setImgAttr(source, 'alt', input.value) }));
      else if (n && n.type.name === NODE.image && input.value !== n.attrs['alt'])
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...n.attrs, alt: input.value }));
      view.focus();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      }
    });
    const reset = (attrs ? attrs.width : node.attrs['width'])
      ? h(
          'button',
          {
            type: 'button',
            class: 'ge-ed-btn ge-ed-btn--sm',
            title: 'Press to remove the custom size',
            onclick: (e: Event) => {
              e.preventDefault();
              const n = view.state.doc.nodeAt(pos);
              this.#alt.close();
              const source = n ? imgTagSource(n) : null;
              if (n && source !== null)
                view.dispatch(
                  view.state.tr.setNodeMarkup(pos, undefined, { ...n.attrs, source: setImgAttr(setImgAttr(source, 'width', null), 'height', null) }),
                );
              else if (n) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...n.attrs, width: null, height: null }));
              view.focus();
            },
          },
          'Original size',
        )
      : null;
    // An image from another website can be downloaded into the repository (F15, FR-ASSET-01).
    const src = attrs ? (attrs.src ?? '') : String(node.attrs['src'] ?? '');
    const web = this.host.ctx.host.downloadImage ? remoteImageUrl(src, view.dom.ownerDocument.baseURI, attrs === null) : null;
    const aborter = new AbortController();
    this.#altAbort = aborter;
    const stillThisImage = () => {
      const n = view.state.doc.nodeAt(pos);
      if (!n) return false;
      const source = imgTagSource(n);
      if (source === null && n.type.name !== NODE.image) return false;
      const now = source !== null ? (imgTagAttrs(source).src ?? '') : String(n.attrs['src'] ?? '');
      const at = remoteImageUrl(now, view.dom.ownerDocument.baseURI, source === null);
      return at !== null && at !== 'invalid' && web !== null && web !== 'invalid' && at.url === web.url;
    };
    const download =
      web !== null && web !== 'invalid'
        ? this.#downloadSection(view, web.url, { alt: () => input.value, commit, stillThisImage, signal: aborter.signal })
        : null;
    this.#alt.el.replaceChildren(h('label', { class: 'ge-ed-picker__label' }, 'Alt text'), input, ...(reset ? [reset] : []), ...(download ? [download] : []));
    const dom = view.nodeDOM(pos) as HTMLElement | null;
    this.#alt.open(dom?.getBoundingClientRect() ?? view.coordsAtPos(pos), {
      width: 300,
      onClose: () => {
        aborter.abort();
        if (this.#altAbort === aborter) this.#altAbort = null;
        view.focus();
      },
    });
    input.focus();
  }

  /** Stops the download of the image popover (it closed, another image's opened, the editor went away). */
  #altAbort: AbortController | null = null;

  /**
   * "Download into repo" in the image popover (F15): the host stores a copy of the image at `url` in the repository,
   * then every image of the page that loads `url` points at the copy (one undo step) and the popover closes, keeping
   * alt text typed meanwhile (only while it still shows that image). A failure shows under the button, which can be
   * pressed again. Closing the popover cancels the download.
   */
  #downloadSection(
    view: EditorView,
    url: string,
    o: { readonly alt: () => string; readonly commit: () => void; readonly stillThisImage: () => boolean; readonly signal: AbortSignal },
  ): HTMLElement {
    const ctx = this.host.ctx;
    const host = remoteImageHost(url);
    const label = 'Download into repo';
    const error = h('div', { class: 'ge-ed-altpop__error', role: 'alert' });
    const text = h('span', null, label);
    const button = h(
      'button',
      {
        type: 'button',
        class: 'ge-ed-btn ge-ed-btn--sm ge-ed-altpop__download',
        title: `Press to save a copy of this image from ${host} in the repository and use it`,
      },
      icon('download', 13),
      text,
    );
    button.addEventListener('click', (e) => {
      e.preventDefault();
      if (button.disabled || !ctx.host.downloadImage || ctx.readOnly()) return;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      text.textContent = 'Downloading…';
      error.textContent = '';
      const done = () => {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        text.textContent = label;
      };
      ctx.host.downloadImage(url, { alt: o.alt(), signal: o.signal }).then(
        ({ src }) => {
          done();
          // The copy is in the repository now, so the page points at it even if the popover closed meanwhile.
          if (view.isDestroyed || ctx.readOnly()) return;
          const open = this.#alt.isOpen && this.#alt.el.contains(button);
          const thisImage = o.stillThisImage();
          const tr = pointImagesAt(view.state, url, src, view.dom.ownerDocument.baseURI);
          if (!tr) return;
          view.dispatch(tr);
          ctx.announce(`Downloaded the image from ${host} into the repository`);
          if (open) {
            if (thisImage) o.commit();
            else this.#alt.close();
          }
        },
        (err: unknown) => {
          done();
          if (o.signal.aborted || (err as { code?: unknown } | null)?.code === 'CANCELLED') return;
          error.textContent = `Could not download the image: ${err instanceof Error ? err.message : String(err)}`;
          ctx.emit({ type: 'error', message: error.textContent });
        },
      );
    });
    return h('div', { class: 'ge-ed-altpop__remote' }, h('span', { class: 'ge-ed-picker__label' }, `Image from ${host}`), button, error);
  }

  // ---------------------------------------------------------------------------------------------- find

  openFind(replace: boolean, initial: string): void {
    this.#replaceRow.hidden = !replace;
    if (initial) this.#findInput.value = initial;
    this.#find.hidden = false;
    this.#findInput.focus();
    this.#findInput.select();
    this.#pushQuery();
  }

  #findOpts = { caseSensitive: false, regexp: false };

  #toggleFindOpt(k: 'caseSensitive' | 'regexp'): void {
    this.#findOpts = { ...this.#findOpts, [k]: !this.#findOpts[k] };
    this.#pushQuery();
  }

  #pushQuery(): void {
    this.host.find.setQuery(this.#findInput.value, this.#findOpts);
  }

  closeFind(): void {
    this.#find.hidden = true;
  }

  closePopovers(): void {
    this.#menu.close();
    this.#lang.close();
    this.#link.close();
    this.#math.close();
    this.#alt.close();
  }

  destroy(): void {
    this.#altAbort?.abort();
    this.#altAbort = null;
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.#root.removeEventListener('scroll', this.#onScroll, true);
    for (const p of [this.#menu, this.#lang, this.#link, this.#math, this.#alt]) p.destroy();
    this.#layer.replaceChildren();
  }
}

let counter = 0;
function uid(): string {
  counter += 1;
  return `${Date.now().toString(36)}${counter}`;
}

function firstLineHeight(el: HTMLElement): number {
  const target = (el.matches('ul,ol,blockquote,table,div') ? (el.querySelector('p,h1,h2,h3,h4,h5,h6,td,th,li') as HTMLElement | null) : null) ?? el;
  const cs = getComputedStyle(target);
  const lh = parseFloat(cs.lineHeight);
  if (Number.isFinite(lh)) return lh;
  const fs = parseFloat(cs.fontSize);
  return Number.isFinite(fs) ? fs * 1.5 : 27;
}
