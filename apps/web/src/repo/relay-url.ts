/**
 * The relay the web app reaches git hosts through (D-60): `wss://relay.gitedit.md` unless the build sets
 * `VITE_RELAY_URL` (`pnpm ship:web` sets the channel's relay; a local one for development:
 * `VITE_RELAY_URL=ws://127.0.0.1:8787 pnpm dev:webapp`). The image's CSP allows it: nginx.conf's `connect-src` has
 * `${RELAY_ORIGIN}`, which the image fills in at start (Dockerfile).
 */
export const DEFAULT_RELAY_URL = 'wss://relay.gitedit.md';

export const RELAY_URL: string = (import.meta.env['VITE_RELAY_URL'] as string | undefined) || DEFAULT_RELAY_URL;

/**
 * Test builds only (`pnpm e2e:webapp`): the PEM certificates the TLS client trusts instead of the Mozilla roots, so the
 * Playwright suite can reach its local git host (`valid.test`, apps/relay's test certificates). Never set for a build
 * that is deployed: unset, the client trusts the Mozilla roots only.
 */
export const TEST_ONLY_TLS_ROOTS: string | undefined = (import.meta.env['VITE_GITEDIT_TEST_ONLY_TLS_ROOTS'] as string | undefined) || undefined;

/**
 * Test builds only (`pnpm e2e:webapp`): a local GitHub (`https://valid.test:<port>`, the suite's git host) the sign-in
 * talks to instead of github.com and api.github.com, through the relay, and whose repositories the GitHub account is
 * used for. Never set for a build that is deployed.
 */
export const TEST_ONLY_GITHUB_ORIGIN: string | undefined = (import.meta.env['VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN'] as string | undefined) || undefined;
