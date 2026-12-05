/**
 * @gitedit/ai — the AI assistant core (FR-AI-08 to FR-AI-43). DOM-free and Node-free, so the app (chat, tool host),
 * the desktop host (provider requests) and the MCP relay share it:
 * - `tools/`: the one shared tool set (definitions, the {@link AiToolHost} the app implements, `runTool`);
 * - `policy.ts`: what AI may read and write (access levels, scope, never-read patterns);
 * - `loop.ts`: the agent loop with its limits;
 * - `providers/`: Anthropic, OpenAI-compatible (Chat Completions) and OpenAI Responses request and stream formats;
 * - `prompt.ts`: the versioned system prompt and the MCP server instructions.
 */
export * from './messages';
export * from './policy';
export * from './schema';
export * from './loop';
export * from './compact';
export * from './text';
export * from './prompt';
export * from './provider';
export * from './tools/definitions';
export { DRAWIO_XML_ESSENTIALS } from './tools/drawioEssentials';
export * from './tools/host';
export { runTool, versionOf, quotedEdits, numberedLines, MAX_RESULT_CHARS, type ToolRunContext, type ToolRunResult, type ToolActivity } from './tools/run';
export { applyFrontMatter, yamlValue } from './tools/frontMatter';
export { anthropicRequestParams, fromAnthropicMessage, anthropicStopReason, ANTHROPIC_API_VERSION } from './providers/anthropic';
export { openAiRequestBody, createOpenAiStreamDecoder } from './providers/openai';
export { openAiResponsesBody, createOpenAiResponsesDecoder } from './providers/openai-responses';
export { createSseReader } from './providers/sse';
