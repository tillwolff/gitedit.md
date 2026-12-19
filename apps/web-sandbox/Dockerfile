# syntax=docker/dockerfile:1
# GitEdit.md web app's sandbox origin (D-60): the Mermaid sandbox, the Word and PowerPoint viewer and the bundled
# draw.io webapp, prebuilt (dist/) and served by unprivileged nginx (D-22) on an origin of their own, so what they run
# never shares the app's origin, storage or Trusted Types. Its service worker (sw.js) caches only these files.
#
# Build the pages first; the context is this folder. The app origins are built into the pages too (they accept a
# connection only from those), so give the same ones to both:
#   GITEDIT_SANDBOX_APP_ORIGINS=http://127.0.0.1:5320 pnpm --filter @gitedit/web-sandbox build
#   docker build -t gitedit-web-sandbox apps/web-sandbox
#   docker run --rm -p 8080:8080 -e APP_ORIGINS=http://127.0.0.1:5320 gitedit-web-sandbox
#
# Railway sets PORT; nginx listens on $PORT (default 8080). `pnpm ship:web` (scripts/ship-web.mjs) stages the same files
# and deploys them to the channel's sandbox service (docs/RELEASING.md "The web app and the relay").

FROM nginxinc/nginx-unprivileged:1.29-alpine
# The image's entrypoint renders /etc/nginx/templates/*.template into conf.d at start. Only PORT and APP_ORIGINS (the
# web app's origins, which alone may frame these pages: frame-ancestors) are substituted, so nginx's own $variables in
# the config stay as they are. Without APP_ORIGINS no page may frame them.
ENV PORT=8080 \
    APP_ORIGINS="'none'" \
    NGINX_ENVSUBST_FILTER=^(PORT|APP_ORIGINS)$
COPY nginx.conf /etc/nginx/templates/default.conf.template
COPY dist/ /usr/share/nginx/html/
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -q --spider "http://127.0.0.1:${PORT}/healthz" || exit 1
