import type { Disposable } from '@gitedit/platform';
import type { MermaidRenderer, RenderedBlock, RenderedLinkKind, RenderResult, Theme } from '../types';
import { anchorId, anchorIdForms, findAnchorTarget } from './anchors';
import { mountMermaidFigure, type MermaidFigure } from './figure';
import { icon } from './icons';
import { htmlPolicy } from './policy';
import { purifyToFragment, SVG_LINK_ATTR } from './purify';
import { REMOTE_SRC_ATTR, REMOTE_SRCSET_ATTR } from '../links';
import {
  applyRemoteImages,
  holdRemoteImages,
  imageOfPlaceholder,
  placeLoadAll,
  remoteImageButton,
  remoteImageKey,
  type RemoteImageGate,
} from './remote-images';

/**
 * Keyed per-block DOM commit (IMPLEMENTATION 3.5 "Performance", NFR-03):
 * - one wrapper `<div class="ge-block" data-block-key data-src-from data-src-to>` per `RenderedBlock`, reconciled by
 *   key, so Mermaid diagrams, KaTeX output, `<details>` state and scroll position survive edits elsewhere; a block
 *   that only moved gets its offsets shifted in place instead of being re-rendered;
 * - blocks in (or near) the viewport are filled synchronously, the rest in idle slices; wrappers use
 *   `content-visibility: auto` with an estimated intrinsic size (styles.css);
 * - HTML enters the DOM only through the `gitedit-html` Trusted Types policy; blocks with raw document HTML go
 *   through DOMPurify first (second pass, IMPLEMENTATION 3.11);
 * - behaviour by event delegation: links (`data-link-kind`: anchors scroll, everything else goes to `onNavigate`),
 *   code "Copy" buttons, Mermaid figures (sandbox renderer + zoom toolbar);
 * - images from other websites (Q-28, NFR-08): block HTML is parsed inert, remote URLs are held back
 *   (`remote-images.ts`) and only given back when `remoteImages` allows it; otherwise a placeholder button loads the
 *   image when pressed.
 *
 * Calling `commitBlocks` again with the same container reconciles against what is there and returns the same handle.
 */
export interface CommitHandle extends Disposable {
  /** The element for a block key (scroll-to-heading, scroll sync). */
  elementFor(key: string): HTMLElement | null;
  /** Maps a canonical offset to the nearest (innermost) block element (Source split scroll sync). */
  elementAtOffset(offset: number): HTMLElement | null;
  /** Scrolls to `#x` / `x` / `user-content-x`; renders the target block first. `false` if there is no such anchor. */
  scrollToAnchor(id: string, o?: { behavior?: ScrollBehavior }): boolean;
  /** Resolves when every block of the last commit has its content. */
  readonly settled: Promise<void>;
  /** Mermaid diagrams follow this theme (default: the container's resolved colour scheme). */
  setTheme(theme: Theme): void;
  /** A new remote-image decision (the setting changed, or an image was loaded in another view): applied to every block. */
  setRemoteImages(gate: RemoteImageGate | null): void;
}

export interface CommitOptions {
  /** Mermaid renderer (desktop: `createMermaidHost`). Without it, diagrams show their source. */
  readonly mermaid?: MermaidRenderer;
  /** Internal page, asset, external and broken link clicks (the app navigates, reveals or opens the system browser). */
  onNavigate?(href: string, kind: RenderedLinkKind | string, target?: string | null, event?: MouseEvent): void;
  /** After an in-page anchor scroll (outline highlight, history). */
  onAnchor?(id: string): void;
  /** Clipboard writer (desktop: `system.copyText`); default `navigator.clipboard.writeText`. */
  copyText?(text: string): Promise<void> | void;
  /** Fixed theme for diagrams; default: follow the container's colour scheme. */
  readonly theme?: Theme;
  /** Fill every block synchronously (tests, print, export). */
  readonly sync?: boolean;
  /** Anchor to show after this commit (its block renders first). */
  readonly anchor?: string;
  /**
   * Images from other websites (Q-28): which may load. Without a gate they load (setting "Load"). A new gate object
   * re-applies to every block, and resets what was pressed here (the new gate is expected to remember it).
   */
  readonly remoteImages?: RemoteImageGate | null;
}

interface Slot {
  readonly key: string;
  readonly el: HTMLElement;
  block: RenderedBlock;
  filled: boolean;
  figures: MermaidFigure[];
}

interface State {
  readonly container: HTMLElement;
  slots: Map<string, Slot>;
  order: Slot[];
  opts: CommitOptions;
  theme: Theme;
  queue: Slot[];
  idle: (() => void) | null;
  settle: (() => void) | null;
  settled: Promise<void>;
  readonly cleanup: (() => void)[];
  handle: CommitHandle;
  gate: RemoteImageGate | null;
  /** Remote images pressed in this container since the gate last changed (in case the gate does not remember). */
  loaded: Set<string>;
  loadedAll: boolean;
}

const states = new WeakMap<HTMLElement, State>();

export function commitBlocks(container: HTMLElement, result: RenderResult, o: CommitOptions = {}): CommitHandle {
  let state = states.get(container);
  if (!state) {
    state = createState(container, o);
    states.set(container, state);
  }
  state.opts = o;
  if (o.theme && o.theme !== state.theme) state.handle.setTheme(o.theme);
  const gateChanged = setGate(state, o.remoteImages ?? null);
  reconcile(state, result.blocks);
  if (gateChanged) refreshRemoteImages(state);
  if (o.anchor) state.handle.scrollToAnchor(o.anchor);
  return state.handle;
}

/** Resolved theme of an element: forced `color-scheme` (`data-theme` subtree) or the OS preference. */
export function detectTheme(el: Element): Theme {
  const view = el.ownerDocument.defaultView;
  const scheme = view?.getComputedStyle?.(el).colorScheme?.trim() ?? '';
  if (scheme === 'dark' || scheme === 'only dark') return 'dark';
  if (scheme === 'light' || scheme === 'only light') return 'light';
  return view?.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function createState(container: HTMLElement, o: CommitOptions): State {
  const view = container.ownerDocument.defaultView;
  const state = {
    container,
    slots: new Map(),
    order: [],
    opts: o,
    theme: o.theme ?? detectTheme(container),
    queue: [],
    idle: null,
    settle: null,
    settled: Promise.resolve(),
    cleanup: [],
    gate: o.remoteImages ?? null,
    loaded: new Set<string>(),
    loadedAll: false,
  } as unknown as State;

  const onClick = (e: MouseEvent) => onActivate(state, e);
  // Enter on a diagram's link (focusable, `parkSvgLink`) opens it as a click would.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.defaultPrevented) return;
    const parked = diagramLink(e);
    if (parked === null) return;
    e.preventDefault();
    state.opts.onNavigate?.(parked, 'external', null);
  };
  container.addEventListener('click', onClick);
  container.addEventListener('auxclick', onClick);
  container.addEventListener('keydown', onKey);
  state.cleanup.push(() => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('auxclick', onClick);
    container.removeEventListener('keydown', onKey);
  });

  // Follow the OS / app theme unless the caller fixed one.
  const refreshTheme = () => {
    if (state.opts.theme) return;
    const next = detectTheme(container);
    if (next !== state.theme) state.handle.setTheme(next);
  };
  const mq = view?.matchMedia?.('(prefers-color-scheme: dark)');
  if (mq?.addEventListener) {
    mq.addEventListener('change', refreshTheme);
    state.cleanup.push(() => mq.removeEventListener('change', refreshTheme));
  }
  if (view && 'MutationObserver' in view) {
    const mo = new view.MutationObserver(refreshTheme);
    mo.observe(container.ownerDocument.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    state.cleanup.push(() => mo.disconnect());
  }

  state.handle = {
    elementFor: (key) => state.slots.get(key)?.el ?? null,
    elementAtOffset: (offset) => elementAtOffset(state, offset),
    scrollToAnchor: (id, so) => scrollToAnchor(state, id, so?.behavior ?? 'auto'),
    get settled() {
      return state.settled;
    },
    setTheme(theme) {
      state.theme = theme;
      for (const slot of state.order) for (const f of slot.figures) f.setTheme(theme);
    },
    setRemoteImages(gate) {
      state.opts = { ...state.opts, remoteImages: gate };
      if (setGate(state, gate)) refreshRemoteImages(state);
    },
    dispose() {
      cancelIdle(state);
      for (const fn of state.cleanup.splice(0)) fn();
      for (const slot of state.order) disposeSlot(slot);
      state.slots.clear();
      state.order = [];
      state.settle?.();
      states.delete(container);
    },
  };
  return state;
}

function estimateHeight(b: RenderedBlock): number {
  const chars = Math.max(1, b.to - b.from);
  switch (b.kind) {
    case 'heading':
      return 56;
    case 'mermaid':
      return 260;
    case 'code':
      return 70 + Math.ceil(chars / 36) * 22;
    case 'thematicBreak':
      return 40;
    case 'table':
      return 40 + Math.ceil(chars / 40) * 36;
    default:
      return 24 + Math.ceil(chars / 80) * 27;
  }
}

function createSlot(doc: Document, block: RenderedBlock): Slot {
  const el = doc.createElement('div');
  el.className = 'ge-block';
  el.dataset['blockKey'] = block.key;
  el.dataset['kind'] = block.kind;
  el.style.setProperty('contain-intrinsic-size', `auto ${estimateHeight(block)}px`);
  setWrapperOffsets(el, block);
  return { key: block.key, el, block, filled: false, figures: [] };
}

function setWrapperOffsets(el: HTMLElement, b: RenderedBlock): void {
  el.dataset['srcFrom'] = String(b.from);
  el.dataset['srcTo'] = String(b.to);
}

function disposeSlot(slot: Slot): void {
  for (const f of slot.figures) f.dispose();
  slot.figures = [];
  slot.el.remove();
}

/** Shifts offsets/lines inside an unchanged block that moved (same key = same content and context). */
function shiftSlot(slot: Slot, next: RenderedBlock): void {
  const dOff = next.from - slot.block.from;
  const dLine = (next.line ?? 0) - (slot.block.line ?? 0);
  setWrapperOffsets(slot.el, next);
  if (slot.filled && (dOff !== 0 || dLine !== 0)) {
    for (const el of slot.el.querySelectorAll<HTMLElement>('[data-src-from],[data-src-to],[data-line]')) {
      if (dOff !== 0) {
        if (el.dataset['srcFrom'] !== undefined) el.dataset['srcFrom'] = String(Number(el.dataset['srcFrom']) + dOff);
        if (el.dataset['srcTo'] !== undefined) el.dataset['srcTo'] = String(Number(el.dataset['srcTo']) + dOff);
      }
      if (dLine !== 0 && el.dataset['line'] !== undefined) el.dataset['line'] = String(Number(el.dataset['line']) + dLine);
    }
  }
  slot.block = next;
}

function reconcile(state: State, blocks: readonly RenderedBlock[]): void {
  const doc = state.container.ownerDocument;
  const next: Slot[] = [];
  const nextMap = new Map<string, Slot>();
  for (const b of blocks) {
    const existing = state.slots.get(b.key);
    if (existing && !nextMap.has(b.key)) {
      shiftSlot(existing, b);
      next.push(existing);
      nextMap.set(b.key, existing);
    } else {
      const slot = createSlot(doc, b);
      next.push(slot);
      nextMap.set(b.key, slot);
    }
  }
  for (const [key, slot] of state.slots) if (nextMap.get(key) !== slot) disposeSlot(slot);
  // Remove anything else that is not ours (first commit into a used container).
  // A copy: removing from the live collection while iterating it would skip elements.
  for (const child of Array.from(state.container.children)) {
    const el = child as HTMLElement;
    if (!el.classList?.contains('ge-block') || !nextMap.has(el.dataset?.['blockKey'] ?? '')) child.remove();
  }
  // Order the DOM with minimal moves.
  let cursor: ChildNode | null = state.container.firstChild;
  for (const slot of next) {
    if (cursor === slot.el) cursor = cursor.nextSibling;
    else state.container.insertBefore(slot.el, cursor);
  }
  state.slots = nextMap;
  state.order = next;
  schedule(state);
}

function fill(state: State, slot: Slot): void {
  if (slot.filled) return;
  const b = slot.block;
  const doc = slot.el.ownerDocument;
  // Parsed inert (a DOMPurify fragment, a template's content), so a remote image URL can be held back before the
  // markup enters the document and the browser would request it (Q-28).
  let content: DocumentFragment;
  if (b.rawHtml) content = purifyToFragment(b.html, doc);
  else {
    const template = doc.createElement('template');
    template.innerHTML = htmlPolicy().createHTML(b.html);
    content = template.content;
  }
  holdRemoteImages(content, doc);
  slot.el.replaceChildren(content);
  slot.filled = true;
  if (slot.el.querySelector(REMOTE_SELECTOR)) {
    applyRemoteImages(slot.el, doc, remoteAllowed(state), remoteHeldBy(state));
    placeLoadAll(state.container);
  }
  for (const figure of slot.el.querySelectorAll<HTMLElement>('figure[data-mermaid]')) {
    const startLine = Number(figure.dataset['line']) || b.mermaid?.startLine || (b.line ?? 1) + 1;
    slot.figures.push(mountMermaidFigure(figure, { ...(state.opts.mermaid ? { renderer: state.opts.mermaid } : {}), theme: state.theme, startLine }));
  }
}

const REMOTE_SELECTOR = `[${REMOTE_SRC_ATTR}],[${REMOTE_SRCSET_ATTR}]`;

/** Sets the gate; a new one replaces what was pressed here (it is expected to remember those images). */
function setGate(state: State, gate: RemoteImageGate | null): boolean {
  if (gate === state.gate) return false;
  state.gate = gate;
  state.loaded = new Set();
  state.loadedAll = false;
  return true;
}

/** Whether the image with key `key` (`remoteImageKey`, the same key as the editor's) may load. */
function remoteAllowed(state: State): (key: string) => boolean {
  const gate = state.gate;
  // The gate first: it hears of every image that loads (the desktop's network-level backstop learns its host there, B7).
  return (key) => !gate || gate.isLoaded(key) || state.loadedAll || state.loaded.has(key) || (gate.mode === 'load' && !gate.held?.(key));
}

/** Who added the image with key `key` when an AI edit did (FR-AI-13: its placeholder says so). */
function remoteHeldBy(state: State): (key: string) => string | null {
  const gate = state.gate;
  return (key) => gate?.held?.(key) ?? null;
}

function refreshRemoteImages(state: State): void {
  applyRemoteImages(state.container, state.container.ownerDocument, remoteAllowed(state), remoteHeldBy(state));
  placeLoadAll(state.container);
}

/** A placeholder was pressed: load its image (every image for "Load all"), keeping the keyboard focus nearby. */
function loadRemoteImage(state: State, button: HTMLButtonElement, all: boolean): void {
  const img = imageOfPlaceholder(button);
  const focused = button.ownerDocument.activeElement === button;
  if (all) {
    state.loadedAll = true;
    state.gate?.load(null);
  } else {
    const url = img?.getAttribute(REMOTE_SRC_ATTR);
    const key = url ? remoteImageKey(url, button.ownerDocument) : null;
    if (!key) return;
    state.loaded.add(key);
    state.gate?.load(key);
  }
  refreshRemoteImages(state);
  // The pressed button is gone: the image it stood for takes the focus (not in the tab order).
  if (focused && img?.isConnected && img.hasAttribute('src')) {
    img.tabIndex = -1;
    img.focus({ preventScroll: true });
  }
}

function cancelIdle(state: State): void {
  state.idle?.();
  state.idle = null;
}

function inViewport(el: HTMLElement): boolean {
  const view = el.ownerDocument.defaultView;
  const vh = view?.innerHeight ?? 0;
  if (vh === 0) return true;
  const r = el.getBoundingClientRect();
  return r.bottom >= -vh && r.top <= vh * 2;
}

function schedule(state: State): void {
  cancelIdle(state);
  const pending = state.order.filter((s) => !s.filled);
  if (pending.length === 0) {
    state.settle?.();
    state.settle = null;
    state.settled = Promise.resolve();
    return;
  }
  if (state.opts.sync || pending.length <= 24) {
    for (const s of pending) fill(state, s);
    state.settle?.();
    state.settle = null;
    state.settled = Promise.resolve();
    return;
  }
  // Viewport first (one layout pass for all rects), then idle slices in document order.
  const visible = pending.filter((s) => inViewport(s.el));
  for (const s of visible) fill(state, s);
  state.queue = pending.filter((s) => !s.filled);
  if (!state.settle) state.settled = new Promise<void>((resolve) => (state.settle = resolve));
  const view = state.container.ownerDocument.defaultView as (Window & typeof globalThis) | null;
  const ric = view?.requestIdleCallback?.bind(view);
  const run = (deadline?: IdleDeadline) => {
    state.idle = null;
    const started = Date.now();
    while (state.queue.length > 0) {
      const slot = state.queue.shift()!;
      if (state.slots.get(slot.key) === slot) fill(state, slot);
      const left = deadline ? deadline.timeRemaining() : 12 - (Date.now() - started);
      if (left < 2) break;
    }
    if (state.queue.length > 0) next();
    else {
      state.settle?.();
      state.settle = null;
    }
  };
  const next = () => {
    if (ric) {
      const id = ric(run, { timeout: 200 });
      state.idle = () => view?.cancelIdleCallback?.(id);
    } else {
      const id = setTimeout(() => run(), 16);
      state.idle = () => clearTimeout(id);
    }
  };
  next();
}

function elementAtOffset(state: State, offset: number): HTMLElement | null {
  // Blocks are in document order except the footnotes section (last, spanning its definitions): pick the smallest
  // block containing the offset, else the nearest block before it.
  let slot: Slot | null = null;
  let before: Slot | null = null;
  for (const s of state.order) {
    const b = s.block;
    if (b.from <= offset && offset <= b.to && (!slot || b.to - b.from < slot.block.to - slot.block.from)) slot = s;
    if (b.from <= offset && (!before || b.from > before.block.from)) before = s;
  }
  slot ??= before ?? state.order[0] ?? null;
  if (!slot) return null;
  if (!slot.filled) return slot.el;
  let best: HTMLElement = slot.el;
  let bestSpan = Infinity;
  for (const el of slot.el.querySelectorAll<HTMLElement>('[data-src-from]')) {
    const from = Number(el.dataset['srcFrom']);
    const to = Number(el.dataset['srcTo']);
    if (from <= offset && offset <= to && to - from < bestSpan) {
      best = el;
      bestSpan = to - from;
    }
  }
  return best;
}

function scrollToAnchor(state: State, hrefOrId: string, behavior: ScrollBehavior): boolean {
  const id = anchorId(hrefOrId);
  if (id === '') return false;
  let target = findAnchorTarget(state.container, id);
  if (!target) {
    // Not rendered yet: find the block whose HTML has the id, and render it and everything above it (so the layout
    // above the target is final and the jump lands where it should).
    const needles = anchorIdForms(id).flatMap((form) => [`id="user-content-${form}"`, `name="user-content-${form}"`, `id="${form}"`]);
    const index = state.order.findIndex((s) => !s.filled && needles.some((n) => s.block.html.includes(n)));
    if (index < 0) return false;
    for (let i = 0; i <= index; i++) fill(state, state.order[i]!);
    target = findAnchorTarget(state.container, id);
    if (!target) return false;
  }
  target.scrollIntoView?.({ block: 'start', behavior });
  // Blocks above may change height while they render (content-visibility); settle the position after layout. The
  // anchor is looked up again: a commit meanwhile can replace its block, and the old element no longer scrolls
  // (regression: a link to a heading on another page opened that page at the top).
  const view = state.container.ownerDocument.defaultView;
  const raf = view?.requestAnimationFrame?.bind(view);
  if (raf && behavior !== 'smooth') raf(() => raf(() => findAnchorTarget(state.container, id)?.scrollIntoView?.({ block: 'start', behavior: 'auto' })));
  return true;
}

/** The address of the diagram link (`data-ge-href`, `purify.ts` `parkSvgLink`) the event happened in, if any. */
function diagramLink(e: Event): string | null {
  for (const node of e.composedPath()) {
    if (!(node instanceof Element)) continue;
    const href = node.getAttribute(SVG_LINK_ATTR);
    if (href !== null) return href;
    if (node.classList.contains('ge-mermaid__canvas')) return null;
  }
  return null;
}

function onActivate(state: State, e: MouseEvent): void {
  if (e.defaultPrevented || e.button > 1) return;
  const t = e.target as Element | null;
  if (!t?.closest) return;
  // Before links: a placeholder may sit inside a linked image (`[![badge](https://…)](https://…)`).
  const remote = remoteImageButton(t);
  if (remote && state.container.contains(remote.button)) {
    e.preventDefault();
    if (e.type === 'click') loadRemoteImage(state, remote.button, remote.all);
    return;
  }
  const copy = t.closest<HTMLButtonElement>('.ge-code__copy');
  if (copy && state.container.contains(copy)) {
    if (e.type !== 'click') return;
    e.preventDefault();
    void copyCode(state, copy);
    return;
  }
  // Toolbar buttons inside figures handle themselves.
  if (t.closest('.ge-mermaid__toolbar')) return;
  // A diagram's link, inside the figure's shadow root (the event is retargeted to its host): an external link.
  const parked = diagramLink(e);
  if (parked !== null && state.container.contains(t)) {
    e.preventDefault();
    state.opts.onNavigate?.(parked, 'external', null, e);
    return;
  }
  const a = t.closest<HTMLAnchorElement>('a[href]');
  if (!a || !state.container.contains(a)) return;
  const href = a.getAttribute('href') ?? '';
  const kind = a.dataset['linkKind'] ?? (href.startsWith('#') ? 'anchor' : 'external');
  e.preventDefault();
  if (kind === 'anchor') {
    const target = a.dataset['linkTarget'] ?? href;
    if (state.handle.scrollToAnchor(target)) state.opts.onAnchor?.(anchorId(target));
    return;
  }
  state.opts.onNavigate?.(href, kind, a.dataset['linkTarget'] ?? null, e);
}

async function copyCode(state: State, button: HTMLButtonElement): Promise<void> {
  const block = button.closest('.ge-code');
  const pre = block?.querySelector('pre');
  const text = pre?.textContent ?? '';
  const view = button.ownerDocument.defaultView;
  try {
    if (state.opts.copyText) await state.opts.copyText(text);
    else await view?.navigator.clipboard?.writeText(text);
  } catch {
    return;
  }
  const label = button.querySelector('.ge-code__copy-label');
  const iconEl = button.querySelector('svg');
  if (!label) return;
  const previous = label.textContent;
  label.textContent = 'Copied';
  button.classList.add('ge-code__copy--done');
  const check = icon(button.ownerDocument, 'check', 14);
  if (iconEl) iconEl.replaceWith(check);
  setTimeout(() => {
    label.textContent = previous;
    button.classList.remove('ge-code__copy--done');
    if (iconEl) check.replaceWith(iconEl);
  }, 1500);
}
