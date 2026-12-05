/**
 * @gitedit/platform-electron — Electron glue shared by main, preload, host and renderer:
 * - `.` (this entry): contracts only (bridge, HostApi, MainApi, schemes, CSP builder). Safe in every realm.
 * - `./renderer`: main-world helpers (port handshake, RPC clients, PAL proxies over HostApi/MainApi).
 * - `./main`: Electron main-process helpers (privileged schemes, `app://` handler, hardening, request filters).
 *
 * Decision (repo setup): renderer-side PAL proxies live here (`./renderer`), not in apps/desktop, so the real
 * AppServices (`@gitedit/app/services/real`) can be composed and tested without the Electron app.
 *
 * Requirement IDs: NFR-07 (CSP, sandbox, hardening), NFR-08 (no network from the renderer), FR-REPO-12 (windows).
 */
export * from './bridge';
export * from './host-api';
export * from './main-api';
export * from './csp';
