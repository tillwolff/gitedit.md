/**
 * The build variables the web app reads (`import.meta.env`). Read them with dot access only: Vite then replaces just
 * that key, while bracket access inlines the whole environment, every `VITE_*` variable of the build machine included,
 * which would publish them and make builds depend on them (F58, reproducible builds).
 */
interface ImportMetaEnv {
  /** The relay (`repo/relay-url.ts`); `pnpm ship:web` sets the channel's. */
  readonly VITE_RELAY_URL?: string;
  /** Test builds only: PEM roots the TLS client trusts instead of the Mozilla roots (`repo/relay-url.ts`). */
  readonly VITE_GITEDIT_TEST_ONLY_TLS_ROOTS?: string;
  /** Test builds only: a local GitHub the sign-in talks to instead of github.com (`repo/relay-url.ts`). */
  readonly VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN?: string;
  /** The sandbox origin for Mermaid, the Office viewer and draw.io (`sandbox.ts`); `pnpm ship:web` sets the channel's. */
  readonly VITE_SANDBOX_ORIGIN?: string;
}
