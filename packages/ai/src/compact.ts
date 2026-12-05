import type { ChatMessage, ContentBlock, ToolResultContent } from './messages';

/**
 * Long conversations (FR-AI-33, AI-E10): when a conversation gets close to the model's limit, old tool results are left
 * out first (they are the largest part and the model has acted on them already), then earlier turns are summarized.
 * Pure helpers; the chat service decides when (by {@link estimateTokens}) and asks the model for the summary.
 */

/** Rough size of a conversation in tokens: about 4 characters per token, a fixed amount per image. */
export function estimateTokens(conversation: readonly ChatMessage[], extra = ''): number {
  let chars = extra.length;
  let images = 0;
  const block = (b: ContentBlock | ToolResultContent) => {
    switch (b.type) {
      case 'text':
        chars += b.text.length;
        break;
      case 'image':
        images++;
        break;
      case 'tool_use':
        chars += b.name.length + JSON.stringify(b.input).length;
        break;
      case 'tool_result':
        for (const c of b.content) block(c);
        break;
      case 'thinking':
        chars += b.thinking.length + (b.redacted?.length ?? 0);
        break;
    }
  };
  for (const m of conversation) for (const b of m.content) block(b);
  return Math.ceil(chars / 4) + images * 1600;
}

export const DROPPED_TOOL_RESULT = 'Left out to keep the conversation short: an older tool result. Call the tool again if you need it.';

/**
 * Replaces the content of tool results older than the last `keep` user turns with a short note (images included), so
 * the conversation shrinks without losing its structure (every tool_use keeps its tool_result). Returns the same array
 * when nothing changed.
 */
export function dropOldToolResults(conversation: readonly ChatMessage[], keep = 2): readonly ChatMessage[] {
  const userTurns: number[] = [];
  conversation.forEach((m, i) => {
    if (m.role === 'user' && m.content.some((b) => b.type === 'tool_result')) userTurns.push(i);
  });
  const cutoff = userTurns.length > keep ? userTurns[userTurns.length - keep]! : -1;
  if (cutoff < 0) return conversation;
  let changed = false;
  const out = conversation.map((m, i) => {
    if (i >= cutoff || m.role !== 'user') return m;
    let touched = false;
    const content = m.content.map((b): ContentBlock => {
      if (b.type !== 'tool_result') return b;
      if (b.content.length === 1 && b.content[0]!.type === 'text' && b.content[0]!.text === DROPPED_TOOL_RESULT) return b;
      touched = true;
      return { ...b, content: [{ type: 'text', text: DROPPED_TOOL_RESULT }] };
    });
    if (!touched) return m;
    changed = true;
    return { ...m, content };
  });
  return changed ? out : conversation;
}

/**
 * Where to split a conversation for a summary: everything before the last `keep` user messages that carry text (the
 * user's own requests) is summarized, the rest stays. `null` when there is nothing to summarize.
 */
export function summarySplit(conversation: readonly ChatMessage[], keep = 1): number | null {
  const requests: number[] = [];
  conversation.forEach((m, i) => {
    if (m.role === 'user' && m.content.some((b) => b.type === 'text') && !m.content.some((b) => b.type === 'tool_result')) requests.push(i);
  });
  if (requests.length <= keep) return null;
  const at = requests[requests.length - keep]!;
  return at > 0 ? at : null;
}

/**
 * The conversation without thinking blocks. Current models bind a thinking block's signature to everything sent before
 * it, so a conversation whose history was shortened is sent without them (an edited history with them is refused).
 * Returns the same array when there were none.
 */
export function stripThinking(conversation: readonly ChatMessage[]): readonly ChatMessage[] {
  if (!conversation.some((m) => m.content.some((b) => b.type === 'thinking'))) return conversation;
  return conversation
    .map((m) => (m.content.some((b) => b.type === 'thinking') ? { ...m, content: m.content.filter((b) => b.type !== 'thinking') } : m))
    .filter((m) => m.content.length > 0);
}

/** The instructions for summarizing the earlier part of a conversation. */
export const SUMMARY_PROMPT =
  'Summarize the conversation so far for yourself, so you can go on without it: what the user asked for, what you found, which files you read and changed (with their paths), what is done and what is still open. Keep paths, names and decisions exact. Write plain sentences, at most 300 words. Do not address the user.';

/** The conversation with its first `count` messages replaced by a summary. */
export function withSummary(conversation: readonly ChatMessage[], count: number, summary: string): ChatMessage[] {
  return [
    { role: 'user', content: [{ type: 'text', text: `Summary of the earlier part of this conversation (written by you):\n${summary}` }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Understood. I will go on from this summary.' }] },
    ...conversation.slice(count),
  ];
}

/** The plain text of messages, for asking a model to summarize them (tool results shortened). */
export function transcript(messages: readonly ChatMessage[], maxResultChars = 2000): string {
  const out: string[] = [];
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'text') out.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${b.text}`);
      else if (b.type === 'tool_use') out.push(`Assistant called ${b.name} ${JSON.stringify(b.input).slice(0, 500)}`);
      else if (b.type === 'tool_result') {
        const text = b.content.map((c) => (c.type === 'text' ? c.text : '[image]')).join('\n');
        out.push(`Tool result${b.isError ? ' (error)' : ''}: ${text.length > maxResultChars ? `${text.slice(0, maxResultChars)}…` : text}`);
      }
    }
  }
  return out.join('\n\n');
}
