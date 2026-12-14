import { DRAWIO_VERSION } from '@gitedit/drawio';

/**
 * The web app's sandbox origin (D-60; apps/web-sandbox): the Mermaid sandbox, the Word and PowerPoint viewer (D-40) and
 * the bundled draw.io webapp, each in a cross-origin frame as on desktop (`gitedit-render://`, `gitedit-drawio://`), so
 * what they run never shares the app's origin, storage or Trusted Types. `VITE_SANDBOX_ORIGIN` names it: `pnpm
 * ship:web` sets the channel's sandbox service, the Playwright suite a local one. The image's CSP frames it: nginx.conf's
 * `frame-src` has `${SANDBOX_ORIGIN}`, which the image fills in at start (Dockerfile). The sandbox in turn accepts only
 * the app's origin (it is built in, and its own `frame-ancestors`).
 *
 * Without one (a build that names none, `pnpm dev:webapp`), Word and PowerPoint files show their simple views and
 * diagrams cannot be edited; Mermaid diagrams do not render.
 */
export const SANDBOX_ORIGIN: string | null = sandboxOrigin(import.meta.env.VITE_SANDBOX_ORIGIN as string | undefined);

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

/** What the sandbox gives `composeRealServices` (`RealServicesDeps`): the pages' URLs, or the shell's fallbacks. */
export interface SandboxDeps {
  readonly mermaidUrl?: string;
  readonly officeViewerUrl: string | null;
  readonly drawioBase?: string;
  readonly drawioIsolated?: boolean;
}

/** The pages on `origin` (apps/web-sandbox `SANDBOX_PATHS`), or none without a sandbox. */
export function sandboxDeps(origin: string | null, drawioVersion: string = DRAWIO_VERSION): SandboxDeps {
  if (origin === null) return { officeViewerUrl: null };
  return {
    mermaidUrl: `${origin}/mermaid/index.html`,
    officeViewerUrl: `${origin}/office/index.html`,
    drawioBase: `${origin}/drawio/${drawioVersion}/`,
    // Another site than the app's (its own generated domain): the browser gives the draw.io frames their own process,
    // so the editor may boot on idle (D-30), as on desktop.
    drawioIsolated: true,
  };
}
