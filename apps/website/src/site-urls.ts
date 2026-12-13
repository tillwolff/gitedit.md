/**
 * The URLs the website is built with (`VITE_*` variables), checked by the build (`vite.config.ts`) and, before anything
 * is uploaded, by `pnpm ship`'s preflight (scripts/ship.mjs), so a mistyped repository variable stops a release before
 * it is half published. No imports: Node loads this file directly in `pnpm ship`.
 */

/** Accepts absolute http(s) URLs and root-relative paths; anything else (e.g. `javascript:`) throws, naming `name`. */
export function checkUrl(name: string, value: string): string {
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL or a path starting with "/", got "${value}".`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${name} must use https: or http:, got "${value}".`);
  return value;
}

/** The web app (T22) and its demo (F48), each `''` when not set: the page then says "coming soon" or leaves the demo out. */
export interface WebLinks {
  readonly webAppUrl: string;
  readonly webDemoUrl: string;
}

/** Reads `VITE_WEB_APP_URL` and `VITE_WEB_DEMO_URL` (trimmed; empty means not set) and checks them with {@link checkUrl}. */
export function resolveWebLinks(env: Readonly<Record<string, string | undefined>>): WebLinks {
  const optional = (name: string) => {
    const value = env[name]?.trim() ?? '';
    return value === '' ? '' : checkUrl(name, value);
  };
  return { webAppUrl: optional('VITE_WEB_APP_URL'), webDemoUrl: optional('VITE_WEB_DEMO_URL') };
}
