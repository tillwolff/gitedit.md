# @gitedit/web

GitEdit.md in the browser: the web shell around the shared app (`@gitedit/app`). It is the browser counterpart of
`apps/desktop`'s renderer entry: a Vite entry, the web app manifest, a service worker that keeps the app working
offline, and the security headers (CSP with Trusted Types) of the Docker image that serves it.

The plan for the web version is the "GitEdit.md on the web" document (13 Dec 2026): a fully client-side app with
repositories in the browser's own storage (OPFS), in-browser git over our own encrypted relay, no GitEdit account and
no AI features. This app is its shell; `packages/platform-web` and the repo worker (a `HostApi` over OPFS) come next.

## Status

- Runs the shared app on the **mock services** (the ones `pnpm dev:web` uses): nothing leaves the browser and nothing
  is stored but recovery drafts in `sessionStorage`. The real services come with the repo worker.
- `/demo` opens the sample repository (`acme/platform`) on its deploy guide, with no sign-in and no network: the
  website's "Try the demo" link (F48). `/demo/<name>` is kept for more demos and opens the default one for now.
- Not deployed yet: the Railway services (`web`, `web-beta`) and the deploy in the release workflows (`pnpm ship:web`,
  which builds this app with `VITE_RELAY_URL`, the channel's relay, and `VITE_CHANNEL`) are ready and switched off
  until the owner sets `WEB_DEPLOY` (docs/RELEASING.md "The web app and the relay").

## Commands

```sh
pnpm dev:webapp                         # dev server on http://127.0.0.1:5320 (no CSP, no service worker)
pnpm --filter @gitedit/web build        # production build into apps/web/dist
pnpm --filter @gitedit/web preview      # serves dist/ with nginx.conf's security headers on 5320
pnpm e2e:webapp                         # builds and previews it, then the Playwright smoke test (apps/e2e/webapp.config.ts)
pnpm vitest run --project web           # unit tests: routes, the service worker's plan, the precache list, nginx.conf
```

`GITEDIT_WEBAPP_PORT` sets another dev and preview port. Docker image (the prebuilt `dist/` served by unprivileged
nginx, like the website's; D-22):

```sh
pnpm --filter @gitedit/web build
docker build -t gitedit-web apps/web
docker run --rm -p 8080:8080 gitedit-web
```

## How it fits together

| File | What it does |
| --- | --- |
| `index.html`, `src/main.tsx` | The entry: picks the start from the path (`src/route.ts`), creates the services, renders `App`, registers the service worker in production builds. |
| `src/route.ts` | `/demo`, `/demo/<name>` and everything else (Welcome). The app routes with the hash, so paths stay free for the shell. |
| `src/sw.ts`, `src/sw-plan.ts` | The service worker (`/sw.js`): navigations from the network first with the cached `index.html` offline, built files from the cache first, nothing else touched. No user data in its caches. |
| `precache.ts` | What the worker caches at install: the shell, our own lazily loaded screens and what they import, stylesheets and Geist. Shiki's languages, MathJax, pdf.js, KaTeX fonts and WebAssembly are cached when they first load with the worker running (a part used offline must have been used once online). |
| `vite.config.ts` | Builds `sw.js` as its own entry and writes the precache list and a version into it, so each deployment changes `sw.js`; `vite preview` sends nginx.conf's headers. |
| `nginx.conf`, `Dockerfile` | The image: the CSP (the desktop renderer's policy for a web origin, Trusted Types enforced with the same policy names), HSTS and the other headers, immutable caching of found `/assets/` files, the JavaScript type for `.mjs` (pdf.js's worker), every other path answered with the app. |
| `public/` | Manifest, icons. |

## Layering

An app (composition root): it may import every package. The shared app stays shell-agnostic; anything browser
specific (storage, locks, the repo worker) goes into `packages/platform-web` once it exists, not into `@gitedit/app`.

## Requirements and decisions

NFR-07 (CSP, Trusted Types, IMPLEMENTATION 3.11), NFR-08, D-21 (layout), D-22 (Docker image), F48 (the website's demo).

## TODO

- [x] Vite entry on the mock services, `/demo`
- [x] Manifest, service worker (offline after one visit), CSP with Trusted Types as HTTP headers, Docker image
- [x] Playwright smoke test under the enforced CSP (`pnpm e2e:webapp`, in `pnpm test:all`)
- [ ] `packages/platform-web` (OPFS, IndexedDB app data, Web Locks, BroadcastChannel) and the repo worker `HostApi`
- [ ] Real services over the repo worker; the demo repository seeded into OPFS
- [ ] Sandbox origin for Mermaid, draw.io and the Office viewer (`frame-src`)
- [ ] "Reload to update" prompt, first-load budget, Firefox and WebKit in the Playwright suite
- [x] Railway services and the web deploy jobs in the beta and release workflows (`pnpm ship:web`, behind `WEB_DEPLOY`)
- [ ] Use `VITE_RELAY_URL` for the relay and add its origin to `connect-src` in `nginx.conf`
