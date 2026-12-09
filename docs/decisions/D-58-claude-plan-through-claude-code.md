# D-58: The Claude plan in the chat through the user's own Claude Code

Status: Accepted · Date: 2026-12-08 · Refines: FR-AI-06, FR-AI-29, FR-AI-33 · Amends: D-42 (a fifth provider, `claude`)

## Context

D-42 lets people use the AI plan they already pay for: GitHub Copilot and ChatGPT (Codex) sign in from GitEdit.md
through their vendors' runtimes. Many people pay for Claude Pro or Max too and asked for the same (F45). Anthropic's
terms decide how (checked 2026-12-08):

- The Claude Code legal page ("Authentication and credential use") does not permit third-party developers to offer a
  claude.ai login in their own apps, to route requests through Free, Pro, Max or Ultra credentials on behalf of their
  users, or to collect, store or intermediate claude.ai credentials or session tokens: sign-in must complete through
  Anthropic's own flow. OpenCode was blocked in 2026 for doing that. The Agent SDK overview says the same ("unless
  previously approved … no claude.ai login or rate limits for their products").
- The same page says this does not prevent "an end user from signing in to the unmodified Claude Code binary with
  their own Claude subscription", also where a product runs Claude Code. Products that run Claude Code must not modify
  it, must not remove or restrict any of its sign-in methods, and must not pay for, resell or intermediate the usage:
  each user authenticates with their own credentials. "Claude Code" must not be part of a product's or feature's name.
- Tools such as T3 Code run the user's own installed and signed-in Claude Code this way. Anthropic has not named
  approved tools, so this follows the written rule rather than an explicit approval.
- Claude Code's print mode speaks a documented stream-json protocol on stdio (the one the Agent SDK uses). Its
  `initialize` control request takes a system prompt and in-process MCP servers (`sdkMcpServers`), whose requests come
  back as `mcp_message` control requests; tool calls carry the model's tool use id in `_meta`. `--tools ""`,
  `--safe-mode`, `--strict-mcp-config`, `--disable-slash-commands`, `--permission-prompts none` and
  `--no-session-persistence` turn off everything of Claude Code's own (checked with Claude Code 2.1.339).
- The Agent SDK packages are not open source; GitEdit.md is AGPL. Claude Code itself is proprietary and is not ours to
  ship or download.

## Decision

**A provider `claude` ("Claude plan") that runs the Claude Code the user installed and signed in to.** GitEdit.md never
downloads, modifies, signs in, signs out or reads the credentials of Claude Code:

- **Finding it.** The host looks for `claude` on `PATH`, then where Anthropic's installers put it (`~/.local/bin`,
  WinGet's links, npm's global folder, Homebrew). On Windows npm's `claude.cmd` stands for the native `claude.exe` in
  its package, which runs without a shell. `claude --version` and `claude --help` must show every flag GitEdit uses
  (2.1.259 or later); an older one asks the user to run `claude update`.
- **The account** comes from `claude auth status --json`: who is signed in and with which plan. Not installed, too old
  or not signed in, Settings › AI says what to do in Claude Code (install it, run `claude` and sign in) and offers
  **Check again**, never a sign-in of its own. Signed in, it names the account and plan and says how to sign out in
  Claude Code (`claude auth logout`). When Claude Code uses an API key or a cloud provider, Settings says so, because
  chats are then billed there and not to the plan.
- **The environment reaches Claude Code unchanged**, so every sign-in method it has keeps working (unlike D-42's
  runtimes, whose API key variables are removed).
- **A session is one Claude Code process** in print mode with stream-json in and out, started in the empty AI work
  folder with only our tools and none of Claude Code's own (built-in tools, CLAUDE.md, hooks, plugins, skills, other
  MCP servers, slash commands, permission prompts, session files). Our system prompt goes in `initialize`, never on the
  command line. Our tools are an in-process MCP server (`gitedit`) that exists before the process starts (Claude Code
  connects to it before it answers `initialize`).
- **Our loop stays in charge (D-42).** Each tool use Claude Code streams becomes a `tool-call`, the end of the
  response a `waiting`; the MCP request for that tool use id stays open until the bridge answers it (an answer given
  earlier waits for the request). Claude Code runs the calls one after another. The history of a new session is
  replayed as Copilot's quoted transcript in the first message. Stop ends the process.
- **Models** come from `initialize`: the plan's models by their full ids (`claude-opus-5-5`) with their effort levels
  (`--effort`), so the picker marks them as the same models as Anthropic's API. An older Claude Code that lists none
  offers Opus, Sonnet and Haiku by alias.
- **Errors** become the chat's notices: not signed in → `AUTH_REQUIRED`, plan or usage limit and billing →
  `PERMISSION_DENIED`, rate limit → `RATE_LIMITED`, prompt too long → `TOO_LARGE`. Claude Code retries busy answers
  itself.
- **Names.** The provider is "Claude plan" with the Anthropic mark; text may say that it runs Claude Code on this
  computer, but no GitEdit.md feature is named after Claude Code.

## Consequences

- No download and no installer growth. Users need Claude Code installed and signed in once from a terminal, which is a
  step non-technical users may need help with; Settings links Anthropic's install page.
- Usage counts toward the user's Claude plan (since June 2026 Anthropic counts Agent SDK and `claude -p` use against the
  plan's limits; a change it paused could move such use to a monthly credit). The provider's description says it counts
  toward the plan.
- Anthropic may change its terms or enforce them against accounts without notice; the risk is the user's account. If
  Anthropic objects, the provider can be removed without touching the others.
- The protocol is not pinned: Claude Code updates itself. The flag check refuses an older Claude Code; unit tests
  cover the protocol against a fake, and `apps/desktop/test/ai-claude.test.ts` checks the real Claude Code against a
  fake Anthropic API on this computer when `GITEDIT_CLAUDE_BINARY` names the program (no account needed).
- Checks before a release, on Windows with a real account: Claude Code found (native installer and npm), the account
  and plan shown, a chat that reads and edits a page, Stop, a usage limit.
