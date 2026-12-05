# D-23: Railway runs the Docker images

Status: Accepted; the "Config as code" part is superseded by D-24, deploys on push by D-26 · Date: 2026-10-06

## Context

D-22 made Docker images the way every backend and website in `apps/` is hosted, but left open which platform runs
them. The first image, `apps/website`, is ready to deploy. Requirements touched: NFR-07 (TLS, security headers),
NFR-08 (no third-party requests from the page; the platform only serves it).

## Decision

- **Railway hosts the images.** One Railway project for GitEdit.md; each deployable app is a service built from its
  own `apps/<app>/Dockerfile`, with the repository root as build context.
- **Config as code** (superseded by D-24: Railway deprecated these files; the services are declared in
  `.railway/railway.ts` instead): each app keeps a `railway.json` next to its Dockerfile (builder `DOCKERFILE`, `dockerfilePath`,
  watch paths, health check, restart policy). The service's "Railway Config File" setting points at it; the root
  directory stays the repository root.
- **Images follow Railway's contract:** listen on `$PORT` (default 8080 when run elsewhere), declare build-time
  configuration as `ARG`s (Railway passes service variables as build args), and use no BuildKit cache mounts (Railway
  accepts only cache ids prefixed with its service id).
- Railway terminates TLS. The website sends HSTS itself, because the platform does not add it.

## Consequences

- The images stay portable: plain Dockerfiles with a `PORT` default run the same way under `docker run` or any other
  container host; only the Railway configuration (now `.railway/railway.ts`, D-24) is Railway-specific.
- Deployments follow pushes to the connected branch; the watch paths keep unrelated changes (desktop app, packages)
  from redeploying the website.
- When `apps/backend` is built, the container equivalents listed under D-22's consequences (sealing secret, request
  logging off for proxy routes, no request-body caps for pushes) must be checked against Railway's proxy limits before
  it goes live.
