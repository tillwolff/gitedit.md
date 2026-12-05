# D-22: Docker images for hosting backends and websites

Status: Accepted; how the website image is built is superseded by D-26 · Date: 2026-10-05 · Supersedes: D-15 in part
(hosting only)

## Context

D-15 (IMPLEMENTATION.md 1.1 and 3.10) defines the web backend as one Hono fetch handler with two routes (token
exchange and the same-origin git proxy) and says it **runs on Cloudflare Workers + Static Assets**, with a Docker image
and a single binary only as self-hosting options. Since then the project has a first deployable website
(`apps/website`, the landing page with the desktop downloads and the web app link) and has chosen Docker as its way of
hosting backends and websites. Requirements touched: NFR-07 (security headers, CSP), NFR-08 (no third-party requests),
FR-REPO-03 and D-14 (the token exchange runs inside the backend, wherever it is hosted).

## Decision

- **Every deployable backend and website in `apps/` ships as a Docker image**, and that image is what we host. This
  covers `apps/website` now and `apps/web` (static SPA/PWA) and `apps/backend` (the Hono handler) when they exist.
- Each app keeps its `Dockerfile` in its own folder and is built from the repository root
  (`docker build -f apps/<app>/Dockerfile .`) so it can use the workspace and the lockfile; a root `.dockerignore`
  keeps the context small. Builds are multi-stage: Node 22 + pnpm (Corepack, frozen lockfile, install scripts off)
  to build, then a small runtime image. Static sites are served by `nginxinc/nginx-unprivileged` (non-root, port 8080)
  with long-lived caching for content-hashed assets and strict security headers (CSP, `nosniff`, frame denial).
- Configuration is passed as build args (static sites, baked in at build time) or environment variables (backends,
  at run time). TLS termination and HSTS are the job of whatever runs the containers.

Relationship to D-15: this record replaces **only the hosting sentence** of D-15 ("Runs on Cloudflare Workers + Static
Assets"). The rest of D-15 stays as decided: one Hono fetch handler, the token-exchange route, the same-origin git
proxy and its checks. Hono runs on Node, so the handler is unchanged; the Docker image that D-15 described as the
self-hosting option becomes the primary deployment, and Cloudflare Workers becomes an optional target rather than
the default. The single-binary self-hosting option of D-15 is not affected. Which container platform runs the images
(and where) is not decided here; see D-23 (Railway).

## Consequences

- One hosting model for all server-side pieces; self-hosters run the same image we do, configured the way 3.10
  already describes (GHES host allow-list, client ID and secret from environment variables, Q-25).
- The Workers-specific parts of IMPLEMENTATION 3.10 (Workers Paid for CPU headroom, Workers invocation logs off,
  sealing the refresh token with a Worker key, Cloudflare as the processor in Q-22) need a container equivalent when
  `apps/backend` is built: a secret for sealing, request logging off for the proxy routes, a streaming-capable
  reverse proxy (no request-body caps, so pushes keep working; the reasons Vercel and Netlify were rejected still apply
  to whatever fronts the containers).
- We operate the runtime ourselves: base-image updates (Node, nginx) and image rebuilds become part of the release
  routine, and CI must build every image.
- Every new website or backend in `apps/` adds a `Dockerfile` (and README section on its build args and ports).
