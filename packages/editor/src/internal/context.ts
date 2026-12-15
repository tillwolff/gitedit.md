import type { RelPath } from '@gitedit/platform';
import type { CanonicalDocument } from '@gitedit/md-bridge';
import type { EditorView } from 'prosemirror-view';
import type { EditorEvent, EditorHost } from '../types';
import type { ChangeMarkStore } from './change-marks';
import type { ProblemStore } from './problems';

/** What the WYSIWYG view, its node views and the chrome share (one per editor). */
export interface EditorContext {
  readonly doc: CanonicalDocument;
  readonly host: EditorHost;
  readonly path: RelPath;
  /** The editor root (`position: relative`); popovers are placed in {@link layer}. */
  readonly root: HTMLElement;
  readonly layer: HTMLElement;
  readonly chrome: boolean;
  readOnly(): boolean;
  emit(event: EditorEvent): void;
  /** Polite screen reader announcement (`aria-live`). */
  announce(message: string): void;
  /** Opens the searchable language listbox for the code block at `pos` (FR-EDIT-09). */
  openLanguagePicker(view: EditorView, pos: number, anchor: HTMLElement): void;
  /** Opens the inline math popover for the atom at `pos` (FR-EDIT-08). */
  openMathPopover(view: EditorView, pos: number): void;
  /** Opens the alt-text popover of the image at `pos` (FR-EDIT-19). */
  openAltText(view: EditorView, pos: number): void;
  /**
   * Resolves a page-relative image `src` (through the host) or a `data:` image to a displayable URL; `''` for anything
   * else. Images from the web never come through here (see {@link remoteImageUrl}).
   */
  imageUrl(src: string): string;
  /** Live image node views (`refreshImages` re-resolves their URLs after an asset changed, FR-DIO-05). */
  readonly images: Set<ImageRegistration>;
  /** Live math node views (`refreshMath` renders their formulas again, e.g. once the host's renderer loaded, FR-EDIT-08). */
  readonly maths: Set<{ refresh(): void }>;
  /**
   * Images from other websites pressed in this editor, by resolved URL ({@link remoteImageUrl}, the gate's key; Q-28:
   * the host's gate is asked too, this keeps them loaded when it does not remember), and `placeLoadAll`, which shows
   * "Load all images on this page" on the first waiting image when more than one waits (batched in a microtask).
   */
  readonly remote: { readonly loaded: Set<string>; loadedAll: boolean; placeLoadAll(): void };
  copyText(text: string): void;
  /** Canonical undo / redo (FR-EDIT-15), also from nested editors. */
  undo(): boolean;
  redo(): boolean;
  /** Checks problems in canonical offsets (both views decorate from it, FR-CHECK-07). */
  readonly problems: ProblemStore;
  /** Change marks in canonical offsets (both views decorate from it, FR-AI-27, D-36). */
  readonly changeMarks: ChangeMarkStore;
  /** F8 / Shift-F8 / `Mod-.` / Escape from any editing surface, nested code editors too; `false` when not handled. */
  problemKey(kind: 'next' | 'previous' | 'open' | 'close'): boolean;
}

/** A live image node view, as the editor's image registry sees it. */
export interface ImageRegistration {
  readonly assetPath: RelPath | null;
  refresh(): void;
  /** Document position of the image while it waits behind its click-to-load placeholder, else `null`. */
  waitingAt(): number | null;
  /** Shows or hides its "Load all images on this page" button. */
  showLoadAll(on: boolean): void;
}

/**
 * An image `src` that loads from the web (Q-28, NFR-08), decided the way the image is actually loaded and the way
 * Read mode decides it (`@gitedit/render`: `resolveAssetSrc`, then `applyRemoteImages`):
 *
 * - a Markdown image's URL is first encoded like Read mode's HTML encodes it (`normalizeUri`: non-ASCII characters
 *   and spaces percent-encoded); an `<img>` tag's `src` is used as its HTML parser reads it (`markdown: false`);
 * - a protocol-relative `//host/x` means `https://host/x`;
 * - any `http(s):` URL is then resolved against `baseURI` like the browser resolves `src`, so `https:host/x`,
 *   `https:/host/x` and `https:\host\x` all mean `https://host/x`.
 *
 * Returns `{ url }` with the resolved URL (what the image loads, and the key the click-to-load gate remembers, the
 * same one Read mode uses), `'invalid'` for an `http(s)` src that is no valid URL or is on the app's own origin (never
 * loaded), or `null` for any other src (page-relative paths, `data:` images), which the host resolves.
 */
export function remoteImageUrl(src: string, baseURI: string, markdown: boolean): { readonly url: string } | 'invalid' | null {
  let s = src.trim();
  if (markdown) s = normalizeUri(s);
  if (s.startsWith('//')) s = `https:${s}`;
  if (!/^https?:/i.test(s)) return null;
  try {
    const url = new URL(s, baseURI);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'invalid';
    // Never the app's own origin (`@gitedit/render` `isOwnOriginImageUrl`, F58 review): a document must not reach the
    // app's files and service worker.
    return url.origin === new URL(baseURI).origin ? 'invalid' : { url: url.href };
  } catch {
    return 'invalid';
  }
}

/**
 * `micromark-util-sanitize-uri` `normalizeUri` (as `@gitedit/render` `normalizeUri`): the encoding
 * `mdast-util-to-hast` gives a Markdown image's URL in Read mode. Existing `%XX` escapes are kept.
 */
export function normalizeUri(value: string): string {
  const result: string[] = [];
  let index = -1;
  let start = 0;
  let skip = 0;
  while (++index < value.length) {
    const code = value.charCodeAt(index);
    let replace = '';
    if (code === 37 && isAsciiAlnum(value.charCodeAt(index + 1)) && isAsciiAlnum(value.charCodeAt(index + 2))) {
      skip = 2;
    } else if (code < 128) {
      if (!/[!#$&'()*+,\-./0-9:;=?@A-Z_a-z~]/.test(String.fromCharCode(code))) replace = String.fromCharCode(code);
    } else if (code > 55_295 && code < 57_344) {
      const next = value.charCodeAt(index + 1);
      if (code < 56_320 && next > 56_319 && next < 57_344) {
        replace = String.fromCharCode(code, next);
        skip = 1;
      } else {
        replace = '�';
      }
    } else {
      replace = String.fromCharCode(code);
    }
    if (replace) {
      result.push(value.slice(start, index), encodeURIComponent(replace));
      start = index + skip + 1;
      replace = '';
    }
    if (skip) {
      index += skip;
      skip = 0;
    }
  }
  return result.join('') + value.slice(start);
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** The host shown on a click-to-load placeholder (`cdn.example`, with the port when there is one). */
export function remoteImageHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Repository-relative target of a page-relative link or image (`null` for external / absolute URLs). */
export function resolveRelative(pagePath: RelPath, src: string): RelPath | null {
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('#')) return null;
  let s = src.split('#')[0]!.split('?')[0]!;
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep as written */
  }
  const base = s.startsWith('/') ? [] : pagePath.split('/').slice(0, -1);
  for (const part of s.replace(/^\/+/, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (base.length === 0) return null;
      base.pop();
    } else base.push(part);
  }
  return base.join('/') as RelPath;
}

/** `true` for draw.io files (`.drawio`, `.drawio.svg`, `.drawio.png`), which open in the diagram editor (FR-DIO-05). */
export function isDiagramPath(path: string): boolean {
  return /\.drawio(\.svg|\.png)?$/i.test(path);
}
