import { describe, expect, it } from 'vitest';
import { blockAround, diffStat, headingBefore, lineColumn, remoteImageUrls, unifiedDiff } from '../src';

describe('text helpers (FR-AI-15, FR-AI-21)', () => {
  const doc = '# Title\n\nIntro text.\n\n## Deploy steps\n\n1. Tag\n2. Push\n\n```\n# not a heading\n```\n\nEnd.';

  it('turns offsets into lines and columns', () => {
    expect(lineColumn(doc, 0)).toEqual({ line: 1, column: 1 });
    expect(lineColumn(doc, doc.indexOf('Intro') + 2)).toEqual({ line: 3, column: 3 });
  });

  it('finds the block and the heading around a position', () => {
    const at = doc.indexOf('Push');
    expect(blockAround(doc, at).text).toBe('1. Tag\n2. Push');
    expect(headingBefore(doc, at)).toBe('Deploy steps');
    expect(headingBefore(doc, doc.indexOf('End'))).toBe('Deploy steps');
    expect(headingBefore(doc, 0)).toBeNull();
  });

  it('collects remote image addresses (FR-AI-13)', () => {
    const md =
      '![a](https://cdn.example/a.png) ![b](local.png) ![c][r]\n\n[r]: https://x.example/c.png\n<img src="http://y.example/d.gif" srcset="https://z.example/e.png 2x">';
    expect(remoteImageUrls(md).sort()).toEqual(['http://y.example/d.gif', 'https://cdn.example/a.png', 'https://x.example/c.png', 'https://z.example/e.png']);
  });

  it('writes unified diffs with context', () => {
    const a = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n');
    const b = ['a', 'b', 'c', 'D', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].join('\n');
    const d = unifiedDiff(a, b, { path: 'x.md' });
    expect(d.split('\n')[0]).toBe('--- a/x.md');
    // The two changes are 6 lines apart (2 × context), so they share one hunk, as in git.
    expect(d).toContain('@@ -1,10 +1,11 @@');
    const far = unifiedDiff(a, `A${a.slice(1)}\nk`);
    expect(far.match(/^@@/gm)).toHaveLength(2);
    expect(d).toContain('-d\n+D');
    expect(d).toContain('+k');
    expect(diffStat(d)).toEqual({ added: 2, removed: 1 });
    expect(unifiedDiff(a, a)).toBe('');
  });
});
