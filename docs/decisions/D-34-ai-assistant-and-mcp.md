# D-34: The AI assistant and the MCP server

Status: Accepted; "held until saved" AI edits are superseded by D-36 (written like the user's edits, marked until the commit); amended by D-42 (several providers at once, one API key per provider, GitHub Copilot and Codex through their runtimes); the draw.io references, repair and preparation brought in step with drawio-mcp by D-43 · Date: 2026-10-15 · Refines: FR-AI-06, FR-AI-07, FR-AI-08 to FR-AI-43, IMPLEMENTATION 2.3, 3.9, 3.11

## Context

FR-AI-08 to FR-AI-43 (the AI features proposal of 2026-10-14) ask for an in-app chat that uses the user's own API key,
a commit message suggestion, "Agent" on a selection, and an MCP server for the AI tools people already use (Claude
Desktop, Claude Code, Cursor), all over one shared set of tools, with AI edits that behave like the user's own and
live edits in the open draw.io diagram. The proposal named three dependencies (`@modelcontextprotocol/server`,
`@anthropic-ai/sdk`, `zod`). Before adding them we checked what is really needed, against the current protocol and
provider documentation, and checked the draw.io plan against the bundled draw.io source (v31.5.3) and
`jgraph/drawio-mcp`.

Findings that shaped the decision:

- **MCP moved fast.** Revision 2026-07-28 is stateless (no `initialize`; `server/discover`, a `_meta` envelope on every
  request, change notifications through `subscriptions/listen`, `resultType` on results). Clients still speak the
  2025-11-25 handshake (Cursor does). A server has to serve both eras. `@modelcontextprotocol/server` 2.x does, for two
  extra packages (`@modelcontextprotocol/core` and `zod`); the v1 `@modelcontextprotocol/sdk` brings 94 (express, hono,
  ...). A server of our own for both eras would be about 1,200 lines that follow a moving spec.
- **The Anthropic API moved fast too.** Adaptive thinking with `output_config.effort`, thinking blocks that must be
  replayed unchanged with their signature, `refusal` and `pause_turn` stop reasons, retries on 429/5xx/529 with
  `retry-after`. The official `@anthropic-ai/sdk` handles the streaming and retries correctly (7 small dependencies,
  MIT) and accepts Electron's `net.fetch` (system proxy).
- **OpenAI-compatible servers** (Ollama, LM Studio, vLLM) need only the Chat Completions stream, which is small and
  differs per server anyway; the `openai` package is large and aimed at OpenAI's own API.
- **OpenAI's own API** (tested against `api.openai.com` on 2026-10-15) does not fit Chat Completions any more: its newer
  models refuse `max_tokens` (only `max_completion_tokens`), the GPT-6 models use tools there only with
  `reasoning_effort: 'none'` (6-astra and 6.1-sol not at all), and the pro and codex models answer only in the
  Responses API. `/models` lists over a hundred models, speech, image, video, embedding and moderation models among
  them, in no order.
- **Packaged builds have the RunAsNode fuse off**, so the MCP command cannot be a Node script run by the app's runtime.
- **draw.io** applies its own AI chat's changes with `EditorUi.diffCells` and `EditorUi.patchPage` inside one model
  update (Dialogs.js 11515-11590): one undo step, the user's concurrent edits kept, draw.io's `autosave` event raised.
  The embed protocol's `patch` action is not undoable and suppresses autosave. Mermaid converts with draw.io's own
  parser (`EditorUi.parseMermaidDiagram`, in `js/extensions.min.js`), which draw.io loads only when it thinks it is
  online; CSV import (`importCsv`) lays out on the editor's own graph and reports errors in dialogs.
- **drawio-mcp** (Apache-2.0, no NOTICE) has reference texts for XML, styles and Mermaid, an XML repair helper and a
  shape search; its shape index is built from the live diagrams.net, not from our pinned version.

## Decision

**Dependencies** (desktop app only, bundled into main and the host by Vite, exact versions):

- `@modelcontextprotocol/server` 2.3.1 (Apache-2.0; with `@modelcontextprotocol/core` 2.3.1 and `zod` 4.6.7) for the MCP
  protocol, both eras.
- `@anthropic-ai/sdk` 0.133.0 (MIT) for Anthropic requests.
- Nothing else. The OpenAI-compatible client (fetch + SSE), the agent loop, the tool schemas (plain JSON Schema with
  our own small validator; the MCP server takes them through `fromJsonSchema`) and the relay transport are ours.

**OpenAI** (amended 2026-10-15): the "OpenAI-compatible" provider talks to `api.openai.com` through the **Responses
API** (`providers/openai-responses.ts`) and to every other endpoint through Chat Completions (`providers/openai.ts`),
both translated by `@gitedit/ai` like the Anthropic format, still without the `openai` package. Responses requests are
stateless (`store: false`): the conversation goes as input items, and reasoning items come back with their encrypted
content and are sent back unchanged while a tool loop goes on (kept as `thinking` blocks marked `openai`, which the
other formats leave out). `max_output_tokens` counts reasoning too, so OpenAI's reasoning models (o-series, GPT-5 and
later, not their `chat` variants) get 32,000 and an effort setting. The host leaves out a field a server refused, per
endpoint and model, from then on: `max_tokens` becomes `max_completion_tokens`, `reasoning_effort` (or `reasoning`, or
its summary) is dropped, and `reasoning_effort: 'none'` is sent where a model asks for it to use tools. The model list
leaves out models that never chat and is sorted newest first. An account without credit (OpenAI's 429
`insufficient_quota`) fails at once with OpenAI's message instead of being retried as a busy server.

**One package for the core, `@gitedit/ai`** (DOM-free, Node-free): the tool definitions and `runTool` (input checks,
scope policy, quoted-text edits, paging, results that mark repository content as data), the scope policy (access
levels, docs roots, agent files, never-read patterns), the agent loop with its limits, the provider request and stream
formats, and the versioned prompts. The app implements `AiToolHost` over its services, so the mock and the real shell
run the same tools.

**Where things run (desktop):**

- The **agent loop and the tools run in the renderer** (`AiService` in `@gitedit/app`): tools need the edit sessions,
  the editor selection and the open diagram, which live there. Each model request goes to the **host**, which adds the
  API key, sends it (`@anthropic-ai/sdk` or our OpenAI-compatible client over `net.fetch`) and streams normalized events
  back (`HostApi.aiStream`, events `ai-stream`). The key is encrypted with `safeStorage` in **main**
  (`<userData>/ai/key.bin`; without a usable keychain it is kept for the run only), which hands it to the host only
  (`HostMainApi.aiUseKey`); renderers get its state and a hint, never the key. The SDK's own retries are off: the host
  retries busy and rate-limited answers (429, 408/409, 5xx, `overloaded_error`) up to 5 attempts, honouring
  `retry-after` and reporting each wait as a `retry` event (the chat's "busy" notice); a connection that fails, or an
  answer that already streamed text, is not retried (offline notice, Try again).
- **MCP:** the client starts `GitEdit.md --mcp`. Main recognizes the argument before the single-instance lock (as it
  does for askpass), opens no window, and runs the **MCP protocol in that relay process** with
  `@modelcontextprotocol/server` over stdin/stdout (`serveStdio`, both protocol eras). The relay connects to the running
  app's host over a per-user local socket (a random named pipe on Windows, a socket in a 0700 folder elsewhere)
  announced in `<userData>/mcp/endpoint.json` (0600, a new 32-byte token on every start); both sides prove the token
  with HMACs over two nonces, so neither talks to an impostor. It gets the catalog (offered repositories and access)
  and every tool result from there; it reads no files and has no tools of its own. Its tool list is the shared
  definition limited to what the offered repositories allow, each tool with an optional `repository` argument. While the app does not run, it offers no tools and
  its instructions say to open GitEdit.md; when the app starts or quits it tells the client that the tool list
  changed. The host routes each call to the window with the repository (FR-AI-37), which asks the user to allow a new
  client (FR-AI-36) and runs the tool. This replaces the proposal's "the MCP server runs in the host and the relay only
  passes messages": the protocol moved to the relay because it must answer while the app is not running, and the
  stateless 2026-07-28 protocol makes a dumb byte relay impossible anyway. The host still holds all state; the relay
  holds none.

**AI edits:** text edits go through the page's edit session (`PageEditSession.applyAiEdit`): one undoable change in the
editor (`input.ai`, never joined with typing), marks until saved, and the session records who edited last (the unsaved
dot is purple for AI). A page that is not open is opened by the AI and held (sessions are shared by holders) until it is
saved, so its edits stay unsaved like the user's own, autosave included. Moves, renames, deletes and assets are
workspace edits, undoable like the user's own.

> Amended by D-36: there is no unsaved state any more. AI edits are written to the file like the user's own (a page
> that is not open is opened, edited, written and closed again), and their marks stay until the change is committed;
> the purple dot means "changed by AI, not committed yet".

**draw.io:**

- The shim (`webapp/gitedit/ai.js`) gets draw.io's `EditorUi` through draw.io's own plugin hook (`Draw.loadPlugin`,
  registered from `checkAllLoaded`), with `EditorUi.prototype.installMessageHandler` as the fallback. Its requests are
  object messages (`{ gitedit: 1, id, type }`: `hello`, `read`, `patch`, `convert`, `shapes`, `reference`), which
  draw.io's string protocol ignores; it stops their propagation and answers to the parent origin only. It also pushes
  `view` events (the page shown, the number of selected shapes) for the chat's context chips.
- A live edit is diffed against the version the agent read (`diffCells(base, new)`) and applied with `patchPage` in one
  model update, then `getSelectionCellsForChanges` selects what changed and `scrollCellToVisible` shows it. An edit
  without a version token is refused (it would overwrite the user's edits). An edit to another page of the open diagram
  switches to that page first (draw.io's own page switch, as its chat does).
- Mermaid and CSV are converted in the hidden render instance: the shim loads `js/extensions.min.js` itself (draw.io
  skips it offline), uses `parseMermaidDiagram`, and runs `importCsv` with animation off and errors captured.
- The XML checks and repair run in the app before draw.io sees the XML (size limits, ids, parents, terminals), with a
  port of drawio-mcp's `repairDiagramXml`; draw.io's `normalizeModel` runs in the shim.
- The reference texts are drawio-mcp's `xml-reference.md`, `style-reference.md` and `mermaid-reference.md` (pinned
  commit, kept in `packages/drawio/webapp/gitedit/ai/` with their SHA-256 in `drawio-mcp.json` and drawio-mcp's licence),
  plus draw.io's own commented CSV example (`Editor.defaultCsvValue`) for CSV. The references keep drawio-mcp's layout
  options, and the diagram tools offer them (`postLayout: 'elk'`, `routing: 'libavoid'`, `direction`): GitEdit runs
  them with the bundled draw.io's embed `layout` action (vertical or horizontal flow layout; orthogonal routing around
  the shapes), not with drawio-mcp's ELK and libavoid packages. The shape index is built from the bundled draw.io's palettes inside the hidden instance and cached per
  draw.io version; drawio-mcp's prebuilt index and its icon search (which calls icons.diagrams.net) are not used.

## Consequences

- Two new runtime dependencies with their transitive packages are bundled into the desktop app; the MCP SDK is
  Apache-2.0, so its licence text ships with the app's attributions.
- The MCP relay is the app's own executable: its path stays the same across updates, but a packaged spike must confirm
  clean stdout on Windows (the stray CRLF the askpass launcher strips), no Dock icon on macOS, and stdin over pipes.
- Model requests never leave from the renderer, so the renderer's network filter (`restrictNetwork`) stays as it is.
- The draw.io shim reaches draw.io internals (`installMessageHandler`, `diffCells`, `patchPage`, `parseMermaidDiagram`,
  `importCsv`, `Sidebar` palettes). A draw.io update must re-run the diagram AI tests; when a function is missing the
  shim answers with an error and the tools say so, nothing else breaks.
- drawio-mcp's references describe the newest draw.io; some style features are newer than our pin. The reference is
  prefixed with the bundled version until the pin is updated.

> Amended by D-43: the references are updated with `pnpm --filter @gitedit/drawio run update-ai-references`, the
> repair is a port of drawio-mcp's current one, and every diagram the AI writes is prepared as drawio-mcp's servers
> prepare theirs (draw.io's `normalizeModel`, `labelPerimeter`, the edge label gap; Mermaid ELK through draw.io's own
> Mermaid import).
