import { describe, expect, it } from 'vitest';
import { DROPPED_TOOL_RESULT, dropOldToolResults, estimateTokens, summarySplit, transcript, withSummary, type ChatMessage } from '../src';

const ask = (t: string): ChatMessage => ({ role: 'user', content: [{ type: 'text', text: t }] });
const use = (id: string): ChatMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'read_page', input: { path: 'a.md' } }] });
const result = (id: string, text: string): ChatMessage => ({
  role: 'user',
  content: [{ type: 'tool_result', toolUseId: id, isError: false, content: [{ type: 'text', text }] }],
});
const answer = (t: string): ChatMessage => ({ role: 'assistant', content: [{ type: 'text', text: t }] });

describe('long conversations (FR-AI-33)', () => {
  const conv = [
    ask('Fix links'),
    use('a'),
    result('a', 'x'.repeat(4000)),
    use('b'),
    result('b', 'y'.repeat(4000)),
    use('c'),
    result('c', 'z'),
    answer('Done'),
    ask('Next'),
  ];

  it('estimates tokens from characters and images', () => {
    expect(estimateTokens([ask('abcd')])).toBe(1);
    expect(estimateTokens([{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'AA' }] }])).toBe(1600);
  });

  it('drops old tool results but keeps the recent ones and every tool_result', () => {
    const out = dropOldToolResults(conv, 2);
    expect(out).not.toBe(conv);
    expect((out[2]!.content[0] as unknown as { content: { text: string }[] }).content[0]!.text).toBe(DROPPED_TOOL_RESULT);
    expect(out[4]).toBe(conv[4]);
    expect(out[6]).toBe(conv[6]);
    expect(estimateTokens(out)).toBeLessThan(estimateTokens(conv));
    expect(dropOldToolResults(out, 2)).toBe(out);
  });

  it('summarizes everything before the last request', () => {
    expect(summarySplit(conv, 1)).toBe(8);
    expect(summarySplit([ask('only')], 1)).toBeNull();
    const s = withSummary(conv, 8, 'We fixed links.');
    expect(s).toHaveLength(3);
    expect(s[2]).toBe(conv[8]);
    expect(transcript(conv.slice(0, 3))).toContain('Assistant called read_page');
  });
});
