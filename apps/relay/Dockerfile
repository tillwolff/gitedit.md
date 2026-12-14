# syntax=docker/dockerfile:1
# GitEdit.md's encrypted relay (D-60): the prebuilt bundle (dist/relay.mjs) on Node, as an unprivileged user. It forwards
# TLS bytes between the web app and allow-listed git hosts, reads nothing (TLS runs in the browser) and stores nothing.
#
# The bundle is built first, outside the image; the context is this folder (only dist/ is copied, .dockerignore):
#   pnpm install
#   pnpm --filter @gitedit/relay build
#   docker build -t gitedit-relay apps/relay
#   docker run --rm -p 8080:8080 -e RELAY_ALLOWED_ORIGINS=https://app.example.com gitedit-relay
#
# Settings are environment variables (README.md "Running your own relay", src/config.ts). RELAY_ALLOWED_ORIGINS is
# required. Railway sets PORT. On SIGTERM the relay stops accepting and lets open connections finish for RELAY_DRAIN_MS
# (60 s), so give the container at least that long to stop (`docker stop -t 75`, Railway's drainingSeconds).

FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=8080 \
    WS_NO_BUFFER_UTIL=1 \
    WS_NO_UTF_8_VALIDATE=1
WORKDIR /app
COPY --chown=root:root --chmod=444 dist/relay.mjs /app/relay.mjs
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "/app/relay.mjs"]
