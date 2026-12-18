/**
 * The web app's sandbox origin (D-60; apps/web-sandbox): the Mermaid sandbox, the Word and PowerPoint viewer (D-40) and
 * the bundled draw.io webapp, each in a cross-origin frame as on desktop (`gitedit-render://`, `gitedit-drawio://`), so
 * what they run never shares the app's origin, storage or Trusted Types. `VITE_SANDBOX_ORIGIN` names it: `pnpm
 * ship:web` sets the channel's sandbox service, the Playwright suite a local one. The image's CSP frames it: nginx.conf's
 * `frame-src` has `${SANDBOX_ORIGIN}`, which the image fills in at start (Dockerfile). The sandbox in turn accepts only
 * the app's origin (it is built in, and its own `frame-ancestors`).
 *
 * `pnpm dev:webapp` builds and serves one on `http://localhost:5321` (scripts/dev.mjs). Without one (a build that
 * names none, `GITEDIT_DEV_SANDBOX=off`), Word and PowerPoint files show their simple views, diagrams
 * cannot be edited and Mermaid diagrams say that they cannot be shown.
 */
export const SANDBOX_ORIGIN: string | null = sandboxOrigin(import.meta.env.VITE_SANDBOX_ORIGIN);

/** `value` if it is an http(s) origin (`https://host[:port]`, nothing after it), otherwise `null`. */
export function sandboxOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

/** The pages on the sandbox origin (apps/web-sandbox `SANDBOX_PATHS`; a test there compares them). */
export const SANDBOX_PAGES = { mermaid: 'mermaid/index.html', office: 'office/index.html', drawio: 'drawio/' } as const;

/**
 * Whether this browser gives a frame from another site its own process, so draw.io may boot on idle without stalling
 * the page (D-30): desktop Chrome, Edge and Firefox do; Safari (every iOS browser is Safari underneath) and phones do
 * not. Only while the sandbox is on another site than the app: another registrable domain (two `*.up.railway.app`
 * names are, as `up.railway.app` is a public suffix; two subdomains of one custom domain are not).
 */
export function isolatesCrossSiteFrames(userAgent: string): boolean {
  return /\b(Chrome|Chromium|Firefox)\//.test(userAgent) && !/Android|Mobile|CriOS|FxiOS/.test(userAgent);
}

/** What the sandbox gives `composeRealServices` (`RealServicesDeps`): the pages' URLs, or none. */
export interface SandboxDeps {
  readonly mermaidUrl: string | null;
  readonly officeViewerUrl: string | null;
  readonly drawioBase?: string;
  readonly drawioIsolated?: boolean;
}

/** The pages on `origin`, or none without a sandbox. */
export function sandboxDeps(origin: string | null, userAgent: string): SandboxDeps {
  if (origin === null) return { mermaidUrl: null, officeViewerUrl: null };
  return {
    mermaidUrl: `${origin}/${SANDBOX_PAGES.mermaid}`,
    officeViewerUrl: `${origin}/${SANDBOX_PAGES.office}`,
    drawioBase: `${origin}/${SANDBOX_PAGES.drawio}`,
    drawioIsolated: isolatesCrossSiteFrames(userAgent),
  };
}
