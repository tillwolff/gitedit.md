import DOMPurify from 'dompurify';
import {
  describeMermaid,
  isMermaidSandboxRequest,
  MERMAID_CONNECT,
  MERMAID_MAX_SOURCE,
  MERMAID_SVG_ADD_ATTR,
  MERMAID_SVG_ALLOWED_TAGS,
  MERMAID_VERSION,
  mermaidConfig,
  normalizeMermaidError,
  type MermaidSandboxRequest,
  type MermaidSandboxResponse,
} from '../mermaid';
import { withoutRemoteUrls } from '../dom/svg-urls';
import type { Theme } from '../types';

/**
 * Entry point of the Mermaid sandbox page served on `gitedit-render://mermaid/index.html` (D-16, IMPLEMENTATION 3.11).
 * It has no preload and no IPC; the network is blocked by request filters keyed on the frame origin and by its CSP
 * (`connect-src 'none'`, `frame-ancestors` = app origins). It accepts exactly one kind of window message, a
 * `gitedit:mermaid-connect` from its parent at an allowed origin carrying a MessagePort, and then talks only over
 * that port: it renders with `mermaid@11` (`securityLevel: 'strict'`), sanitizes with DOMPurify and replies with
 * SVG or `{ line, column, message }` errors. Requests are validated and rendered one at a time (Mermaid is not
 * re-entrant).
 */
export interface MermaidSandboxOptions {
  /** Parent origins allowed to connect. Default: the desktop app origin and the desktop dev server. */
  readonly allowedOrigins?: readonly string[];
  /** Loads Mermaid (tests inject a fake). Default: `import('mermaid')`. */
  readonly loadMermaid?: () => Promise<MermaidApi>;
  /** Font to wait for before the first render (text is measured). */
  readonly font?: string;
}

/** The part of the Mermaid API the sandbox uses. */
export interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<{ svg: string }>;
  parse(text: string, o?: { suppressErrors?: boolean }): Promise<unknown>;
}

export const DEFAULT_APP_ORIGINS: readonly string[] = ['app://gitedit', 'http://localhost:5318', 'http://127.0.0.1:5318'];

declare const __GITEDIT_APP_ORIGINS__: readonly string[] | undefined;

function configuredOrigins(): readonly string[] {
  try {
    return typeof __GITEDIT_APP_ORIGINS__ !== 'undefined' && Array.isArray(__GITEDIT_APP_ORIGINS__) ? __GITEDIT_APP_ORIGINS__ : DEFAULT_APP_ORIGINS;
  } catch {
    return DEFAULT_APP_ORIGINS;
  }
}

function sizeOf(svg: string): { width: number; height: number } {
  const vb = /viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(svg);
  if (vb) return { width: Math.round(Number(vb[1])), height: Math.round(Number(vb[2])) };
  return { width: 0, height: 0 };
}

export function startMermaidSandbox(o: MermaidSandboxOptions = {}): { stop(): void } {
  const allowed = new Set(o.allowedOrigins ?? configuredOrigins());
  const load = o.loadMermaid ?? (async () => (await import('mermaid')).default as unknown as MermaidApi);
  let mermaidPromise: Promise<MermaidApi> | null = null;
  let currentTheme: Theme | null = null;
  let port: MessagePort | null = null;
  let counter = 0;
  let chain: Promise<unknown> = Promise.resolve();

  const getMermaid = () =>
    (mermaidPromise ??= (async () => {
      const m = await load();
      if (o.font && typeof document !== 'undefined' && document.fonts?.load) {
        await Promise.race([document.fonts.load(o.font).catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
      }
      return m;
    })().catch((err: unknown) => {
      // A load that failed (the network, or the frame going away while its modules load) is tried again next time.
      mermaidPromise = null;
      throw err;
    }));

  const sanitize = (svg: string): string =>
    String(
      withoutRemoteUrls(DOMPurify, () =>
        DOMPurify.sanitize(svg, {
          ALLOWED_TAGS: [...MERMAID_SVG_ALLOWED_TAGS],
          ADD_ATTR: [...MERMAID_SVG_ADD_ATTR],
          HTML_INTEGRATION_POINTS: { foreignobject: true },
        }),
      ),
    );

  const handle = async (req: MermaidSandboxRequest): Promise<MermaidSandboxResponse> => {
    if (req.source.length > MERMAID_MAX_SOURCE) return { id: req.id, ok: false, error: { line: 1, message: 'The diagram is too large to render.' } };
    let mermaid: MermaidApi;
    try {
      mermaid = await getMermaid();
    } catch {
      return { id: req.id, ok: false, error: { line: 1, message: 'Mermaid could not be loaded.' } };
    }
    if (req.type === 'parse') {
      try {
        await mermaid.parse(req.source);
        return { id: req.id, ok: true };
      } catch (err) {
        return { id: req.id, ok: false, error: normalizeMermaidError(err, req.source) };
      }
    }
    if (currentTheme !== req.theme) {
      mermaid.initialize(mermaidConfig(req.theme));
      currentTheme = req.theme;
    }
    const id = `ge-mmd-${++counter}`;
    try {
      const { svg } = await mermaid.render(id, req.source);
      const clean = sanitize(svg);
      return { id: req.id, ok: true, svg: clean, ...sizeOf(clean), ariaLabel: describeMermaid(req.source) };
    } catch (err) {
      return { id: req.id, ok: false, error: normalizeMermaidError(err, req.source) };
    } finally {
      // Mermaid leaves its temporary containers behind when rendering fails.
      for (const sel of [`#${id}`, `#d${id}`, `#i${id}`]) document.querySelector(sel)?.remove();
    }
  };

  const onPortMessage = (e: MessageEvent) => {
    const req = e.data as unknown;
    if (!isMermaidSandboxRequest(req)) return;
    const p = port;
    // A request that fails in an unexpected way must not stop the ones after it, nor go unhandled.
    chain = chain.then(() => handle(req).then((res) => p?.postMessage(res))).catch(() => undefined);
  };

  const onWindowMessage = (e: MessageEvent) => {
    if (e.source !== window.parent || !allowed.has(e.origin)) return;
    const data = e.data as { type?: unknown } | null;
    if (!data || data.type !== MERMAID_CONNECT || !e.ports[0]) return;
    port?.close();
    port = e.ports[0];
    port.addEventListener('message', onPortMessage);
    port.start();
    const ready: MermaidSandboxResponse = { type: 'ready', version: MERMAID_VERSION };
    port.postMessage(ready);
    // Warm up Mermaid while the host prepares its first request (a failure shows on that request).
    getMermaid().catch(() => undefined);
  };

  window.addEventListener('message', onWindowMessage);
  return {
    stop() {
      window.removeEventListener('message', onWindowMessage);
      port?.close();
      port = null;
    },
  };
}
