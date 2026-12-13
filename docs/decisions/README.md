# Decisions

Architecture decision records (ADRs). Decisions D-01 to D-20 were made together with the architecture and are
listed in [IMPLEMENTATION.md, section 1.1](../specs/IMPLEMENTATION.md#11-key-decisions); every later decision gets
its own file here.

## Adding a decision

1. Take the next free ID (`D-xx`) and create `D-xx-short-title.md` from the template below.
2. Open it as `Proposed`; set `Accepted` once it is agreed. Never reuse an ID or delete a record: a decision that is
   replaced becomes `Superseded by D-yy`, and the new record names the one it replaces.
3. If the decision changes the architecture, update [IMPLEMENTATION.md](../specs/IMPLEMENTATION.md) in the same
   change and link the record from there.

```markdown
# D-xx: Title

Status: Proposed | Accepted | Superseded by D-yy · Date: YYYY-MM-DD · Supersedes: D-zz (optional)

## Context
What forces the decision; requirement IDs (FR-*, NFR-*) and earlier decisions it touches.

## Decision
What we do, stated plainly.

## Consequences
What gets easier, what gets harder, what we must now keep true.
```

## Index

| ID | Title | Status |
| --- | --- | --- |
| D-01 to D-20 | Key decisions (language, shells, UI, editor, rendering, diff, git, auth, backend, sandboxing, draw.io, workspace, search, tooling) | Accepted, see IMPLEMENTATION.md 1.1 |
| [D-21](D-21-repository-layout.md) | Repository layout: `docs/`, `apps/`, `packages/` | Accepted |
| [D-22](D-22-docker-hosting.md) | Docker images for hosting backends and websites (supersedes the hosting part of D-15) | Accepted; website image build superseded by D-26 |
| [D-23](D-23-railway.md) | Railway runs the Docker images | Accepted; config-as-code part superseded by D-24, push deploys by D-26 |
| [D-24](D-24-railway-infrastructure-as-code.md) | Railway Infrastructure as Code (`.railway/railway.ts`) | Accepted; GitHub source and bucket declaration superseded by D-26 |
| [D-25](D-25-downloads-from-railway-bucket.md) | Desktop installers are served from a Railway bucket (`/download/<platform>`) | Accepted; manual uploads superseded by D-26, version-free keys by D-31 |
| [D-26](D-26-local-deploys.md) | Deploys run from a maintainer's machine (`pnpm ship`): installers to the bucket, prebuilt website via `railway up` | Accepted; one manifest entry per platform superseded by D-31; one channel per deploy, the guards and every test suite added by D-41; runs on GitHub Actions since D-47, the machine is the fallback |
| [D-27](D-27-drawio-editor.md) | The draw.io editor as built: fetched webapp, one cold instance per open, near-full-window overlay, diagram saves independent of the page, `.drawio.png` by default (scale 1, no `pHYs`), the image shows the export page | Accepted; cold instance per open superseded by D-30, Save and the close question by D-36; pin moved to v32.6.1 by D-43 |
| [D-28](D-28-recovery-and-external-changes.md) | Review before deciding: the "Recover unsaved changes" dialog (drafts vs disk, pluggable kinds), drafts written before quitting, and the side-by-side "changed on disk" dialog | Accepted; drafts and the "changed on disk" dialogs superseded by D-36 (the dialog stays for drafts of earlier versions) |
| [D-29](D-29-release-notes.md) | Release notes for end users in `docs/RELEASE_NOTES.md`: every PR extends `## Next`, the release commit moves it into the version, the website renders it | Accepted; the release commit is made by the Release workflow since D-47 |
| [D-30](D-30-warm-diagram-editor.md) | The warm draw.io editor: kept between opens and moved with `Element.moveBefore()`, preloaded behind a user setting (on by default): after start-up on the desktop, on the first hover or focus of "Edit diagram" on the web | Accepted (amended 2026-10-16) |
| [D-31](D-31-every-version-downloadable.md) | Every released version stays downloadable: versioned bucket keys, `/download/<platform>/<version>`, download links on the release notes page | Accepted |
| [D-32](D-32-full-text-search.md) | Full-text search with our own in-memory index in the workspace worker (supersedes the full-text part of D-19) | Accepted |
| [D-33](D-33-checks-and-own-spell-engine.md) | Checks on request (`@gitedit/checks`, a checks worker, the Problems panel) with our own Hunspell-compatible spell engine (`@gitedit/spell`): English (US) bundled, other languages downloaded from a pinned, hashed catalogue, network opt-in per repository | Accepted |
| [D-34](D-34-ai-assistant-and-mcp.md) | The AI assistant and the MCP server: `@gitedit/ai` core, agent loop and tools in the renderer, requests from the host, MCP protocol in the `--mcp` relay, live draw.io edits with draw.io's own diff and patch | Accepted; AI edits held until saved superseded by D-36; providers, API keys and the host's request path amended by D-42; draw.io references, repair and preparation amended by D-43 |
| [D-35](D-35-auto-update.md) | The desktop app updates itself with electron-updater (generic provider on the website's `/updates/`, published by `pnpm ship` from the bucket): automatic checks on by default, "Restart to update" after pending edits are written; Windows and Linux, macOS once signed | Accepted; one feed per release channel added by D-41 |
| [D-36](D-36-every-edit-written-to-disk.md) | Every edit is written to disk; the commit is the review: no Save, no unsaved state, no autosave setting or drafts; changes made outside GitEdit.md while a page is open are taken at once and marked until the commit, like AI edits (supersedes the writing half of D-28) | Accepted; the overlap rule superseded by D-37 (pages) and D-38 (diagrams) |
| [D-37](D-37-two-versions-window.md) | Edits that meet a change on disk are combined word by word; where both changed the same words, the Two versions window (the Merge screen's panes in its own words) asks, and asks again when the file changes once more at the chosen text | Accepted |
| [D-38](D-38-two-versions-of-a-diagram.md) | An open diagram's changes and a change on disk are combined shape by shape (`mergeDiagrams`: pages, cells, attributes, style keys); where both changed the same shapes, page settings or a page one side deleted, the diagram editor's Two versions window asks; "Put them back" is gone, and a closed editor's version is never written over a newer file | Accepted |
| [D-39](D-39-coloured-syntax-highlighting.md) | Code blocks are highlighted in colour (GitHub's palette as `--ge-syntax-*` tokens) in Read mode and in the editor; the rest of the UI stays black and white | Accepted |
| [D-40](D-40-file-previews.md) | Read-only previews of every common file (`@gitedit/preview`: PDF with pdf.js, Word with docx-preview and PowerPoint with pptx-renderer in a sandboxed viewer frame that keeps what it rendered, own Excel and CSV readers, code with Shiki), the File screen, and both versions side by side in diffs (Preview and Text) and merges | Accepted |
| [D-41](D-41-beta-channel-and-git-flow.md) | A beta channel released from `develop` (git flow: feature branches and beta releases from `develop`, production through `release/<version>` into `main`): GitEdit.md Beta is a separate app with `x.y.z-beta.n` versions and its own update feed (`/updates/beta.yml`), bucket folder and download box; `pnpm ship --channel production\|beta` runs every test suite (`pnpm test:all`) and tags the release | Accepted; release branches and releasing from a machine superseded by D-47 |
| [D-42](D-42-ai-providers-in-parallel.md) | Several AI providers at once (Anthropic, OpenAI-compatible, GitHub Copilot, Codex), each model with its provider and marks on models two providers offer; one API key per provider; GitHub Copilot through the Copilot SDK and Codex through its app-server, with the user's own account, the runtimes downloaded from npm on first sign-in (pinned and hashed, never shipped), each a model that waits for GitEdit's own tools; Ask and Edit in the chat | Accepted |
| [D-43](D-43-official-drawio-ai-tooling.md) | The chat's diagram tools follow draw.io's official AI tooling (jgraph/drawio-mcp), run on the bundled draw.io: references updated by one command (`update-ai-references`), its XML rules in `create_diagram`, its repair, normalization, label passes and Mermaid ELK selector for every diagram the AI writes; the bundled draw.io moves to v32.6.1, which draws the label keys; the official MCP servers themselves are not connected | Accepted |
| [D-44](D-44-page-tile-logo.md) | The logo is our own page tile (logo proposal 18): a rounded page with a folded corner and ".md" cut out, one `MARK_PATH` for the app, the icons and the website; the Git logo credit is gone | Accepted; app icon superseded by D-51 |
| [D-45](D-45-fsl-licence.md) | GitEdit.md is source-available under FSL-1.1-ALv2 instead of MIT: anyone may use, change and self-host it, nobody else may sell it as a competing product or service, each version becomes Apache-2.0 two years after publication; contributions need the CLA (`CLA.md`) | Superseded by D-46 before publication |
| [D-46](D-46-agpl-licence.md) | GitEdit.md is open source under AGPL-3.0-only instead of FSL (supersedes D-45): anyone may use, change, share and host it, but whoever passes it on, or offers a changed version over a network, must offer its source; contributions keep needing the CLA; this keeps SignPath Foundation's free code signing open | Accepted |
| [D-47](D-47-releases-on-github-actions.md) | Releases run on GitHub Actions from two release branches: the owner's pull request from `develop` into `beta` (every test suite) releases a beta when merged, from `beta` (or `hotfix/*`) into `stable` (every test suite, the release check) releases production: the release commit on `stable`, `stable` merged back into `beta` and `develop`, the installer built on a Windows runner and published with `pnpm ship --from`, the tag and the GitHub Release; no `main`; a deploy key is the rulesets' only other bypass; the Release branch guard closes other pull requests into `beta` and `stable` | Accepted; `hotfix/*` renamed by D-48; deploy key, merge back, rulesets and Railway CLI amended by D-50 |
| [D-48](D-48-branch-names.md) | Every branch other than `develop`, `beta` and `stable` is named `increment/<topic>` (hotfixes `increment/hotfix/<topic>`), Claude's included; a ruleset with "Restrict creations" and no bypass rejects new branches with other names, except Dependabot's `dependabot/...`; forks are covered by the docs only | Accepted |
| [D-49](D-49-windows-watcher-fs-watch.md) | On Windows the desktop watcher uses Node's recursive `fs.watch` instead of `@parcel/watcher`, whose Windows backend crashes the process when a watch ends while files change (parcel-bundler/watcher#262); macOS and Linux keep `@parcel/watcher` | Accepted |
| [D-50](D-50-release-secrets-and-rulesets.md) | The release deploy key never meets unreleased code: the merge of `stable` back into `beta` and `develop` runs `stable`'s scripts on the branch without secrets, and a separate job that runs only git checks it against git's own merge and pushes it; no one (the deploy key included) deletes or force-pushes `develop`, `beta` or `stable` or moves a `v*` tag; the owner bypasses the pull request rule only through pull requests; the Railway CLI comes from `.railway`'s lockfile; actions must be pinned by SHA | Accepted |
| [D-51](D-51-page-app-icon.md) | The app icon is the bare page (black, ".md" and the fold line white, transparent around it) instead of the tile; the installer and the running app switch the window and shortcut icons to the inverted page while Windows' taskbar is dark; GitEdit.md Beta's icon adds an orange "BETA" banner | Accepted |
| [D-52](D-52-code-signing-certum.md) | Windows installers are signed with a Certum open source certificate in the release workflow (SimplySign Desktop on the runner, secrets in the `code-signing` environment), `pnpm sign:release` on the maintainer's PC as the fallback; a separate job checks that the signed file is the built one plus a valid, timestamped signature | Accepted |
| [D-53](D-53-microsoft-store.md) | GitEdit.md is also published in the Microsoft Store as an AppX package (x64, arm64; production only), which Microsoft signs: `pnpm build:store` with the identity Partner Center reserved, built and submitted to Partner Center by the Release workflow (Microsoft Store submission API, secrets in the `microsoft-store` environment); the Store updates it, so the app's updater reports `store`; light and dark taskbar icons that Windows switches itself; the privacy policy names the Store and Settings › AI can report an AI answer | Accepted |
| [D-54](D-54-diagram-image-page.md) | The page a multi-page diagram's image shows is chosen in the diagram editor ("Image shows") and stored in the file as `gitedit-image-page` on `mxfile`; the normalizer keeps it, draw.io drops it | Accepted |
| [D-55](D-55-checks-summary-before-commit.md) | The commit form checks the pages it is about to commit in the background and names what it found ("2 broken links and 1 possible secret"); it only warns unless `commit.block` in `.gitedit/checks.json` (Settings › Checks "Stop commits with a possible secret") lists rules whose problems stop the commit | Accepted |
| [D-56](D-56-grammar-checks-with-harper.md) | Grammar and style checks with Harper (bundled, in the checks worker), English pages only, off by default (Settings › Spelling); four `grammar/*` rules, Harper's spell checker and the rules technical writing does not follow turned off | Accepted |
| [D-57](D-57-checks-while-typing.md) | Checks while typing: the page open in the editor is checked with the cheap rules that read only the page (`LIVE_RULES`: spelling, glossary, conflict markers, secrets) after each pause in typing; Settings › Spelling, off by default | Accepted |
| [D-58](D-58-claude-plan-through-claude-code.md) | The Claude plan in the chat through the Claude Code the user installed and signed in to (Anthropic allows no other app to offer a Claude sign-in): GitEdit.md finds it, reads `claude auth status`, runs it unchanged in print mode with only our tools (an in-process MCP server), and never signs in, signs out or touches credentials | Accepted |
| [D-60](D-60-web-git-through-encrypted-relay.md) | GitEdit.md on the web reaches git hosts through our own WebSocket relay with TLS in the browser (rustls in WebAssembly, `packages/tls`; `apps/relay` forwards only ciphertext, allow-listed hosts on public addresses only) and signs in with the device flow through it; no token exchange, the spec's git proxy is the fallback (amends D-12, D-14, D-15) | Proposed |
