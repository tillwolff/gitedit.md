# @gitedit/web

GitEdit.md in the browser: the web shell around the shared app (`@gitedit/app`). It is the browser counterpart of
`apps/desktop`'s renderer entry: a Vite entry, the web app manifest, a service worker that keeps the app working
offline, and the security headers (CSP with Trusted Types) of the Docker image that serves it.

The plan for the web version is the "GitEdit.md on the web" document (13 Dec 2026): a fully client-side app with
repositories in the browser's own storage (OPFS), in-browser git over our own encrypted relay, no GitEdit account and
no AI features. This app is its shell, with the repo worker (a `HostApi` over OPFS, `src/repo/`) that the real services
will use.

## Status

- Runs the shared app on the **mock services** (the ones `pnpm dev:web` uses): nothing leaves the browser and nothing
  is stored but recovery drafts in `sessionStorage`. The real services come with git in the repo worker.
- The **repo worker** (`src/repo/`) serves the app's host API for files: repositories under `/repos/<name>` in OPFS
  open, read, write, walk and watch; app data and drafts live in IndexedDB; one tab at a time writes a repository
  (Web Locks) and the others follow over BroadcastChannel. Outside the demo the tab starts it and checks that it
  answers (`data-repo-worker` on `<html>`), but the app does not use it yet. Git, creating and cloning repositories
  answer `NOT_IMPLEMENTED`; a git program, link checks and image downloads from other sites `UNSUPPORTED`.
- Only Chromium tells the worker when a connection's `MessagePort` closes. In Firefox and Safari a connection that ends
  without `closeRepository` keeps its repositories (and the writer lock) until the tab closes, so the real services
  close their repositories before they drop a connection.
- `/demo` opens the sample repository (`acme/platform`) on its deploy guide, with no sign-in and no network: the
  website's "Try the demo" link (F48). `/demo/<name>` is kept for more demos and opens the default one for now.
- **What the web app tells people** (the "Web App" boards): the demo's banner with "Start over" and "Open your own
  repository" (WebEditorDemo), "Reload to update" once a new version waits (WebEditorUpdate), the desktop app's
  invitation where the desktop has a feature the web leaves out (WebDesktopInvite: the agent button and Ctrl L, Suggest
  in Changes, links to other websites in Settings > Checks), Settings > AI (WebSettingsAI), and instead of the app a
  page for phones and tablets (WebUnsupported, the demo too) and one for browsers without Trusted Types, OPFS or
  `createWritable()` (WebUnsupportedBrowser; the demo runs there anyway). `data-support` on `<html>` says which.
- Not deployed yet: the Railway services (`web`, `web-beta`) and the deploy in the release workflows (`pnpm ship:web`,
  which builds this app with `VITE_RELAY_URL`, the channel's relay, and `VITE_CHANNEL`) are ready and switched off
  until the owner sets `WEB_DEPLOY` (docs/RELEASING.md "The web app and the relay").

## Commands

```sh
pnpm dev:webapp                         # dev server on http://127.0.0.1:5320 (no CSP, no service worker)
pnpm --filter @gitedit/web build        # production build into apps/web/dist
pnpm --filter @gitedit/web preview      # serves dist/ with nginx.conf's security headers on 5320
pnpm e2e:webapp                         # builds and previews it, then the Playwright smoke test (apps/e2e/webapp.config.ts)
pnpm vitest run --project web           # unit tests: routes, browser support, the web shell, the service worker's plan, the precache list, nginx.conf, the repo worker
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
| `index.html`, `src/main.tsx` | The entry: checks the browser (`src/support.ts`), picks the start from the path (`src/route.ts`), creates the services with the web shell, renders `App` (or `src/Unsupported.tsx`), registers the service worker in production builds. |
| `src/support.ts`, `src/Unsupported.tsx` | Whether this browser runs the app (`checkSupport`: phones and tablets never, the app only with Trusted Types, OPFS and `createWritable()`, the demo without them) and the pages shown otherwise. |
| `src/web-shell.ts` | `AppInfoService.web` (`WebShellService`): the demo banner's actions (they clear the tab's drafts) and "Reload to update". |
| `src/register-sw.ts` | Registers the worker and watches for a new version (on load, `updatefound`, and every hour): one waiting next to the running one shows "Reload to update", which posts `skip-waiting` to it; the tab that asked reloads when the new one takes over, other tabs are never reloaded behind the user's back (they show the prompt, whose button reloads them). In the demo the prompt says that reloading starts it over: the web app still runs on the mock, which keeps nothing across a reload. |
| `src/route.ts` | `/demo`, `/demo/<name>` and everything else (Welcome). The app routes with the hash, so paths stay free for the shell. |
| `src/sw.ts`, `src/sw-plan.ts` | The service worker (`/sw.js`): navigations from the network first with the cached `index.html` offline, built files from the cache first, nothing else touched. No user data in its caches. A new version waits until the page asks it to take over (`skip-waiting`) or every tab of the old one closed. |
| `precache.ts` | What the worker caches at install: the shell, our own lazily loaded screens and what they import, stylesheets, Geist and our own workers (the repo worker). Shiki's languages, MathJax, pdf.js, KaTeX fonts and WebAssembly are cached when they first load with the worker running (a part used offline must have been used once online). |
| `vite.config.ts` | Builds `sw.js` as its own entry and writes the precache list and a version into it, so each deployment changes `sw.js`; `vite preview` sends nginx.conf's headers. |
| `nginx.conf`, `Dockerfile` | The image: the CSP (the desktop renderer's policy for a web origin, Trusted Types enforced with the same policy names), HSTS and the other headers, immutable caching of found `/assets/` files, the JavaScript type for `.mjs` (pdf.js's worker), every other path answered with the app. |
| `src/repo/host.ts` | The repo worker's host: `AppHostApi` (the part of the desktop `HostApi` the app uses) over `@gitedit/platform-web`. Each connection (the page, later the workspace worker) gets its own RPC endpoint and its own events; paths inside `.git` are refused (`OUTSIDE_WORKSPACE`); the first write takes the repository's writer lock (`LOCKED` while another tab has it); every write is reported to the watches (OPFS has no watcher) and to the other tabs; listings are paged with cursors per connection. |
| `src/repo/repo.worker.ts`, `src/repo/client.ts`, `src/repo/protocol.ts` | The worker entry (OPFS root, IndexedDB, BroadcastChannel; one connection per `repo-connect` message with a `MessagePort`) and the page's side (`startRepoWorker()`: `connect()` for the page, `port()` to hand to another worker). |
| `src/repo/paths.ts`, `src/repo/cursors.ts` | Repository roots (`/repos/<name>`, names checked), repository ids (SHA-256 of the root, like the desktop's), the `.git` rule; the paged listings. |
| `public/` | Manifest, icons. |

## Layering

An app (composition root): it may import every package. The shared app stays shell-agnostic: the browser's storage
APIs are wrapped in `packages/platform-web` (PAL implementations, browser APIs only), and the host logic on top of them
(which repository, which connection, which lock) is the repo worker here, as the desktop's is `apps/desktop/src/host`.

## Requirements and decisions

NFR-07 (CSP, Trusted Types, IMPLEMENTATION 3.11; the `.git` rule), NFR-08, NFR-05 (drafts in IndexedDB), D-21 (layout),
D-22 (Docker image), F48 (the website's demo).

## TODO

- [x] Vite entry on the mock services, `/demo`
- [x] Manifest, service worker (offline after one visit), CSP with Trusted Types as HTTP headers, Docker image
- [x] Playwright smoke test under the enforced CSP (`pnpm e2e:webapp`, in `pnpm test:all`)
- [x] `packages/platform-web` (OPFS, IndexedDB app data, Web Locks, BroadcastChannel) and the repo worker `HostApi` for files
- [ ] Git in the repo worker (isomorphic-git): the rest of `AppHostApi`, creating and cloning repositories
- [ ] Real services over the repo worker; the demo repository seeded into OPFS
- [ ] Sandbox origin for Mermaid, draw.io and the Office viewer (`frame-src`)
- [x] "Reload to update", the demo banner, the desktop app's invitations, Settings > AI, the unsupported-browser and
      phone pages
- [ ] First-load budget, Firefox and WebKit in the Playwright suite
- [x] Railway services and the web deploy jobs in the beta and release workflows (`pnpm ship:web`, behind `WEB_DEPLOY`)
- [ ] Use `VITE_RELAY_URL` for the relay and add its origin to `connect-src` in `nginx.conf`
