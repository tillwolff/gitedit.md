// The security headers an nginx.conf sends, for `vite preview` of the web app and the website (their vite.config.ts)
// and for `pnpm verify:web` (web-deploy.mjs), which runs without Vite.

/**
 * The security headers `conf` sends on every answer (the `add_header <Name> "<value>" always;` lines before the first
 * `location`): the CSP with Trusted Types, HSTS and the others. `${NAME}` is replaced from `env` as the web image does
 * at start (Dockerfile `NGINX_ENVSUBST_FILTER`; unknown names stay); headers with an nginx variable are left out.
 */
export function nginxSecurityHeaders(conf, env = {}) {
  const firstLocation = conf.search(/^\s*location\b/m);
  const server = (firstLocation < 0 ? conf : conf.slice(0, firstLocation)).replace(/\$\{([A-Z_]+)\}/g, (all, name) => env[name] ?? all);
  return [...server.matchAll(/^\s*add_header\s+([A-Za-z-]+)\s+"((?:[^"$]|\$\{[A-Z_]+\})*)"\s+always;/gm)].map(([, name, value]) => [name, value]);
}
