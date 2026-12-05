import type { OfficeFormat } from './types';

/**
 * The protocol of the Word and PowerPoint viewer frame (D-40): the app talks to a sandbox page (`src/viewer/`, served
 * on `gitedit-render://office/` on the desktop) over one MessageChannel, handed over with a single `postMessage`
 * addressed to the frame's exact origin. The frame renders with docx-preview and pptx-renderer, has no network and
 * cannot reach the app; it keeps what it rendered under the content key while it lives (the app keeps frames warm).
 * Every message is validated on arrival.
 */

export const OFFICE_VIEWER_CONNECT = 'gitedit:office-connect';

/** Changes whenever what the frame renders may change (library versions, rendering options). */
export const OFFICE_VIEWER_VERSION = 'docx-preview@0.4.1+pptx-renderer@1.4.0#1';

/** Zoom of the frame: fit the width of the view, or a percentage of the document's size. */
export type ViewerZoom = { readonly mode: 'fit' } | { readonly mode: 'percent'; readonly percent: number };

/** App → frame. */
export type ViewerRequest =
  /**
   * Show a document. Without `data` the frame shows what it kept under `key`, or answers `missing` when it has not
   * (or no longer) got it.
   */
  | {
      readonly type: 'show';
      readonly id: number;
      readonly format: OfficeFormat;
      readonly key: string;
      readonly name: string;
      readonly data: ArrayBuffer | null;
    }
  | { readonly type: 'zoom'; readonly zoom: ViewerZoom }
  /** Scroll to a share of the document's height (two versions side by side scroll together). */
  | { readonly type: 'scroll'; readonly ratio: number }
  /** Stop showing anything (the frame goes back to the pool); what it rendered stays kept. */
  | { readonly type: 'hide' };

/** Frame → app. */
export type ViewerEvent =
  | { readonly type: 'ready'; readonly version: string }
  /** `done` / `total`: slides rendered so far (presentations); `null` while unknown. */
  | { readonly type: 'progress'; readonly id: number; readonly stage: 'reading' | 'rendering'; readonly done: number | null; readonly total: number | null }
  | { readonly type: 'shown'; readonly id: number; readonly key: string; readonly pages: number; readonly kept: readonly string[] }
  | { readonly type: 'missing'; readonly id: number; readonly key: string }
  | { readonly type: 'failed'; readonly id: number; readonly message: string }
  /** A link in the document was pressed; the app decides whether it opens (`isAllowedExternalUrl`). */
  | { readonly type: 'link'; readonly url: string }
  | { readonly type: 'scrolled'; readonly ratio: number };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isFormat = (v: unknown): v is OfficeFormat => v === 'docx' || v === 'pptx';
const isRatio = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isText = (v: unknown, max = 512): v is string => typeof v === 'string' && v.length <= max;

export function isViewerRequest(v: unknown): v is ViewerRequest {
  if (!isObject(v)) return false;
  switch (v['type']) {
    case 'show':
      return isId(v['id']) && isFormat(v['format']) && isText(v['key'], 128) && isText(v['name']) && (v['data'] === null || v['data'] instanceof ArrayBuffer);
    case 'zoom': {
      const z = v['zoom'];
      return isObject(z) && (z['mode'] === 'fit' || (z['mode'] === 'percent' && typeof z['percent'] === 'number' && z['percent'] >= 10 && z['percent'] <= 400));
    }
    case 'scroll':
      return isRatio(v['ratio']);
    case 'hide':
      return true;
    default:
      return false;
  }
}

export function isViewerEvent(v: unknown): v is ViewerEvent {
  if (!isObject(v)) return false;
  const count = (x: unknown) => x === null || (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0);
  switch (v['type']) {
    case 'ready':
      return isText(v['version']);
    case 'progress':
      return isId(v['id']) && (v['stage'] === 'reading' || v['stage'] === 'rendering') && count(v['done']) && count(v['total']);
    case 'shown':
      return (
        isId(v['id']) && isText(v['key'], 128) && v['pages'] !== null && count(v['pages']) && Array.isArray(v['kept']) && v['kept'].every((k) => isText(k, 128))
      );
    case 'missing':
      return isId(v['id']) && isText(v['key'], 128);
    case 'failed':
      return isId(v['id']) && isText(v['message'], 2000);
    case 'link':
      return isText(v['url'], 4096);
    case 'scrolled':
      return isRatio(v['ratio']);
    default:
      return false;
  }
}
