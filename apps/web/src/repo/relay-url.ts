/**
 * The relay the web app reaches git hosts through (D-60): `wss://relay.gitedit.md` unless the build sets
 * `VITE_GITEDIT_RELAY_URL` (a beta relay, a company's own relay, a local one for development:
 * `VITE_GITEDIT_RELAY_URL=ws://127.0.0.1:8787 pnpm dev:webapp` next to `pnpm --filter @gitedit/relay start`). The
 * image's CSP (nginx.conf `connect-src`) must allow it.
 */
export const DEFAULT_RELAY_URL = 'wss://relay.gitedit.md';

export const RELAY_URL: string = (import.meta.env['VITE_GITEDIT_RELAY_URL'] as string | undefined) || DEFAULT_RELAY_URL;
