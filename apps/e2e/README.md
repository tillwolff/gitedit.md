# @gitedit/e2e

Playwright end-to-end suites (NFR-13). **Status: the website's smoke test and axe check; dev:web suites for the shell, editing, Checks, Settings, images from
other websites, text size and responsiveness on a slow disk; Electron smoke, host, security and flow suites that walk
the designed flows in the built app on fresh `tools/fixture-repo` repositories, including Checks, Settings > Checks,
Settings > Git, Settings > AI, images from other websites and a slow disk.**

| Project | Path | What it checks |
| --- | --- | --- |
| `web` | `tests/web/shell.spec.ts` | dev:web (mock services, http://127.0.0.1:5317) boots, Welcome renders, opening the demo repository shows the page tree and Read mode, routes/overlays from the gallery render |
| `web` | `tests/web/page-edit.spec.ts` | Edit and Source: typing is written to the file by itself with exactly the typed change (no Save), Ctrl S writes at once, slash menu, raw Markdown block, one undo history across modes, Split; drafts of an earlier version (`&drafts=1`) restored into the file; a change on disk taken at once and marked, edits that overlap it replaced (undo brings them back) |
| `web` | `tests/web/checks.spec.ts` | `?problems=1` (Problems board seeded): the status bar's checks entry (Run checks menu, This page / All pages, count, "may be out of date" and Run again); the Problems panel (severity, scope and category filters, Autofix with Undo, Clear all, the Run checks split button, keyboard navigation, resizing that persists) |
| `web` | `tests/web/checks-editor.spec.ts` | Checks on the page: underlines and the hover card in Edit and Source, a fix as one undo step written to the file, "Change all N on this page", F8 / Shift F8 in Edit and Read (the panel's selected row follows), going to a problem from the panel, page tree badges, "Check this page" |
| `web` | `tests/web/remote-images.spec.ts` | "Images from other websites": with Click to load (set in Settings), Read, Edit and the Source preview request nothing from the image's website (Playwright sees every request) until a placeholder is pressed (pointer, keyboard, Enter on the selected image in Edit), "Load all images on this page", loaded images shared across the page's views, a linked image is not followed, switching the setting updates the open page both ways |
| `web` | `tests/web/text-size.spec.ts` | Settings "Text size": page text scales in Read, Edit, Source and the preview while the tree, status bar, header, pane bars, code block bars and the problem card keep their size; at 125 % and 90 %, clicks and drags land on the right characters in Edit and Source and the problem card opens under its problem (F8, F8 held down, hover); a change applies to an open page |
| `web` | `tests/web/responsiveness.spec.ts` | the editors on a slow disk (D-36, `?write-latency=4000`: each write of an open page takes 4 s) on a 70 KB page: 60 keys typed quickly in Edit and in Source show at once, with input delays (Event Timing API) like a run with a fast disk in the same test, while the write has not landed; the status bar says "Saving…" and the file gets exactly the typed text; Read right after typing shows it at once and never the page without it, and Edit has it once; Mod+S does not hold the keyboard and writes the text as it was at Mod+S; 160 change marks above and below the caret keep typing as fast as without them; nothing animates while "Saving…" shows (a running animation shows each key a frame later) |
| `web` | `tests/web/settings.spec.ts` | Settings: opened from Welcome and from the repository menu, changes applied at once (no save setting), Back, a dictionary download in the mock, the personal dictionary, guided "Open settings" opening the Git section; Git (mock): choosing a git program, an old one refused with the reason, back to the git found automatically, a chosen git that cannot be used any more; Checks: the repository files with the word count and the problems of `checks.json` (warning colour, keyboard), "Create file" |
| `web` | `tests/web/drawio-contract.spec.ts` | the contract with the bundled draw.io (T12; IMPLEMENTATION 3.9 "CI gates"): our `DrawioClient` against the real webapp on dev:web: `configure`/`init`, `load`, `autosave`, SVG and PNG exports (page selection, options, actual size), `merge`, `passThroughKeys`, `openLink`; golden normalizer checks (a no-op save of draw.io's own output writes nothing, a one-shape edit changes one line); the blank-PNG guard; the shim; no request leaves the origin or fails in any test, an image on the internet is not fetched; a tour: every shape of every sidebar library can be drawn and its image is in the webapp, the templates dialog stays off, math labels typeset. Its `UPSTREAM_GAPS` lists what the pinned draw.io itself gets wrong |
| `web` | `tests/web/diagram-focus.spec.ts` | the diagram editor keeps the keyboard while its changes are written: a label opened for typing just before a write takes the typed text after it, and copy and paste on the canvas work after a write (the hidden render instance, which renders each write's image, never takes focus) |
| `electron` | `tests/electron/smoke.spec.ts` | the built desktop app starts; renderer pings main, host, the three workers (workspace, markdown, checks) and the workspace and checks workers -> host; the checks worker loads the bundled English (US) dictionary (`github` → `GitHub`); the host checks links through Electron's `net` against a local server (HEAD then GET, a permanent redirect, a 404, no cookies sent; only the server's origin is let through, by `GITEDIT_TEST_LINK_ORIGINS`, which main drops in packaged builds) and refuses links and redirects to `localhost`, `[::1]` and this computer's own name (`notChecked: 'private-address'`, resolved with `net.resolveHost` in the real utility process; the server never sees the request) and lists the dictionaries; renderer has no `require`/`process`; the bridge exposes only `requestPort`; origin is `app://gitedit`; Trusted Types enforced |
| `web` | `tests/web/ai.spec.ts` | the AI chat on the mock services: off until a repository allows it; an edit written to the page as a marked AI edit that Ctrl Z takes back; a long conversation scrolls, a narrow window lays the chat over the page; the message box keeps its look when focused and grows; the chat as wide as dragged (D-42); Ask only reads; one model picker for every provider with the provider's mark on a model two offer; Settings › AI sign-in shows GitHub's code; answers in the chat's text size; Agent on a selection; Suggest in Changes; an AI tool's approval and the status bar entry |
| `electron` | `tests/electron/host.spec.ts` | renderer -> real host (open, write, stage, commit, log), `gitedit-asset://` containment, the built Mermaid sandbox has no network |
| `electron` | `tests/electron/flows-repo.spec.ts` | `--state clean` without config: Welcome -> Open folder -> Setup (shared docs root written) -> page tree (titles / file names, filter, Draft badges, warnings) -> Read (properties, alert, code copy, link kinds, outline, last change, Mermaid in the sandbox, KaTeX, broken diagram error) -> quick open |
| `electron` | `tests/electron/flows-edit.spec.ts` | Edit (typing, slash menu, table cell): written by itself, git diff shows only the edited lines, Ctrl+S with nothing pending writes nothing (D-36); Source mode and one undo history across modes, undo writes the bytes back; a change on disk while editing is taken at once, keeps the typed edit and is marked "Changed outside GitEdit.md"; rename and move with backlinks rewritten on disk, then undo |
| `electron` | `tests/electron/flows-recovery.spec.ts` | NFR-05 / D-36: quit or close the window right after typing, the edit is in the file and the next start (`relaunch` in `support.ts`) asks nothing; a page draft kept by an earlier version (seeded in app data) shows in "Recover unsaved changes" compared with the disk; Restore writes it into the file and opens it in Edit, Discard drops it and keeps the file |
| `electron` | `tests/electron/flows-git.spec.ts` | `--state changes`: Changes (groups, diffs, stage, commit, push to the bare remote); branch menu (fetch + pull a teammate's commit, new branch, switch with stash and back); Compare main with the branch (from the merge base; rendered and source); History (rename followed, time travel, restore, undo) |
| `electron` | `tests/electron/flows-merge.spec.ts` | `--state merge-ready`: MergeStart counts, start (work set aside), resolve both Deploy to production conflicts and Glossary with mine / theirs / both / undo / redo / edit, finish (two parents, hook), work put back, no stash |
| `electron` | `tests/electron/checks.spec.ts` | `--state clean`, the real checks (worker, host, bundled English dictionary) through `window.__gitedit.services`: "This page" on `links.md` reports exactly the manifest's broken links; "All pages" reports none elsewhere and no accented loanword (café, naïve; the bundled English dictionary folds diacritics); Autofix on a closed page is one workspace edit and the toast's Undo restores it (list out of date); a fix on a page open in Edit is one editor undo step, written to the file like any edit; "Pages changed on this branch" matches git (merge base with `main` plus the working tree) |
| `electron` | `tests/electron/settings-git.spec.ts` | Settings > Git in the built app (main's file dialog replaced): the git found automatically is shown; files that are not git, or not a usable git, are refused; a renderer cannot hand the host a program and the old `settings.gitPath` does nothing; choosing another git shows "Chosen by you" and applies at once (git keeps working in the open repository); the choice survives a restart; "Use the git found automatically" goes back |
| `electron` | `tests/electron/settings-checks.spec.ts` | `--state clean`, Settings > Checks: "Create file" saves the starter `checks.json` / `dictionary.txt` (git sees new files, Changes lists them) and main opens the real path (`shell.openPath` replaced to record it); the rows follow the files on disk (word count, `checks.json` problems, deletion); a file no app opens shows the reason under its row; the main port refuses any name but the two files (`INVALID_ARGUMENT`) |
| `electron` | `tests/electron/settings-ai.spec.ts` | Settings > AI in the built app (D-42): an API key per provider (Anthropic and OpenAI-compatible), each kept by main for its own provider while the page sees only its hint; turning GitHub Copilot on asks the host who is signed in ("Checking your GitHub Copilot sign-in…" until it answers) and offers "Sign in with GitHub…" without downloading or starting anything (no runtimes folder) |
| `electron` | `tests/electron/remote-images.spec.ts` | `--state clean` with remote images added to a page: the real pipeline holds the URL back (`data-remote-src`), and with Click to load (set in Settings) Read and Edit request nothing until a placeholder is pressed, and loading one writes nothing to the file; main's network-level backstop (B7) blocks an image the page code gives its URL by mistake and lets the host of a pressed image through, and with Load every image goes through; production CSP and Trusted Types in force, no console errors |
| `electron` | `tests/electron/download-image.spec.ts` | "Download into repo" (F15) in the built app: the image popover in Edit has the host fetch an image from a local server (let through by `GITEDIT_TEST_LINK_ORIGINS`) through Electron's `net`, following a redirect; the copy is stored as an asset of the page, the page points at it and shows it; an image on `localhost` is refused with the reason in the popover and nothing is requested |
| `electron` | `tests/electron/export.spec.ts` | Print and export (FR-MD-13), `--state clean` with a formula, a Mermaid diagram and a picture added to a page, the Save dialog replaced in main: Export as HTML… writes one file with no script and no app URL (KaTeX's fonts, the diagram's SVG in a shadow root and the picture inside it), which a plain Chromium shows; Export as PDF… gets a PDF from main's hidden window; the tree exports a folder with its contents; Print… reaches `webContents.print` (replaced); no window left behind |
| `electron` | `tests/electron/flows-diagram.spec.ts` | draw.io in the built app: the warm editor boots in the background; an Edit-mode click and an edit write only the diagram file, about 1 s later (no Save); Ctrl+S writes at once and Close writes what is pending without asking; a new diagram from the slash menu is stored as `.drawio.png` by its first write; the Read-mode viewer; multi-page writes; PNG sizes; New diagram from the tree (closed untouched it creates nothing); plain `.drawio` rendering and Convert; the diagram viewer from the tree |
| `electron` | `tests/electron/flows-diagram-disk.spec.ts` | every diagram change on disk (D-36): quitting or closing the window right after an edit loses nothing; another app's change loads at once with a note, an edit not written yet gives way, own writes are no change, deleted on disk and Put it back; a diagram draft of an earlier version (Restore writes it, Discard) |
| `electron` | `tests/electron/flows-diagram-focus.spec.ts` | the same in the built app, where the render instance runs on its own site and process and starts when the editor opens: typing a label and copy and paste keep working through writes |
| `electron` | `tests/electron/slow-disk.spec.ts` | the built app on a slow disk (the host's `GITEDIT_TEST_FS_DELAY_MS`, apps/desktop/README.md): typing into a 140 KB page while each write takes 1.5 s shows every key at once (input delays like a fast-disk launch in the same test), says "Saving…", writes exactly the typed text and marks none of it "Changed outside GitEdit.md", also when a write takes 6 s while the user types on; Read right after typing shows the typed text at once; closing the window right after typing writes the edit first (4 s writes, NFR-05); quitting during an 8 s write shows "Saving your changes…", Close anyway hides the window at once and the write still lands; the diagram editor takes changes during a write, its frame does not stall, Close returns at once and both changes land afterwards |
| `electron` | `tests/electron/window-frame.spec.ts` | no menu bar, window buttons only where the OS draws no frame; the header moves the window; Maximize, Restore down, Minimize and Close |
| `electron` | `tests/electron/security.spec.ts` | production CSP header (Trusted Types, no eval), no Node in the renderer, minimal bridge, blocked network / navigation / `window.open`, the app's own Mermaid frames cannot reach the network, the app origin or the parent |

The `live-ai` project (`tests/live-ai/`, T14) runs the built desktop app against real AI models: `diagram-ai.spec.ts`
walks the diagram AI flows (icons from `search_shapes` in XML, Mermaid, CSV, editing a closed diagram and the one open
in the editor as one undo step), each diagram tool call must succeed. It is skipped unless a provider is configured:
`GITEDIT_LIVE_ANTHROPIC_API_KEY` (model id `GITEDIT_LIVE_ANTHROPIC_MODEL`, default the app's default model) and/or
`GITEDIT_LIVE_OPENAI_API_KEY` / `GITEDIT_LIVE_OPENAI_ENDPOINT` with `GITEDIT_LIVE_OPENAI_MODEL`, and it runs only when named
(`--project=live-ai`): `pnpm e2e`, `pnpm test:all` and the release checks' Playwright runs name `web` and `electron`, so
a key in the environment never makes them call a model. Run it after every draw.io pin update; it is meant for the live AI
checks before a release too (G11).

The website (`apps/website`) has its own config, `website.config.ts` (`pnpm e2e:website`, T20): `tests/website/smoke.spec.ts`
checks the built site under nginx.conf's CSP, with axe (`@axe-core/playwright`, WCAG 2.2 AA) in light, dark and at
phone width, its fonts, links, download buttons and the pages without JavaScript; see the website README's
"Smoke test". It builds the site afresh and serves it on a free port (`GITEDIT_WEBSITE_PORT` sets one) and is not part of `pnpm e2e`.

The web app (`apps/web`) has its own config too, `webapp.config.ts` (`pnpm e2e:webapp`): `tests/webapp/smoke.spec.ts`
builds the app and serves it with `vite preview` and nginx.conf's security headers, then checks Welcome and `/demo`
with no CSP violation, that Trusted Types are enforced, that the app opens offline after one visit (service worker)
and the manifest. Like the website's, it builds afresh on a free port (`GITEDIT_WEBAPP_TEST_PORT` sets one) and is not
part of `pnpm e2e`.

The Playwright config (`playwright.config.ts`) starts dev:web automatically for the `web` project
(`reuseExistingServer: true`, so a running `pnpm dev:web` is reused; `GITEDIT_WEB_PORT` picks another port than 5317,
for example to run beside another session's server). The `electron` project needs a build and runs at
most two apps at once (`GITEDIT_E2E_ELECTRON_WORKERS` allows more). `pnpm test:all` gives each Playwright suite a dev server
on a free port of its own, so it never reuses another checkout's. `tests/electron/support.ts` creates the fixture, an isolated git config and user-data folder,
launches the app at 1440 × 1024 (`launch(state, { env })` adds environment, e.g. the slow-disk hook) and replaces the
native folder dialog in main. Each flow suite saves screenshots of its screens to `out/screens/` (git-ignored;
`GITEDIT_E2E_SHOTS` overrides) for comparison with the design specs. The tests never touch the system clipboard (the
renderer's writer is replaced). The app's windows open off screen, never take the focus and get no taskbar button
(`playwright.config.ts` sets the desktop app's `GITEDIT_TEST_HIDDEN_WINDOWS`), so the suites can run while you work;
`GITEDIT_E2E_SHOW=1` shows them, for example to watch a test. Every key and mouse event Playwright sends hands page
focus to all renderer processes again, and a frame whose process started after the keyboard was last given (it was
never told which frame has it) then takes the keyboard to the app page, so the next keys are lost: `clickCanvas` waits
for the diagram editor's hidden render instance before it gives the editor the keyboard.

## Commands

```sh
pnpm e2e            # builds the desktop app, then runs the web and electron projects (never live-ai)
pnpm e2e:web        # web project only
pnpm e2e:electron   # builds the desktop app, then the Electron suites
pnpm e2e:website    # builds the website, then its smoke test and axe check (website.config.ts)
pnpm e2e:webapp     # builds the web app, then its smoke test under its CSP (webapp.config.ts)
GITEDIT_LIVE_ANTHROPIC_API_KEY=… pnpm --filter @gitedit/e2e exec playwright test --project=live-ai   # after a desktop build
```

`window.__gitedit` in dev:web is typed once for every web spec in `tests/web/gitedit-window.d.ts` (global interfaces
merge across files, so a spec must not declare its own); add the members a new spec reads there. The Electron specs
cast `globalThis` locally, since the desktop renderer exposes more (`host`, `workers`, `real`).

Browsers: Playwright's Chromium must be installed once per machine (`pnpm --filter @gitedit/e2e exec playwright
install chromium`); this downloads a browser, not npm packages.

## TODO

- [ ] One suite per designed screen (states from each board's section 8) against dev:web
- [x] Tree, edit, commit and diff flows against the Electron app with `tools/fixture-repo` repositories
- [ ] Electron flows not covered yet: clone, `git init`, spaces, credential prompts, the packaged app (node-inspect fuse off), downloading a dictionary (needs the network), the external link check on a page (the smoke spec checks the host part against a local server)
- [ ] axe accessibility checks (NFR-11), performance budgets (NFR-02, NFR-03, NFR-04)
- [ ] CI matrix: Windows, macOS, Linux
