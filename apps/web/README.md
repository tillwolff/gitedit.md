# @gitedit/web

GitEdit.md in the browser: the web shell around the shared app (`@gitedit/app`). It is the browser counterpart of
`apps/desktop`'s renderer entry: a Vite entry, the web app manifest, a service worker that keeps the app working
offline, and the security headers (CSP with Trusted Types) of the Docker image that serves it.

The plan for the web version is the "GitEdit.md on the web" document (13 Dec 2026): a fully client-side app with
repositories in the browser's own storage (OPFS), in-browser git over our own encrypted relay, no GitEdit account and
no AI features. This app is its shell, with the repo worker (a `HostApi` over OPFS and in-browser git, `src/repo/`) under
the shared app's real services.

## Status

- **Repositories you edit, commit and push (phases 2 and 3 of the web plan, D-60).** Outside the demo the app runs on the shared app's **real
  services** (`data-services="real"` on `<html>`) over the repo worker and three workers of its own (workspace,
  markdown, checks), as the desktop's renderer does. The start page (WebStart) opens a **public repository by its HTTPS
  address** (WebOpenRepo) without signing in: the repo worker clones it sparsely (the docs root's files only, a pack
  size limit; `docs/specs/web-git-parity.md`) through our relay, with TLS to the git host in WebAssembly
  (`@gitedit/tls`), into `/repos/<host>+<owner>+<name>` in OPFS. From then on it opens and reads **offline**: pages,
  tree, search, history and diffs from the local repository. A reload (also "Reload to update") reopens the tab's
  repository on the screen it showed (`src/reopen.ts`). Pages are **edited** there (written in the typing pause,
  D-36; the browser asks before a tab closes with an edit not written yet), and Changes **commits** offline; Sync and
  Publish **pull and push** online (`@gitedit/git`'s web writer: only new objects go up, pulls fetch commits and trees
  without file contents; `docs/specs/web-git-parity.md`). Branches are created, switched, published and deleted.
  The name and email for commits come from the repository's git config, else the commit form's fields (kept in this
  browser, `web.git-identity`), else the signed-in account. Branches merge in the browser with git's own merge
  (renames detected), conflicts are resolved in the Merge screen, and changes can be set aside and put back (stashes
  in git's format); a pull that merges and conflicts stops in the Merge screen, a pull that rebases and conflicts
  changes nothing and offers a merge. Not in the browser yet: signed commits. Local folders (below)
  commit but do not fetch, pull or push.
  A file the app wants (a page, an image, a diagram) that alone is over the pack limit is left out of the clone (in git,
  not on disk); the clone notes it in `.git/gitedit-left-out.json` and the page tree's footer lists those files
  (WebLeftOut, `CurrentRepository.leftOut`).
- **Safety net (NFR-05).** The browser may clear its storage (Safari after 7 days without a visit, or when the disk is
  full), so the app asks for persistent storage on the first open, and pages show "Only in this browser." while the
  branch has commits no remote has (the repo worker counts them, `gitUnpushed`), with Sync now or Publish, Download a
  copy (`repoExportZip`: the repository with its `.git` as a zip, `fflate`; git and the desktop app open it as it is) and
  Later (hidden until there are more commits). The page measures the storage (`src/storage-state.ts`:
  `navigator.storage.estimate()` once it has file storage, every minute while visible and when a repository opens) and warns when it is
  nearly full (90% of the quota used, or under 500 MB left of 2 GB or more): "Browser storage nearly full." on pages and on the start
  page (`WebShellService.storage`). In Safari outside a web app the start page says that it clears the site after 7
  days without a visit (afterwards nothing is left to explain it), and a repository in the list whose files the browser
  deleted says "No longer in this browser" with Download again. A window that gives the site no file storage at all
  (private windows of Safari and Firefox: `getDirectory()` rejects) gets NoFileStorage instead of the start page, with
  the demo, which keeps nothing.
- **Signing in (F56, D-60).** The start page's "Sign in to GitHub" and the Sign in offered by Open repository (a
  private repository, or an address that may be one) open WebSignIn: GitHub signs in with its **device flow through the
  relay** (the code shown in the page, no client secret, our servers never see the token), GitLab.com, Bitbucket,
  Azure DevOps and Codeberg with a **personal access token**, "Other server" says that it needs a relay of your own.
  Opened from Open repository, the sign-in goes back there with the address kept, and once signed in opens it.
  The tokens live only in the repo worker (`src/repo/accounts.ts`), encrypted with a non-extractable AES-GCM key in
  IndexedDB (`@gitedit/platform-web` `openSecretStore`); the page sees the login and the expiry, never a token. GitHub's
  refresh token is kept only with "Stay signed in" (then the token is renewed 5 minutes before it runs out, by one tab
  under a Web Lock); without it the sign-in ends when the 8-hour token does, or when the browser closes (`src/browser-session.ts`:
  a tab that finds the browser session new removes the sign-in saved before it, whichever tab's worker starts first;
  each worker reads the sign-ins when it starts, so a sign-in another tab makes later in the session stays).
  Signing out of the last account deletes the sign-in database,
  key included. `api.github.com` (the profile check) is
  reached directly, as it allows CORS, so it is in `connect-src`; GitLab and Codeberg tokens are checked through the
  relay, Bitbucket and Azure DevOps tokens on the first clone. Git requests to the token's host carry it as HTTP Basic
  auth; a 401 or 403 answers `AUTH_REQUIRED` (no sign-in sent) or `AUTH_FAILED` (one was). Other tabs follow sign-ins
  and sign-outs over BroadcastChannel.
- **Local folders (experimental, Chromium only; D-61, F59).** Where the browser has the folder picker, the start page
  offers "Open local folder…" (Experimental): the folder opens in place as `/local/<id>` (`src/local-folders.ts` keeps
  it in IndexedDB and asks to edit it, again after a reload; rows say "Folder on this computer"). The repo worker opens
  it only when the web engine can read it (else the reason: SHA-256, reftable, a split or sparse index, a linked
  worktree, a pack over 100 MB), read-only when the user allowed reading only, recognises a `core.autocrlf=true`
  checkout on the first status, and reports other programs' changes (`FileSystemObserver` or polling;
  `src/repo/local.ts`). Pages are edited in place; staging, commits, branches and discarding (D-61's write phase) run
  one at a time, each holding desktop git's own `.git/index.lock` (`LOCKED` while another program holds it), checking
  before every write in `.git` that the lock is still theirs and the index unchanged, and writing files back with the
  line endings git would give them. An index of version 4, a sparse checkout, a file marked skip-worktree or
  assume-unchanged or a merge another program left unfinished keep git read-only; Git LFS files are compared with their pointers and, like files another filter
  (git-crypt) changes, never staged or written; symlinks and executable files are not written where git keeps their
  mode (macOS, Linux); locks a closed tab left are removed by the next git write; hooks and signing do not run
  (`GitIdentity.notRun` for the commit form). Fetch, pull and push stay with the user's git tools.
- **Repository images** load from `/repo-asset/<repoId>/<rev|worktree>/<path>`, answered by the service worker, which
  asks the page that requested them (`src/sw-assets.ts`, `src/serve-assets.ts`); a `Range` request (video and audio
  seeking) gets the part it asks for (206). Without a service worker (the dev server, or the very first visit before it
  controls the page) they do not load.
- The **repo worker** (`src/repo/`) serves the app's host API: repositories under `/repos/<name>` in OPFS open, read,
  write, walk and watch; git reads (status, log, blobs, diffs' inputs) come from `@gitedit/git`'s web reader; app data
  and drafts live in IndexedDB; one tab at a time writes a repository (Web Locks) and the others follow over
  BroadcastChannel (`fs-changed`, `git-changed`). Status keeps a **journal** of the paths written since the last full
  walk, so it reads those files only (a folder move walks everything again). One tab at a time clones into a folder,
  and a clone that never finished (the tab closed) is not a repository and starts over the next time. A git program,
  link checks and image downloads from other sites answer `UNSUPPORTED`.
- **What the desktop app does, in the browser too (F57).** Search, page history (following a page across its renames,
  as `git log --follow`), Checks with grammar (Harper's WebAssembly loads on first use), print and export (Mermaid,
  draw.io and the Word and PowerPoint viewer run on the sandbox origin, below). **Spelling dictionaries**: English (US) ships with
  the app; the other 29 languages of the catalogue are served by the web app's own origin (`/dictionaries/<package>@<version>/`,
  with their licences; `hosted-dictionaries-build.ts` fetches and checks them at build time, so the CSP names no CDN)
  and downloaded on demand, checked against the catalogue's size and SHA-256 (again on every read) and kept in
  OPFS under `dictionaries/<lang>/`, one tab installing a language at a time (`src/repo/dictionaries.ts`). **Print and
  export** (`src/documents.ts`): Export as HTML downloads the self-contained page, Print opens the browser's print
  dialog for it in a hidden frame without scripts, and Export as PDF opens the same dialog after saying to choose Save
  as PDF (browsers write PDFs only from there). The diagram editor boots when the pointer reaches a diagram in a page
  (T26), never on idle: draw.io loads on first use (F58). Changes, Compare, merging
  and conflicts work too (F57).
- **The relay** is `wss://relay.gitedit.md` unless the build sets `VITE_RELAY_URL`; the image's CSP allows it in
  `connect-src` through `RELAY_ORIGIN` (`nginx.conf` is an envsubst template). `VITE_GITEDIT_TEST_ONLY_TLS_ROOTS` (a
  PEM) makes the TLS client trust only those roots: the Playwright suite's local git host, never a deployed build.
  `VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN` points the GitHub sign-in at that test host (device flow, `/api/user` and
  git through the relay); never set in a deployed build.
- **The sandbox origin** (`VITE_SANDBOX_ORIGIN`, `src/sandbox.ts`; apps/web-sandbox) serves the Mermaid sandbox, the
  Word and PowerPoint viewer and draw.io, which the app frames from another site, as the desktop app frames them from
  `gitedit-render://` and `gitedit-drawio://`. The image's CSP allows only that origin in `frame-src` through
  `SANDBOX_ORIGIN` ('none' by default); the sandbox lets only the app frame its pages and accepts connections only from
  the app's origins, which are built into it. `pnpm dev:webapp` builds one for the dev server and serves it on
  `http://localhost:5321` (`scripts/dev.mjs`). Without a sandbox origin (`GITEDIT_DEV_SANDBOX=off`), Word and PowerPoint files
  show their simple views, diagrams cannot be edited and Mermaid diagrams say that they cannot be shown; a channel
  build (`VITE_CHANNEL`) refuses to start without one. Browsers that give another site its own process (desktop Chrome,
  Edge and Firefox) run draw.io and Mermaid off the page's main thread, so the sandbox must stay on another registrable
  domain; draw.io still boots only when the pointer reaches a diagram (F58).
- Only Chromium tells the worker when a connection's `MessagePort` closes. In Firefox and Safari a connection that ends
  without `closeRepository` keeps its repositories (and the writer lock) until the tab closes, so the real services
  close their repositories before they drop a connection.
- `/demo` opens the sample repository (`acme/platform`) on its deploy guide, with no sign-in and no network: the
  website's "Try the demo" link (F48). It is a **real git repository**: `tools/fixture-repo` made with git at build
  time (`demo-repo.ts`, the zip `.demo/demo-platform.zip`, git-ignored, made again when the fixture or `demo-repo.ts`
  change; its `.git` is written there, one pack without deltas, so the zip is the same bytes on every machine, in every
  time zone and with any git config or version, as the reproducible build needs), unpacked by a repo worker of the
  demo's own (`src/repo/demo.ts`) into memory (`MemDir`: every load starts fresh anyway, and writing a few hundred
  files into OPFS took about 15 s in Firefox), with its settings in memory too (`createMemoryAppData`), so it edits,
  commits and branches like the app, leaves nothing in the browser and never touches the user's repositories, settings
  or folders. Remote operations answer "The demo has nowhere to sync". Where the app cannot run (no
  OPFS or Trusted Types) or the worker fails, the demo runs on the mock services instead. `/demo/<name>` is kept for
  more demos and opens the default one for now.
- **What the web app tells people** (the "Web App" boards): the demo's banner with "Start over" and "Open your own
  repository" (WebEditorDemo), "Reload to update" once a new version waits (WebEditorUpdate), the desktop app's
  invitation where the desktop has a feature the web leaves out (WebDesktopInvite: the agent button and Ctrl L, Suggest
  in Changes, links to other websites in Settings > Checks), Settings > AI (WebSettingsAI), and instead of the app a
  page for phones and tablets (WebUnsupported, the demo too) and one for browsers without Trusted Types, OPFS or
  `createWritable()` (WebUnsupportedBrowser; the demo runs there anyway). `data-support` on `<html>` says which.
- **First-load budget (F58).** Every build measures what a first visit downloads (`first-load.ts`, gzip as nginx sends
  it) and fails over budget: the start page (the entry and its static imports, their styles, Geist's Latin files and
  the repo worker) under 1,100 KB, the precache under 3,000 KB (977 and 2,769 KB in December 2026; the start page was
  2,130 KB before the change below). Precached workers may not import files that are not precached. Harper, draw.io,
  MathJax and pdf.js are never precached or on the start page (`FIRST_USE` in `precache.ts`); KaTeX is precached but
  never on the start page (`NOT_ON_START_PAGE`); a Playwright test checks a first visit. The workspace, markdown and
  checks workers start on their first use, which is when a repository opens (`src/lazy-workers.ts`; `data-workers` on
  `<html>` says `idle` or `started`), and the mock services load only for a demo that cannot run on the real ones.
- **Reproducible builds and the source of each version (F58, AGPL-3.0 section 13).** The build writes `/build.json`
  (version, commit, relay, channel; `GITEDIT_SOURCE_COMMIT` or the checkout's `HEAD`), and About and "How this works"
  link the source tree of that commit. The same commit builds the same bytes from any checkout on Linux (`pnpm
  check:web-reproducible`, in the Tests workflow, with the sandbox origin), so `pnpm verify:web <url>` can rebuild a
  deployed version and compare every file it serves, the paths browsers open (`/`, `/demo`, `/demo/<name>`, any other:
  index.html), the security headers (nginx.conf's) and Content-Type of every answer, and the sandbox origin's files and
  headers the same way (F58 review part 2). The build reads its variables by key
  (`src/env.d.ts`), so no other `VITE_*` variable of the build machine ends up in it, and names a commit only when the
  working tree is clean.
- Not deployed yet: the Railway services (`web`, `web-beta`) and the deploy in the release workflows (`pnpm ship:web`,
  which builds this app with `VITE_RELAY_URL`, the channel's relay, and `VITE_CHANNEL`) are ready and switched off
  until the owner sets `WEB_DEPLOY` (docs/RELEASING.md "The web app and the relay").

## Commands

```sh
pnpm dev:webapp                         # dev server on http://127.0.0.1:5320 (no CSP, no service worker) and its sandbox origin on http://localhost:5321
GITEDIT_DEV_SANDBOX=reuse pnpm dev:webapp  # the same, reusing the last sandbox build (=off: no sandbox, no diagrams)
pnpm --filter @gitedit/web build        # production build into apps/web/dist
pnpm --filter @gitedit/web preview      # serves dist/ with nginx.conf's security headers on 5320
pnpm e2e:webapp                         # builds and previews it with a local git host and relay, then the Playwright suite in Chromium, Firefox and WebKit (apps/e2e/webapp.config.ts; GITEDIT_WEBAPP_BROWSERS=chromium for fewer)
pnpm check:web-reproducible             # builds this commit twice, here and in a second checkout, and compares (clean working tree)
pnpm verify:web https://app.gitedit.md  # rebuilds the commit a deployed app names in /build.json and compares every file it and its sandbox origin serve, with their headers
pnpm vitest run --project web           # unit tests: routes, browser support, the web shell, the service worker's plan and assets, the precache list, nginx.conf, the repo worker and its git
```

`GITEDIT_WEBAPP_PORT` sets another dev and preview port. Docker image (the prebuilt `dist/` served by unprivileged
nginx, like the website's; D-22):

```sh
pnpm --filter @gitedit/web build
docker build -t gitedit-web apps/web
docker run --rm -p 8080:8080 gitedit-web                                     # relay: wss://relay.gitedit.md
docker run --rm -p 8080:8080 -e RELAY_ORIGIN=wss://relay.example gitedit-web  # a build with VITE_RELAY_URL=wss://relay.example
```

## How it fits together

| File | What it does |
| --- | --- |
| `index.html`, `src/main.tsx` | The entry: checks the browser (`src/support.ts`), picks the start from the path (`src/route.ts`), creates the services with the web shell (the real ones, for the demo over its own repo worker; the mock for the demo where the app cannot run, loaded only then), renders `App` (or `src/Unsupported.tsx`), asks for persistent storage once a repository opens, answers repository assets, registers the service worker in production builds. |
| `src/reopen.ts` | The tab's open repository in `sessionStorage`: on a reload (only a reload, not a link into the app) the tab opens it again before the app renders, so the app starts on the screen the URL names; one that is gone from this browser is forgotten. |
| `src/real-services.ts`, `src/lazy-workers.ts`, `src/workers/` | `startRealServices()`: the shared app's real services (`composeRealServices`, shell `web`) over the repo worker and the app's workspace, markdown and checks workers, each with a port to the repo worker, started on their first use (`deferWorkers`: stand-ins that start them at the first call and keep listeners added before); the browser's dialogs, links and clipboard; repository folders shown as their git host (`github.com/acme/platform`). |
| `src/repo-assets.ts`, `src/sw-assets.ts`, `src/serve-assets.ts` | Repository images and media (FR-MD-08): the URLs the markdown worker writes, the service worker's checks and headers (only media with their type, SVG only as an image, a CSP that runs nothing, `nosniff`), and the page reading the bytes from the repo worker. `sw-assets.ts` repeats the two constants it shares with the page (`sw.js` shares no module with it); a test checks that they match. |
| `src/support.ts`, `src/Unsupported.tsx` | Whether this browser runs the app (`checkSupport`: phones and tablets never, the app only with Trusted Types, OPFS and `createWritable()`, the demo without them; `hasFileStorage`: the window gives the site file storage) and the pages shown otherwise. |
| `src/storage-state.ts` | How full the browser's storage for the site is and whether Safari clears it after 7 days (`watchStorage`, `storageView`), for `WebShellService.storage`. |
| `src/web-shell.ts` | `AppInfoService.web` (`WebShellService`): the demo banner's actions (they clear the tab's drafts) and "Reload to update". |
| `src/register-sw.ts` | Registers the worker and watches for a new version (on load, `updatefound`, and every hour): one waiting next to the running one shows "Reload to update", which posts `skip-waiting` to it; the tab that asked reloads when the new one takes over, other tabs are never reloaded behind the user's back (they show the prompt, whose button reloads them). In the demo the prompt says that reloading starts it over: every load of the demo starts from a fresh copy. |
| `src/route.ts` | `/demo`, `/demo/<name>` and everything else (Welcome). The app routes with the hash, so paths stay free for the shell. |
| `src/sw.ts`, `src/sw-plan.ts` | The service worker (`/sw.js`): navigations from the network first with the cached `index.html` offline, built files from the cache first, `/repo-asset/` asked of the page that requested it, nothing else touched. No user data in its caches. A new version waits until the page asks it to take over (`skip-waiting`) or every tab of the old one closed. |
| `src/sandbox-offline.ts` | Frames the sandbox origin's `offline/index.html`, hidden, once per tab when a repository or the demo opens (online, production builds), so that origin registers its own service worker: Mermaid, the Office viewer and draw.io offline (apps/web-sandbox). `data-sandbox-offline` says how it went. |
| `precache.ts` | What the worker caches at install: the shell, our own lazily loaded screens and what they import, stylesheets, Geist and our own workers (the repo worker). Shiki's languages, MathJax, pdf.js, KaTeX fonts and WebAssembly are cached when they first load with the worker running (a part used offline must have been used once online); a chunk with a first-use part (`FIRST_USE`: Harper, draw.io, MathJax, pdf.js) never is, even behind a module of our own. |
| `first-load.ts` | The first-load budget (F58): the start page's and the precache's gzip sizes against `FIRST_LOAD_BUDGET`, no first-use part on a first visit and no KaTeX on the start page; the build fails otherwise and prints the sizes. |
| `vite.config.ts` | Builds `sw.js` as its own entry and writes the precache list and a version into it, so each deployment changes `sw.js`, then checks the first-load budget; writes `/build.json` and the source commit (`sourceCommit()`); builds the workers without the DOM (the desktop's `workerExportCondition`); `vite preview` sends nginx.conf's headers, with the relay of `VITE_RELAY_URL`. |
| `third-party.ts`, `licenses-header.txt` | The licence texts served under `/licenses/` (F58): `THIRD-PARTY-NOTICES.txt` from the modules of the page's and every worker's bundles (`scripts/lib/third-party.mjs`, shared with the desktop build) plus the Rust crates of the TLS client (`@gitedit/tls`), GitEdit.md's `LICENSE.txt`, `ATTRIBUTION.txt` and the dictionary's terms. The build fails on a package without a licence text. Not precached; Help / About links them. |
| `nginx.conf`, `Dockerfile` | The image: the CSP (the desktop renderer's policy for a web origin, Trusted Types enforced with the same policy names, `connect-src` the relay of `RELAY_ORIGIN`), HSTS and the other headers, immutable caching of found `/assets/` files, the JavaScript type for `.mjs` (pdf.js's worker), every other path answered with the app. |
| `src/repo/host.ts` | The repo worker's host: `AppHostApi` and `AppGitHostApi` (the parts of the desktop `HostApi` the app uses) over `@gitedit/platform-web`. Each connection (the page, the workspace and checks workers) gets its own RPC endpoint and its own events; a repository the page opened is open for the tab's other connections too; paths inside `.git` are refused (`OUTSIDE_WORKSPACE`); the first write takes the repository's writer lock (`LOCKED` while another tab has it); every write is reported to the watches (OPFS has no watcher) and to the other tabs; listings are paged with cursors per connection. |
| `src/repo/repo.worker.ts`, `src/repo/client.ts`, `src/repo/protocol.ts` | The worker entry (OPFS root, IndexedDB, BroadcastChannel, the relay's HTTP client with the TLS WebAssembly loaded on first use; one connection per `repo-connect` message with a `MessagePort`) and the page's side (`startRepoWorker()`: `connect()` for the page, `port()` to hand to another worker). |
| `src/documents.ts` | Print and export (`system.documents`, F57): Export as HTML as a download, Print in a hidden frame without scripts with the browser's print dialog, Export as PDF through that dialog (`pdf: 'print'`). |
| `src/repo/dictionaries.ts` | Spelling dictionaries (F57): the catalogue's languages downloaded from the app's own `/dictionaries/` (`hosted-dictionaries.ts`), checked against size and SHA-256, kept in OPFS (`dictionaries/<lang>/`, `meta.json` written last), one install per language across tabs (a Web Lock). |
| `src/repo/accounts.ts` | The sign-ins (`createWebAccounts`): GitHub's device flow over the relay (`@gitedit/git/hosts`), tokens for the other hosts (checked where the host has an API we can reach), "Stay signed in" and the timed renewal under a Web Lock, the encrypted secret store, `auth(url)` (Basic auth headers for git requests to the token's host) and `identity()` (the commit author of a GitHub sign-in); served to the page over its own port (`accounts-connect`). |
| `src/repo/git.ts`, `src/relay-url.ts`, `src/repo/buffer-global.ts` | Cloning (`cloneRepository`: the address checked, a sparse clone of the docs root with progress, the folder from the git host and name) and the web git capabilities (read-only ones for a host opened `readOnly`); the relay's address; the `Buffer` isomorphic-git expects in a browser (`buffer` 6). |
| `src/repo/paths.ts`, `src/repo/cursors.ts` | Repository roots (`/repos/<name>`, names checked; local folders `/local/<id>`), repository ids (SHA-256 of the root, like the desktop's), the `.git` rule; the paged listings. |
| `hosted-dictionaries-build.ts` | The build step for the spelling dictionaries: fetches the 29 downloadable languages with their licences (checked against the catalogue) into `packages/spell/vendor` and copies them to `dist/dictionaries/`; `pnpm dev:webapp` serves them from there. It also checks the built-in English (US) files, which Vite bundles from the same folder, against the catalogue before the build reads them (`ensureBundledDictionaries`, review R3-10), as the desktop build does. |
| `demo-repo.ts`, `src/repo/demo.ts` | The demo's sample repository: made with git and zipped at build time (the Vite plugin in `vite.config.ts`), and unpacked into memory by its own repo worker (`demoConfigOf` from the worker's name, `prepareDemo`, `demoLocks`; the host's `demo` option refuses remote operations). |
| `src/repo/local.ts`, `src/local-folders.ts` | The local folder mode (D-61): the worker's side (folders by id, caps, errors, git's lock files taken before a git write, what the polling watcher skips, watcher events split into the working tree's and `repo-change` kinds) and the page's (the picker, the store of picked folders, the `readwrite` permission asked before the worker inspects or opens one). |
| `public/` | Manifest, icons. |

## Layering

An app (composition root): it may import every package. The shared app stays shell-agnostic: the browser's storage
APIs are wrapped in `packages/platform-web` (PAL implementations, browser APIs only), and the host logic on top of them
(which repository, which connection, which lock) is the repo worker here, as the desktop's is `apps/desktop/src/host`.

## Requirements and decisions

NFR-07 (CSP, Trusted Types, IMPLEMENTATION 3.11; the `.git` rule; tokens only in the repo worker), NFR-08, FR-REPO-03
(sign-in), NFR-05 (drafts in IndexedDB), FR-MD-08
(repository images), FR-CHECK-13 (dictionaries), FR-MD-13 (print and export), D-21 (layout), D-22 (Docker image), D-60
(the web version), F48 (the website's demo), F57 (feature parity), T26 (the diagram editor on hover).

## TODO

- [x] Vite entry on the mock services, `/demo`
- [x] Manifest, service worker (offline after one visit), CSP with Trusted Types as HTTP headers, Docker image
- [x] Playwright smoke test under the enforced CSP (`pnpm e2e:webapp`, in `pnpm test:all`)
- [x] `packages/platform-web` (OPFS, IndexedDB app data, Web Locks, BroadcastChannel) and the repo worker `HostApi` for files
- [x] Open a public repository without signing in and read it offline (phase 2: sparse clone over the relay, git reads,
      the start page and Open repository, real services over the repo worker, repository images)
- [x] Signing in (F56a): GitHub's device flow through the relay, tokens for GitLab.com, Bitbucket, Azure DevOps and
      Codeberg, encrypted in IndexedDB and used only in the repo worker, "Stay signed in"; private repositories clone
- [x] Editing, committing, pulling and pushing in the browser, branches, the name and email for commits (phase 3; the
      Playwright gate: edit, commit offline, publish online)
- [x] Stashes, merging branches and resolving conflicts in the browser, line counts in Changes and Compare (F57)
- [x] Search, page history across renames, grammar checks, spelling dictionaries for every language (served by the web
      app itself, no CDN), print and export (F57; the Playwright test `parity.spec.ts`)
- [x] Start the diagram editor when the pointer reaches a diagram in a page (T26; never on idle in the browser, F58;
      the Playwright test `diagrams.spec.ts` edits a diagram in the browser)
- [x] The "only in this browser" banner for commits no remote has, and "Download a copy" (the repository with its
      history as a zip; NFR-05, IMPLEMENTATION 3.7)
- [x] Local folders, read-only (experimental, Chromium; D-61)
- [x] Local folders: editing and commits (`index.lock`, name and email, `readwrite` permission, line endings; D-61)
- [ ] Local folders: fetch, pull and push; Git LFS and other filtered files; symlinks and executable files on macOS
      and Linux; an index of version 4 and sparse checkouts writable
- [ ] "Other server" in WebSignIn: a self-hosted git server through a relay of your own (Continue is disabled)
- [x] Hide the write actions (new page, rename, move, duplicate, delete, unused files) in read-only repositories
- [x] Tell the user which files a clone left out because they were over the pack limit (`tooLarge`, WebLeftOut)
- [x] `Range` requests for repository video and audio in the service worker
- [x] The demo on a real git repository in the browser (in memory per load, F56b; the mock only where the app cannot run)
- [x] Sandbox origin for Mermaid, draw.io and the Office viewer (`frame-src`, apps/web-sandbox)
- [x] Mermaid, draw.io and the Office viewer in `pnpm dev:webapp` (`scripts/dev.mjs` builds and serves a sandbox origin)
- [x] Mermaid, draw.io and the Office viewer offline (the sandbox origin's service worker, registered through its
      `offline/` page once a repository or the demo opens: `src/sandbox-offline.ts`)
- [x] "Reload to update", the demo banner, the desktop app's invitations, Settings > AI, the unsupported-browser and
      phone pages
- [x] First-load budget, Firefox and WebKit in the Playwright suite (F58)
- [x] Internal security review, part 1 (F58), service worker: it caches only exact built paths (no queries), keeps
      older versions' caches while other tabs may run them, and documents never load images from the app's own origin
- [x] Internal security review, part 1 (F58), sign-in: "Stay signed in" off ends with the browser session, the last
      sign-out deletes the sign-in database, sign-out waits for a renewal in another tab, token hints name the scopes
      the check needs
- [x] Internal security review, round 3: a version whose tree has an entry with an empty name is refused (it stood
      for another file), one checkout rule for the clone and later writes, and a switch looks at a file where the
      index says none is checked out (a file marked skip-worktree or assume-unchanged keeps a local folder's git
      read-only); "Stay signed in" off also ends when two tabs open together after a restart or the clock was set back;
      remote addresses reach the page without a password, and for http(s) without the user name, and a branch whose
      remote is an address that is not one of the remotes has no upstream; a token goes only to an address every
      reader takes for the same host
- [ ] A file of the user's where the index says none is checked out although the checkout rule takes the path.
      Reachable today: a page or picture the clone leaves out because it alone is over the pack limit (the "left out"
      list) keeps a marked index entry, and the user can put a file of their own there (a smaller version under the
      same name). A switch, merge or pull that would change or remove it refuses (`DIRTY_WORKTREE`; a folder there is
      "in the way"), but the changes list does not show the file, so "commit them or undo them first" has nothing to
      act on: deleting or renaming the file is the only way out. To do: show such a file as a change in a web clone
      (the mark is the app's own there), or let an upload pick another name when the index has the path. The same
      once the checkout rule (`inWebCheckout`) takes in more kinds of files; then also check those files out in
      existing clones
- [x] Reproducible builds, `/build.json`, `pnpm verify:web`, the source of the running version in About (F58)
- [x] Third-party notices served with the web app (`/licenses/`: every package of the page's and the workers' bundles
      and the TLS client's Rust crates, `third-party.ts`; About links them) (F58)
- [x] A download first checks that the browser keeps the files it saves (`checkOpfsKeepsFiles`) and says so when it
      does not (Playwright's WebKit on Windows keeps nothing; possibly private windows) (F58)
- [x] A clear page when the browser gives the origin no file storage at all (`getDirectory()` fails, as in private
      windows of Safari and Firefox): NoFileStorage
- [x] Warn before the storage quota is reached, say that Safari clears unvisited sites, explain a repository the
      browser deleted (NFR-05)
- [x] Load KaTeX on first use: it was on the start page through the demo's mock services (F58)
- [x] Start the workspace, markdown and checks workers when a repository opens, not on the start page (F58)
- [x] Deep internal security review in dedicated subagents (browser storage, tokens, service worker caches, other
      origins, the relay; parts 1 and 2, `docs/security/web-review-brief.md`)
- [x] ~~The outside review of the release candidate~~: not planned (the owner, 2026-12-19); the public web app opens with 0.17.0 on the internal review
- [x] Review part 1, repository data: git calls and drafts checked for paths into the git folder like the file calls
      (and the git settings the app may read), the git folder's Windows and macOS spellings refused, a failed clone that
      could not be removed stays marked unfinished, branch names that would break the git config refused, pages named
      in NFD left out of the checkout, other tabs' file events checked, addresses too long for a folder name refused,
      and the "only in this browser" count includes the whole history when no remote branch is known
- [x] "Remove from this browser" on the start page (files, history, drafts and the app's data about it; refused while
      open in a tab), warning with what exists only here on every branch and the changed files, with "Download a copy";
      the sign-in dialog says that signing out keeps the repositories (review part 1, S1 and S2)
- [ ] A page whose name is in NFD only (no NFC twin) is left out of the checkout (S6) but still listed under its NFC
      name, and opening it fails: list it as left out, with its own reason
- [x] Railway services and the web deploy jobs in the beta and release workflows (`pnpm ship:web`, behind `WEB_DEPLOY`)
- [x] Use `VITE_RELAY_URL` for the relay and add its origin to `connect-src` in `nginx.conf`
