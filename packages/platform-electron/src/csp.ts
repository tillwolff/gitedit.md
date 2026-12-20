import { SCHEMES } from './bridge';

/**
 * Content Security Policy of the renderer (IMPLEMENTATION 3.11). Production (`app://`):
 * - no `unsafe-eval` anywhere (Ajv precompiled, Shiki JS regex engine),
 * - `'wasm-unsafe-eval'` for the grammar checker (Harper, in the checks worker; D-56) and future sqlite-wasm / jSquash,
 * - `style-src 'unsafe-inline'` is a documented concession (KaTeX/Shiki style attributes, Mermaid `<style>`),
 * - images: app, data/blob, repository assets, and `https:` (Q-28: remote images load by default),
 * - video and audio: repository assets only (the File screen's players, D-40); never other websites,
 * - frames: only the sandbox schemes,
 * - Trusted Types enforced (`gitedit-html` for rendered HTML, `gitedit-worker` for worker URLs).
 *
 * Development (Vite dev server): the same policy plus the dev origin, its websocket, and `'unsafe-inline'` scripts
 * for the React Refresh preamble; Trusted Types are not enforced in dev because Vite's error overlay writes
 * `innerHTML` (documented concession; the production smoke test runs with enforcement).
 */
export interface CspOptions {
  readonly dev: boolean;
  /** e.g. `http://localhost:5318` */
  readonly devOrigin?: string;
}

/**
 * Trusted Types policy names the renderer may create (each at most once; no `'allow-duplicates'`):
 * - `gitedit-html`: `@gitedit/render` `htmlPolicy()` (sanitized pipeline output, DOMPurify output, static markup),
 * - `gitedit-worker`: `@gitedit/app` `trustedWorkerUrl()` (bundled worker URLs),
 * - `ProseMirrorClipboard`: prosemirror-view parses pasted HTML into a detached element (the parsed DOM is then
 *   filtered by the editor's schema; nothing is inserted as HTML),
 * - `dompurify`: DOMPurify's fallback policy, only used when a caller does not pass `gitedit-html` (its output is
 *   sanitized).
 * Keep in sync with the bundle: `apps/desktop/test/built/csp-policies.test.ts` scans the built renderer for `createPolicy`.
 */
export const TRUSTED_TYPES_POLICIES: readonly string[] = ['gitedit-html', 'gitedit-worker', 'ProseMirrorClipboard', 'dompurify'];

export function buildRendererCsp(o: CspOptions): string {
  const self = ["'self'"];
  const dev = o.dev && o.devOrigin ? [o.devOrigin] : [];
  const devWs = o.dev && o.devOrigin ? [o.devOrigin.replace(/^http/, 'ws')] : [];
  const directives: [string, string[]][] = [
    ['default-src', [...self, ...dev]],
    ['script-src', [...self, ...dev, "'wasm-unsafe-eval'", ...(o.dev ? ["'unsafe-inline'"] : [])]],
    ['style-src', [...self, ...dev, "'unsafe-inline'"]],
    ['img-src', [...self, ...dev, 'data:', 'blob:', `${SCHEMES.asset}:`, 'https:']],
    ['font-src', [...self, ...dev, 'data:']],
    ['media-src', [...self, ...dev, 'blob:', `${SCHEMES.asset}:`]],
    ['connect-src', [...self, ...dev, ...devWs, `${SCHEMES.asset}:`]],
    ['frame-src', [`${SCHEMES.render}:`, `${SCHEMES.drawio}:`]],
    ['worker-src', [...self, ...dev, 'blob:']],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'none'"]],
    ['frame-ancestors', ["'none'"]],
  ];
  if (!o.dev) {
    directives.push(['require-trusted-types-for', ["'script'"]]);
    directives.push(['trusted-types', [...TRUSTED_TYPES_POLICIES]]);
  }
  return directives.map(([k, v]) => `${k} ${v.join(' ')}`).join('; ');
}

/** CSP of the Mermaid sandbox page (`gitedit-render://`): no network, no frames, framed only by the app. */
export function buildRenderSandboxCsp(appOrigins: readonly string[]): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${appOrigins.join(' ')}`,
  ].join('; ');
}

/**
 * CSP of the Word and PowerPoint viewer (`gitedit-render://office/`, D-40): its own scripts only, pictures, fonts and
 * media only from the document itself (`data:`, `blob:`), no connections, workers, frames or plugins, framed only by
 * the app. No Trusted Types here: docx-preview and pptx-renderer build HTML, and nothing of the app runs in this origin.
 */
export function buildOfficeViewerCsp(appOrigins: readonly string[]): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    'media-src data: blob:',
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${appOrigins.join(' ')}`,
  ].join('; ');
}

/**
 * CSP of the draw.io sandbox (`gitedit-drawio://`, IMPLEMENTATION 3.9 "Sandbox CSP"). This is what enforces
 * FR-DIO-08: draw.io may load only its own bundled files, `data:` and `blob:`; no remote fonts, export servers or
 * AI endpoints, no `unsafe-eval`, framed only by the app.
 */
export function buildDrawioSandboxCsp(appOrigins: readonly string[]): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "connect-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    "frame-src 'self'",
    "media-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${appOrigins.join(' ')}`,
  ].join('; ');
}
