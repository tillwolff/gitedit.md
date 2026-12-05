/**
 * The QuickOpen board's scripted matcher (QuickOpen.md §4.2), used by the mock so dev:web reproduces the designed
 * result tables. The real implementation is `@gitedit/search` (fuzzysort).
 */
export function boardMatch(text: string, q: string): { idx: number[]; score: number } | null {
  if (!q) return { idx: [], score: 0 };
  const lower = text.toLowerCase();
  const at = lower.indexOf(q);
  if (at >= 0) {
    const idx = Array.from({ length: q.length }, (_, i) => at + i);
    return { idx, score: 200 - at + (at === 0 || text[at - 1] === ' ' ? 50 : 0) };
  }
  const idx: number[] = [];
  let from = 0;
  for (const ch of q) {
    if (ch === ' ') continue;
    const i = lower.indexOf(ch, from);
    if (i < 0) return null;
    idx.push(i);
    from = i + 1;
  }
  if (idx.length === 0) return { idx: [], score: 0 };
  return { idx, score: 100 - (idx[idx.length - 1]! - idx[0]!) };
}
