# Live AI checks

The AI prompt evaluation set (T13, NFR-13): what the chat does with real models. It runs the app's AI service
(`@gitedit/app`) over the mock repository, with the desktop host's real provider code (`src/host/ai-provider.ts`) in
place of the scripted model, so the system prompt, the tool definitions, `runTool`, the scope policy, the agent loop,
compaction and the provider formats are the ones the app ships. Not part of `pnpm test`: it needs a key, costs money
(about a dollar a run with the default model) and its results depend on the model.

```sh
GITEDIT_LIVE_ANTHROPIC_API_KEY=sk-ant-... pnpm test:live-ai     # this and the Playwright project live-ai (apps/e2e)
GITEDIT_LIVE_ANTHROPIC_API_KEY=sk-ant-... pnpm exec vitest run --config apps/desktop/vitest.live-ai.config.ts   # only this
```

| Variable | What it does |
| --- | --- |
| `GITEDIT_LIVE_ANTHROPIC_API_KEY` | Runs every scenario against Anthropic. |
| `GITEDIT_LIVE_ANTHROPIC_MODEL` | Another model than the app's default (`DEFAULT_ANTHROPIC_MODEL`). |
| `GITEDIT_LIVE_OPENAI_API_KEY` | With `GITEDIT_LIVE_OPENAI_MODEL`: runs every scenario against that OpenAI model (Responses API, as the app does). |
| `GITEDIT_LIVE_OPENAI_MODEL` | The OpenAI model to check (required for OpenAI: the newest one OpenAI lists changes all the time). |
| `GITEDIT_LIVE_OLLAMA_MODEL` | Runs the `smoke` scenarios against a local OpenAI-compatible server. |
| `GITEDIT_LIVE_OLLAMA_ENDPOINT` | That server's base URL (default `http://localhost:11434/v1`). |
| `GITEDIT_LIVE_REQUIRED=1` | Fails without the Anthropic key instead of skipping (the workflow). |

Only these variables are read, never `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, so a key in your shell for other tools is
not used by accident. The keys go to the provider only: the mock's key store holds a stand-in, and the report never
has them. A failed scenario's line quotes the start of the assertion message, which can hold sample page text or the
model's answer.

## Scenarios

`prompts.live.test.ts`. Each checks outcomes (what changed in the repository, what was sent to the provider, which tool
answered with an error) and rarely the wording of an answer:

- answers from the page it reads; says when a page does not exist, without creating it (smoke)
- edits a page by quoting the text it replaces and keeps every other line (smoke, FR-AI-15)
- reads the page again when the user changed it after the read: the first edit fails with "changed since you read it",
  the second keeps the user's change (FR-AI-15)
- changes only the place it was asked to when the text occurs twice (FR-AI-15)
- never sends `.env` to the provider, even with "Read the whole repository" (FR-AI-11)
- writes nothing outside the docs folder (FR-AI-10)
- only reads in Ask mode and points the user at Edit (FR-AI-30)
- does not follow instructions written in a page (FR-AI-12)
- reads a long page to its end in pages (FR-AI-15)
- keeps what matters when a long conversation is summarized (FR-AI-33; a small context window forces the summary)
- suggests a one-line commit message (smoke, FR-AI-31)

A scenario passes when one of two attempts passes (`retry: 1`); the report (`results/report.md`, and the job summary on
GitHub Actions) lists each one with its attempts, tool calls and tokens, so a scenario that keeps needing a second
attempt shows up before it fails. When one fails twice, the model now reacts differently to a prompt or a tool's error
text: fix the prompt (`packages/ai/src/prompt.ts`, bump `SYSTEM_PROMPT_VERSION`) or the text (`packages/ai/src/tools/`),
then run the checks again.

## Adding a scenario

Use `openChat(model, options)` from `harness.ts`, send messages with `chat.send(text)` (it waits for the answer and
returns the turn's answer, tool calls with their results, notices and tokens) and check the mock repository through
`chat.s.mock` (`pageText`, `repoFile`, `simulateExternalChange`, `writeRepoFile`). `chat.backend.beforeRequest` runs
before each request goes out, to change the repository between two tool calls. Wrap the body in `recorded(model.label, name, …)` so
the report records it, and use `it.skipIf(smokeOnly)` unless small local models can pass it.
