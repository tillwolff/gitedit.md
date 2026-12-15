import { REMOTE_SRC_ATTR, REMOTE_SRCSET_ATTR } from '../links';
import { icon } from './icons';

/**
 * Images from other websites in rendered content (Q-28, FR-ASSET-01, NFR-08). Read mode, the Source split preview,
 * rendered diffs and the merge panes all commit through `commitBlocks`, which runs every block through this module:
 *
 * - The pipeline never puts a remote URL into `src`: `transform.ts` keeps an `http(s)` image's URL in
 *   `data-remote-src` and a `<source>`'s remote `srcset` in `data-remote-srcset`. As defence in depth,
 *   {@link holdRemoteImages} does the same for any remote `src`/`srcset` still in a block's HTML (fixture renderers,
 *   raw HTML), while the HTML is parsed in an inert template, before it can make a request.
 * - {@link applyRemoteImages} then decides per image: an allowed image gets its URL back, any other one keeps it
 *   hidden behind a placeholder button ("Image from cdn.example. Press to load", with the alt text). Allowed means the
 *   setting is "Load" (the default, like GitHub) or the user pressed that image (or "Load all images on this page")
 *   before; the {@link RemoteImageGate} remembers that per page for the session, by {@link remoteImageKey}. A
 *   `<picture>` source or `srcset` on another host than the one the placeholder names stays held until it is allowed
 *   on its own (setting "Load", "Load all images on this page").
 * - Local images (`gitedit-asset:`, `data:`, `blob:`, the app's own origin) are never touched.
 *
 * The placeholder is built with DOM APIs (no HTML parsing, no Trusted Types sink); the alt text and host are text.
 */
export type RemoteImageMode = 'load' | 'click-to-load';

/**
 * What the app decides about images from other websites (setting "Images from other websites", Q-28). The same gate
 * is handed to every view of a page (Read, Edit, previews, diffs), so an image loaded in one is loaded in all of them.
 * Treat it as a snapshot: the app hands out a new object when the setting or the loaded images change.
 */
export interface RemoteImageGate {
  /** `load`: remote images load as usual; `click-to-load`: each waits behind a placeholder until it is pressed. */
  readonly mode: RemoteImageMode;
  /**
   * The user already loaded this image (or every image) on this page. Every view asks with the same key for the same
   * image: the URL the browser resolves ({@link remoteImageKey}; the editor resolves the same way).
   */
  isLoaded(url: string): boolean;
  /** The user pressed a placeholder: the image with key `url`, or every image of the page (`null`, "Load all images on this page"). */
  load(url: string | null): void;
  /**
   * An address an AI edit added (FR-AI-13): such an image waits behind its placeholder whatever `mode` says, until it
   * is pressed. Returns who added it (`Chat`, an AI tool's name) for the placeholder's note, `null` for other images.
   */
  held?(url: string): string | null;
}

/** Class names of the placeholder (`styles.css`). */
export const REMOTE_IMAGE_CLASS = 'ge-remote-image';
const LOAD_CLASS = 'ge-remote-image__load';
const ALL_CLASS = 'ge-remote-image__all';
const ALT_CLASS = 'ge-remote-image__alt';
const NOTE_CLASS = 'ge-remote-image__note';
const HELD_CLASS = 'ge-remote-image__held';

/** The note under the placeholder of an image an AI edit added (FR-AI-13). */
export function heldImageNote(by: string): string {
  return `Added by ${by}. Images AI adds always wait until you press them.`;
}

export const LOAD_ALL_IMAGES_LABEL = 'Load all images on this page';
const LOAD_ALL_HINT = 'Press to load every image from other websites on this page';

/** Placeholder texts for an image from `host` (shared with the editor's image node view). */
export function remoteImageTexts(host: string, alt: string): { readonly note: string; readonly label: string; readonly hint: string } {
  const note = `Image from ${host}. Press to load`;
  return { note, label: alt ? `${alt}. ${note}` : note, hint: `Press to load this image from ${host}` };
}

/** The origin images of the app itself come from (`null` for opaque origins such as `about:blank`). */
function ownOrigin(doc: Document): string | null {
  const origin = doc.defaultView?.location?.origin;
  return origin && origin !== 'null' ? origin : null;
}

function parseUrl(value: string, doc: Document): URL | null {
  const v = value.trim();
  if (v === '') return null;
  try {
    return new URL(v, doc.baseURI);
  } catch {
    return null;
  }
}

/**
 * `true` for an `http(s)` URL on another origin than the document (resolved like the browser does, so `//host/x`
 * and `https:\\host` count too). `gitedit-asset:`, `data:`, `blob:` and same-origin URLs are local.
 */
export function isRemoteImageUrl(value: string, doc: Document): boolean {
  const url = parseUrl(value, doc);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  return url.origin !== ownOrigin(doc);
}

/**
 * `true` for an absolute `http(s)` URL on the document's own origin (`https://<app>/x`, `//<app>/x`): one a document
 * wrote, never one the app made (its images are root-relative, `/repo-asset/…` on the web, or have a scheme of their
 * own). Such an image is never loaded (F58 review, W1): it would reach the app's own files and
 * service worker from a repository's document (`/assets/<large file>?1`, `?2`, … filling the storage the repositories
 * live in).
 */
export function isOwnOriginImageUrl(value: string, doc: Document): boolean {
  const url = parseUrl(value, doc);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== ownOrigin(doc)) return false;
  return /^(?:https?:|[/\\]{2})/i.test(value.trim());
}

/**
 * The gate's key for an image URL: the URL the browser loads (`new URL(value, baseURI).href`), so every spelling of
 * one image agrees (`https:host/x` and `https://host/x`; `ü` and `%C3%BC`, which Read mode's HTML already has and the
 * editor's Markdown does not). `null` for a value that is no valid URL.
 */
export function remoteImageKey(value: string, doc: Document): string | null {
  return parseUrl(value, doc)?.href ?? null;
}

/** The host shown on a placeholder (`cdn.example`, with the port when there is one). */
export function remoteImageHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** The URLs of a `srcset` (`a.png 1x, b.png 2x`), in order. */
function srcsetUrls(srcset: string): string[] {
  return srcset
    .split(',')
    .map((c) => c.trim().split(/\s+/)[0] ?? '')
    .filter((u) => u !== '');
}

function firstRemote(srcset: string | null, doc: Document): string | null {
  if (srcset === null) return null;
  return srcsetUrls(srcset).find((u) => isRemoteImageUrl(u, doc) || isOwnOriginImageUrl(u, doc)) ?? null;
}

/**
 * Takes every remote `src` / `srcset` of `img` and `source` elements under `root` out of reach of the browser: the URL
 * moves to `data-remote-src` / `data-remote-srcset` (kept when the pipeline already put it there). Run it on inert
 * markup (a template's content, a DOMPurify fragment) before it enters the document.
 */
export function holdRemoteImages(root: ParentNode, doc: Document): void {
  for (const el of root.querySelectorAll('img, source')) {
    const src = el.getAttribute('src');
    if (src !== null && (isRemoteImageUrl(src, doc) || isOwnOriginImageUrl(src, doc))) {
      // `<source src>` belongs to audio and video, which the sanitizer does not allow: it is dropped, never restored.
      if (el.localName === 'img' && !el.hasAttribute(REMOTE_SRC_ATTR)) el.setAttribute(REMOTE_SRC_ATTR, src);
      el.removeAttribute('src');
    }
    const srcset = el.getAttribute('srcset');
    if (srcset !== null && firstRemote(srcset, doc) !== null) {
      if (!el.hasAttribute(REMOTE_SRCSET_ATTR)) el.setAttribute(REMOTE_SRCSET_ATTR, srcset);
      el.removeAttribute('srcset');
    }
  }
}

function showSrcset(el: Element, show: boolean): void {
  const held = el.getAttribute(REMOTE_SRCSET_ATTR);
  if (held === null) return;
  if (!show) el.removeAttribute('srcset');
  else if (el.getAttribute('srcset') !== held) el.setAttribute('srcset', held);
}

/** The `<source>` siblings of an image in a `<picture>`. */
function pictureSources(img: Element): Element[] {
  const picture = img.parentElement;
  if (picture?.localName !== 'picture') return [];
  return Array.from(picture.children).filter((c) => c.localName === 'source');
}

/** The image a held `srcset` belongs to: the element itself, or the `<img>` of its `<picture>`. */
function imageOf(el: Element): Element | null {
  if (el.localName === 'img') return el;
  const picture = el.parentElement;
  if (picture?.localName !== 'picture') return null;
  return Array.from(picture.children).find((c) => c.localName === 'img') ?? null;
}

/** The placeholder in front of `img`, if it has one. */
export function placeholderOf(img: Element): HTMLElement | null {
  const prev = img.previousElementSibling;
  return prev?.classList.contains(REMOTE_IMAGE_CLASS) ? (prev as HTMLElement) : null;
}

/** The image a placeholder (or one of its buttons) stands for. */
export function imageOfPlaceholder(el: Element): HTMLImageElement | null {
  const ph = el.closest(`.${REMOTE_IMAGE_CLASS}`);
  const img = ph?.nextElementSibling;
  return img?.localName === 'img' && img.hasAttribute(REMOTE_SRC_ATTR) ? (img as HTMLImageElement) : null;
}

/** `{ all: true }` for "Load all images on this page", else the image of the pressed placeholder; `null` for other targets. */
export function remoteImageButton(target: Element): { readonly button: HTMLButtonElement; readonly all: boolean } | null {
  const button = target.closest<HTMLButtonElement>(`.${LOAD_CLASS}, .${ALL_CLASS}`);
  if (!button?.closest(`.${REMOTE_IMAGE_CLASS}`)) return null;
  return { button, all: button.classList.contains(ALL_CLASS) };
}

function createPlaceholder(doc: Document): HTMLElement {
  const ph = doc.createElement('span');
  ph.className = REMOTE_IMAGE_CLASS;
  const load = doc.createElement('button');
  load.type = 'button';
  load.className = LOAD_CLASS;
  const alt = doc.createElement('span');
  alt.className = ALT_CLASS;
  const note = doc.createElement('span');
  note.className = NOTE_CLASS;
  load.append(icon(doc, 'image', 15), alt, note);
  const all = doc.createElement('button');
  all.type = 'button';
  all.className = ALL_CLASS;
  all.hidden = true;
  all.textContent = LOAD_ALL_IMAGES_LABEL;
  all.dataset['hint'] = LOAD_ALL_HINT;
  ph.append(load, all);
  return ph;
}

function setText(el: Element | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text;
}

function ensurePlaceholder(img: HTMLImageElement, url: string, doc: Document, heldBy: string | null): void {
  let ph = placeholderOf(img);
  if (!ph) {
    ph = createPlaceholder(doc);
    img.before(ph);
  }
  const alt = (img.getAttribute('alt') ?? '').trim();
  const texts = remoteImageTexts(remoteImageHost(url), alt);
  const load = ph.querySelector<HTMLButtonElement>(`.${LOAD_CLASS}`)!;
  // An explicit name: the hover hint is generated content, which would otherwise join the button's name.
  if (load.getAttribute('aria-label') !== texts.label) load.setAttribute('aria-label', texts.label);
  if (load.dataset['hint'] !== texts.hint) load.dataset['hint'] = texts.hint;
  const altEl = ph.querySelector<HTMLElement>(`.${ALT_CLASS}`);
  if (altEl) {
    setText(altEl, alt);
    altEl.hidden = alt === '';
  }
  setText(ph.querySelector(`.${NOTE_CLASS}`), texts.note);
  let held = ph.querySelector<HTMLElement>(`.${HELD_CLASS}`);
  if (heldBy !== null) {
    if (!held) {
      held = doc.createElement('span');
      held.className = HELD_CLASS;
      ph.append(held);
    }
    setText(held, heldImageNote(heldBy));
  } else held?.remove();
}

/** Every remote URL of a held `srcset` passes `ok` (URLs that are not remote or not valid load nothing remote). */
function srcsetAllowed(srcset: string | null, doc: Document, ok: (url: URL) => boolean): boolean {
  if (srcset === null) return true;
  for (const u of srcsetUrls(srcset)) {
    if (isOwnOriginImageUrl(u, doc)) return false;
    if (!isRemoteImageUrl(u, doc)) continue;
    const parsed = parseUrl(u, doc);
    if (parsed && !ok(parsed)) return false;
  }
  return true;
}

/**
 * Applies the decision `allowed(key)` ({@link remoteImageKey}) to every held image under `root`: allowed images get
 * their URLs back and lose the placeholder; the others lose their URLs (an image that was showing disappears again
 * when the setting changes to "Click to load") and get a placeholder in front. The image's `<picture>` sources and
 * its own `srcset` load with it only where each of their remote URLs is on the host the placeholder names or allowed
 * on its own: pressing "Image from cdn.example" never makes a request to another host. A held `srcset` next to a
 * local image (a `<picture>` dark-mode variant) has no placeholder of its own; it loads once all of its remote URLs
 * are allowed (setting "Load", or "Load all images on this page"). Idempotent.
 */
export function applyRemoteImages(
  root: ParentNode,
  doc: Document,
  allowed: (key: string) => boolean,
  heldBy: (key: string) => string | null = () => null,
): void {
  for (const img of root.querySelectorAll<HTMLImageElement>(`img[${REMOTE_SRC_ATTR}]`)) {
    const url = img.getAttribute(REMOTE_SRC_ATTR) ?? '';
    const parsed = parseUrl(url, doc);
    // An image on the app's own origin is never loaded and gets no placeholder ({@link isOwnOriginImageUrl}).
    const usable = parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !isOwnOriginImageUrl(url, doc);
    const show = usable && allowed(parsed.href);
    const consented = (u: URL): boolean => u.host === parsed?.host || allowed(u.href);
    // Sources first: the image picks its source when its own URL is set.
    for (const s of pictureSources(img)) showSrcset(s, show && srcsetAllowed(s.getAttribute(REMOTE_SRCSET_ATTR), doc, consented));
    showSrcset(img, show && srcsetAllowed(img.getAttribute(REMOTE_SRCSET_ATTR), doc, consented));
    if (show) {
      if (img.getAttribute('src') !== url) img.setAttribute('src', url);
      placeholderOf(img)?.remove();
    } else {
      img.removeAttribute('src');
      if (usable) ensurePlaceholder(img, parsed.href, doc, heldBy(parsed.href));
      else placeholderOf(img)?.remove();
    }
  }
  for (const el of root.querySelectorAll(`[${REMOTE_SRCSET_ATTR}]`)) {
    if (imageOf(el)?.hasAttribute(REMOTE_SRC_ATTR)) continue;
    const held = el.getAttribute(REMOTE_SRCSET_ATTR);
    showSrcset(el, firstRemote(held, doc) !== null && srcsetAllowed(held, doc, (u) => allowed(u.href)));
  }
}

/**
 * Shows "Load all images on this page" on the first placeholder under `root` when more than one image waits; hides it
 * everywhere else. Returns the number of waiting images.
 */
export function placeLoadAll(root: ParentNode): number {
  const all = root.querySelectorAll<HTMLElement>(`.${REMOTE_IMAGE_CLASS}`);
  all.forEach((ph, i) => {
    const button = ph.querySelector<HTMLButtonElement>(`.${ALL_CLASS}`);
    if (button) button.hidden = !(i === 0 && all.length > 1);
  });
  return all.length;
}
