# Status: open todos

The list of everything known to be open, as the source for planning GitEdit.md 1.0. Every todo has a stable number:
`F` for features, `B` for bugs and `T` for general todos. Numbers are never reused or renumbered; a finished todo moves
to "Done" at the end with its number.

- **Version** is the maintainer's choice: `v1` (in Version 1.0), `later`, or `?` (not decided yet).
- **Spec** is the priority in [REQUIREMENTS.md](specs/REQUIREMENTS.md) (Must, Should, Could), where the todo has one.
- **Refs** are requirement, decision and question IDs; **Source** is where the todo was found.

Collected on 2026-12-07 from REQUIREMENTS.md, IMPLEMENTATION.md, CONTRIBUTING.md "Deferred", every package and app
README (TODO lists, known limitations), code comments, and the open pull requests. The repository has no open issues.

## Features

| # | Todo | Area | Refs | Spec | Source | Version |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | Web app: GitHub mode (in-browser clone, installable) and local folder mode, with the small backend for the GitHub sign-in and git traffic | Platforms | §2, FR-REPO-10, NFR-06 | Must | CONTRIBUTING Deferred | ? |
| F2 | macOS and Linux apps: build, sign and notarize them, publish them on the website, updates on macOS | Platforms | NFR-09, Q-03, D-35 | Must | apps/website, apps/desktop | ? |
| F3 | Sign in to GitHub in the browser (OAuth device flow) instead of pasting a personal access token | Git | FR-REPO-03 | Must | packages/git, CONTRIBUTING Deferred | ? |
| F4 | Create a pull request from the app and show its status (today the app opens GitHub's compare page) | Git | FR-GIT-06 | Should | packages/git, CONTRIBUTING Deferred | ? |
| F5 | Other git hosts (GitLab, Bitbucket) behind the provider interface | Git | §2, Phase 5 | | REQUIREMENTS §14 | ? |
| F6 | Bundle git with the app as a fallback when no git is installed | Git | Q-02 | | packages/git | ? |
| F7 | Git LFS without setup: bring git-lfs when a repository uses LFS and it is missing, and offer `git lfs install --local` and `safe.directory` with consent | Git | FR-REPO-11, Q-19 | Should | packages/git | ? |
| F8 | Blame view in Source mode (git part exists, no screen) | Git | FR-GIT-10 | Could | REQUIREMENTS §10 | ? |
| F9 | Command palette for all actions, and keyboard shortcuts the user can change | Editing | FR-UX-01 | Should | packages/app (commands.ts) | ? |
| F10 | UI in other languages, the editor's own labels and hints included | Editing | FR-UX-04 | Could | CONTRIBUTING Deferred, packages/editor | ? |
| F11 | Front matter schema: check front matter against the repository's schema and show fitting form fields in Properties | Editing | FR-EDIT-13, FR-AI-01 | Should | REQUIREMENTS §7, §11 | ? |
| F12 | Agent on a selection in Source mode (the selection toolbar is WYSIWYG only) | AI | FR-AI-32 | Should | packages/app | ? |
| F13 | Generate and update `llms.txt` and `llms-full.txt` from the docs root | AI | FR-AI-02 | Should | REQUIREMENTS §11 | ? |
| F14 | "Copy subtree as context bundle" for AI tools ("Copy page as Markdown" exists) | AI | FR-AI-04 | Should | REQUIREMENTS §11 | ? |
| F15 | "Download into repo" for a remote image, also one the AI added | Assets | FR-ASSET-01 | Must | packages/workspace | ? |
| F16 | Image processing on paste: convert to PNG or WebP, downscale wide images, strip EXIF | Assets | FR-ASSET-05 | Should | packages/workspace | ? |
| F17 | "Find unused assets" report with bulk delete (the detection exists, no screen) | Assets | FR-ASSET-09 | Should | packages/workspace | ? |
| F18 | Ask for alt text when an image is inserted (to verify: today only defaults are written) | Assets | FR-ASSET-04 | Should | REQUIREMENTS §9 | ? |
| F19 | Change the asset strategy with a migration that moves assets and rewrites links in one commit | Assets | FR-ASSET-11 | Could | packages/workspace | ? |
| F20 | Compare images and diagrams visually: side by side, swipe and onion skin | Review | FR-DIFF-09, FR-DIO-10 | Should | packages/diff, packages/drawio | ? |
| F21 | `gitedit drawio textconv` for readable diagram diffs in git (`.gitattributes`) | Diagrams | | | packages/drawio | ? |
| F22 | Choose which page of a multi-page diagram the image shows, in the UI | Diagrams | FR-DIO-07, D-27 | Should | CONTRIBUTING Deferred | ? |
| F23 | Diagram export options: transparent background, dark-mode SVG, border size | Diagrams | FR-DIO-09 | Could | CONTRIBUTING Deferred | ? |
| F24 | Switch the open diagram editor to dark mode live (today the theme applies when the editor opens) | Diagrams | Q-36 | | packages/drawio | ? |
| F25 | Print and export a page or subtree to PDF and self-contained HTML | Rendering | FR-MD-13 | Could | packages/render | ? |
| F26 | MathJax fallback for formulas KaTeX cannot render | Rendering | FR-MD-05 | | packages/render | ? |
| F27 | Check "GitHub renders this math differently" | Checks | Q-29 | | packages/markdown | ? |
| F28 | Stale page check: `last_reviewed` or the last commit older than N days | Checks | FR-LINT-03 | Could | REQUIREMENTS §11 | ? |
| F29 | Use the repository's existing markdownlint, cspell and Vale configs | Checks | FR-LINT-01 | Should | packages/checks, CONTRIBUTING Deferred | ? |
| F30 | Grammar and style checks (Harper for English first, off by default) | Checks | Q-47 | | CONTRIBUTING Deferred | ? |
| F31 | Live checks while typing for cheap rules, behind a setting | Checks | Q-48 | | CONTRIBUTING Deferred | ? |
| F32 | Summary of problems before committing ("2 broken links, 1 possible secret") | Checks | Q-49 | | CONTRIBUTING Deferred | ? |
| F33 | Language detection per paragraph for mixed-language pages | Checks | Q-46 | | packages/checks | ? |
| F34 | Underline a problem inside a code block at its spot instead of marking the whole block | Checks | FR-CHECK-07 | | packages/editor | ? |
| F35 | Better German suggestions for compounds with two missing letters (`Geburtag`) | Checks | FR-CHECK-12 | | packages/spell | ? |
| F36 | Search: stemming and typo tolerance, and keep the index between sessions | Search | FR-SRCH-01 | | packages/search | ? |
| F37 | PDF preview: select and search text | Files | FR-ASSET-12 | | packages/preview | ? |
| F38 | PDF preview: Asian fonts that are not embedded and JPEG 2000 images | Files | FR-ASSET-12 | | packages/preview | ? |
| F39 | Word and PowerPoint previews with the same line and page breaks as Office (matching fonts) | Files | FR-ASSET-12 | | packages/preview | ? |
| F40 | Preview old Office files (`.doc`, `.xls`, `.ppt`) and OpenDocument files | Files | FR-ASSET-12 | | packages/preview | ? |
| F41 | Better file comparisons: slides paired one by one, a rendered Word diff, a text compare of PDFs | Files | FR-ASSET-14 | | packages/preview | ? |
| F42 | Text in other code pages than Windows-1252 (Central European, Cyrillic, Shift-JIS) | Files | NFR-10 | | packages/preview, packages/text | ? |
| F43 | Third-party plugins (extensions beyond the built-in ones) | Platforms | NFR-12, Q-34 | | CONTRIBUTING Deferred | ? |
| F44 | Trust mode that turns off hooks and fsmonitor for folders the user does not trust | Git | Q-20 | | IMPLEMENTATION §9 | ? |

## Bugs

| # | Todo | Area | Refs | Spec | Source | Version |
| --- | --- | --- | --- | --- | --- | --- |
| B1 | "Ignore once" can hide a new copy of the same misspelling typed above the ignored one (it matches by problem id) | Checks | FR-CHECK-08 | | packages/app | ? |
| B2 | A `lang: de-LI` page without the Swiss dictionary offers to install German (Germany), which does not help | Checks | FR-CHECK-13 | | packages/app | ? |
| B3 | After the background process crashes, open windows do not reconnect (only new connections reach the restarted process) | Desktop | NFR-05 | | apps/desktop | ? |
| B4 | After a restart, the conflict markers a pull left lose their labels, so every marker line counts | Git | FR-GIT-07 | | packages/git | ? |
| B5 | Editing a compressed draw.io file writes the changed pages uncompressed (Q-37 says keep it compressed) | Diagrams | Q-37 | | packages/drawio | ? |
| B6 | Very large PNG diagrams can be downscaled without a warning (64 megapixel canvas limit) | Diagrams | FR-DIO-02 | | packages/drawio, IMPLEMENTATION 3.9 | ? |
| B7 | "Click to load" for images from other websites has no network-level backstop on desktop (the CSP allows `https:` images) | Security | FR-ASSET-01, NFR-08 | | packages/render | ? |
| B8 | Undo does not bring back a problem that an edit removed | Checks | FR-CHECK-03 | | packages/editor | ? |
| B9 | The merge view does not understand git's `zdiff3` conflict style | Git | FR-GIT-07 | | packages/diff | ? |
| B10 | The rendered diff misses the 1 s target for pages over about 10,000 lines | Review | NFR-04 | | packages/diff | ? |
| B11 | Spelling is slow for misspelled compounds of 20+ letters (about 90 ms each) | Checks | NFR-03 | | packages/spell | ? |

## General todos

| # | Todo | Area | Refs | Spec | Source | Version |
| --- | --- | --- | --- | --- | --- | --- |
| T1 | Sign the Windows installers with the Certum certificate (PR #47, waits for the certificate), then set `publisherName` for updates | Release | Q-03 | | PR #47, apps/desktop | ? |
| T2 | First beta release, then check the Beta box on the live website | Release | D-41 | | apps/website | ? |
| T3 | Microsoft Store: try a sideloaded package (clone, push, pull, GitHub sign-in, AI), the first submission, later the upload from the Release workflow | Release | D-53 | | apps/desktop | ? |
| T4 | Ask jgraph for permission to use the "draw.io" name (to verify whether this was done) | Release | Q-42 | | IMPLEMENTATION §9 | ? |
| T5 | Run and sign off the key acceptance scenarios (18 scenarios in REQUIREMENTS §14) and the phase 1 exit criteria | Quality | NFR-01 | | REQUIREMENTS §14 | ? |
| T6 | Write and maintain the project's own docs with GitEdit.md | Quality | NFR-14 | | REQUIREMENTS §13 | ? |
| T7 | End-to-end tests: one suite per designed screen against `dev:web` | Testing | NFR-13 | | apps/e2e | ? |
| T8 | End-to-end tests for desktop flows not covered yet: clone, `git init`, spaces, credential prompts, the packaged app, a dictionary download, the external link check | Testing | NFR-13 | | apps/e2e | ? |
| T9 | Accessibility checks (axe) and performance budgets in the end-to-end tests | Testing | NFR-11, NFR-02..04 | | apps/e2e | ? |
| T10 | Test on Windows, macOS and Linux in CI | Testing | NFR-09 | | apps/e2e | ? |
| T11 | Screenshot baselines of the gallery per OS in CI | Testing | | | packages/ui | ? |
| T12 | draw.io contract tests against the real webapp in CI | Testing | | | packages/drawio | ? |
| T13 | AI prompt evaluation set run against real models before each release | Testing | FR-AI-15, NFR-13 | | packages/ai | ? |
| T14 | Re-run the diagram AI flows against a real model after each draw.io update | Testing | FR-AI-26, FR-AI-41 | | packages/drawio | ? |
| T15 | AI checks still open: a chat in the installed app, real usage limits, compaction of a long conversation, a company proxy, Windows on ARM, an install for all users, Smart App Control (Codex's `rg.exe` is unsigned) | Testing | D-42 | | apps/desktop | ? |
| T16 | MCP relay on packaged macOS and Linux builds, and a local OpenAI-compatible server (Ollama) on a packaged build | Testing | FR-AI-35 | | apps/desktop | ? |
| T17 | Gallery states for the Problems panel's short-lived states and the AiChatBranch board | Testing | | | packages/app | ? |
| T18 | Website: custom domain in `railway.ts` (to verify: the site may already run on gitedit.md) | Website | D-24 | | apps/website | ? |
| T19 | Website: bundle the Geist font | Website | | | apps/website | ? |
| T20 | Website: Playwright smoke test and axe check | Website | NFR-11 | | apps/website | ? |
| T21 | Website: submit the sitemap in Google Search Console | Website | | | apps/website | ? |
| T22 | Website: link the web app (`VITE_WEB_APP_URL`) once it is deployed (after F1) | Website | | | apps/website | ? |
| T23 | Guided actions for every error code (to verify that each has one) | Code | | | packages/app | ? |
| T24 | Split `Overlays.tsx` into one file per overlay | Code | | | packages/app | ? |
| T25 | Faster diagram refresh after a write: merge the change into the rendered diagram instead of a full load | Performance | | | packages/drawio | ? |
| T26 | Warm the diagram editor on hover of a diagram inside the page editor too (web) | Performance | D-30 | | packages/app | ? |
| T27 | Faster parsing: detect raw syntax incrementally instead of over the whole page | Performance | NFR-03 | | packages/markdown | ? |
| T28 | Tidy the README TODO lists: some are done but not ticked (token storage in the keychain, `FsCaps` probing, the empty task item note in packages/editor) | Docs | | | several READMEs | ? |

## Done

Todos from this list that are finished move here with their number.

| # | Todo | Done in |
| --- | --- | --- |
