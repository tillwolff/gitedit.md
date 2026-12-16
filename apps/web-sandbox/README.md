# @gitedit/web-sandbox

The web app's sandbox origin (D-60): the pages the web app (`apps/web`) frames from another site, so what they run
never shares the app's origin, storage or Trusted Types. The desktop app serves the same pages on its own schemes
(`gitedit-render://`, `gitedit-drawio://`, `packages/platform-electron`).

| Path | What | CSP (`packages/platform-electron/src/csp.ts`) |
| --- | --- | --- |
| `/mermaid/index.html` | the Mermaid sandbox (`@gitedit/render` `sandboxViteConfig`, FR-MD-04) | `buildRenderSandboxCsp`: no network, no frames |
| `/office/index.html` | the Word and PowerPoint viewer (`@gitedit/preview` `viewerViteConfig`, D-40) | `buildOfficeViewerCsp`: no network, workers or frames |
| `/drawio/` | the pinned draw.io webapp with our entry page and shim (`@gitedit/drawio`, FR-DIO-08); not under its version, so a tab of an older app keeps working after a deploy |  `buildDrawioSandboxCsp`: only its own files, `data:` and `blob:` |

Every page is framed only by the web app (`frame-ancestors`, the image's `APP_ORIGINS`), and the Mermaid sandbox and
the viewer accept a connection only from the app origins built into them (`GITEDIT_SANDBOX_APP_ORIGINS`; the build
checks that they are in, and writes them to `dist/sandbox.json`, which `pnpm ship:web` compares and nobody is served).
The pages send `Cross-Origin-Opener-Policy: same-origin`, so another site that opens one as a window cannot talk to it
through `window.opener` (draw.io's embed protocol answers its opener). Nothing else is served: `/` and every other path
are a 404, `/healthz` answers `ok`. The site stores nothing. The pages are built for the web app's browsers (`es2023`),
not only Electron's Chromium.

Keep the sandbox on another registrable domain than the web app (two generated `*.up.railway.app` names are; two
subdomains of one custom domain are not): only then do browsers that isolate sites give draw.io its own process, which
`apps/web/src/sandbox.ts` assumes for desktop Chrome, Edge and Firefox.

## Commands

```sh
GITEDIT_SANDBOX_APP_ORIGINS=http://127.0.0.1:5320 pnpm --filter @gitedit/web-sandbox build   # dist/ (fetches draw.io once)
node apps/web-sandbox/serve.mjs --port 5321 --app-origins http://127.0.0.1:5320             # dist/ with nginx.conf's headers
docker build -t gitedit-web-sandbox apps/web-sandbox                                          # after the build
docker run --rm -p 8080:8080 -e APP_ORIGINS=http://127.0.0.1:5320 gitedit-web-sandbox
```

Without `GITEDIT_SANDBOX_APP_ORIGINS` the build accepts the local web app (`http://127.0.0.1:5320`). A web app built
with `VITE_SANDBOX_ORIGIN=<this origin>` frames these pages (`apps/web/src/sandbox.ts`); its own CSP allows that origin
in `frame-src` (`SANDBOX_ORIGIN`).

`pnpm ship:web` builds it with the channel's web origin (and the custom domains in `SANDBOXES`, `.railway/railway.ts`)
and deploys it to `web-sandbox` / `web-beta-sandbox` before the web app (docs/RELEASING.md "The web app and the relay").
`pnpm e2e:webapp` builds it into `apps/e2e/out/web-sandbox` and serves it with `serve.mjs` on `localhost` next to the
app on `127.0.0.1`, so the frames are on another site, as deployed. `pnpm dev:webapp` does the same for the dev server
(apps/web `scripts/dev.mjs`: `node_modules/.cache/gitedit-dev-sandbox`, `http://localhost:5321`).

## Files

- `build.mjs`: `buildSandbox()`, `appOriginsFrom()`, `hasBuiltInOrigins()`, `SANDBOX_PATHS` (the paths
  `apps/web/src/sandbox.ts` frames; a test compares them).
- `nginx.conf`: the image's config, one location per page with that page's headers (an envsubst template: `PORT`,
  `APP_ORIGINS`).
- `serve.mjs`: a static server that sends nginx.conf's headers per location, for the Playwright suite.
- `Dockerfile`, `.dockerignore`: unprivileged nginx with `dist/`.
- `test/sandbox.test.ts`: the CSPs are the desktop's, framed only by the app; nothing else is served; the server.

## Layering

A build and serving app: Node scripts over the packages' Vite configs and the draw.io helper. Nothing imports it.

## Requirements and decisions

D-60 (the web app), D-16 (sandboxed frames), D-22 (Docker images), D-40 (the Office viewer), FR-MD-04, FR-DIO-08,
NFR-07.

## TODO

- [x] The three pages on one origin, the desktop CSPs, framed only by the web app; Railway services per channel
- [ ] A service worker, so the pages work offline after one visit like the app
- [x] `pnpm dev:webapp` with a sandbox (apps/web `scripts/dev.mjs`: built for the dev server, served on `localhost:5321`)
- [ ] draw.io's renderer on a site of its own (desktop: `gitedit-drawio://render/`), so a slow render never shares the
      editor's process
