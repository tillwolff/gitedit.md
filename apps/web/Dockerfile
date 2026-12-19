# syntax=docker/dockerfile:1
# GitEdit.md web app: the prebuilt static app (dist/) served by unprivileged nginx (D-22). It stores nothing: the
# repositories and settings live in each browser's own storage.
#
# Build the app first; the context is this folder:
#   pnpm --filter @gitedit/web build
#   docker build -t gitedit-web apps/web
#   docker run --rm -p 8080:8080 gitedit-web
#
# Railway sets PORT; nginx listens on $PORT (default 8080). `pnpm ship:web` (scripts/ship-web.mjs) stages the same files
# and deploys them to the channel's web service (docs/RELEASING.md "The web app and the relay").

FROM nginxinc/nginx-unprivileged:1.29-alpine
# The image's entrypoint renders /etc/nginx/templates/*.template into conf.d at start. Only PORT, RELAY_ORIGIN (the
# relay the app was built for, VITE_RELAY_URL, as the CSP's connect-src allows it) and SANDBOX_ORIGIN (the sandbox
# origin it was built for, VITE_SANDBOX_ORIGIN, as the CSP's frame-src allows it; 'none' without one) are substituted,
# so nginx's own $variables in the config stay as they are.
ENV PORT=8080 \
    RELAY_ORIGIN=wss://relay.gitedit.md \
    SANDBOX_ORIGIN="'none'" \
    NGINX_ENVSUBST_FILTER=^(PORT|RELAY_ORIGIN|SANDBOX_ORIGIN)$
COPY nginx.conf /etc/nginx/templates/default.conf.template
COPY dist/ /usr/share/nginx/html/
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -q --spider "http://127.0.0.1:${PORT}/" || exit 1
