# Security review of GitEdit.md on the web: brief

Status: internal review done, no outside review (the owner, 2026-12-19) · Written: 2026-12-14 (F58) · Gates: the public relay and `WEB_DEPLOY` (docs/RELEASING.md "The web app and
the relay") · Decisions: D-60 (encrypted relay, TLS in the browser), D-46 (AGPL-3.0)

GitEdit.md on the web keeps people's repositories and git host tokens in their browser and reaches git hosts through
our own relay, with TLS running in the page so the relay sees ciphertext only. The start page promises: "GitEdit
doesn't store or have access to your files. Your git actions are encrypted, so we can't read any data that goes through
our servers." Before the public relay opens, two reviews check that promise and the code around it:

1. **A deep internal review**, once the web app's features are done (F55, F56, F57 and F59): several dedicated
   reviewers (Claude subagents), each on one area below, each reading the code of that area in full and reporting
   findings with a severity, a reproduction or a test, and a proposed fix. The maintainer asked for it on 2026-12-14,
   with the repository data stored in the browser and the traffic through our relay first.
2. **An outside review of the release candidate** by a security firm, with the internal review's findings fixed or
   recorded, using this brief.

Nothing is deployed for the public until both are done and their findings are fixed or accepted in writing.

**Update 2026-12-19:** the internal review ran in three rounds and its findings are fixed; the last of them, R3-15,
after the release, with issue #186. The owner decided not to commission an outside review, so
the public web app and relay open with 0.17.0 on the internal review alone. The questions below stay as a brief for
anyone who reviews it later.

## What is in scope

| Part | Where | What it does |
| --- | --- | --- |
| The web app | `apps/web` (shell, service worker, repo worker), `packages/app` (shared UI, `shell: 'web'`), `packages/platform-web` | Runs fully in the browser on its own origin (such as `app.gitedit.md`, the beta on another), CSP with Trusted Types as HTTP headers (`apps/web/nginx.conf`) |
| Browser storage | `packages/platform-web` (OPFS, IndexedDB, Web Locks, BroadcastChannel), `apps/web/src/repo/` | Repositories under `/repos/<host>+<owner>+<name>` in OPFS, app data and drafts in IndexedDB, one writer per repository across tabs |
| Tokens | `apps/web/src/repo/accounts.ts`, `packages/platform-web` `openSecretStore`, `@gitedit/git/hosts` (F56): GitHub's device flow through the relay, personal access tokens for GitHub, GitLab.com, Bitbucket, Azure DevOps and Codeberg | Encrypted with a non-extractable WebCrypto key in IndexedDB, used only in the repo worker; the refresh token only with "Stay signed in on this browser"; other tabs follow over BroadcastChannel |
| In-browser git | `packages/git` (web reader and writer), isomorphic-git | Sparse clone, status, commit, pull, push, merge |
| The TLS client | `packages/tls`: `rust/` (rustls 0.23 with ring and webpki-roots, wasm-bindgen), `src/` (relay protocol, TLS stream, our own HTTP/1.1 client) | Certificate checks against the Mozilla roots only; time and randomness from the browser |
| The relay | `apps/relay` (`src/relay.ts`, `addresses.ts`, `rate-limit.ts`, `config.ts`), Docker image | Forwards bytes to allow-listed hosts on port 443; DNS, address, origin, rate, byte and time checks; logs and stores nothing |
| The service worker | `apps/web/src/sw.ts`, `sw-plan.ts`, `sw-assets.ts`, `serve-assets.ts`, `register-sw.ts` | Offline shell and precache, repository images through `/repo-asset/`, "Reload to update" |
| Sandboxed content | Mermaid, draw.io and the Office viewer on a sandbox origin (F55, F57) | Rendering untrusted repository content away from the app's origin |
| Build and supply chain | `apps/web/vite.config.ts`, `first-load.ts`, `/build.json`, `pnpm verify:web`, `packages/tls/wasm` (committed build, `check:wasm`) | Reproducible builds, so what we serve can be checked against the source |

Out of scope: the desktop app (reviewed with its own releases), the website (`apps/website`) except its links into the
web app, GitHub's and the other git hosts' own security, and denial of service by volume against Railway.

## What must hold

- **Our servers never see documents or tokens.** Only ciphertext passes the relay; no request with repository content
  or a token goes to any origin of ours. The relay learns the client's IP address and the git host it connects to,
  for the length of a connection, and keeps neither.
- **The relay is not an open proxy** and not a way into its own network: allow-listed hosts and port 443 only, its own
  DNS answers only, no private, reserved or IPv4-embedding addresses, page origin checked, limits per address and
  subnet, capped bytes and time.
- **A token never leaves the repo worker in clear text** and is never readable by script on another origin, in the
  sandbox origin, in a repository's content, in a URL, a log, a crash report or the service worker's caches.
- **Repository content is untrusted.** Markdown, HTML, SVG, images, diagrams, file names, `.gitattributes`,
  `.gitmodules`, git config and refs from a cloned repository can neither run script on the app's origin nor reach
  another repository's data or a token.
- **Storage stays on the device and in its origin.** No other origin (the sandbox origin, the website, the beta) can
  read the app's OPFS, IndexedDB or caches; the demo never touches them.
- **The code we serve is the code in the repository**, built reproducibly from the commit `/build.json` names.

## Areas of the internal review (one reviewer each)

Each reviewer gets this brief, its area's files and the decisions it names, and reports: what it checked, findings
(severity, file and line, how to reproduce, a fix or a test that fails today), and what it could not check.

1. **Repository data in the browser.** OPFS layout and names (`apps/web/src/repo/paths.ts`, `packages/platform-web`),
   the `.git` rule and path checks in the repo worker's host (`host.ts`), the writer lock and BroadcastChannel messages
   (can a tab or a worker of another origin speak on them?), IndexedDB contents (drafts, app data), what a cloned
   repository's files, refs and config can do to the worker (path traversal through tree entries, symlinks, submodules,
   huge objects, zip export), storage eviction and the "unpushed work" safety net, what stays after "remove repository"
   and in the demo.
2. **Tokens and sign-in.** The device flow through the relay, personal access tokens, the WebCrypto key (non-extractable,
   where it lives, what an XSS on the app's origin could still do with it), where the token is decrypted and used, that
   it never crosses into the page, other workers, logs, error messages or `GitEditError` details, "Stay signed in", sign
   out, and redirects inside `createRelayHttp()` (can a redirect send the `Authorization` header to another host?).
3. **Script injection and the origin.** The CSP and Trusted Types policies (`nginx.conf`, the policy names), every path
   from repository content to the DOM (render output, `trustedHtml()`, file previews, SVG, the Office and PDF viewers),
   the sandbox origin for Mermaid, draw.io and the Office viewer (`frame-src`, `postMessage` checks both ways),
   `isAllowedExternalUrl()`, links that open new tabs, clipboard and drag and drop.
4. **The service worker.** What it caches (never user data: check `sw.ts` and the precache list), `/repo-asset/`
   answers (types, `nosniff`, the CSP on them, SVG only as an image, which page is asked and whether another
   client could ask for a repository's file), update and `skip-waiting` messages (who may send them), cache poisoning
   across versions, behaviour offline and on a captive portal.
5. **The relay.** `apps/relay/src` in full: the first-message parsing, host and port allow-list, DNS resolution and
   the address checks (DNS rebinding between check and connect, IPv6 forms, `RELAY_PRIVATE_HOSTS`), origin check,
   `RELAY_TRUST_PROXY` and `X-Forwarded-For`, rate limits at both levels, caps, the handshake timeout and socket cap,
   flow control (a client that never acknowledges, one that floods), proof of work, draining, denied client builds,
   what reaches stdout, and whether it could be used as a tunnel to github.com for abuse beyond our limits.
6. **The TLS client and HTTP.** `packages/tls/rust` (rustls configuration, roots, time source, randomness, ALPN, what
   happens on a bad certificate, close and truncation handling), the wasm-bindgen glue and `tls-stream.ts` (state
   machine misuse, buffers, errors), our HTTP/1.1 parser (`http1.ts`: request smuggling, header injection from a
   repository URL, chunked bodies, `Content-Length` edge cases, response size limits), the relay protocol client
   (`relay-socket.ts`).
7. **In-browser git.** isomorphic-git and our sparse layer against a hostile server: pack and object parsing, sizes
   and memory, ref names and paths, `.gitmodules`, `.gitattributes` and filters, LFS pointers, what a malicious
   repository can make a push send (can it push other repositories' data or a token?).
8. **Build, deploy and supply chain.** Reproducibility (`pnpm check:web-reproducible`, `pnpm verify:web`), the
   committed WebAssembly (`check:wasm`), dependencies on the web origin (lockfile, install scripts, the spelling
   dictionaries, fetched from npm's CDN at build time and served from the web origin), the Docker images and nginx config, `pnpm ship:web` (never a test-only TLS root,
   secrets only where needed), the workflows that deploy (D-47), and the privacy policy's description of the relay.

## Questions for the outside review

1. Can the relay be made to connect anywhere other than an allow-listed host's public address on port 443, or to carry
   anything to a host other than the one the client named? Can it be used to amplify traffic or exhaust it cheaply?
2. Does the relay, the hosting provider (Railway) or anything else of ours ever see plaintext, a token or a repository
   path? What does the relay learn about users, and is the privacy policy right about it?
3. Is the TLS client sound: rustls's configuration, the certificate checks, the time and randomness sources from the
   browser, the glue around the state machine, close handling and truncation? Is there a downgrade path?
4. Is our HTTP/1.1 client safe against a hostile server or a man in the middle that controls the relay (which still
   cannot break TLS): parsing, smuggling, redirects across hosts, header injection, memory use?
5. Can repository content run script on the app's origin, reach the token, or read another repository? Does the
   sandbox origin hold?
6. Can another origin, a browser extension aside, read or change what the app keeps in OPFS, IndexedDB or the service
   worker's caches? Is the WebCrypto design for tokens worth its cost against an XSS?
7. Can we, or someone who takes over our deploy, serve different code to some users without it being detectable with
   `pnpm verify:web`? It compares every file of the build and the security headers of `/` with one fetch from one
   place, so a server that answers some users differently is not caught. What would make that stronger (published
   hashes, a transparency log, signed builds, pinned base images)?

## How to run it

- Source: <https://github.com/tillwolff/gitedit.md>, the release candidate's commit (named in its `/build.json`).
  `pnpm install`, then `pnpm dev:webapp` (no CSP, no service worker) or `pnpm --filter @gitedit/web build && pnpm
  --filter @gitedit/web preview` (the image's headers). `apps/web/README.md` has the commands; `pnpm e2e:webapp` runs
  the browser suite against a local git host and relay with TEST-ONLY certificates (`apps/relay/test/fixtures/tls`).
- The relay: `pnpm --filter @gitedit/relay build`, `docker build -t gitedit-relay apps/relay`, settings in
  `apps/relay/README.md`. Its tests: `pnpm vitest run --project relay`; the live check against github.com and
  badssl.com: `pnpm --filter @gitedit/relay spike:live`.
- The TLS client: `packages/tls/README.md` (Rust 1.97.0, clang, wasm-bindgen-cli 0.2.130;
  `pnpm --filter @gitedit/tls check:wasm` rebuilds and compares).
- A deployed candidate can be checked with `pnpm verify:web <url>`.

## What we need back

A report with every finding (severity, affected code, reproduction, recommended fix), an answer to each question above,
and a short statement we may publish on the website next to the relay's description. Findings are fixed in pull
requests that reference the report; the maintainer decides on anything accepted as is, recorded here under "Results".

## Results

The internal review runs in two parts; findings are listed here once their fixes are merged, then the outside
review's.

**Part 1 (2026-12-14, on `develop` at 6d25c10): areas 1, 2, 4, 5 and 6**, one reviewer each. Nothing critical. Fixed
in the relay and the TLS client (F58):

- The relay forwarded any ClientHello, so a client could open an allowed host and ask the same front end (a CDN that
  serves many sites) for another site. The client's first TLS record must now be a ClientHello naming exactly the
  opened host, with no encrypted ClientHello; after a HelloRetryRequest the second ClientHello is checked the same way,
  and nothing the client sends ahead of the server's answer gets through unchecked (`apps/relay/src/client-hello.ts`).
  What the relay cannot see is the HTTP `Host` header inside the encrypted stream: a front end that serves another site
  inside a TLS session for an allowed host (domain fronting) stays possible as far as the relay goes; the large front
  ends refuse it. A question for the outside review.
- About 84 IPv4 addresses could fill all connection slots. Now: 12 open connections per address (was 24), a second
  level per IPv4 /24 (IPv6 /48 already had one), and a 16-bit proof of work for every new connection while more than
  half of the slots are in use. An unsolved challenge holds its slot for at most 10 s plus four times its average
  solving time.
- A client that went away while the relay was paused (the git host not reading) stayed connected until the idle
  timeout; the relay now pings while paused and ends the connection when the client's socket closes.
- `RELAY_PRIVATE_HOSTS` could resolve to loopback, link-local (cloud metadata) and multicast addresses; these stay
  refused now (loopback only with `RELAY_PRIVATE_LOOPBACK=1`). Public hosts: IPv6 only in global unicast.
- Behind a proxy, an unreadable `X-Forwarded-For` fell back to the proxy's address (one shared limit for everyone);
  such connections are refused now, and entries with a port are read.
- A request body over 1 MiB (a push of a larger pack) was one WebSocket message over the relay's limit. The client
  now sends at most 64 KiB per frame and encrypts in 16 KiB slices; the relay's limit is 256 KiB.
- Smaller items: drain listeners added once per pause, text frames counted towards the byte cap, acks above the
  bytes in flight refused, public names resolved as absolute (`host.`; private hosts as written, so the hosts file
  still applies), a 30 s timeout for the relay's answer and the TLS handshake together, one read at a time and
  reads after a local close cancelled, interim 1xx answers skipped, header values with control characters refused,
  error bodies read (a cut-off one keeps its status) and their connections closed, invalid redirects and URLs reported
  without echoing them.

Fixed in the web app (F58, merged with the combined pull request 145):

- **Storage in the browser (area 1).** Nothing could delete a downloaded repository from the browser, and signing out
  left private clones behind: each repository now has "Remove from this browser" on the start page (files, history,
  drafts and the app's data about it; refused while any tab has it open or writes it), which first warns about work
  that exists only in this browser (commits on any branch no remote has, changed files) and offers a copy. Git calls
  and drafts that name paths are checked like file calls (no path into `.git`, one `hasGitSegment` with git's own NTFS
  and HFS+ rules for desktop and web); a failed clone that cannot be removed stays marked unfinished; a branch name
  from the server that could break `.git/config` never reaches it; tree paths not in NFC stay out of the checkout; file
  events from other tabs must be working-tree paths; an address too long for a folder name is refused instead of
  shortened with a hash two repositories could share.
- **Service worker and repository images (area 4).** URLs with a query are no longer cached (a document could fill the
  storage with `?1`, `?2`, ...); documents never load images from the app's own origin; "Reload to update" in one tab
  keeps the caches older tabs still load from.
- **Sign-in tokens (area 2).** "Stay signed in on this browser" off now ends the sign-in when the browser closes;
  signing out of the last account deletes the sign-in database with its key; signing out waits for a token renewal in
  another tab; the GitLab and Codeberg hints name the scope the token check needs. Not changed: password managers and
  the token field (unverified; the field has `autocomplete="off"`) and links to revoke a token after sign-out (needs a
  design).

**Part 2 (2026-12-15, on `develop` at 66cd99a): areas 3, 7 and 8, and a pass over what changed since part 1**, four
reviewers. Nothing critical or high. Fixed (F58):

- **Rendering (area 3).** A link inside a Mermaid diagram (its SVG's `<a href>`) navigated the app's own tab. Links in
  diagrams are now parked when the SVG is sanitized and open as external links (https and mailto only, also with
  Enter); a `#` link, which would set the app's own hash and so open any screen or dialog, is dropped; exported files
  keep them as links.
- **Git in the browser (area 7).**
  - A merge, pull or stash apply whose conflict is on a file name in another Unicode form (NFD) than the browser's
    storage uses wrote over its NFC twin, which could hold unsaved work. The web engine now refuses such a write
    ("Finish it in the desktop app") and its file system refuses non-NFC names. Branch names not in NFC are left out
    of fetches and refused for clones and new branches.
  - The fetch for servers without protocol version 2 had no size limit; it now has the pack limit.
  - A clone takes the server's default branch only when it is a branch with a full object id.
  - Answers other than packs (capabilities, `ls-refs`, the push advertisement and report) were read whole; they stop
    at 32 MiB.
- **Build and deploy (area 8).** `pnpm verify:web` compared the built files and the headers of `/` only. It now also
  fetches `/`, `/demo`, `/demo/<name>` and an unknown path (each must be the built `index.html`), checks the security
  headers and `Content-Type` of every answer, and rebuilds and compares the sandbox origin with its headers.
  `pnpm check:web-reproducible` builds the sandbox twice too.
- **Since part 1.** Removing a repository did not count set-aside changes (stash entries), which exist only in the
  browser; the warning names them now. Drafts need no count: nothing writes them since D-36.

**Round 3 (2026-12-17, on `develop` at 2bb299a): a fresh pass over every area, the relay first**, one reviewer (two
runs of parallel reviewers were cut short). Nothing critical; no way found to take a token, run script in the app's
origin or reach a site off the relay's allow-list. Fixed in the relay:

- **Whose address the limits count (high, from what Railway publishes; to confirm on the first beta deployment).** The
  relay took the client's address from the last `X-Forwarded-For` entry. Railway's documentation names `X-Real-IP` as
  the header with the client's address and does not mention `X-Forwarded-For`; its staff say in their help forum that
  `X-Forwarded-For` may get a hop of Railway's own, whose address every client would then share: 12 open connections
  and 120 new ones a minute for everybody. The relay now reads a named header (`RELAY_CLIENT_ADDRESS_HEADER`,
  `x-real-ip` on Railway) that must be there once and hold exactly one address; the last `X-Forwarded-For` entry stays
  for proxies that append (`RELAY_TRUST_PROXY`), and the two cannot be set together. That Railway overwrites an
  `X-Real-IP` the client sends is also only said in that forum, and nothing here could test it. Check on beta, with
  a script: 13 connections from one machine (the 13th refused), also when each sends its own `X-Real-IP`,
  `CF-Connecting-IP` and `X-Forwarded-For`, while a second network still gets in. If the header held a proxy's
  address, everybody would share one limit and the hourly byte budget below would lock all of them out together. A
  missing header refuses every connection, and `pnpm ship:web`'s smoke test says so.
- **The end of an answer on a slow connection (medium).** When the git host had sent everything and closed, the relay
  sent its close frame and cut the socket 5 s later; what the client had not received by then (up to the 1 MiB window)
  was lost, so below about 1.7 Mbit/s a clone failed on every retry. The relay now says `end` behind those bytes and
  keeps the connection, counted, until the client closes it or has acknowledged every byte, for at most the idle
  timeout from the end of the answer and whatever the client sends meanwhile (2 minutes for at most 1 MiB, so from
  about 70 kbit/s). Measured before and after on a 100 kB/s link: 521,265 of 921,649 bytes, then all of them.
- **No byte budget per client (medium).** Only the connection limits bounded what one address moves through the
  relay: 12 connections at a time of up to 2 GiB each and 2,000 new ones an hour, which is about 13 TB a day at
  150 MB/s (the limits alone allow several times that). Now 10 GiB an hour per address and 80 GiB per IPv4 /24 or
  IPv6 /48 (`RELAY_BYTES_PER_HOUR`, `RELAY_SUBNET_BYTES_PER_HOUR`); over it, each connection ends with `rate-limited`
  at its next byte and new ones are refused until the hour has passed. People behind one address share the budget.
- **A warning alert opened the ClientHello check (low).** After a warning-level alert the handshake goes on, and a
  second ClientHello after a HelloRetryRequest then passed unchecked. Warning alerts are skipped now, and after a
  fatal alert nothing more of the client's goes to the server.

Fixed in the git engine and the sign-in (round 3):

- **A tree entry with an empty name (low; needs a git host that serves such a tree, which github.com and gitlab.com
  refuse).** git refuses a tree with an empty entry name and no git program writes one; isomorphic-git reads it.
  Joined into a path it stands for another file: `docs//x.md` was left out of the checkout by the clone (index only),
  then written or deleted as `docs/x.md` by a switch or a pull, past the check for uncommitted changes, so the user's
  own uncommitted page was lost. Every walk over a tree's entries that reads a version or leads to a write (clone,
  switch, pull, merge, set-aside changes, the history and diffs) now refuses such a tree (`GIT_FAILED`,
  `empty-tree-name`), as git does; the status only reads and walks with isomorphic-git's own walker. Behind that: the
  clone and the writer ask one checkout rule (`inWebCheckout` refuses every path that is not canonical), removing a
  file skips such a path, and the file system client refuses to write, create or delete a path with an empty or `.`
  part.
- **A file where the index says none is checked out (found by the review of these fixes).** What made the empty name
  harmful was a pair of conditions: the check for uncommitted changes skipped an entry marked skip-worktree, the write
  asked only the checkout rule. Two more ways to make them disagree: in a folder of the computer, a file the user
  marked with `git update-index --skip-worktree` and changed (git refuses to overwrite it; the web app switched and
  replaced it); in a web clone, a file the user makes where the clone left one out. The second is reachable today: a
  page or picture that alone is over the pack limit is left out with a marked entry, and the user can put a smaller
  one there under the same name. What holds now, each with a test that fails when the condition is put back
  (`web-writer.test.ts`): a switch, a merge or pull, cancelling a merge and putting set-aside changes back write and
  remove by the checkout rule alone; inside the rule their checks look at the file whatever the mark says (no file,
  or the file the index has: nothing is lost), outside it they neither look nor write nor remove (a merge and
  cancelling one deleted a file there unchecked before the second review); setting changes aside goes by the mark and
  leaves the place of a marked entry alone; a folder where a file is to be deleted is "in the way". A folder of the
  computer with a file marked skip-worktree or assume-unchanged keeps git read-only, like a sparse checkout (the
  browser's git showed and staged a file marked assume-unchanged, and took the mark off every file when it wrote the
  index). Left open: in a web clone such a file is refused by a switch, merge or pull but not shown as a change, so
  the message's "commit them or undo them first" has nothing to act on and deleting or renaming the file is the way
  out; the same will hold for more files the day the checkout rule grows.
- **"Stay signed in" off, and two tabs (low).** The sign-in is meant to end with the browser. Which tab ends it was
  decided by a lock (the first tab) and by what that tab's page saw (no session cookie). When two tabs opened together
  after a restart, the first page set the cookie, the second saw it, and if the second tab's worker took the lock,
  nobody ended the sign-in. Now the page that finds the session new says when, and its tab removes every such sign-in
  saved before that moment even when it is not the first tab; the record carries the time it was saved. The first tab
  of a new session removes it without asking the clock, and a sign-in whose time has not come yet (the clock was set
  back) is removed too. The worker reads the sign-ins when it starts, not when the page first asks, so what the first
  tab ends is what was stored when it started: asked late, it took a sign-in another tab had made in the new session
  meanwhile (second review). Left as it is: the page marks the session when it loads, so a first page that is closed,
  reloaded or left before its worker has started and read the sign-ins leaves the sign-in until its 8 hours are over
  (a moment when the app comes from the service worker's cache, as long as the load on a slow first load after an
  update); a tab the browser brings back with its `sessionStorage` but without the session cookie continues the
  session; a browser set to restore its last session with its session cookies ends the sign-in only with its 8 hours;
  and clearing the cookie while the app is open ends the sign-in in every tab when the next tab opens.
  This is no barrier against somebody who uses the browser's developer tools on the same profile (the sign-in is
  stored until a tab removes it, and the cookie can be set by hand): it keeps the next person who simply opens the app
  from being signed in.
- **A token in a local folder's git settings (low).** `https://user:token@host/…` as a remote's address reached the
  page through the folder's inspection and the list of remotes, and as a branch's remote (`git push -u <address>`)
  through the branch's upstream. Remote addresses now leave the repo worker without a password, and for http(s)
  without the user name (other schemes keep it: `ssh://git@host/…`), through one function with the desktop's host
  (`withoutUrlCredentials` in `@gitedit/git/hosts`). It reads the user info as git does and as a browser does,
  whichever finds more: a backslash in the user name or password (`https://CORP\maria:password@host/…`, which the
  first version of the shared function left whole: the second review's blocker), any number of slashes after
  `http:` or `https:` including none, and helper prefixes (`hg::https://…`); its tests compare with
  `git credential fill`. A branch whose remote is an address that is not one of the remotes has no upstream, as in
  git, in the web engine and for a branch without a commit in the desktop engine. The desktop's display name of a
  folder is made from the stripped address (it was made from the raw one, so a token before a one-part path became
  the window's title), and a pull's merge message names the stripped address. Not covered: a password written with a
  bare `?` or `#` (git reads no credentials there either, and the address never worked), a token in the query
  (`?private_token=…`), and a remote whose name is itself an address (written by hand; `git remote add` refuses it).
  An address longer than 4,096 characters is not handed on at all: reading one took time that grows with the square
  of its length, minutes for a megabyte in a folder's git settings.
  This keeps the token out of what the page is handed and shows; the page itself holds the folder's handle, so script
  running in the page could still read the folder's files.
- **Two readings of one address (hardening).** `https://github.com\@gitlab.com/…` is github.com to `new URL` and
  gitlab.com to isomorphic-git, which would then send the GitHub token there. No stored address could be one (clone
  addresses are normalised), and the web engine's own requests use `new URL`. A token now goes only to an address
  that names its host as written, without `\`, spaces or control characters.

Fixed in what a repository's own files can cost, and in the build (round 3):

- **A pattern that freezes a worker (low; the repository's own files, so whoever can push to it; no data leaves).** A
  repository holds patterns in four files, and each was compiled into a regular expression that can take minutes or
  longer for one file name: `ignore` and `overrides[].files` in `.gitedit/checks.json` (the checks worker),
  `include` and `exclude` in `.gitedit/config.yml` (the workspace worker, in the desktop app as well: the page tree
  does not appear), `.gitattributes` in a folder of the computer and `.gitignore` in every web repository (the repo
  worker, which every tab of the repository shares: twelve `*?` and a new file with a 40-character name took 24 s,
  three characters more over a minute). No pattern of a repository's file is made into a regular expression any
  more; each is read into steps that are walked over the path, in time bounded by pattern length times path length:
  - `.gitattributes` and `.gitignore` are read by a matcher that follows git's `wildmatch.c` and `dir.c`
    (`packages/git/src/web/wildmatch.ts`, `path-pattern.ts`, `ignore.ts`), compared with `git check-attr` and
    `git check-ignore` over generated patterns and paths, with and without `core.ignorecase`, saved with CRLF and a
    byte order mark. This also closed differences from git that mattered: the regular expression read `(`, `)`, `+`
    and `{}` as operators, so `secret(s)/* filter=git-crypt` did not match the files git encrypts and the web app saw
    no filter and stayed writable there; a pattern in double quotes was skipped, and a line with an attribute name
    git does not take was used where git drops it whole (the lines are read as `attr.c` reads them now).
    isomorphic-git's own ignore reader is no longer run (`force` on its `add`; the engine asks its own reader, and
    refuses a path in a git folder itself).
  - Where git versions give different answers, the attributes reader says "not known" and the file is neither staged
    nor written: a pattern with `**` right after a plain start (`/secrets** filter=git-crypt`: git before late 2025,
    2.43 among them, reads "any folders" and encrypts `secrets/api.key`; git since reads a `*`), and a line that
    names a `builtin_` attribute. The first version of this fix took the newer reading alone, which hid the filter
    from the web app for every older git (second review). `.gitignore` keeps the newer reading: it lists a file
    more, never one fewer.
  - Bounds git does not have: an ignore or attributes file is read up to a megabyte, a line of `.gitignore` up to
    4,096 bytes, a run of `**/` counts once, a set is a table of bits, and a line without a wildcard is compared as
    bytes. A megabyte of `**/` in one line cost a second for every new file, 50,000 lines 43 ms each. The ignore
    reader fails open (what it does not use ignores nothing); below an attributes file over the limit every path is
    "not known".
  - The globs of `checks.json` and `config.yml` are matched by a matcher of our own too (`compileGlobs` in
    `@gitedit/platform`). The first version of this fix kept picomatch behind a list of slow shapes; two shapes the
    list let through still froze it (a glob ending in four backslashes never finished compiling; `++?` repeated
    took seconds to minutes for a file named with plus signs), and the list refused globs people write (`v*.*.*/**`):
    no list can be complete for a parser we do not control (second review's blocker). For `*`, `?`, `**`, `[]`, `{}`,
    `!` and `\` the matcher answers as picomatch did (a generated comparison over 6,000 globs holds that, and a table
    holds each deliberate difference); other punctuation stands for itself, and the file's problems say so for round
    brackets written as a group. A glob of more than 1,024 characters, and the patterns after the first 16,384
    characters of patterns in one file, only match a path written exactly like them, with a warning. picomatch only
    sees globs the app wrote itself.
- **The settings files had no size limit, and their lists none (low).** `.gitedit/checks.json` and
  `.gitedit/dictionary.txt` were read and parsed in full before every check, the checks while typing included, and
  `.gitedit/config.yml` whenever a repository opens. Each is now used up to a megabyte (a larger one is not used; for
  the checks files the app says so after a run and in Settings > Checks, measured as the file is stored, and its own
  writers refuse a change that would take a file over the limit), and the checks files are parsed again only when
  their bytes changed. Under the megabyte the lists have limits: in `checks.json` 10,000 `ignore` entries, 1,000
  `overrides` with 100 `files`, 2,000 `terminology` entries with 100 spellings of 100 characters, and at most 100
  problems and 100 notes said about the file; in `config.yml` 1,000 entries per list. The globs of a file are
  compiled once per parsed file (31,814 overrides cost 3.7 s per page before), terminology is found in one walk
  over the text without a regular expression per spelling (36,201 entries stopped the checks worker for 43 s), and
  `config.yml` is read as YAML in time that grows with the file (the library's check for a key written twice and
  the lookup of each diagnostic's line took the square of the number of keys: 7 minutes for 80,000 keys under the
  megabyte; more than 100 aliases is an error). Left open: no screen shows the diagnostics of `config.yml`, so a
  config that is not used or a list that was cut changes the page tree without a message.
- **The start of a page could hold up the page tree, and one page could stop search (low, R3-14; needs write access
  to the repository; found while fixing the settings files above).** The page tree reads the first 64 KB of every
  page when a repository opens, in the released desktop app as well, and four things there took the square of what
  one page can hold. (1) Regular expressions over one line: a front matter value or a heading with 64,000 spaces
  between two letters took 0.8 to 3.4 s (`/[ \t]+$/`, a lazy `(.*?)` before `[ \t]*$`). They are loops now that give
  what the expressions gave for every line. (2) A heading went to the Markdown parser whole to lose its markup:
  32,000 characters of `*_` in a heading took 8 s. The tree hands the parser at most 256 characters of a heading
  (and shows `…` when text was left out) and asks it about at most 32 headings of a page; in a longer heading the
  address of a link or image becomes `#` and HTML tags `<b>` first, so a README whose first heading holds badges
  keeps its title (that pass decides what is a link or a tag by the parser's own rules, and a test holds the two
  against each other for generated headings). (3) Front matter that is more
  than flat `key: value` lines went to the YAML library with its check for a key written twice, which holds every
  key against all keys before it: the 12,000 short keys that fit into 64 KB took a second per page, 30,000 keys 7 s
  in the full parse and the editor, and a `yaml` example of that size 9 s on every check of its page. Every YAML text
  of a repository is read by one reader now (`packages/markdown/src/yaml.ts`, the one written for `config.yml` above)
  that makes the check with an index per mapping and refuses a text of more than 100 aliases. The separate review of
  these fixes found three more squares in the library, which the reader now avoids: its guard against aliases that
  multiply walks the document for every alias inside an anchored value (100 aliases, inside the limit: 5 to 7 s for
  one page), so the reader makes that count itself in one walk, and refuses an alias inside the value it stands for;
  `!!omap` holds every key against all before it and `%YAML 1.1` turns merge keys on, so every text is read as plain
  YAML 1.2; and an error object for each of 32,000 doubled keys cost more than the check, so 100 are made. A second
  review found two more, both far inside the 8 KB below. A key that is itself a mapping or a sequence is printed as
  YAML text to become a property name, again for every such key inside it and with a list of every anchor before
  it: keys inside keys 300 deep (`? ? ? … a`, 600 characters) took 2 s for one page, 500 deep 17 s, a kilobyte more
  than a minute, and half a megabyte of `&a [b]: 1` lines in `config.yml` 11 s. And the library calls itself for
  every mapping or sequence inside another: thousands of levels (`[[[[…`, 2 KB) used up the stack, an exception in
  the best case and the end of the process without one in Node when a regular expression first ran that deep (shown
  with the page tree's reader in Node 22 for two such pages read one after the other; in the app the same engine
  would end the renderer process or the browser tab, which was not tried). The
  reader refuses a text with more than 64 levels of mappings and sequences inside one another (it counts them on
  the tokens, which it makes without the library's recursion, and builds no document of a deeper text) and, when
  values are made, a key of more than 4 such levels or behind more than 100 anchors. What is
  left is the library's own time, 0.5 to 11 ms per KB for the texts measured (the slowest is a key of tagged values
  inside three more keys, which the review of the R3-17 fix found; up to 17 ms per KB for a text with a mistake
  every two characters, until R3-16 below, and far more for a text with `%TAG` lines written for it, until R3-17
  below). The page tree therefore hands the reader at most 8 KB of front matter (about 50 ms for the worst such
  page found without a `%` line and 0.1 s with such lines inside their limits; about 140 ms for `k: [-,-,-,…`
  before R3-16, which the third separate review measured; lines of `key: value` are read by the tree's own scanner
  at any length), and `config.yml` stays bounded by its megabyte (up to 11 s, once per read of the file; R3-16 and
  R3-17 below). (4) Two ways one page stopped more than itself: a literal web address of
  some 16,000 characters made `parse()` throw (a regular expression built from the address, which the engine refuses
  to compile), and a page the parser throws on ended the search index's pass and the link index's pass, so search
  never found a page after it and the worker waited 30 s for the link index. The address is found by a search of
  our own now, and the indexes hold a throwing page apart, report it and do not parse the same bytes again. That
  search reads the source as the parser does, character references included: the review found that an address
  written `me&#64;example.org` had no place in the source, and that typing next to such addresses in the editor
  rewrote them with `@` (two in one paragraph were enough, on the released app as well; more than about 87 took the
  links behind them along after the first fix). The second review found that an address which stands twice in a
  text, the first time where the parser makes no link of it (`docs/me@example.org, me@example.org`), was placed at
  the first, and typing in that paragraph printed the line anew: the text that the parser split is read once as a
  whole now, and each link gets the place where it stands in it. What the parser itself takes for a whole page is
  R3-15 below.
- **A settings file of mistakes could use up the worker's memory (low, R3-16; needs write access to the
  repository; found by the last separate review of the R3-14 fix, older than it).** The `yaml` library makes an
  object for every mistake it finds, with the call stack of the place that found it, and a text can be made of
  mistakes alone: a megabyte of `k: [-,-,-,…` as `.gitedit/config.yml` was 1.5 million errors, 13 s and more than
  2 GB of memory in the workspace worker each time the repository opened (out of memory with a heap of 2 GB), and
  before R3-14 every one of them went to the window as a diagnostic. The reader makes 100 error objects and 100
  warnings for one text now. At one error more it ends the reading: the text is one empty document with the errors
  so far and one that says so (`… has more than 100 YAML errors and is not read to its end`), and a page or a
  config with such a text is refused for its first error as before. A megabyte takes 0.5 to 11 s and up to 1.1 GB
  now for the texts measured, with mistakes or without: what the library takes for a megabyte without a mistake
  (the slowest and largest text found is valid YAML: a key of tagged values inside three more keys, 8 to 11 s,
  which the library prints once for each of them; `k: [:,:,:,…]` takes 4.5 s and 0.9 GB). The same file could have a
  note said for each of a hundred thousand keys that no setting has, and a warning for each of 200,000 tags; all
  went to the window. The first 100 of each are said, and one more tells of the rest. What is said had no bound on
  its length either (found by the separate review of this fix): a message quoted a value whole, and a file may name
  one value in a hundred places with aliases, so a megabyte text as the root of 99 spaces gave 101 diagnostics of
  583 MB, and 2.5 GB at the worker's peak when they were sent to the window. A message quotes the first 80
  characters of a value now and names a list or a mapping by what it is; a line of the YAML reader and a pointer
  have at most 200 characters. Not changed: the megabyte
  itself (`MAX_CONFIG_FILE_BYTES`; a real config has a few hundred bytes, and a smaller limit would cut what is
  left in proportion), the config's own size (it keeps the value of a key that no setting has, so a value that the
  file names in a hundred places goes to the window a hundred times: 97 MB for a megabyte, bounded by the limit of
  100 aliases), and the number of documents a YAML example in a page may have, which belongs to what one
  page may cost (R3-15).
- **`%TAG` lines made a small YAML text take minutes (low, R3-17; needs write access to the repository; found by
  the separate review of the R3-16 fix, older than it).** A `%TAG` line gives a handle a prefix, and the `yaml`
  library made the text pay for such a line many times over, in four ways. (1) *A long prefix* (found by the
  review). The library makes the name of every tag written with the handle from the prefix: the whole prefix and
  what follows the handle, as a text of its own for every value. Eight characters of a file became a name as long
  as that line, with no mistake in the file. That cost memory: a megabyte `.gitedit/config.yml` with a prefix of
  16,000 characters and 129,000 tags took 11 s and 2.1 GB of heap and ended Node with a heap of 2 GB, which is what
  R3-16 was reported with, reached another way. And it cost time: the library looks each name up as a property,
  and the engine (V8 in Node 22) tells names of more than 16,383 characters apart by their length alone, so names
  of one length are compared with each other. With a third of the text as the prefix, 48 KB took 21 to 29 s, 64 KB
  one to two minutes and 96 KB seven minutes (a megabyte was not run). (2) *Many handles before a key that is a
  list or a mapping* (found while fixing the first, by reading every place where the library uses the handles).
  The library prints such a key to make a name of it, and for every tagged value in the key it looks through all
  handles and their prefixes: 3,000 `%TAG` lines before a key of 3,000 tagged values (51 KB) took 2 s, 6,000 and
  6,000 (104 KB) 9 s, and with prefixes of 1,000 characters 100 lines were enough for 40 s in a megabyte. (3)
  *Many handles before many documents* (found the same way). Every document gets its own copy of the handles in
  force, and after a `%YAML 1.1` line they stay in force for every document that follows: 3,000 `%TAG` lines
  before 3,000 documents (49 KB) took 3.5 s and 0.6 GB, 6,000 and 6,000 (98 KB) 15 s and 2.3 GB. (4) *A handle
  written out for every tag of a key* (found by the separate review of the fix for the first three, which had
  bounded the characters of the lines and not how often they are used). Where the library prints a key that is a
  list or a mapping, it writes the handle out for every tag in the key, and it asks for no form of a handle: behind
  one `%TAG` line with a handle of 1,010 characters, a megabyte `.gitedit/config.yml` of `[!,!,…]` as a key became
  a name of 533 million characters (6 to 14 s and 2.6 to 5.5 GB at the peak, the end of Node with a heap of 2 GB,
  and a key of 508 MB for the window, which gets the config); keys of 17 tags, each printed with 17,294
  characters, were told apart by their length alone and so held against each other (a config of 256 KB: one
  minute, of 512 KB: five, of a megabyte: 20 minutes); and behind the 128 lines of 8 characters that fit into
  1,024, a megabyte of tags in a key inside three more keys took 55 s. What each reached: the config is read when
  a repository opens (ways 1, 2 and 4); a page's front matter in the full parse (ways 1, 2 and 4; 64 KB of front
  matter took 4 s the second way) and in the front matter form (all four; 5 s and 1.2 GB for 64 KB the third way,
  25 s and 6.5 GB for a megabyte the fourth); a YAML example in the checks (ways 1 and 3; its values are never
  made). The page tree hands over 8 KB at most: under a tenth of a second for the first three ways, 0.3 s for the
  fourth. Two limits in the one reader now. The directives (lines that start with `%`) of one document may have
  1,024 characters together (`MAX_YAML_DIRECTIVES`; a real document has one or two, of a few dozen characters).
  And counted once for every document they are in force for and once for every tag in it, the directives of a
  text may have a million (`MAX_YAML_DIRECTIVES_IN_FORCE`; the tags are counted on the tokens, before a document
  is made of them). That count is what the library pays: a copy of the handles for every document (directives of
  1,021 characters took 7 s and 1.9 GB before a megabyte of `---` lines) and, for every tag, a name with the
  prefix and in a key the walk of all handles and the handle written out. Past either limit the text is one empty
  document with the errors up to there and one more, at the directive or the document that is one too many, so a
  config with such lines gives the defaults and a page with such front matter is refused for it. The second count
  is what the library keeps at most (a directive for every document behind it, up to the first document that
  another directive follows, and every tag, also outside a key), so a stream of more than 111,111 documents
  behind one `%YAML 1.2` line is refused although the library would drop that line at the second document, and so
  is a document with more than 111,110 tags behind such a line, or with more than 33,000 behind a `%TAG` line of
  30 characters; a text without a `%` line is not counted. Inside the limits the lines add up to 0.1 s to a text
  of any length (128 `%TAG` lines before 975 tags in a key inside three more keys: 0.1 s for 8 KB of front matter
  in the page tree, against 50 ms without the lines), and a megabyte takes what it takes without them. The
  texts of the fourth way are refused in 0.2 to 0.4 s at 64 to 128 KB and in 3 s at a megabyte (the time of the
  tokens). The reader also says the version of YAML itself now: with the library's `next`, which no caller
  passed, no handle is ever dropped. Not shown: other engines than V8 (Firefox, Safari), and whether a worker of
  the app ends at the sizes above (measured in Node with its default heap and with 2 GB). The library's uses of
  the handles were all read for this (the name of a tag, the printing of a key, the copy for a document; printing
  a whole document and copying one also walk them, and nothing in the product does either), but that nothing
  else in YAML multiplies a text is not shown, and the fourth way was missed by that reading once. The time limit
  of R3-15 below covers what is left in a page's front matter, not in the config.
- **A crafted page held the workspace worker and the editor for as long as the Markdown parser took (low, R3-15;
  needs write access to the repository; found while fixing R3-14 above; issue #186).** micromark's time for one run
  of inline text, and for some block shapes, grows with the square of its length or faster: 8,000 times `]` took
  5.4 s, 32 KB of `[a](b (` 14 s, a quote followed by 16,000 lines without `>` 6.7 s, 10,000 nested list markers did
  not end within two minutes, and `>` 20,000 times throws (out of stack). Every reader of a whole page called it: the
  search and link indexes in the workspace worker (which also answers the page tree, quick open and file reads) for
  every page when a repository opens and after every change, and on the main thread the page view, the editor, the
  titles of pages that are not in the tree (`markdownTitle`) and the AI chat's `#` sections. No list of slow shapes
  can be complete for a parser we do not control, so these readers ask a parse worker of their own now
  (`packages/app/src/workers/parseGuard.ts`, `parse.worker.ts`): one page at a time, and a page that takes longer than
  2 s plus 10 ms per KB (12 s for a megabyte; the real pages measured take about 3 ms per KB) ends the worker, which
  starts again for the next page. Two limits come with it (`packages/markdown/src/limits.ts`): 4 million characters
  and 128 levels of nesting. A page beyond one of them is refused for its bytes, remembered by their SHA-256 for every
  question about them. The indexes leave it out and name it (`PARSE_ERROR` with the refusal), and the pages after it
  are indexed all the same; moving or renaming pages says its links were not checked or updated. Read shows it as its
  text, escaped, without the markdown worker (`services/plainPage.ts`); Edit opens it in Source only, with no visual
  editor and no preview, under a banner that says why; a change on disk that makes an open page too complex is
  checked before the editor gets it; renders, diffs and merges of such a text are refused before they reach the
  markdown worker (`services/real/guardedMarkdown.ts`). The workspace worker starts its own parse worker for the
  indexes and the page edits, and the main thread one for the rest. A parse worker that does not start within 10 s
  leaves the parsing to its thread, with the limits of length and nesting but no time limit, and says so once. A
  page's front matter is parsed with the page, so the YAML reader's time on it (R3-16, R3-17) is under the same limit.
  Not covered: the checks worker parses every page for the checks without a time limit (it holds the problems list,
  not the editor or the indexes); the front matter that the main thread reads when a check rule is turned off
  (`readFrontMatter` in `services/real/checks.ts`; YAML only, bounded as R3-16 and R3-17 say); `.gitedit/config.yml`
  (YAML, up to 11 s for a megabyte in the workspace worker, R3-16); and `listPageTemplates`, which the app does not
  call.
- **The built-in English dictionary of the web build (low; needs write access to the build machine's files or its
  cache).** The web build checked the 29 served dictionaries against their pinned size and SHA-256 but bundled
  `packages/spell/vendor/en-US` as it lay there, and CI restores that folder from a cache. The build now checks these
  two files as well before it reads them, as the desktop build always did.
- **`action` and `usemap` (hardening).** The sanitizer's default list lets both through on every element without a
  look at the URL. Neither did anything (no `<form>`, no `<map>`, and the second pass removed a `javascript:` value),
  but `action="javascript:…"` no longer stays in the HTML.
- **An error nothing handled stopped the relay for good (hardening).** Node ended the process with the error's
  message in the log, and Railway restarted it at most 5 times. The relay now writes only the error's kind and stack
  frames, never its message, which can hold an address (`apps/relay/src/crash.ts`), exits, and is restarted every
  time (`restartPolicyType: 'ALWAYS'` in `.railway/railway.ts`).
- **`#/gallery` in the web app (hardening).** Every designed state on the mock services' sample data opened on the
  public origin. The web app now passes `gallery={false}`: the address leads to the start page.

Open, as a follow-up (low; does not block the beta):

- Git: a downloaded pack's trailing checksum is not verified before it is stored, and a pack file of the same name can
  be written over; there is no limit on the size objects unpack to (a small pack can inflate to a large one; the pack
  limit bounds what is downloaded, not what it expands to).
- Rendering: the Trusted Types policy for sanitized HTML passes strings through (sanitizing happens before it); all
  repositories share one sandbox origin and the Office viewer's frames are pooled (frames per repository would
  separate them); the read-only editor's link `href` (a hardening note, not checked further).
- Deploy: the Docker base images are pinned by tag, not by digest; the relay image's tags on GHCR can be moved (since
  the review, each version's digest has a signed build provenance attestation); the reproducibility check builds
  without the channel's variables and pinned toolchain versions; the relay's test certificate authority has no name constraints (test builds only).
- Storage: removing a repository does not clear the sandbox origin's storage (what draw.io keeps there is not checked
  yet); nothing checks that the sandbox origin differs from the app's own.
- Since the review: the sandbox origin has a service worker of its own (`apps/web-sandbox/src/sw.ts`), so Mermaid, the
  Office viewer and draw.io work offline. It caches only that origin's built files and draw.io's (documents reach the
  frames as messages, never as requests), keeps no request with a query except a framed page under its path, nor a path spelled with `//` or percent-encoding, its
  script may fetch only its own origin (`connect-src 'self'`), and it is registered by a page only the web app may frame
  (`/offline/`). It has not had a review of its own yet; area 4's questions apply to it too.
- The beta's deploy token can reach the production services (one Railway project). Accepted by the owner for the
  beta (2026-12-15): only the `beta` branch, which only the owner merges, can use it; separating the beta into its own
  Railway environment follows after the beta.
