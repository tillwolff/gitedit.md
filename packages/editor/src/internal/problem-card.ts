import type { ProblemSeverity } from '../types';
import { Popover } from './chrome';
import { h, icon, type IconName } from './dom';
import type { LiveProblem } from './problems';

/**
 * The problem card (FR-CHECK-07, 08; design board Problems): severity, rule id, "2 of 9" with previous / next, the
 * message, fix buttons (the first one primary) and secondary actions. Plain DOM in the chrome layer (no `innerHTML`),
 * a popover without a focus trap: Tab leaves it, Escape closes it and returns focus to the editor, F8 / Shift-F8
 * move to the next / previous problem from inside it too.
 */

type Rect = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };

/** How the card was opened: `hover` cards close when the pointer leaves, `key` cards stay until dismissed. */
export type CardVia = 'hover' | 'key';

export interface ProblemCardHost {
  navigate(dir: 1 | -1): void;
  fix(id: string, index: number): void;
  action(id: string, action: string): void;
  /** After the card closed; `refocus`: it was closed from the keyboard inside it, so the editor takes the focus back. */
  closed(id: string, refocus: boolean): void;
  readOnly(): boolean;
}

const SEVERITY: Readonly<Record<ProblemSeverity, { readonly label: string; readonly icon: IconName }>> = {
  error: { label: 'Error', icon: 'circle-x' },
  warning: { label: 'Warning', icon: 'alert-triangle' },
  info: { label: 'Info', icon: 'circle-info' },
};

let counter = 0;

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

export class ProblemCard {
  readonly #pop: Popover;
  readonly #root: HTMLElement;
  readonly #sev: HTMLElement;
  readonly #dot: HTMLElement;
  readonly #rule: HTMLElement;
  readonly #pos: HTMLElement;
  readonly #prev: HTMLButtonElement;
  readonly #next: HTMLButtonElement;
  readonly #msg: HTMLElement;
  readonly #fixes: HTMLElement;
  readonly #actions: HTMLElement;
  #id: string | null = null;
  #via: CardVia = 'key';
  #refocus = false;

  constructor(
    layer: HTMLElement,
    root: HTMLElement,
    private readonly host: ProblemCardHost,
  ) {
    this.#root = root;
    counter += 1;
    const msgId = `ge-ed-pc-msg-${counter}`;
    this.#pop = new Popover(layer, root, 'ge-ed-problemcard', { role: 'dialog', 'aria-label': 'Problem', 'aria-describedby': msgId, tabindex: '-1' });
    const nav = (label: string, hint: string, ic: IconName, dir: 1 | -1) =>
      h(
        'button',
        {
          type: 'button',
          class: 'ge-ed-pc__nav',
          'aria-label': label,
          title: hint,
          onmousedown: (e: Event) => e.preventDefault(),
          onclick: (e: Event) => {
            e.preventDefault();
            host.navigate(dir);
          },
        },
        icon(ic, 14),
      );
    this.#sev = h('span', { class: 'ge-ed-pc__sev' });
    this.#dot = h('span', { 'aria-hidden': 'true' }, '·');
    this.#rule = h('span', { class: 'ge-ed-pc__mono ge-ed-pc__rule' });
    this.#pos = h('span', { class: 'ge-ed-pc__mono ge-ed-pc__pos' });
    this.#prev = nav('Previous problem', 'Press to go to the previous problem (Shift F8)', 'chevron-up', -1);
    this.#next = nav('Next problem', 'Press to go to the next problem (F8)', 'chevron-down', 1);
    this.#msg = h('div', { class: 'ge-ed-pc__msg', id: msgId });
    this.#fixes = h('div', { class: 'ge-ed-pc__fixes', role: 'group', 'aria-label': 'Fixes' });
    this.#actions = h('div', { class: 'ge-ed-pc__actions', role: 'group', 'aria-label': 'More actions' });
    this.el.append(
      h(
        'div',
        { class: 'ge-ed-pc__head' },
        this.#sev,
        this.#dot,
        this.#rule,
        h('span', { class: 'ge-ed-pc__spacer' }),
        h('span', { class: 'ge-ed-pc__navs' }, this.#pos, this.#prev, this.#next),
      ),
      this.#msg,
      this.#fixes,
      this.#actions,
    );
    // Capture: runs before the popover's own Escape handler, so the editor gets the focus back.
    this.el.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.close({ refocus: true });
        } else if (e.key === 'F8') {
          e.preventDefault();
          e.stopPropagation();
          host.navigate(e.shiftKey ? -1 : 1);
        }
      },
      true,
    );
  }

  get el(): HTMLElement {
    return this.#pop.el;
  }

  get isOpen(): boolean {
    return this.#pop.isOpen;
  }

  /** The problem shown (only while open). */
  get id(): string | null {
    return this.isOpen ? this.#id : null;
  }

  get via(): CardVia {
    return this.#via;
  }

  hasFocus(): boolean {
    const active = this.el.ownerDocument.activeElement;
    return !!active && this.el.contains(active);
  }

  /** Opens (or moves) the card for `p` (`index` of `count` problems) below `anchor`. */
  show(p: LiveProblem, index: number, count: number, anchor: Rect, o: { readonly via: CardVia; readonly focus?: boolean }): void {
    this.#id = p.id;
    this.#via = o.via;
    this.render(p, index, count);
    const rw = this.#root.clientWidth;
    const width = rw > 0 ? Math.max(220, Math.min(372, rw - 16)) : 372;
    this.#pop.open(anchor, { width, onClose: () => this.#closed() });
    if (o.focus) this.focusFirst();
  }

  /** Moves the open card to a new anchor. */
  place(anchor: Rect): void {
    if (!this.isOpen) return;
    const rw = this.#root.clientWidth;
    this.#pop.place(anchor, false, rw > 0 ? Math.max(220, Math.min(372, rw - 16)) : 372);
  }

  /** Fills the card (also to refresh it after the problem's fixes, count or the read-only state changed). */
  render(p: LiveProblem, index: number, count: number): void {
    const hadFocus = this.hasFocus();
    const focused = this.el.ownerDocument.activeElement;
    const sev = SEVERITY[p.severity];
    this.#sev.className = `ge-ed-pc__sev ge-ed-pc__sev--${p.severity}`;
    this.#sev.replaceChildren(icon(sev.icon, 14), h('span', null, sev.label));
    this.#rule.textContent = p.rule;
    // Long rule ids are cut with an ellipsis; the whole id shows on hover.
    this.#rule.title = p.rule;
    this.#rule.hidden = !p.rule;
    this.#dot.hidden = !p.rule;
    this.#pos.textContent = `${index + 1} of ${count}`;
    this.#pos.setAttribute('aria-label', `Problem ${index + 1} of ${count}`);
    this.#prev.disabled = count <= 1;
    this.#next.disabled = count <= 1;
    this.#msg.textContent = p.message;
    const ro = this.host.readOnly();
    this.#fixes.replaceChildren(
      ...p.fixes.map((f, i) =>
        h(
          'button',
          {
            type: 'button',
            class: `ge-ed-pc__fix${i === 0 ? ' is-primary' : ''}`,
            title: f.stale ? 'The text changed, so this fix no longer applies' : ro ? 'The page is read-only' : (f.hint ?? `Press to apply “${f.label}”`),
            disabled: ro || f.stale,
            'data-fix': String(i),
            onmousedown: (e: Event) => e.preventDefault(),
            onclick: (e: Event) => {
              e.preventDefault();
              this.host.fix(p.id, i);
            },
          },
          f.label,
        ),
      ),
    );
    this.#fixes.hidden = p.fixes.length === 0;
    this.#actions.replaceChildren(
      ...p.actions.map((a) =>
        h(
          'button',
          {
            type: 'button',
            class: 'ge-ed-pc__action',
            title: a.hint ?? `Press to ${lowerFirst(a.label)}`,
            'data-action': a.id,
            onmousedown: (e: Event) => e.preventDefault(),
            onclick: (e: Event) => {
              e.preventDefault();
              this.host.action(p.id, a.id);
            },
          },
          a.label,
        ),
      ),
    );
    this.#actions.hidden = p.actions.length === 0;
    // A focused fix or action button was replaced: keep the keyboard in the card.
    if (hadFocus && focused && !this.el.contains(focused)) this.el.focus();
  }

  /** Focuses the first enabled fix, else the first action, else the card. */
  focusFirst(): void {
    const first = this.el.querySelector<HTMLButtonElement>('.ge-ed-pc__fix:not([disabled]), .ge-ed-pc__action');
    (first ?? this.el).focus();
  }

  close(o: { readonly refocus?: boolean } = {}): void {
    if (!this.isOpen) return;
    this.#refocus = o.refocus === true;
    this.#pop.close();
  }

  #closed(): void {
    const id = this.#id;
    const refocus = this.#refocus;
    this.#refocus = false;
    if (id !== null) this.host.closed(id, refocus);
  }

  destroy(): void {
    this.#pop.destroy();
  }
}
