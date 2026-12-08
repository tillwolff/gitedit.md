import { app, protocol, shell, type Session } from 'electron';
import { GitEditError, isAllowedExternalUrl } from '@gitedit/platform';
import { SCHEMES, APP_ORIGIN, originOf } from '../bridge';
import {
  createAppHandler,
  createAssetHandler,
  createDrawioHandler,
  createRenderHandler,
  isRemoteImageRequest,
  isRequestAllowed,
  isSandboxUrl,
  type AssetSource,
} from './protocols';
import type { RemoteImageBackstop } from './remote-images';

/**
 * Electron main-process helpers (IMPLEMENTATION 3.1 hardening, 3.11 security model). Used by apps/desktop.
 * Call {@link registerPrivilegedSchemes} before `app.whenReady()`. The protocol handlers themselves are plain
 * `Request → Response` functions in `./protocols` (unit-tested without Electron).
 */

export {
  ASSET_CSP,
  assetMimeFor,
  containedPath,
  createAppHandler,
  createAssetHandler,
  createDrawioHandler,
  createRenderHandler,
  hasGitSegment,
  isRemoteImageRequest,
  isRequestAllowed,
  isSandboxUrl,
  mimeFor,
  parseAssetUrl,
  parseRange,
  RENDER_SANDBOX_HOST,
  RENDER_SANDBOX_URL,
  type AssetRequest,
  type AssetSource,
  type ProtocolHandler,
} from './protocols';
export {
  createRemoteImageBackstop,
  REMOTE_IMAGE_WAIT_MS,
  remoteImageHostKey,
  type RemoteImageBackstop,
  type RemoteImageBackstopOptions,
  type RemoteImageMode,
  type RemoteImageRequest,
} from './remote-images';

export function registerPrivilegedSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEMES.app, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true, stream: true } },
    { scheme: SCHEMES.asset, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
    { scheme: SCHEMES.render, privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: SCHEMES.drawio, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
  ]);
}

/** Serves the built renderer on `app://gitedit/…` with the strict CSP ({@link createAppHandler}). */
export function handleAppProtocol(ses: Session, distDir: string, csp: string): void {
  ses.protocol.handle(SCHEMES.app, createAppHandler(distDir, csp));
}

/** @deprecated v1 resolver shape; use {@link AssetSource}. */
export type AssetResolver = AssetSource;

/**
 * `gitedit-asset://<repoId>/<rev|worktree>/<path>` for `<img>`/`<video>` (FR-MD-08, time travel) through `source`
 * (desktop: the host's `readAsset`). Without a source every request answers 501. See {@link createAssetHandler}.
 */
export function handleAssetProtocol(ses: Session, source?: AssetSource, o: { log?: (message: string, err: unknown) => void } = {}): void {
  ses.protocol.handle(SCHEMES.asset, createAssetHandler(source, o));
}

/**
 * `gitedit-render://mermaid/…` — the Mermaid sandbox (D-16) from `sandboxDir` (built with `@gitedit/render`'s
 * `sandboxViteConfig`) and `gitedit-render://office/…` — the Word and PowerPoint viewer (D-40) from `officeDir`; a
 * placeholder page without them. Framed only by the app origins; no network
 * (see {@link restrictNetwork}).
 */
export function handleRenderProtocol(ses: Session, o: { sandboxDir?: string; officeDir?: string; appOrigins: readonly string[] }): void {
  ses.protocol.handle(SCHEMES.render, createRenderHandler(o));
}

/**
 * `gitedit-drawio://app/<version>/…` — the bundled draw.io webapp (D-17, FR-DIO-08) from `webappDir`, framed only by
 * the app origins, no network (see {@link restrictNetwork} and {@link createDrawioHandler}).
 */
export function handleDrawioProtocol(ses: Session, o: { webappDir?: string; version: string; appOrigins: readonly string[] }): void {
  ses.protocol.handle(SCHEMES.drawio, createDrawioHandler(o));
}

export interface HardeningOptions {
  /** Origins the main frame may be at (`app://gitedit`, and the dev server in dev). */
  readonly appOrigins: readonly string[];
}

/**
 * Blocks navigation away from the app, `window.open` (allow-listed URLs go to the system browser instead),
 * `<webview>`, and navigation of sandbox frames (IMPLEMENTATION 3.1, 3.9 `will-frame-navigate`).
 */
export function hardenWebContents(o: HardeningOptions): void {
  const sameApp = (url: string) => {
    try {
      return o.appOrigins.includes(originOf(url));
    } catch {
      return false;
    }
  };
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      if (!sameApp(url)) event.preventDefault();
    });
    contents.on('will-frame-navigate', (event) => {
      if (event.isMainFrame) {
        if (!sameApp(event.url)) event.preventDefault();
        return;
      }
      // Sub-frames may only load the sandbox schemes (the initial load) and never navigate elsewhere.
      if (!isSandboxUrl(event.url)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalUrl(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
  });
}

/** Denies every permission except sanitized clipboard writes (Copy buttons) from the app itself. */
export function denyPermissions(ses: Session, o: { appOrigins?: readonly string[] } = {}): void {
  const fromApp = (origin: string | undefined) => !o.appOrigins || (origin !== undefined && o.appOrigins.includes(originOf(origin)));
  ses.setPermissionRequestHandler((_wc, permission, callback, details) =>
    callback(permission === 'clipboard-sanitized-write' && fromApp(details.requestingUrl)),
  );
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => permission === 'clipboard-sanitized-write' && fromApp(requestingOrigin));
}

/**
 * NFR-08: the renderer makes no network requests except remote images (Q-28). Requests from sandbox frames
 * (`gitedit-render:`, `gitedit-drawio:`) may only reach their own scheme, `data:` and `blob:`. With `remoteImages`
 * (B7), an `https:` image of the app's own frames also needs the backstop's yes: with "Click to load" only images
 * from hosts the user loaded an image from go through (`remote-images.ts`).
 */
export function restrictNetwork(ses: Session, o: { devOrigin?: string; remoteImages?: RemoteImageBackstop }): void {
  ses.webRequest.onBeforeRequest((details, callback) => {
    const r = { url: details.url, frameOrigin: details.frame?.origin ?? '', resourceType: details.resourceType };
    if (!isRequestAllowed(r, o)) {
      callback({ cancel: true });
      return;
    }
    if (!o.remoteImages || !isRemoteImageRequest(r)) {
      callback({});
      return;
    }
    const request = { id: details.id, url: details.url, ...(details.webContentsId !== undefined ? { windowId: details.webContentsId } : {}) };
    o.remoteImages.decide(request, (allow) => callback(allow ? {} : { cancel: true }));
  });
  const backstop = o.remoteImages;
  if (backstop) {
    ses.webRequest.onBeforeRedirect((details) => {
      if (details.resourceType === 'image') backstop.redirected({ id: details.id, url: details.url, redirectUrl: details.redirectURL });
    });
  }
}

/**
 * IMPLEMENTATION 3.1 / NFR-08: Electron downloads Hunspell dictionaries from a Google CDN on Linux. Point the
 * download at the app's own (missing) folder so no request leaves the machine; Windows and macOS use the OS checker.
 */
export function blockSpellcheckDownloads(ses: Session): void {
  try {
    ses.setSpellCheckerDictionaryDownloadURL(`${APP_ORIGIN}/hunspell/`);
  } catch {
    // Not supported on this platform.
  }
}

/** Opens a URL in the system browser if allow-listed (`https:`, `mailto:`), else throws `PERMISSION_DENIED`. */
export async function openExternalSafely(url: string): Promise<void> {
  if (!isAllowedExternalUrl(url)) throw new GitEditError('PERMISSION_DENIED', `Refusing to open "${url}".`, { details: { url } });
  await shell.openExternal(url);
}

export { APP_ORIGIN };
