# syntax=docker/dockerfile:1
# GitEdit.md website: the prebuilt static site (dist/) served by unprivileged nginx (D-22, D-26).
#
# The site is built on the maintainer's machine, not in the image: `pnpm ship` builds it with the downloads manifest
# from the bucket, copies dist/, this file, nginx.conf and nginx/download.js into a staging folder and uploads that
# with `railway up` (D-26). To run the same image locally, build the site first; the context is this folder:
#   pnpm --filter @gitedit/website build
#   docker build -t gitedit-website apps/website
#   docker run --rm -p 8080:8080 gitedit-website
#
# Railway sets PORT; nginx listens on $PORT (default 8080).
#
# Runtime variables (optional): DOWNLOADS_BUCKET, DOWNLOADS_ENDPOINT, DOWNLOADS_REGION, DOWNLOADS_ACCESS_KEY_ID and
# DOWNLOADS_SECRET_ACCESS_KEY for /download/<platform> (D-25). Without them those links answer 503.

FROM nginxinc/nginx-unprivileged:1.29-alpine
# The image's entrypoint renders /etc/nginx/templates/*.template into conf.d at start. Only PORT is substituted, so
# nginx's own $variables in the config stay as they are.
ENV PORT=8080 \
    NGINX_ENVSUBST_FILTER=^PORT$
# njs for /download/<platform> (D-25): load the module and let the bucket variables through to it (nginx clears the
# environment of its workers except for variables named by `env`). They are runtime variables only: no ARG here.
USER root
RUN sed -i '1i load_module modules/ngx_http_js_module.so;\nenv DOWNLOADS_BUCKET;\nenv DOWNLOADS_ENDPOINT;\nenv DOWNLOADS_REGION;\nenv DOWNLOADS_ACCESS_KEY_ID;\nenv DOWNLOADS_SECRET_ACCESS_KEY;' /etc/nginx/nginx.conf
USER 101
# nginx/ holds download.js and, when `pnpm ship` staged the image, versions.json and beta-versions.json (the published
# versions of each channel, D-41: the newest is served, and each download's file name carries its version).
COPY nginx/ /etc/nginx/njs/
COPY nginx.conf /etc/nginx/templates/default.conf.template
COPY dist/ /usr/share/nginx/html/
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -q --spider "http://127.0.0.1:${PORT}/" || exit 1
