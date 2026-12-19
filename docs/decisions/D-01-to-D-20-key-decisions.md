# D-01 to D-20: Key decisions

Status: Accepted · Date: 2026-09-29

The decisions made together with the first architecture. Later decisions refine or supersede some of them; each
later record names the one it changes (for example D-60 amends D-12, D-14 and D-15).

| ID | Area | Decision |
| --- | --- | --- |
| D-01 | Language | TypeScript everywhere: client, desktop host process, backend. Contributors need no Rust or Go toolchain. |
| D-02 | Desktop shell | **Electron**, with the same Chromium on every OS. A Node `utilityProcess` "host" handles file system, watcher and git. |
| D-03 | Web shell | **Vite SPA + PWA**. GitHub mode stores the repo in OPFS and accesses it from a dedicated worker. Local-folder mode uses the File System Access API (Chromium only). No cross-origin isolation. |
| D-04 | UI | **React 19** with the React Compiler, **React Aria Components**, Zustand and Lingui. |
| D-05 | Document model | The **canonical Markdown text is the single source of truth**. It lives in a headless CodeMirror 6 `EditorState` and holds the only undo history. |
| D-06 | Parser | **micromark → mdast** with one shared extension set (`@gitedit/markdown`). Editor, renderer, diff, link index and search all use it. GitHub math uses a custom extension. |
| D-07 | WYSIWYG | **ProseMirror as a projection** of the canonical text. A format-preserving printer turns each edit into a minimal text splice. |
| D-08 | Source mode | **CodeMirror 6** on the same canonical state. Lezer is used for highlighting only. |
| D-09 | Rendering | **unified (mdast → hast)** in a worker with a GitHub-style sanitize schema and a per-block cache. Shiki for code. KaTeX for math, with MathJax as fallback. Mermaid pinned to the version GitHub runs. |
| D-10 | Diff | **@codemirror/merge** for source diff. Our own **mdast-based rendered diff**: block alignment plus word-level diff. |
| D-11 | Desktop git | The user's **system git CLI** (≥ 2.39), driven by a TypeScript driver. **Bundled dugite-native** is the fallback. |
| D-12 | Web git | **isomorphic-git** as the object library, plus our own **sparse partial repo layer**. It uses protocol v2 with `filter`, fetches only the docs-root cones, and runs on OPFS in a worker. *Transport amended by [D-60](D-60-web-git-through-encrypted-relay.md): git traffic goes through our encrypted relay with TLS in the browser.* |
| D-13 | Provider | A `GitProvider` interface. GitHub via `@octokit/core`: REST for writes, GraphQL for status and history reads. |
| D-14 | Auth | **One public GitHub App.** Web: authorization code + PKCE through a stateless token exchange. Desktop: **device flow**, with no server. Personal access tokens (PATs) in both shells. *Web half superseded by [D-60](D-60-web-git-through-encrypted-relay.md): the web app uses the device flow through the relay too, with no token exchange.* |
| D-15 | Backend | One **Hono** fetch handler with two routes: token exchange and a **same-origin git proxy**. Runs on **Cloudflare Workers + Static Assets**. Also ships as a Docker image or single binary for self-hosting. *Hosting superseded in part by [D-22](D-22-docker-hosting.md): Docker images are the primary hosting.* *Amended by [D-60](D-60-web-git-through-encrypted-relay.md): no token exchange; the encrypted relay replaces the git proxy, which stays the fallback.* |
| D-16 | Sandboxing | **draw.io and Mermaid run in cross-origin iframes.** On web they use a separate registrable domain; on desktop, custom schemes whose network access is blocked by request filters keyed on the frame's origin. Their output is sanitized or validated. |
| D-17 | draw.io | A **pinned, pruned jgraph/drawio webapp** (Apache-2.0, 54 MB raw, about 23 MB in the installer). It is **bundled in the desktop app**; on web it is self-hosted on the sandbox domain. Our own **clean-room `DrawioHost`** speaks the official JSON embed protocol through our own entry page and shim. A **warm editor instance** makes opening feel instant. A **`DrawioNormalizer`** makes saved files deterministic and minimal-diff. |
| D-18 | Workspace core | A hexagonal TypeScript package running in a worker. Metadata is **cached by git blob OID**. **Every structural change is a previewable `WorkspaceEdit`.** |
| D-19 | Search | **SQLite FTS5** (sqlite-wasm, `opfs-sahpool`) in a worker. **fuzzysort** for quick open. MiniSearch as fallback. *Full-text part superseded by [D-32](D-32-full-text-search.md): an in-memory BM25 index of our own in the workspace worker.* |
| D-20 | Tooling | **pnpm + Turborepo**, Vite, TypeScript 7, Vitest, Playwright, oxlint + oxfmt. |
