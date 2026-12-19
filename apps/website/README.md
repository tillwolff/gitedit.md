# @gitedit/website

The GitEdit.md landing page: what the product is and why (writing docs should be fun, docs matter more in the age of AI,
one shared git history for all pages), screenshots of the app, the AI features on their own page (`/ai`: the agent,
your own AI tools over MCP, your own key, and what is next for AI), what is coming soon (extensions and a marketplace),
the desktop downloads, the link to the web app and its demo, and the release notes. The app is free to
use and open source (AGPL-3.0, D-46): every footer links the source code, and the download section names the licence. Static pages (HTML, CSS and a small TypeScript module) built with Vite and shipped as a Docker image (D-22), plus the
`/download/<platform>[/<version>]` redirects into the Railway bucket that holds the installers of every version
(D-25, D-31). Deployed together with the installers by `pnpm ship` from a maintainer's machine (D-26). **Status: page,
OS detection, bundled Geist fonts, Playwright smoke test and axe check, Docker image, download redirects, Railway IaC and `pnpm ship` done; live at
https://website-production-1a7d.up.railway.app (no custom domain yet) with the Windows installer of every version
published; macOS and Linux show "Coming soon" until they are shipped from those systems; the web app is shown as
"coming soon" until `VITE_WEB_APP_URL` is set, and the demo is left out until `VITE_WEB_DEMO_URL` is set (see "Web app
and demo").**

## Rules

- Same look as the app (CONTRIBUTING "UI"): black and white. Colour only where the app uses it: the git-status
  badges and the diff lines in the illustrations (the linked-pages map and the agent mock), and the purple of AI
  changes (`--ge-ai`, the dots and bars the app puts on what the agent changed). Token values are copied from `packages/ui/src/tokens.css` under the same `--ge-*` names; the
  site does not depend on `@gitedit/ui` (its only dependencies are the two Geist font packages, at build time; it uses the root Vite).
- Light and dark follow the OS (`light-dark()`, `color-scheme: light dark`); the screenshots switch with it
  (`<picture>` with a `prefers-color-scheme: dark` source). No network fonts: Geist and Geist Mono are bundled
  (`@fontsource-variable/geist` and `geist-mono`, imported by `src/styles.css`; Vite copies their woff2 files into
  `dist/assets/`, and each subset's `unicode-range` means an English page loads only the Latin files, about 50 KB).
- No inline styles and no inline scripts (the CSP has `style-src 'self'`): everything is a class in `src/styles.css`.
- Things that are not built yet (extensions, the marketplace, the "Next for AI" items on `/ai`, macOS and Linux
  builds, the web app) are always marked "Coming soon" (a dashed pill, like an unpublished download), and their mocks are
  illustrations (`role="img"` with a label), never working controls.
- Works without JavaScript: every link is in the static markup, and the download buttons (header, hero, download
  card, release notes) lead to the download list. On every page `src/main.ts` points them straight at the visitor's
  build when it is published (from `data-published-downloads` on `<body>`), so a click starts the download; for a
  device without a build they keep leading to the list. It writes text and attributes only, so the production CSP enforces Trusted Types with no policy.
- Legal (Austria, where the maintainer lives): every footer links `/imprint`, `/privacy` and `/code-signing-policy`. The imprint names the media
  owner (name, city, contact email) and names the trademarks; the GitEdit.md mark is our own (D-44), so it credits nobody. The privacy policy describes exactly what the site and the app send where: keep it in sync (and its
  "Last updated" date) when the site or the app starts contacting another host, sets a cookie, stores something in the
  browser, adds analytics, or when the hosting, the bucket or the contact address change. The site loads nothing from
  other servers, which the CSP and `test/config.test.ts` enforce.
- Accessibility (NFR-11, WCAG 2.2 AA): phone width without horizontal scrolling; semantic landmarks, skip link,
  visible focus (2px ink outline), link texts that make sense out of context, touch targets of at least 24px, scrolling
  code blocks reachable with the keyboard (`tabindex="0"`). `pnpm e2e:website` checks every page with axe (see
  "Smoke test").
- Search engines (see "Search engines" below): every indexed page names its canonical address on https://gitedit.md
  and has Open Graph tags; no analytics, verification files or other scripts from search engines (Google Search Console
  is verified with a DNS record in Cloudflare instead).

## Structure

| Path | What it holds |
| --- | --- |
| `404.html` | the page nginx serves for unknown paths (`error_page 404`); same header, footer and stylesheet |
| `ai.html` | `/ai`: the AI features (agent, change marks and control, Agent on a selection and Suggest, diagrams, your AI tools over MCP with their setup, provider and privacy, Next for AI); linked from every header between One history and Coming soon |
| `imprint.html`, `privacy.html` | `/imprint` (media owner and contact under section 25 of the Austrian Media Act, liability, trademarks and copyright) and `/privacy` (GDPR privacy policy for the website, the downloads, the app and email); linked from every footer (see "Legal") |
| `code-signing-policy.html` | `/code-signing-policy`: the Windows code signing policy (D-52): who signs (the Certum certificate and the publisher name Windows shows), what is signed, how a release is signed and checked, team and roles, a privacy summary and how to report a problem; linked from every footer and the download section. Keep the privacy summary in sync with `/privacy` |
| `index.html` | the page: hero, why now, write, one history, review, AI (links `/ai`), coming soon, more, download; `%GITEDIT_*%` placeholders (`%GITEDIT_AVAILABILITY%` is "Windows now, macOS and Linux soon"), the `web-demo:available` / `web-demo:unavailable` and `web-app:available` / `web-app:unavailable` blocks and the download items are filled at build time |
| `release-notes.html` | `/release-notes`; the `<!-- release-notes -->` mark is replaced at build time with the versions from `docs/RELEASE_NOTES.md` (D-29), each with its downloads (D-31) |
| `src/styles.css` | all styles (token subset, layout, components) |
| `src/main.ts` | progressive enhancement on every page: reads `navigator.userAgentData` / the UA string, points the download buttons at the matching build and highlights it in the list |
| `src/platform.ts` | pure OS / architecture detection, the download ids (`DOWNLOAD_IDS`) and the recommendation (tested) |
| `src/site-urls.ts` | the URL checks of the build-time variables and `resolveWebLinks()` (the web app and its demo), shared with `pnpm ship`'s preflight (see "Web app and demo") |
| `src/release-notes.ts` | parser and HTML renderer for `docs/RELEASE_NOTES.md` (used by `vite.config.ts` and the `pnpm ship` preflight; tested) |
| `vite.config.ts` | dev/preview on **http://127.0.0.1:5319**, build to `dist/`, the build-time config (`resolveSiteConfig`, `renderIndexHtml`); `vite preview` sends nginx.conf's security headers (`nginxSecurityHeaders`) and answers unknown paths with the 404 page, as the image does |
| `public/` | favicon (`favicon.svg`, copied from `apps/desktop/build`, generated by `build/icons.mjs`) and touch icon (`apple-touch-icon.png`, the page on a black tile: iOS fills a transparent touch icon with black, D-51), and `screenshots/` (see "Screenshots"), and for search engines and link previews `robots.txt`, `sitemap.xml` and `og-image.png` (see "Search engines") |
| `test/` | Vitest (Node): platform detection, config resolution, HTML rendering, release notes, URL signing and the redirect handler; the Playwright smoke test is `apps/e2e/tests/website/` (see "Smoke test") |
| `Dockerfile`, `.dockerignore`, `nginx.conf` | the image: `nginx-unprivileged` serving the prebuilt `dist/` on `$PORT` (default 8080) |
| `nginx/download.js` | njs module for `/download/<platform>[/<version>]`: presigns a bucket URL and redirects (D-25, D-31); `/updates/v<version>/<installer>` for the desktop updater (D-35, see "Desktop updates"); the same for the beta under `/download/beta/` and `/updates/beta/` (`CHANNELS`, D-41, see "Beta"); `pnpm ship` uses its `presign()`, keys and `updateInfoFor()`; `download.d.ts` types it |

The `website` service (health check, restart policy, region, bucket references) is declared in the repository's
`.railway/railway.ts` (D-24); the `installers` bucket and the deploy are `scripts/ship.mjs` (D-26).

## Downloads

The builds come from `apps/desktop/electron-builder.yml`: one NSIS installer for Windows (x64 and arm64 in one file),
a dmg each for macOS x64 and arm64, a deb and an rpm for Linux x64. The page lists all five and highlights the one for
the visitor's device:

- Chromium reports OS and CPU architecture through User-Agent Client Hints. Firefox and Safari only have the UA
  string, which says "Intel Mac OS X" on Apple silicon and "x64" on Windows on Arm, so it is trusted for the
  architecture on Linux only. Macs default to Apple silicon unless the browser reports x64.
- Phones, tablets, ChromeOS and Linux on Arm get no recommendation; the button scrolls to the list.
- A platform without a published build says "Coming soon" instead of linking; when it is the visitor's, the hint
  under the button says so.

Each download links to `<VITE_DOWNLOAD_BASE_URL><platform>`, by default `/download/<platform>`, which serves the
newest version; the release notes page links every version's builds as `<VITE_DOWNLOAD_BASE_URL><platform>/<version>`
(D-31). nginx answers both with a 302 to a presigned URL for the installer in the private Railway bucket
`installers`, valid for five minutes (`nginx/download.js`, D-25): 404 for unknown platforms and for versions without a
build, 503 while the `DOWNLOADS_*` variables are not set (so also under `pnpm dev:website`, which has no nginx). The
footnote links the release notes page.

The bucket keeps every version: each installer lives under `v<version>/<artifactName>` (`v0.6.0/GitEdit.md-Setup.exe`,
`objectFor()`), so no upload replaces an earlier version. `pnpm ship` uploads them; nobody uploads by hand. The
redirect finds the published versions per platform, newest first, in `/etc/nginx/njs/versions.json`, which `pnpm ship`
writes into the staged image from the bucket manifest (`nginx/versions.json`). The visitor's browser saves the file
under a name with its version: the redirect signs `response-content-disposition` with `fileNameFor()`. An image built
without the versions file serves the bare `artifactName` at `/download/<platform>` and saves it under that name.

| Platform id | electron-builder output (`artifactName`) | Saved as (for 0.3.0) | Built on |
| --- | --- | --- | --- |
| `windows` | `GitEdit.md-Setup.exe` (NSIS, x64 and arm64 in one file) | `GitEdit-Installer-v0.3.0.exe` | Windows |
| `macos-arm64` | `GitEdit.md-arm64.dmg` | `GitEdit-Installer-v0.3.0-arm64.dmg` | macOS |
| `macos-x64` | `GitEdit.md-x64.dmg` | `GitEdit-Installer-v0.3.0-x64.dmg` | macOS |
| `linux-deb` | `gitedit-md_amd64.deb` (x64) | `GitEdit-Installer-v0.3.0-amd64.deb` | Linux |
| `linux-rpm` | `gitedit-md.x86_64.rpm` (x64, needs `rpmbuild`) | `GitEdit-Installer-v0.3.0-x86_64.rpm` | Linux |

Next to them, `downloads.json` records the `version`, `size` (bytes), `sha256`, `commit` and `uploadedAt` of every
upload, by version and platform: `{ "versions": { "0.6.0": { "windows": { ... } } } }` (D-26, D-31). `pnpm ship`
adds the builds of the version it ships (reading the flat manifest of before D-31 as this shape) and passes the whole
manifest to the build as `VITE_DOWNLOADS`, so the download list shows "Version 0.6.0 · 275 MB" for the newest build of
each platform and the release notes link each version's builds.

The ids are `DOWNLOAD_IDS` in `src/platform.ts`; `test/download.test.ts` checks that the page, the ids and the keys
match, and that the keys are the names electron-builder writes.

## Beta

The beta (D-41, [docs/RELEASING.md](../../docs/RELEASING.md)) is a separate app, GitEdit.md Beta, released from
the `beta` branch with versions like `0.12.0-beta.3`. The download section offers it in a Beta box under the download list
(`<!-- beta -->` in `index.html`, filled by `renderBeta()` in `vite.config.ts`): one row per published beta build with
its version and size, each linked to `/download/beta/<platform>`. Without a published beta the box is left out;
without a manifest (`pnpm dev:website`) every platform is offered, without versions. The release notes page lists
production versions only.

Everything else mirrors the production downloads, separately (`CHANNELS` in `nginx/download.js`):

| | Production | Beta |
| --- | --- | --- |
| Installer (Windows) | `GitEdit.md-Setup.exe` | `GitEdit.md-Beta-Setup.exe` (and `GitEdit.md-Beta-<arch>.dmg`, `gitedit-md-beta_amd64.deb`, `gitedit-md-beta.x86_64.rpm`) |
| Bucket key | `v0.11.0/GitEdit.md-Setup.exe` | `beta/v0.12.0-beta.3/GitEdit.md-Beta-Setup.exe` |
| Manifest in the bucket | `downloads.json` | `beta/downloads.json` (same shape) |
| Versions file in the image | `nginx/versions.json` | `nginx/beta-versions.json` |
| Visitors | `/download/<platform>[/<version>]` | `/download/beta/<platform>[/<version>]` |
| Saved as | `GitEdit-Installer-v0.11.0.exe` | `GitEdit-Beta-Installer-v0.12.0-beta.3.exe` |
| Update feed | `/updates/latest.yml`, `latest-linux.yml` | `/updates/beta.yml`, `beta-linux.yml` |
| Updater downloads | `/updates/v<version>/<installer>[.blockmap]` | `/updates/beta/v<version>/<installer>[.blockmap]` |

## Desktop updates

The installed desktop app updates itself with electron-updater (D-35), whose generic provider reads
`<website>/updates/latest.yml` (Windows) and `/updates/latest-linux.yml` (deb and rpm). The address is baked into every
installed app (`WEBSITE_URL` in `apps/desktop/src/shared/constants.ts`, the `publish` URL in
`apps/desktop/electron-builder.yml`), so `/updates/` must keep working on the Railway domain for as long as old
versions are in use.

- `pnpm ship` uploads electron-builder's update info and blockmaps next to each installer in the bucket
  (`v0.9.0/latest.yml`, `v0.9.0/GitEdit.md-Setup.exe.blockmap`), marks the builds in `downloads.json` (`updateInfo`,
  `blockmap`) and writes the newest update info of each channel into the staged site as `dist/updates/<channel>`, with
  every installer `url:` / `path:` pointing at `v<version>/<installer>` (`updateInfoFor()` in `nginx/download.js`).
- nginx answers `/updates/v<version>/<installer>[.blockmap]` with a 302 to exactly that key in the bucket (presigned,
  `updateFile()` in `nginx/download.js`), only for installers and versions in `nginx/versions.json`; anything else is
  404. electron-updater picks installers by their file extension, which `/download/<platform>/<version>` does not
  have, hence the separate route. The blockmaps of earlier versions let Windows updates download only changed blocks.
- `pnpm ship`'s smoke test checks that each feed names its newest version and that its installers download through
  `/updates/`.
- The beta reads the same `/updates/` URL with the channel `beta` (D-41): `beta.yml` / `beta-linux.yml`, pointing at
  `/updates/beta/v<version>/<installer>`. Production copies never read those, the beta never reads `latest*.yml`, so
  each app only updates within its channel. Every deploy writes the newest update info of all four feeds.
- macOS has no feed yet: electron-updater needs signed builds and a zip there (Q-03).

## Screenshots

The product screenshots in `public/screenshots/<name>-light.webp` and `<name>-dark.webp` (read, edit, history, graph,
merge, problems, and ai-chat, ai-ask, ai-commit, ai-tools on `/ai`) are real screenshots of the shared app in dev:web
with the mock services, in the states of the design boards at 1440 x 1024, once per colour scheme. The AI states are
played with dev:web's scripted provider (`?ai=edit`). Regenerate them when the app's look changes:

```sh
pnpm dev:web                              # http://127.0.0.1:5317, in one terminal
node tools/website-screenshots.mjs        # in another; GITEDIT_WEB_URL and GITEDIT_CHROMIUM override the address and the browser
node tools/website-screenshots.mjs ai-chat ai-ask   # only these
```

The edit and problems screenshots show spelling, so take them on a machine where `pnpm install` could fetch the
dictionaries. The diagram editor with the agent is an illustration on `/ai` (`.diagram`), not a screenshot, since it
needs the bundled draw.io.

The script uses Playwright from `apps/e2e` (Chromium installed once per machine) and re-encodes the PNGs as WebP in the
browser, so it needs nothing else. The images are about 80 kB each. On a phone each image is cropped to a window onto
the part that shows the point (`--focus` per image in `src/styles.css`).

## Release notes

`/release-notes` (`release-notes.html`, linked from the header of every page and the download footnote) lists what
changed in each released desktop version, newest first, the newest marked "Latest". It is built from
`docs/RELEASE_NOTES.md`, which every pull request with a user-visible change extends under `## Next` and the release
commit moves into the version (D-29, CLAUDE.md "Release notes"). `## Next` is not shown.

- Each version ends with "Download": a link per build of that version in the bucket manifest, with its size
  (`/download/<platform>/<version>`, D-31). Without a manifest (`pnpm dev:website`) there are no links.
- `src/release-notes.ts` parses a fixed subset: `## x.y.z (YYYY-MM-DD)` headings newest first, one summary paragraph,
  `### New` / `Improved` / `Fixed` / `Security` groups with `- ` items, inline `code`, **bold** and http(s) links.
  Everything else, versions out of order and invalid dates fail the build. All text is escaped, so the page stays
  script-free under the CSP.
- `pnpm dev:website` reloads the page when the file changes. nginx serves `/release-notes` from `release-notes.html`
  (`try_files $uri $uri.html`); Vite's dev and preview servers do the same.
- `test/release-notes.test.ts` also checks that the file has a section for the version in `apps/desktop/package.json`.

## Web app and demo

The web app (F1, `apps/web`) runs on its own origin, planned as https://app.gitedit.md/ (the beta on another one). The
website links it in two ways, each turned on by its own build-time variable so either can go live first:

- **Open the web version** (T22, `VITE_WEB_APP_URL`): the hero's second button and a line under the download list.
  Without it both say "Web version coming soon", and the "Desktop and web" item says the web app is coming.
- **The demo** (F48, `VITE_WEB_DEMO_URL`, such as `https://app.gitedit.md/demo`): the web app opens with a demo
  repository it brings along, kept in the browser's storage, with no sign-in, nothing to install and no network
  needed. With it the hero's second button becomes "Try GitEdit.md in your browser" (the web app is still linked under the
  download list), and the download section adds "Try the demo in your browser". Without it the page does not mention
  the demo. The web app serves `/demo` as a path (its SPA fallback), and `/demo/<name>` is reserved for more demo
  repositories.

`index.html` marks the parts with `<!-- web-demo:… -->` and `<!-- web-app:… -->` blocks; `renderIndexHtml()` keeps the
web-demo blocks first, since the hero's web-app blocks sit inside `web-demo:unavailable`. The release workflows pass
the repository variables `WEB_APP_URL` and `WEB_DEMO_URL` to the website build ([docs/RELEASING.md](../../docs/RELEASING.md)
"Repository setup"); `pnpm ship` checks both (`src/site-urls.ts`) before it uploads anything, so a mistyped one stops
the release before it is half published, and the next beta or release after setting them deploys the links. To try it locally against the
web app's dev server (once `apps/web` lands: `pnpm dev:webapp`, http://127.0.0.1:5320), put both in
`apps/website/.env.local`:

```sh
VITE_WEB_APP_URL=http://127.0.0.1:5320/
VITE_WEB_DEMO_URL=http://127.0.0.1:5320/demo
```

## Configuration (build time)

| Variable | Default | Meaning |
| --- | --- | --- |
| `VITE_DOWNLOAD_BASE_URL` | `/download/` | base of the download links (ends with `/`; `<platform>` or `<platform>/<version>` is appended) |
| `VITE_WEB_APP_URL` | empty | the web app; empty shows "Web version coming soon" instead of a link |
| `VITE_WEB_DEMO_URL` | empty | the web app's demo with a demo repository (F48); empty leaves the demo off the page |
| `VITE_DOWNLOADS` | not set | the bucket manifest (JSON, see "Downloads"; set by `pnpm ship`); not set links every platform without versions and the release notes without downloads |
| `VITE_BETA_DOWNLOADS` | not set | the beta's manifest (same shape, `x.y.z-beta.n` versions, see "Beta"; set by `pnpm ship`); not set offers every platform as a beta without versions, an empty manifest leaves the Beta box out |

URLs must be absolute `http(s)` URLs or root-relative paths (`/app/`); anything else fails the build, as does a
manifest with unknown ids, versions that are not `x.y.z` (or differ from the version they are listed under), sizes
that are not positive integers. Set them in the
environment or in `apps/website/.env.local` (git-ignored, read by `pnpm ship`'s build too). Empty values fall back
to the defaults.

Runtime variables of the container (never in the image), set on Railway as references to the bucket's variables by
`.railway/railway.ts`: `DOWNLOADS_BUCKET`, `DOWNLOADS_ENDPOINT` (`https://host`), `DOWNLOADS_REGION`,
`DOWNLOADS_ACCESS_KEY_ID`, `DOWNLOADS_SECRET_ACCESS_KEY`.

## Smoke test

`pnpm e2e:website` (T20, NFR-11; part of `pnpm test:all` and so of every release check) runs
`apps/e2e/tests/website/smoke.spec.ts` with `apps/e2e/website.config.ts`: it builds the site into `apps/e2e/out/website`
with a sample bucket manifest (Windows published, macOS and Linux not) and serves it with `vite preview` on
a free port (`GITEDIT_WEBSITE_PORT` sets one), which sends nginx.conf's security headers, CSP and Trusted
Types included, and the 404 page for unknown paths. Every run builds afresh and never reuses a running server. In
Chromium it checks:

- every page loads with status 200 and no console error, page error, failed request or request to another server
  (a CSP violation is a console error), and an unknown path gets the 404 page with status 404;
- axe finds no WCAG 2.0 to 2.2 A or AA violation, in light and dark and at phone width (360px), where no page scrolls
  sideways; the skip link is the first tab stop and moves the keyboard into the content;
- the bundled Geist and Geist Mono fonts are used and come from `/assets/`;
- every link to the site's own pages answers 200 and every anchor, on the same page or another, has its target
  (`/download/` and `/updates/` are nginx-only and left out);
- the download buttons point at a Windows visitor's build and say "Coming soon" otherwise, and lead to the download
  list without JavaScript.

The nginx-only parts (the `/download/` and `/updates/` redirects, caching, gzip) are checked by `pnpm ship`'s smoke test
against the deployed site.

## Commands

```sh
pnpm dev:website                          # from the repo root: dev server on http://127.0.0.1:5319
pnpm --filter @gitedit/website build      # dist/
pnpm --filter @gitedit/website preview    # serve dist/ on http://127.0.0.1:5319
pnpm --filter @gitedit/website typecheck
pnpm vitest run --project website
pnpm e2e:website                          # Playwright smoke test and axe check of the built site (see "Smoke test")
VITE_WEB_APP_URL=https://app.example.org/ VITE_WEB_DEMO_URL=https://app.example.org/demo pnpm --filter @gitedit/website build
```

## Docker

The image serves the prebuilt site; its build context is this folder (D-26):

```sh
pnpm --filter @gitedit/website build
docker build -t gitedit-website apps/website
docker run -p 8080:8080 gitedit-website              # http://localhost:8080
docker run -e PORT=3000 -p 3000:3000 gitedit-website # another port, as on Railway
docker run -p 8080:8080 -e DOWNLOADS_BUCKET=… -e DOWNLOADS_ENDPOINT=https://… -e DOWNLOADS_REGION=auto \
  -e DOWNLOADS_ACCESS_KEY_ID=… -e DOWNLOADS_SECRET_ACCESS_KEY=… gitedit-website   # /download/* redirects (bare names; no versions.json)
```

`pnpm ship --dry-run` prints a staged folder with the exact upload; `docker build <that folder>` builds the image
Railway builds.

- `nginxinc/nginx-unprivileged` (non-root) with `nginx.conf` as a template: the image's entrypoint fills in `${PORT}`
  (default 8080; only `PORT` is substituted, `NGINX_ENVSUBST_FILTER`). `/assets/*` (content-hashed) is cached for a
  year as `immutable`, `/download/*` `no-store`, everything else `no-cache`; gzip; a health check; `404.html` for
  unknown paths.
- Downloads: the Dockerfile loads `ngx_http_js_module` and names the `DOWNLOADS_*` variables with `env` directives
  (nginx clears its workers' environment otherwise); `nginx.conf` imports `nginx/download.js` on the QuickJS engine
  (`js_engine qjs`; the classic njs engine rejects the module's syntax). Check changes to the module in the built
  image too: Vitest runs it under Node.
- Security headers: a strict CSP (`default-src 'none'`, only `'self'` scripts, styles, fonts and images, no inline code,
  `frame-ancestors 'none'`, Trusted Types required with no policy allowed), `nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy`, `Permissions-Policy`, COOP, CORP and HSTS (one year; browsers ignore it over plain HTTP, so local
  runs are unaffected). Keep the CSP in sync when the page gains a resource type (Vite inlining is off,
  `assetsInlineLimit: 0`, so no `data:` URIs are needed). TLS ends at the proxy in front of the container.
- `.dockerignore` admits only `dist/`, `nginx.conf`, `nginx/download.js`, `nginx/versions.json` and `nginx/beta-versions.json` (both written by `pnpm ship`);
  the Dockerfile copies `nginx/` to `/etc/nginx/njs/`.

## Deploy

`pnpm ship` from the repository root releases one channel (D-26, D-41, D-47). Releases run on GitHub Actions, which
call it in two halves: `--build-only --out <dir>` builds the installers on a Windows runner without credentials,
`--from <dir>` publishes them with the Railway token (steps 3 and 5 to 8 below; the update info and blockmaps are
recomputed from the installers first, so a code-signed installer still updates). Run whole on a maintainer's machine,
it does everything, as the fallback, but Windows installers are published only signed (D-52): on Windows a whole run is
refused, so the fallback there is the same two halves with the installers signed in between. Pushes to GitHub deploy nothing by themselves. The release process around it,
branches and versions included, is [docs/RELEASING.md](../../docs/RELEASING.md).

```sh
pnpm ship:production      # = pnpm ship --channel production, from stable (fallback; releases run on GitHub Actions, D-47)
pnpm ship:beta            # = pnpm ship --channel beta, from beta
pnpm ship:beta --dry-run  # everything that does not change Railway (plan instead of apply, no upload, no deploy, no tag)
pnpm ship:beta --skip-checks   # without the test suites
pnpm ship:beta --allow-dirty   # with uncommitted changes (deployed as they are, not tagged)
pnpm ship:beta --any-branch    # from another branch than the channel's
```

1. Preflight: the Railway CLI is installed, logged in and linked; the version: production's from
   `apps/desktop/package.json`, which `docs/RELEASE_NOTES.md` must have a section for (D-29; warns when `## Next`
   still has entries), the beta's from `--version` or the next beta after the published ones; neither older than the newest published version of the channel; the branch matches the channel and the
   working tree is clean (a dry run only warns).
2. Checks: every suite of `pnpm test:all` (`format:check`, `typecheck`, `lint`, `test`, `e2e`, the `@gitedit/ui` and
   `@gitedit/editor` Playwright suites, the website's smoke test `e2e:website`), unless they all passed on this commit with a clean working tree.
3. Railway project: first the `installers` bucket (region `ams`), created with `railway bucket create` when it is
   missing; then `railway config plan` on `.railway/railway.ts` and `railway config apply` when it shows changes. A
   plan with destructive changes stops the deploy; apply those yourself after reviewing them. The IaC engine of CLI
   5.63 creates buckets without deploying them into the environment, so `railway.ts` declares only the service, as
   the named partial `gitedit` (it owns only what it declares and leaves the bucket alone), and references the
   bucket by name (`${{installers.BUCKET}}`, ...). Railway resolves such a reference when the variable is saved,
   hence the order; if the bucket is ever recreated, save the five `DOWNLOADS_*` variables again (`railway variable
   set`, values as in `railway.ts`), or the smoke test reports 503.
4. Installers: the channel's installers for this OS (`scripts/lib/installer.mjs`, as `pnpm build:installer`; Windows:
   the NSIS installer, for the beta GitEdit.md Beta's).
5. Bucket: uploads them under `v<version>/` (the beta's under `beta/v<version>/`) with presigned PUT URLs (credentials
   from `railway bucket credentials`, used in the process only) and adds them to the channel's manifest
   (`downloads.json`, `beta/downloads.json`); earlier versions stay.
6. Website: builds it with both manifests, stages `dist/`, `Dockerfile`, `nginx.conf`, `nginx/download.js` and the
   published versions per platform of each channel (`nginx/versions.json`, `nginx/beta-versions.json`) in a temporary
   folder, `railway up` of that folder (a few hundred KB, well under the CLI's upload limit of about 45 MB), creates the
   `*.up.railway.app` domain if the service has none and waits until the deployment is live. Both channels deploy the
   website of the branch they ship from.
7. Smoke test: the landing page shows the newest version of each platform and the newest beta, the release notes link
   every production build; the newest build of each platform downloads through `/download/<platform>` and every build
   of every version through `/download/<platform>/<version>`, the newest beta through `/download/beta/<platform>`, with
   the expected key, size and versioned file name; every update feed names its newest version.
8. Tag: `v<version>` on the shipped commit (annotated), unless the working tree had uncommitted changes.

One-time setup on a new machine: install the Railway CLI (5.42.1 or newer, e.g. `npm i -g @railway/cli` or
`scoop install railway`), `railway login`, and `railway link` in the repository root (pick the project `gitedit.md`;
for a new project, `railway init --name gitedit.md`). `pnpm ship` installs the IaC SDK (`pnpm --dir .railway install`)
when it is missing and creates the service, its variables, the bucket and the domain on the first run.

Notes:

- Windows: the IaC SDK checks the CLI version by running `$env:_`, which cannot start npm's `railway.cmd` shim;
  `pnpm ship` finds the real `railway.exe` and passes it on (`RAILWAY_CLI` overrides the lookup). Only a manual
  `railway config plan` needs `$env:_ = "$env:APPDATA\npm\node_modules\@railway\cli\bin\railway.exe"` first.
- Region: `railway.ts` puts one replica in `europe-west4-drams3a` (Amsterdam, next to the bucket), which IaC sets when
  it creates the service. For a service created another way, CLI 5.63 leaves `multiRegionConfig` out of its diff;
  `railway scale --service website eu-west=1 us-west=0` moves it once.
- macOS and Linux builds: run `pnpm ship` on those systems. Each machine publishes its own platforms; the manifest
  keeps the others.
- Later changes to Railway go into `railway.ts`; the next `pnpm ship` applies them. `railway config pull` brings
  dashboard edits back into the file. Later apps (`apps/web`, `apps/backend`) become further `service()`s there and
  further steps in `scripts/ship.mjs`.

## Search engines

Minimal SEO, kept static so the site loads nothing from other servers:

- Every indexed page has a `<link rel="canonical">` to its address on https://gitedit.md (so the Railway address is
  not indexed as a copy), a title of at most 60 characters, a description of at most 160, and Open Graph and Twitter
  card tags that repeat them with the preview image `public/og-image.png` (1200 x 630). The 404 page is `noindex`.
- `public/sitemap.xml` lists the indexed pages; `public/robots.txt` names it and keeps crawlers out of `/download/`
  and `/updates/`, which only redirect to installers in the bucket. Cloudflare prepends its managed content signals to
  robots.txt. A new page goes into the sitemap and the `INDEXED` list in `test/config.test.ts`, which checks all of this.
- Google Search Console has a Domain property for gitedit.md, verified with a TXT record in Cloudflare DNS; the sitemap
  is submitted there.

## TODO

- [x] Page: pitch, features, desktop downloads for every electron-builder target, web app link, GitHub links
- [x] OS and architecture detection with tests; works without JavaScript
- [x] Docker image (nginx-unprivileged, caching and security headers, CSP with Trusted Types)
- [x] Railway config (`$PORT`; Infrastructure as Code in `.railway/railway.ts`, D-24, replacing `railway.json`)
- [x] `/download/<platform>` redirects into the Railway bucket (njs, D-25); serve stage run locally with and without
      the bucket variables
- [x] First Railway deployment, moved to EU West
- [x] `pnpm ship` (D-26): installers built and uploaded automatically, bucket manifest, page shows versions and
      "Coming soon" for unpublished platforms, smoke test; version-free `artifactName` per target
- [ ] Custom domain (in `domains` in `railway.ts`)
- [ ] Ship the macOS and Linux builds (from a Mac and a Linux machine or VM)
- [x] Bundle Geist and Geist Mono (`@fontsource-variable/geist`, `geist-mono`; `font-src 'self'`)
- [x] Web app link and demo (T22, F48): `VITE_WEB_APP_URL` and `VITE_WEB_DEMO_URL`, passed by the release workflows
      from the repository variables `WEB_APP_URL` and `WEB_DEMO_URL`
- [ ] Set the repository variables `WEB_APP_URL` and `WEB_DEMO_URL` to the production web app's domain before the
      release that deploys it (`/privacy` describes the web app: the browser's storage, the relay, api.github.com)
- [x] Playwright smoke test and axe check (NFR-11): `pnpm e2e:website`, in `pnpm test:all`
- [x] `404.html` served by nginx for unknown paths
- [x] Release notes page built from `docs/RELEASE_NOTES.md` (D-29)
- [x] AI page (`/ai`) for the shipped AI features (D-34), with screenshots from dev:web; the home page's AI section
      links it and Coming soon keeps only what is not built
- [x] Every released version stays downloadable from the release notes page (D-31); 0.1.0 to 0.4.0 rebuilt and
      uploaded
- [x] Delete the object under the old version-free key from the bucket (`GitEdit.md-Setup.exe`, deleted 2026-10-11)
- [x] Beta channel (D-41): the Beta box, `/download/beta/<platform>`, the beta's update feed and bucket folder, `pnpm ship --channel beta`
- [ ] First beta release (`pnpm ship:beta`), then the Beta box checked on the live site
- [x] Social preview image (`og:image`)
- [x] Minimal SEO: canonical addresses, Open Graph tags and preview image, sitemap and robots.txt (see "Search engines")
- [x] Submit the sitemap in Google Search Console once the website deploy with it is live
