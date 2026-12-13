/**
 * Which start the web app makes, from the page's path (the app itself routes with the hash, so paths stay free for
 * the shell). Every path serves the same `index.html` (nginx.conf, the service worker and Vite's SPA fallback):
 * - `/demo`, `/demo/` and `/demo/<name>`: the demo, a sample repository opened in the browser with no sign-in and no
 *   network (the website's "Try the demo" link, F48). Only one demo exists so far, so every name opens it; the names
 *   are kept for more demos later.
 * - anything else: the app's start (Welcome).
 */
export type WebRoute = { readonly kind: 'app' } | { readonly kind: 'demo'; readonly name: string };

/** The demo `/demo` opens, and the one an unknown `/demo/<name>` falls back to. */
export const DEFAULT_DEMO = 'platform';

/** Demos the app has, by the name in `/demo/<name>`. */
export const DEMOS: readonly string[] = [DEFAULT_DEMO];

export function routeOf(pathname: string): WebRoute {
  const parts = pathname.split('/').filter((p) => p !== '');
  if (parts[0] !== 'demo') return { kind: 'app' };
  let name = parts[1] ?? DEFAULT_DEMO;
  try {
    name = decodeURIComponent(name).toLowerCase();
  } catch {
    name = DEFAULT_DEMO;
  }
  return { kind: 'demo', name: DEMOS.includes(name) ? name : DEFAULT_DEMO };
}
