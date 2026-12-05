/**
 * The preload bridge contract (IMPLEMENTATION 3.1 "A minimal preload that only hands over MessagePorts").
 *
 * The sandboxed renderer (contextIsolation on, nodeIntegration off) gets exactly `window.gitedit`:
 * - `requestPort(purpose, nonce)`: asks main for a new MessagePort. The port arrives in the main world through
 *   `window.postMessage({ type: PORT_MESSAGE_TYPE, purpose, nonce }, '*', [port])` (Electron's documented way to
 *   hand ports across the context-isolation boundary; contextBridge cannot pass ports). Use `requestPort()` from
 *   `@gitedit/platform-electron/renderer`, which does the handshake.
 * - `getPathForFile(file)`: `webUtils.getPathForFile` for dropped folders/files (FR-REPO-01 drop zone).
 * - static `platform` / `versions` for shortcut labels and About.
 * Everything else goes over RPC on those ports (MainApi, HostApi).
 */

/** Where a port connects to. */
export type PortPurpose =
  /** Renderer main thread ↔ Electron main process ({@link MainApi}). */
  | 'main'
  /** Renderer main thread ↔ host utilityProcess ({@link HostApi}). */
  | 'host'
  /** Workspace worker ↔ host (the renderer transfers this port into the worker). */
  | 'host:workspace-worker'
  /** Markdown worker ↔ host (asset reads for rendering). */
  | 'host:markdown-worker'
  /** Checks worker ↔ host (page reads, dictionaries, the opt-in external link check; D-33, FR-CHECK-01). */
  | 'host:checks-worker';

export interface GitEditBridge {
  readonly bridgeVersion: 1;
  readonly platform: 'win' | 'mac' | 'linux';
  readonly versions: { readonly app: string; readonly electron: string; readonly chrome: string; readonly node: string };
  /** `true` when the app runs from the Vite dev server. */
  readonly dev: boolean;
  requestPort(purpose: PortPurpose, nonce: string): void;
  /** Absolute path of a dropped `File` (empty string if it has none). */
  getPathForFile(file: unknown): string;
}

/** IPC channel names between preload and main (never exposed to the page). */
export const IPC = {
  requestPort: 'gitedit:request-port',
  port: 'gitedit:port',
} as const;

/** `data.type` of the window message that carries a port into the main world. */
export const PORT_MESSAGE_TYPE = 'gitedit:port';

/** Message main sends to the host utilityProcess together with a port (`parentPort` event `ports[0]`). */
export interface HostPortMessage {
  readonly type: 'gitedit:connect';
  readonly purpose: PortPurpose;
  /** webContents id of the window the port belongs to. */
  readonly windowId: number;
}

/** Custom schemes (registered as privileged before `app.ready`). */
export const SCHEMES = {
  /** The built renderer: `app://gitedit/index.html`. Standard, secure, supports fetch; strict CSP. */
  app: 'app',
  /** Repository assets for `<img>`: `gitedit-asset://<repoId>/<rev|worktree>/<path>` (FR-MD-08, time travel). */
  asset: 'gitedit-asset',
  /** Mermaid sandbox (cross-origin iframe, no preload, network blocked): `gitedit-render://mermaid/index.html`. */
  render: 'gitedit-render',
  /** draw.io editor (D-17, FR-DIO-08): `gitedit-drawio://app/<version>/gitedit.html`, the bundled webapp. */
  drawio: 'gitedit-drawio',
} as const;

export const APP_ORIGIN = 'app://gitedit';

/** Host of the Mermaid sandbox (`gitedit-render://mermaid/…`). */
export const RENDER_SANDBOX_HOST = 'mermaid';
/** Entry page of the Mermaid sandbox: `createMermaidHost({ url: RENDER_SANDBOX_URL })` (`@gitedit/render/dom`). */
export const RENDER_SANDBOX_URL = `${SCHEMES.render}://${RENDER_SANDBOX_HOST}/index.html`;

/**
 * Host of the Word and PowerPoint viewer (D-40) on the render scheme: `gitedit-render://office/…`, an origin of its
 * own (its own process), no network, framed only by the app.
 */
export const OFFICE_VIEWER_HOST = 'office';
/** Entry page of the Word and PowerPoint viewer (`@gitedit/preview`'s `src/viewer/`). */
export const OFFICE_VIEWER_URL = `${SCHEMES.render}://${OFFICE_VIEWER_HOST}/index.html`;

/** Host of the draw.io sandbox (`gitedit-drawio://app/<version>/…`). */
export const DRAWIO_SANDBOX_HOST = 'app';
/** Origin of the draw.io sandbox: the only origin the diagram editor frame may post from. */
export const DRAWIO_SANDBOX_ORIGIN = `${SCHEMES.drawio}://${DRAWIO_SANDBOX_HOST}`;

/** Base URL of a bundled draw.io version: `gitedit-drawio://app/<version>/` (FR-DIO-08). */
export function drawioSandboxBase(version: string): string {
  return `${DRAWIO_SANDBOX_ORIGIN}/${version}/`;
}

/**
 * `scheme://host[:port]` of a URL. Unlike `URL.origin`, this also works for custom standard schemes in Node, where
 * `new URL('app://gitedit/x').origin` is `"null"`. Returns `''` for unparsable input.
 */
export function originOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}
