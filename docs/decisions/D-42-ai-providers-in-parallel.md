# D-42: Several AI providers at once, GitHub Copilot and Codex with the user's own account

Status: Accepted · Date: 2026-10-22 · Refines: FR-AI-06, FR-AI-29, FR-AI-30, FR-AI-33, IMPLEMENTATION 2.3, 3.11, 3.14 ·
Amends: D-34 (providers, the host's request path, the API key store)

## Context

D-34 gave the chat one provider at a time (Anthropic with an API key, or an OpenAI-compatible endpoint) and one API
key. People who pay for GitHub Copilot or ChatGPT want to use that plan instead of paying again for API tokens, and
want to mix providers: Claude models from Anthropic next to the GPT models of their ChatGPT plan, with the model picker
showing both. GitEdit.md becomes open source with its final release, so the integration has to be legitimate for an
open-source app: no client secrets in the source, no vendor binaries the licence does not let us ship, and terms that
allow a third-party app.

The requirements this changes: FR-AI-06 (the assistant with the user's own AI plan next to an API key), FR-AI-29
(Settings > AI with several providers at once, each with its own switch, API key or account, and a connection test per
provider), FR-AI-30 (the model picker with every provider's models and their marks, Ask and Edit next to the message
box, a chat panel as wide as it is dragged) and FR-AI-33 (an ended sign-in and a plan or usage limit as plain errors).

What we checked (2026-10-22, against the packages and probes of the real runtimes):

- **GitHub Copilot SDK** (`@github/copilot-sdk` 1.0.25, MIT) drives the Copilot runtime (a native executable plus a
  ~146 MB library, `@github/copilot-sdk-<platform>`, "GitHub Copilot CLI License": redistribution inside an app with
  more functionality is allowed and the app's own licence may be open source) over JSON-RPC on stdio. It can disable
  every built-in tool (`availableTools: ['custom:*']`), declare tools without a handler (the runtime then asks us with
  `external_tool.requested` and waits for `tools.handlePendingToolCall`), replace the system prompt
  (`systemMessage: { mode: 'replace' }`), stream deltas and usage, list models with their premium-request multiplier,
  and sign in from a GUI (`accounts.login.begin` returns a GitHub OAuth URL with the runtime's own client id, PKCE and
  a localhost callback). GitHub documents the signed-in-user method for desktop apps; each prompt counts toward the
  user's premium requests (AI Credits by tokens since June 2026; see Consequences). Its `koffi` dependency is used only by an experimental in-process transport.
- **Codex.** `@openai/codex-sdk` (Apache-2.0) wraps `codex exec`: it has no sign-in, no model list, no custom tools and
  no text deltas. The same runtime (`@openai/codex`, Apache-2.0, a ~340 MB Rust executable per platform) also serves
  **`codex app-server`**, a JSON-RPC protocol over stdio with all of them: `account/login/start` (ChatGPT sign-in,
  returns an OpenAI OAuth URL with Codex's own client id, PKCE and a localhost callback), `account/read`,
  `model/list`, `thread/start` with `baseInstructions` (replaces Codex's prompt) and `dynamicTools` (our tools, called
  back with the server request `item/tool/call`), `thread/inject_items` (replays history), streamed deltas,
  `turn/interrupt`. With `environments: []` and Codex's own tools switched off, the model sees only our prompt, our
  history and our tools. OpenAI's statements (as reported; their pages were not reachable from the build machine)
  allow app-server's ChatGPT sign-in for local and open-source apps, not for commercial or hosted services, and
  recommend "Sign in with ChatGPT" for new integrations.
- Both runtimes run their own agent loop. GitEdit's loop (`runAgent`), limits, tool scope policy, versioned edits and
  activity log must stay in charge (D-34): the runtimes may only act as models that ask for our tools.
- Bundling both runtimes would add about 230 MB (compressed) per architecture to an installer of about 100 MB, for a
  feature many users never turn on.

## Decision

**Providers in parallel.** `ProviderKind` is `anthropic | openai | copilot | codex`. Settings > AI lists all four;
each has a "Use" switch (`AiUserSettings.providers`), and every provider that is on and ready (an API key, an endpoint,
a signed-in account) offers its models. A model is a `ModelRef { provider, id }`; the default model (Settings) and the
model chosen next to the message box carry their provider. When the chosen model's provider is off or not ready, the
first model of a ready provider is used. Pickers list the models in provider order and show the provider's mark only
on a model that another provider offers too (`sameModelKey`: `claude-sonnet-4.5` at Copilot is `claude-sonnet-4-5` at
Anthropic). Settings of the one-provider versions become the new shape on load (`normalizeAiSettings`).

**API keys per provider.** Main keeps one encrypted key per key provider (`<userData>/ai/keys/<provider>.bin`). The
key of the one-key versions (`ai/key.bin`) moves to the provider their settings name (`ai.provider`); in settings this
version saved since, which name no provider, to the one key provider turned on in `ai.providers`. Only without either
does the key decide: Anthropic when it starts with `sk-ant-`, else the OpenAI-compatible endpoint. The host gets each
key with its provider (`aiUseKey(provider, key, status)`).

**GitHub Copilot through the Copilot SDK, Codex through the Codex runtime's app-server.** Both run in the host
utilityProcess, each as one long-lived child process started on first use with an isolated home under
`<userData>/ai/` (`COPILOT_HOME`, `CODEX_HOME`), an empty working folder, telemetry off where the runtime allows, the
`GH_TOKEN`/`GITHUB_TOKEN`/`COPILOT_GITHUB_TOKEN`/`OPENAI_API_KEY`/`CODEX_API_KEY` variables removed from its
environment, and every built-in tool, skill, memory, plugin, hook and instruction file switched off. Codex is spoken
to over its JSON-RPC protocol by our own small client (`@openai/codex-sdk` cannot sign in or call our tools); its
types for the methods we use are kept in the host, pinned to the runtime version.

**The runtimes are downloaded on first use, not shipped.** `apps/desktop/src/host/ai-runtimes.json` pins, per runtime
and platform, the npm tarball (`@github/copilot-sdk-<platform>@<sdk version>`, `@openai/codex@<version>-<platform>`)
with its size and npm's `sha512` integrity (`node apps/desktop/scripts/ai-runtimes.mjs` writes it from the registry;
a test checks it against the SDK version in `package.json`). The first "Sign in" downloads the tarball from
registry.npmjs.org through the host's network stack (system proxy), verifies the integrity, extracts only the files the
runtime needs into `<userData>/ai/runtimes/<runtime>/<version>/` (Codex's `voice/` folder is left out), and removes
older versions. On Windows, where `userData` is in the roaming profile that domains sync at every sign-in, the runtimes
(and Copilot's cache, in `ai/cache/` next to them) go to the same folder under `%LOCALAPPDATA%` instead; their logins
stay in `<userData>/ai/`. Uninstalling removes the uninstalling user's (not an update over the old version); a later
reinstall says the sign-in may still be kept and installs them again on "Sign in". When security software holds
the new files, the install waits up to a minute for them. GitEdit.md never redistributes either runtime; the user's
computer fetches the vendor's published package. The Copilot SDK's per-platform packages are ignored optional dependencies of the workspace, and its `koffi`
import is stubbed in the host bundle.

**Sign-in.** "Sign in with GitHub" / "Sign in with ChatGPT" starts the runtime's own browser sign-in: the host returns
the URL, the renderer opens it in the browser and shows the code when there is one (device flows), and the account
turns `signed-in` when the runtime reports it. The runtime keeps the login in its home (the OS keychain where it can);
GitEdit never sees a token. Only that login counts: without one, the Copilot runtime falls back to the GitHub CLI's
(`gh auth token`, found on `PATH`; it has no switch for this), which would sign the user in without asking, with
whichever account `gh` uses, and which Sign out could not end. GitEdit treats it as signed out, like a token in the
environment, and leaves it alone on sign-out. Signing in or adding a key turns the provider on. Sign out ends the
provider's sessions, runs the runtime's logout and ends them again afterwards (Copilot logs out each stored account by
the selection id `accounts.enumerate` gives it: `account.logout` without one is refused); requests of the provider wait
for it meanwhile (ending at once when stopped), and it fails with `TIMEOUT` after 30 seconds instead of hanging on a
runtime that stopped answering. It never reports success while the login stays: when the program went missing (security
software), a runtime that still runs logs out, otherwise it says to sign in first (which installs it again); while an
update runs, it asks to sign out once the update is done. Settings shows why in the provider's row. Where the logins
are on Windows: Copilot's in Credential Manager (`https://github.com:<login>.copilot-cli`) with the account list in its
home's `config.json`; Codex's encrypted in its home (`secrets/codex_auth.age`, roaming) with the store's key in
Credential Manager (`secrets|<hash of the home>.codex`, which Codex keeps after a logout; it protects nothing then).

**GitHub Copilot with a token instead.** The runtime's sign-in authorizes GitHub's "GitHub Copilot CLI" OAuth app,
which asks for `read:user`, `read:org`, `repo`, `gist`, `codespace` and `write:plugin_gateway_connections` for the
CLI's own features (its GitHub MCP server, delegation, code search, codespaces, plugins), all of which GitEdit turns
off; `accounts.login.begin` takes no scopes. GitHub documents fine-grained personal access tokens with only the
**Copilot Requests** account permission for the Copilot CLI and SDK, so Settings > AI also offers "Use a token
instead…": main keeps the token like an API key (`ai/keys/copilot.bin`, `AiKeyProviderWire` `copilot`), hands it to
the host, and the Copilot adapter starts the runtime with it alone (`gitHubToken`, `--no-auto-login`: neither the
stored login nor the GitHub CLI's). The token's form is checked first (`githubTokenProblem`: `github_pat_`, `gho_`,
`ghu_`; Copilot ignores classic `ghp_` tokens); a token GitHub does not accept is removed again, and removing the token
is the sign-out. Unlike the sign-in, GitEdit then holds a credential, as it does for API keys. Codex's sign-in asks
OpenAI for `openid profile email offline_access api.connectors.read api.connectors.invoke`, a list fixed in the
runtime (`account/login/start` takes no scopes); the connector scopes are for ChatGPT apps, which GitEdit turns off,
and none of them reaches code or repositories.

**Our loop stays in charge: the runtime is a model that waits for our tools.** A chat request carries its conversation
id (`ModelRequest.session`). For Copilot and Codex the host keeps one runtime session (Copilot session, Codex thread)
per conversation, together with the messages it has seen, and turns each request into what changed
(`ai-runtime-bridge.ts`, shared by both):

- The host compares the request's messages with what the session has seen by a hash per message. A request also
  says how many of its leading messages are the very ones of the chat's request before it (`ModelRequest.continues`:
  the same message objects in the app), so only what it added is hashed, not the whole conversation again.
- The request adds a user message with tool results for exactly the tool calls the session is waiting for: the host
  answers them, and the runtime goes on with the same turn.
- The request adds a user message with text (and images) while nothing waits: a new turn.
- Anything else (a new conversation, compaction, a stopped request, a changed system prompt, tools or model, a host
  restart): a new session, with the history replayed (Codex: `thread/inject_items` with Responses items; Copilot,
  which has no history injection: the earlier turns as a transcript in the first message, tool results quoted line by
  line with `> ` and the new message after a boundary line with a random value per session, so page text can not pose
  as the user).
- The host streams text and reasoning deltas until the runtime asks for tools (it emits them as `tool_use` and `done`
  with `tool_use`, keeping the runtime's calls open) or the turn ends (`done` with `end`, `max_tokens` or `refusal`).
  The renderer runs the tools through `runTool` as for every provider, so the scope policy, the 25-call limit, the
  token budget (from the runtime's usage), Stop, Continue and the activity log work unchanged.
- Events the runtime reports while the answers go out (a late call of the same response) are held until every answer
  is sent. A message to a session whose runtime ended while the chat was idle goes to a new session.
- Stop (the request's signal) interrupts the turn and drops the session; a Stop while our tools run reaches no request,
  so the renderer ends the chat's session (`forget`). A session nobody continues is dropped after 30 minutes. One-shot requests (commit messages, Agent on a selection, summaries) use a throwaway session.
- Tool results go back into the open turn, so an agent run is one Copilot turn. Since June 2026 Copilot plans pay in
  AI Credits by the tokens of each model call (input, output and cache, at each model's price; `billing.tokenPrices`
  in the model list, no `multiplier`), so the turn saves nothing there and the token budget applies as for an API
  key; annual plans that still count premium requests (with a multiplier) count one per turn, not per tool round trip.

**Errors.** The runtimes' errors become the chat's notices: not signed in or revoked → `AUTH_REQUIRED` ("Sign in to …
again"), plan or usage limit reached → `PERMISSION_DENIED` with the runtime's message, rate limit → `RATE_LIMITED`
(not retried by the host: the runtimes retry themselves), context limit → `TOO_LARGE`.

**Ask and Edit.** The chat has a mode next to the message box (`AiUserSettings.chatMode`): Ask offers only the read
tools and says so in the system prompt; Edit offers the edit tools where the repository's chat access is Edit. The mode
narrows the access level, never widens it, and switching to Ask refuses edits of a request that is running.

**Efforts and models per provider.** The providers name their efforts differently and each model offers its own:
Anthropic's Models API lists `low` to `max` per model (`xhigh` since Opus 4.7, none on Haiku 4.5), the Copilot runtime
`none` (GPT models), `low` to `max` (Kimi K3: `low`, `high`, `max`), Codex `low` to `ultra`. `Effort` covers every
level GitEdit has words for, in order (`EFFORTS`); a level a provider adds is left out until it does. The effort menu
next to the message box lists the chosen model's levels, and the choice is kept per model on this computer
(`AiUserSettings.efforts`, by `modelRefKey`, `copilot:gpt-6`): a model starts with Medium, or the next level up it offers
(`effortFor`), and comes back with the effort it had last time. Settings has no Effort row any more; the one effort of
earlier versions is dropped. One-shot requests (commit messages, Agent on a selection, summaries) ask for Low the same
way. A provider lists models the chat should not offer by default: Anthropic every model still served (13 on a new
account), Codex models it names an `upgrade` for. Settings > AI has "Choose models…" per provider
(`AiUserSettings.models`, the user's choices by `modelRefKey`); a model without a choice is on unless it is outdated
(`outdatedModels`): the provider says so, or the same list has a newer version of its family (`claude-opus-4-8` next to
`claude-opus-5-5`, `gpt-5.6-luna` next to `gpt-6-luna`; the numbers in an id are its version, the rest its family). A
conversation whose model was turned off goes on with the default model, else the first model that is on.

## Consequences

- No installer growth; the first sign-in to Copilot downloads about 65 MB, to Codex about 170 MB (compressed), once
  per version. A runtime update is a change of `ai-runtimes.json` together with the GitHub Copilot SDK version or
  `CODEX_VERSION` in `ai-runtimes.mjs`, reviewed like any dependency.
  After a GitEdit.md update that moved a pin, a user who signed in from GitEdit.md and did not sign out since (a flag
  in the runtime's home) has the new version downloaded in the background, at most once per app start and not after a
  sign-in began: the account reads "Updating GitHub Copilot… 42%" (Settings looks again until it is done), calls that
  need the runtime wait for it, and nobody has to sign in again.
- Both protocols are marked experimental and change often (the Copilot SDK releases almost daily). Versions are pinned
  exactly; the bridge and the adapters have unit tests against fakes of both protocols, and a pinned-runtime update
  must re-run them and the manual checks below.
- The runtimes do their own networking: Electron's proxy settings do not apply to them (system proxy variables do).
- The runtimes write session files under their homes in `<userData>/ai/`; deleting a chat deletes its runtime
  session where the runtime allows.
- Copilot's sign-in asks GitHub for broad scopes (the runtime's OAuth app); Settings names them and offers the
  fine-grained token, which needs one permission. Copilot Business and Enterprise users may need their admin to allow
  the Copilot CLI. A GitEdit.md GitHub App (planned for push and pull requests, IMPLEMENTATION 3.10) could later sign
  in to Copilot too, through `gitHubToken`, once it exists.
- Checks before a release, on a real Windows machine with real accounts: both sign-ins and the Copilot token end to
  end; models listed; a
  chat that reads and edits a page through our tools; parallel tool calls; images in tool results; Stop and Continue;
  usage limits; the downloaded executables pass SmartScreen and Defender.
- If OpenAI's "Sign in with ChatGPT" can be verified for open-source apps, Codex can move to it (our own Responses
  request path with the user's token, no runtime download) without changing the settings, the bridge contract or the
  UI.
